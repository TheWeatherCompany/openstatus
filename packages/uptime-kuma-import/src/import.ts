#!/usr/bin/env bun
// uptime-kuma → openstatus import.
//
// Idempotent: skips monitors / pages with the same name + slug. Safe to re-run.
// Schema reference: packages/db/src/schema/monitors/monitor.ts +
//                   packages/db/src/schema/pages/page.ts +
//                   packages/db/src/schema/page_components/page_components.ts +
//                   packages/db/src/schema/page_component_groupss/page_component_groupss.ts
//
// Usage:
//   bun src/import.ts \
//     --dump=/tmp/kuma-dump.json \
//     --database-url=$DATABASE_URL \
//     --workspace-id=1 \
//     [--dry-run]
//
// Where DATABASE_URL is an openstatus libSQL endpoint (http(s)://host:port).
//
// Notes:
//   - We bypass Drizzle ORM and write raw INSERTs against libSQL. Keeps the
//     importer free of @openstatus/db workspace deps so it ships independently.
//   - We DON'T try to preserve uptime-kuma IDs — openstatus picks new ones.
//     A `kuma_id_map.json` is written so operators can correlate later.

import { createClient } from "@libsql/client";

// --- types matching the dump shape (see scripts/dump-kuma.sh) ----------------

interface KumaMonitor {
  id: number;
  name: string;
  type: string;
  url: string | null;
  hostname: string | null;
  port: number | null;
  method: string;
  body: string | null;
  headers: string | null;
  interval: number;
  retry_interval: number;
  maxretries: number;
  timeout: number;
  upside_down: number;
  accepted_statuscodes_json: string;
  active: number;
  description: string | null;
  json_path: string | null;
  expected_value: string | null;
  json_path_operator: string | null;
  keyword: string | null;
  parent: number | null;
}

interface KumaStatusPage {
  id: number;
  slug: string;
  title: string;
  description: string | null;
  icon: string;
  theme: string;
  published: number;
  show_tags: number;
  password: string | null;
  footer_text: string | null;
}

interface KumaGroup {
  id: number;
  name: string;
  public: number;
  active: number;
  weight: number;
  status_page_id: number;
}

interface KumaMonitorGroup {
  id: number;
  monitor_id: number;
  group_id: number;
  weight: number;
  send_url: number;
  custom_url: string | null;
}

interface Dump {
  monitors: KumaMonitor[];
  status_pages: KumaStatusPage[];
  groups: KumaGroup[];
  monitor_groups: KumaMonitorGroup[];
}

// --- args --------------------------------------------------------------------

function arg(name: string, fallback?: string): string {
  const flag = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(flag));
  if (found) return found.slice(flag.length);
  if (fallback !== undefined) return fallback;
  console.error(`missing --${name}=...`);
  process.exit(1);
}

const dumpPath = arg("dump");
const databaseUrl = arg("database-url", process.env.DATABASE_URL || "");
const authToken = process.env.DATABASE_AUTH_TOKEN || "";
const workspaceId = Number.parseInt(arg("workspace-id", "1"), 10);
// 0 = leave unwired (multi-region only). Default 1 = use the chart-managed-eks
// private-location that the openstatus-stack chart auto-provisions on install.
const privateLocationId = Number.parseInt(arg("private-location-id", "1"), 10);
// Empty regions = private-location only. Pass a comma-list like "iad,cdg" to
// enable multi-region probing on top.
const regions = arg("regions", "");
// Default access type for status pages created by this run. For self-host
// behind Okta the right answer is "sso" — anyone signed into the dashboard's
// Okta tenant can view the page. Set to "public" or any other pageAccessTypes
// value to override.
const defaultAccessType = arg("default-access-type", "sso");
// When set, all PRE-EXISTING pages in the target workspace with accessType=public
// are upgraded to the default-access-type. Idempotent: re-runs are no-ops.
const upgradeExistingPagesToDefault = process.argv.includes(
  "--upgrade-existing-pages-to-default",
);
const dryRun = process.argv.includes("--dry-run");

if (!databaseUrl) {
  console.error("missing --database-url=... (or DATABASE_URL env)");
  process.exit(1);
}

// --- transforms --------------------------------------------------------------

// uptime-kuma intervals are seconds; openstatus is an enum of fixed periods.
// Pick the closest preset that's not faster than the source (errs slower).
const PERIODICITY_PRESETS: { sec: number; name: string }[] = [
  { sec: 30, name: "30s" },
  { sec: 60, name: "1m" },
  { sec: 300, name: "5m" },
  { sec: 600, name: "10m" },
  { sec: 1800, name: "30m" },
  { sec: 3600, name: "1h" },
];

function mapPeriodicity(intervalSec: number): string {
  for (const preset of PERIODICITY_PRESETS) {
    if (intervalSec <= preset.sec) return preset.name;
  }
  return "1h";
}

function mapTheme(kumaTheme: string): string {
  if (kumaTheme === "auto") return "system";
  if (kumaTheme === "dark") return "dark";
  if (kumaTheme === "light") return "light";
  return "system";
}

// uptime-kuma stores accepted_statuscodes_json as ["200-299"] or ["200","301"]
// openstatus assertions are JSON arrays of {type,compare,target} structs.
function buildAssertions(kuma: KumaMonitor): string | null {
  if (!kuma.accepted_statuscodes_json) return null;
  let codes: string[];
  try {
    codes = JSON.parse(kuma.accepted_statuscodes_json);
  } catch {
    return null;
  }
  // Default "200-299" → don't bother emitting an explicit assertion (openstatus
  // already treats 2xx as healthy when assertions are empty).
  if (codes.length === 1 && codes[0] === "200-299") return null;

  // Expand "200-299" style ranges to a single assertion using comparator
  // "ge" and "le"; for discrete codes use "eq" via a list.
  const assertions: object[] = [];
  for (const code of codes) {
    if (code.includes("-")) {
      const [from, to] = code.split("-").map(Number);
      assertions.push({ type: "status", compare: "ge", target: from });
      assertions.push({ type: "status", compare: "le", target: to });
    } else {
      assertions.push({
        type: "status",
        compare: "eq",
        target: Number(code),
      });
    }
  }
  return JSON.stringify(assertions);
}

function resolveUrl(kuma: KumaMonitor): string {
  if (kuma.url) return kuma.url;
  if (kuma.hostname && kuma.port) return `tcp://${kuma.hostname}:${kuma.port}`;
  return kuma.hostname ?? "";
}

// uptime-kuma stores headers as a JSON object like {"Authorization":"Bearer x"};
// openstatus expects an array like [{"key":"Authorization","value":"Bearer x"}].
// The dashboard's selectMonitorSchema does JSON.parse() on the column and
// validates with z.array(...) — non-array shapes bubble up as a 400 on
// monitor.list. Transform on insert to match.
function normalizeHeaders(raw: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) return trimmed; // already array-shaped
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return trimmed;
    if (parsed && typeof parsed === "object") {
      const arr = Object.entries(parsed).map(([key, value]) => ({
        key,
        value: String(value),
      }));
      return JSON.stringify(arr);
    }
  } catch {
    // fall through — non-JSON content is dropped (we'd rather not write
    // garbage that breaks the dashboard's list query)
  }
  return "";
}

// --- main --------------------------------------------------------------------

const dump: Dump = JSON.parse(await Bun.file(dumpPath).text());
console.log(`Loaded dump from ${dumpPath}:`);
console.log(`  monitors: ${dump.monitors.length}`);
console.log(`  status_pages: ${dump.status_pages.length}`);
console.log(`  groups: ${dump.groups.length}`);
console.log(`  monitor_groups: ${dump.monitor_groups.length}`);

const client = createClient({ url: databaseUrl, authToken });

if (dryRun) {
  console.log("\n[dry-run] no writes will be performed\n");
}

// Workspace sanity check.
const ws = await client.execute({
  sql: "SELECT id, name, slug FROM workspace WHERE id = ?",
  args: [workspaceId],
});
if (ws.rows.length === 0) {
  console.error(`workspace id=${workspaceId} not found in target db`);
  process.exit(1);
}
console.log(`Target workspace: ${ws.rows[0].name} (slug=${ws.rows[0].slug})`);

// Map of kuma_monitor_id → openstatus_monitor_id, for wiring page_components later.
const monitorIdMap = new Map<number, number>();

// --- monitors ----------------------------------------------------------------

console.log(`\n=== importing ${dump.monitors.length} monitors ===`);
let monitorsCreated = 0;
let monitorsSkipped = 0;
let monitorsUnsupported = 0;

// uptime-kuma supports many monitor types; openstatus is HTTP-first. Only
// these map cleanly. Others (group, dns, ping, tcp, mongodb, push, mqtt,
// kafka, sql, gamedig, etc.) are skipped with a per-row note.
//
// Note: `type=group` is a uptime-kuma UI-only container with url="https://"
// (no real probe). Their grouping role is captured by the page_component_groups
// pass below, so dropping them as monitors is correct.
const SUPPORTED_MONITOR_TYPES = new Set([
  "http",
  "json-query", // HTTP+JSON-path assertion (we keep the HTTP probe, lose the JSON path — flag for manual recreate)
]);

for (const m of dump.monitors) {
  if (!SUPPORTED_MONITOR_TYPES.has(m.type)) {
    monitorsUnsupported++;
    console.log(`  unsupported  kuma#${m.id} "${m.name}" type=${m.type} — skipped`);
    continue;
  }

  // Dedupe by (workspaceId, name). Won't overwrite — operator can edit later.
  const existing = await client.execute({
    sql: "SELECT id FROM monitor WHERE workspace_id = ? AND name = ? AND deleted_at IS NULL",
    args: [workspaceId, m.name],
  });

  if (existing.rows.length > 0) {
    const osId = Number(existing.rows[0].id);
    monitorIdMap.set(m.id, osId);
    monitorsSkipped++;
    console.log(`  skip  kuma#${m.id} "${m.name}" → exists as openstatus#${osId}`);
    continue;
  }

  const url = resolveUrl(m);
  if (!url) {
    console.log(`  skip  kuma#${m.id} "${m.name}" → no url/host`);
    monitorsSkipped++;
    continue;
  }

  const periodicity = mapPeriodicity(m.interval);
  const method = (m.method || "GET").toUpperCase();
  const headers = normalizeHeaders(m.headers);
  const body = m.body || "";
  const timeoutMs = (m.timeout || 30) * 1000;
  const retry = Math.max(0, m.maxretries || 3);
  const assertions = buildAssertions(m);
  const description = m.description || "";

  if (dryRun) {
    console.log(
      `  +     kuma#${m.id} "${m.name}" type=${m.type} url=${url.slice(0, 60)} periodicity=${periodicity}`,
    );
    monitorIdMap.set(m.id, -m.id); // synthetic negative id, lets group wiring proceed in dry-run
    monitorsCreated++;
    continue;
  }

  const result = await client.execute({
    sql: `INSERT INTO monitor (
      workspace_id, name, description, url, method, headers, body,
      periodicity, status, active, regions, job_type, timeout, retry,
      assertions, public, follow_redirects, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,strftime('%s','now'),strftime('%s','now'))
    RETURNING id`,
    args: [
      workspaceId,
      m.name,
      description,
      url,
      method,
      headers,
      body,
      periodicity,
      "active",
      1, // active
      regions, // empty by default → use private-location only (see --regions / --private-location-id)
      "http",
      timeoutMs,
      retry,
      assertions,
      0, // public
      1, // follow_redirects
    ],
  });

  const osId = Number(result.rows[0].id);
  monitorIdMap.set(m.id, osId);
  monitorsCreated++;

  if (privateLocationId > 0) {
    await client.execute({
      sql: `INSERT INTO private_location_to_monitor (private_location_id, monitor_id, created_at)
            VALUES (?, ?, strftime('%s','now'))`,
      args: [privateLocationId, osId],
    });
  }

  console.log(
    `  +     kuma#${m.id} → openstatus#${osId} "${m.name}"${privateLocationId > 0 ? ` [pl=${privateLocationId}]` : ""}`,
  );
}

console.log(
  `monitors: ${monitorsCreated} created, ${monitorsSkipped} skipped (already exist), ${monitorsUnsupported} unsupported types`,
);

// --- status pages ------------------------------------------------------------

// Idempotent backfill: bump pre-existing pages that are still on the upstream
// default ("public") to the operator's chosen default (typically "sso").
// Pages with deliberate non-public settings (password / email-domain /
// ip-restriction / already-sso) are left alone. Re-runs are no-ops.
if (upgradeExistingPagesToDefault) {
  console.log(
    `\n=== backfilling existing pages: public → ${defaultAccessType} ===`,
  );
  if (dryRun) {
    const candidates = await client.execute({
      sql: "SELECT id, slug, title FROM page WHERE workspace_id = ? AND access_type = 'public'",
      args: [workspaceId],
    });
    for (const row of candidates.rows) {
      console.log(
        `  would upgrade page#${row.id} "${row.title}" (slug=${row.slug})`,
      );
    }
    console.log(`  (${candidates.rows.length} pages would be upgraded)`);
  } else {
    const result = await client.execute({
      sql: "UPDATE page SET access_type = ?, updated_at = strftime('%s','now') WHERE workspace_id = ? AND access_type = 'public'",
      args: [defaultAccessType, workspaceId],
    });
    console.log(
      `  upgraded ${result.rowsAffected ?? 0} pages public → ${defaultAccessType}`,
    );
  }
}

console.log(`\n=== importing ${dump.status_pages.length} status pages ===`);
const pageIdMap = new Map<number, number>();
let pagesCreated = 0;
let pagesSkipped = 0;

for (const p of dump.status_pages) {
  const existing = await client.execute({
    sql: "SELECT id FROM page WHERE workspace_id = ? AND slug = ?",
    args: [workspaceId, p.slug],
  });

  if (existing.rows.length > 0) {
    const osId = Number(existing.rows[0].id);
    pageIdMap.set(p.id, osId);
    pagesSkipped++;
    console.log(`  skip  kuma_page#${p.id} "${p.title}" (slug=${p.slug}) → exists`);
    continue;
  }

  if (dryRun) {
    console.log(`  +     kuma_page#${p.id} "${p.title}" (slug=${p.slug})`);
    pageIdMap.set(p.id, -p.id);
    pagesCreated++;
    continue;
  }

  // accessType precedence (highest → lowest):
  //   1. uptime-kuma page has a password set → "password" (preserves the original gate)
  //   2. operator-supplied --default-access-type (defaults to "sso" — see flags above)
  //   3. "public"
  const accessType = p.password
    ? "password"
    : defaultAccessType || "public";
  const result = await client.execute({
    sql: `INSERT INTO page (
      workspace_id, title, description, icon, slug, custom_domain,
      published, force_theme, password, access_type, default_locale,
      created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,strftime('%s','now'),strftime('%s','now'))
    RETURNING id`,
    args: [
      workspaceId,
      p.title,
      p.description || "",
      p.icon || "",
      p.slug,
      "", // custom_domain — empty by default
      p.published ? 1 : 0,
      mapTheme(p.theme),
      p.password,
      accessType,
      "en",
    ],
  });

  const osId = Number(result.rows[0].id);
  pageIdMap.set(p.id, osId);
  pagesCreated++;
  console.log(`  +     kuma_page#${p.id} → openstatus_page#${osId} "${p.title}"`);
}

console.log(`pages: ${pagesCreated} created, ${pagesSkipped} skipped`);

// --- groups + components -----------------------------------------------------

console.log(`\n=== importing ${dump.groups.length} groups + components ===`);
const groupIdMap = new Map<number, number>();

for (const g of dump.groups) {
  const targetPageId = pageIdMap.get(g.status_page_id);
  if (!targetPageId) {
    console.log(`  skip  kuma_group#${g.id} "${g.name}" → no target page`);
    continue;
  }

  // Group name dedupe (workspaceId, pageId, name)
  const existing = await client.execute({
    sql: "SELECT id FROM page_component_groups WHERE workspace_id = ? AND page_id = ? AND name = ?",
    args: [workspaceId, targetPageId, g.name.trim()],
  });

  if (existing.rows.length > 0) {
    groupIdMap.set(g.id, Number(existing.rows[0].id));
    console.log(`  skip  kuma_group#${g.id} "${g.name.trim()}" → exists`);
    continue;
  }

  if (dryRun) {
    console.log(`  +     kuma_group#${g.id} "${g.name.trim()}" on page=${targetPageId}`);
    groupIdMap.set(g.id, -g.id);
    continue;
  }

  // NOTE: page_component_groups doesn't have an "order" column in the
  // deployed prod libSQL (Drizzle schema drift — schema.ts defines it, the
  // applied migration doesn't). page_component DOES have it (used to order
  // monitors within a group), so ordering still works at the link layer.
  const result = await client.execute({
    sql: `INSERT INTO page_component_groups (
      workspace_id, page_id, name, created_at, updated_at
    ) VALUES (?,?,?,strftime('%s','now'),strftime('%s','now'))
    RETURNING id`,
    args: [workspaceId, targetPageId, g.name.trim()],
  });

  groupIdMap.set(g.id, Number(result.rows[0].id));
  console.log(
    `  +     kuma_group#${g.id} → openstatus_group#${result.rows[0].id} "${g.name.trim()}"`,
  );
}

console.log(`\n=== wiring page_components (${dump.monitor_groups.length} links) ===`);
let componentsCreated = 0;
let componentsSkipped = 0;

for (const mg of dump.monitor_groups) {
  const osMonitorId = monitorIdMap.get(mg.monitor_id);
  const osGroupId = groupIdMap.get(mg.group_id);
  if (!osMonitorId || !osGroupId) {
    componentsSkipped++;
    continue;
  }

  // Find page id from group (via the kuma group → kuma status_page link in dry-run,
  // since the openstatus row doesn't exist yet)
  let osPageId: number;
  if (dryRun) {
    const kumaGroup = dump.groups.find((g) => g.id === mg.group_id);
    const mapped = kumaGroup ? pageIdMap.get(kumaGroup.status_page_id) : undefined;
    if (!mapped) {
      componentsSkipped++;
      continue;
    }
    osPageId = mapped;
  } else {
    const groupRow = await client.execute({
      sql: "SELECT page_id FROM page_component_groups WHERE id = ?",
      args: [osGroupId],
    });
    if (groupRow.rows.length === 0) {
      componentsSkipped++;
      continue;
    }
    osPageId = Number(groupRow.rows[0].page_id);
  }

  // Dedupe via unique constraint (page_id, monitor_id)
  const existing = await client.execute({
    sql: "SELECT id FROM page_component WHERE page_id = ? AND monitor_id = ?",
    args: [osPageId, osMonitorId],
  });
  if (existing.rows.length > 0) {
    componentsSkipped++;
    continue;
  }

  // Get monitor name for the component name
  let componentName: string;
  if (dryRun) {
    const kumaMon = dump.monitors.find((m) => m.id === mg.monitor_id);
    componentName = kumaMon?.name ?? `monitor-${osMonitorId}`;
  } else {
    const mon = await client.execute({
      sql: "SELECT name FROM monitor WHERE id = ?",
      args: [osMonitorId],
    });
    componentName = String(mon.rows[0]?.name ?? `monitor-${osMonitorId}`);
  }

  if (dryRun) {
    console.log(
      `  +     "${componentName}" → page#${osPageId} group#${osGroupId} order=${mg.weight}`,
    );
    componentsCreated++;
    continue;
  }

  await client.execute({
    sql: `INSERT INTO page_component (
      workspace_id, page_id, type, monitor_id, name, "order", group_id, group_order,
      created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,strftime('%s','now'),strftime('%s','now'))`,
    args: [
      workspaceId,
      osPageId,
      "monitor",
      osMonitorId,
      componentName,
      mg.weight,
      osGroupId,
      mg.weight,
    ],
  });
  componentsCreated++;
}

console.log(
  `components: ${componentsCreated} created, ${componentsSkipped} skipped`,
);

// --- write id-map for operator traceability ---------------------------------

const mapOutput = `${dumpPath}.id-map.json`;
await Bun.write(
  mapOutput,
  JSON.stringify(
    {
      monitors: Object.fromEntries(monitorIdMap),
      pages: Object.fromEntries(pageIdMap),
      groups: Object.fromEntries(groupIdMap),
    },
    null,
    2,
  ),
);
console.log(`\nWrote id-map → ${mapOutput}`);
console.log("Done.");

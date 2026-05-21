# @openstatus/uptime-kuma-import

One-shot migration tool: read an [uptime-kuma](https://github.com/louislam/uptime-kuma)
SQLite dump → bulk-insert into an [openstatus](https://github.com/openstatusHQ/openstatus)
libSQL database.

Covers what we needed for the TWC port:
- **Monitors** (HTTP + json-query → openstatus HTTP monitors with status assertions)
- **Status pages** (slug, title, description, theme, password)
- **Component groups** (uptime-kuma `group` rows → openstatus `page_component_group`)
- **Monitor↔group ordering** (uptime-kuma `monitor_group` rows → openstatus `page_component`)

Not yet covered (uptime-kuma has these but the local install didn't use them):
- Tags
- Notifications (Slack/webhook/PagerDuty/email)
- Incidents
- Maintenance windows
- DNS / Ping / TCP / gRPC / MQTT / Kafka / Game / Push monitor types (these
  exist in uptime-kuma but openstatus's HTTP probe doesn't have direct equivalents)

## Two-step flow

### 1. Dump uptime-kuma's tables (read-only, selective)

```bash
KUBECTL_CONTEXT=genai-prod \
  ./scripts/dump-kuma.sh default uptime-kuma-b75cf49b4-7j5mk /tmp/kuma-dump.json
```

Pulls only the rows we need (monitors, status_pages, groups, monitor_groups) and
writes them as a single JSON file. No copy of the full sqlite DB ever leaves
the pod.

### 2. Import into openstatus libSQL

```bash
# Local libSQL via kubectl port-forward to the in-cluster Service
kubectl --context genai-prod -n openstatus port-forward svc/openstatus-libsql 8080:8080 &

# Bun runs the importer (no build step needed)
bun src/import.ts \
  --dump=/tmp/kuma-dump.json \
  --database-url=http://localhost:8080 \
  --workspace-id=1 \
  --dry-run    # first run; remove for the real write
```

**Idempotent:**
- Monitors deduped on `(workspaceId, name)`
- Pages deduped on `(workspaceId, slug)`
- Component groups deduped on `(workspaceId, pageId, name)`
- Components deduped on `(pageId, monitorId)` (chart's unique constraint)

Safe to re-run after a partial failure.

## Field mapping reference

### uptime-kuma `monitor` → openstatus `monitor`

| uptime-kuma | openstatus | notes |
|---|---|---|
| `name`, `description`, `url` | direct | |
| `method`, `body`, `headers` | direct | |
| `interval` (sec) | `periodicity` (enum) | nearest preset, errs slower: 20→30s, 60→1m, 300→5m, 600→10m, 1800→30m, 3600→1h |
| `maxretries` | `retry` | direct, default 3 |
| `timeout` (sec) | `timeout` (ms) | × 1000 |
| `accepted_statuscodes_json` (e.g. `["200-299"]`) | `assertions` | "200-299" default → empty (openstatus's 2xx default applies); ranges → `[{type:status,compare:ge,target:200}, {compare:le,target:299}]` |
| `active=1` | `active=true, status=active` | inactive monitors skipped by the dump query |
| `type=json-query` | `jobType=http` | json-path assertion lost; flagged for manual recreation |

### uptime-kuma `status_page` → openstatus `page`

| uptime-kuma | openstatus | notes |
|---|---|---|
| `slug` | `slug` | direct |
| `title`, `description`, `icon` | direct | |
| `theme` (auto/light/dark) | `forceTheme` (system/light/dark) | "auto"→"system" |
| `password` | `password`, `accessType=password` | if password set |
| `published` | direct | |

### uptime-kuma `group` + `monitor_group` → openstatus `page_component_group` + `page_component`

| uptime-kuma | openstatus | notes |
|---|---|---|
| `group.name` | `page_component_group.name` | trimmed |
| `group.weight` | `page_component_group.order` | display order |
| `monitor_group.weight` | `page_component.order` + `groupOrder` | order within group |

## Workspace selection

The importer writes to one workspace (`--workspace-id=N`). Find your workspace
ID by logging into openstatus and inspecting any URL: `/your-workspace-slug/...`,
then `SELECT id FROM workspace WHERE slug='your-slug'` against the same libSQL.

For the TWC firm-wide workspace it's typically `id=1`, slug=`the-weather-company`.

## Output

After a successful run, an id-map JSON is written next to the dump:
`<dump-path>.id-map.json` — gives `kuma_id → openstatus_id` for monitors,
pages, and groups. Useful for cross-referencing dashboards.

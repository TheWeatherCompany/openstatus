import type { NextRequest } from "next/server";

export const getValidSubdomain = (host?: string | null) => {
  let subdomain: string | null = null;
  if (!host && typeof window !== "undefined") {
    // On client side, get the host from window
    // biome-ignore lint: to fix later
    host = window.location.host;
  }

  // Exclude localhost and IP addresses from being treated as subdomains
  if (
    host?.match(/^(localhost|127\\.0\\.0\\.1|::1|\\d+\\.\\d+\\.\\d+\\.\\d+)/)
  ) {
    return null;
  }

  // Handle subdomains of localhost (e.g., hello.localhost:3000)
  if (host?.match(/^([^.]+)\.localhost(:\d+)?$/)) {
    const match = host.match(/^([^.]+)\.localhost(:\d+)?$/);
    return match?.[1] || null;
  }

  // we should improve here for custom vercel deploy page
  if (host?.includes(".") && !host.includes(".vercel.app")) {
    const candidate = host.split(".")[0];
    if (candidate && !candidate.includes("www")) {
      // Valid candidate
      subdomain = candidate;
    }
  }

  // In case the host is a custom domain. The exclusion list is upstream-
  // managed: hosts on these parent domains are treated as "managed slugs"
  // (subdomain = the leftmost label, looked up via `page.slug`). Hosts
  // outside the list fall through as custom vanity domains (looked up via
  // `page.customDomain` against the full host).
  //
  // STATUS_PAGE_ORIGIN (fork addition, TWC self-host): the chart injects
  // this env var on the status-page pod with the value of the managed
  // wildcard parent — e.g. `openstatus.dev.mercury.weather.com`,
  // `openstatus.nonprod.mercury.weather.com`,
  // `openstatus.mercury.weather.com`. Adding it to the exclusion makes
  // `<slug>.openstatus.<env>.mercury.weather.com` resolve to the leftmost
  // label as a slug, matching upstream's behavior for `*.openstatus.dev`.
  //
  // Why this matters in prod: prod's host is
  // `<slug>.openstatus.mercury.weather.com` — no ".dev" anywhere, so the
  // upstream substring check (`host.includes("openstatus.dev")`) misses,
  // and the code mistakenly treats `mercury.openstatus.mercury.weather.com`
  // as a custom domain, looking up the full host instead of the slug.
  // Dev escapes this only because "openstatus.dev" happens to appear as a
  // substring (env label is literally "dev").
  const managedOrigin = process.env.STATUS_PAGE_ORIGIN;
  if (
    host &&
    !(
      host?.includes("stpg.dev") ||
      host?.includes("openstatus.dev") ||
      host?.endsWith(".vercel.app") ||
      (managedOrigin && host?.endsWith(`.${managedOrigin}`))
    )
  ) {
    subdomain = host;
  }
  return subdomain;
};

export const getValidCustomDomain = (req: NextRequest | Request) => {
  const url = "nextUrl" in req ? req.nextUrl.clone() : new URL(req.url);
  const headers = req.headers;
  const host = headers.get("x-forwarded-host");

  let prefix = "";
  let type: "hostname" | "pathname";

  const hostnames = host?.split(/[.:]/) ?? url.host.split(/[.:]/);
  const pathnames = url.pathname.split("/");

  const subdomain = getValidSubdomain(url.host);
  console.log({
    hostnames,
    pathnames,
    host,
    urlHost: url.host,
    subdomain,
  });

  if (
    hostnames.length > 2 &&
    hostnames[0] !== "www" &&
    !url.host.endsWith(".vercel.app")
  ) {
    prefix = hostnames[0].toLowerCase();
    type = "hostname";
  } else {
    prefix = pathnames[1].toLowerCase();
    type = "pathname";
  }

  if (subdomain !== null) {
    prefix = subdomain.toLowerCase();
  }

  console.log({ type, prefix });

  return { type, prefix };
};

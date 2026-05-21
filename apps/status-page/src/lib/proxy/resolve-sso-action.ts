import type { Page } from "@openstatus/db/src/schema";

import { buildExternalPath } from "./build-external-path";
import type { Action, ComposeInput } from "./types";

type Input = Pick<
  ComposeInput,
  "route" | "pathname" | "authEmail" | "redirectParam" | "origin"
> & {
  page: Pick<Page, "accessType">;
};

/**
 * SSO-gated page access control (fork addition for TWC self-host).
 *
 * Anyone with a valid NextAuth session from the OAuth provider the dashboard
 * uses (Okta) passes. The dashboard's session cookie is shared across
 * `*.openstatus.<env>.mercury.weather.com` via NextAuth's
 * `cookies.sessionToken.options.domain` (driven by AUTH_COOKIE_DOMAIN), so
 * a dashboard login is enough to satisfy the gate on any status-page
 * subdomain.
 *
 * The signin redirect targets the DASHBOARD, not the per-tenant status-page
 * subdomain. Why: status-page serves the wildcard host
 * `*.openstatus.<env>.mercury.weather.com`, which means we cannot set a
 * single stable AUTH_URL on the status-page pod. Without AUTH_URL, NextAuth
 * falls back to the pod's HOSTNAME (0.0.0.0:3000) when constructing
 * redirect targets — and Okta rejects 0.0.0.0:3000 as the callback URL.
 * The dashboard has a stable AUTH_URL (apex host), so we hand the OAuth
 * dance off to it. The shared cookie then satisfies the status-page gate
 * on the user's return.
 *
 * DASHBOARD_BASE_URL must be set in self-host (chart injects it from
 * .Values.global.dashboardUrl). If unset, falls back to `origin` and the
 * status-page handles signin locally (works on a single-host setup, broken
 * on wildcard).
 */
export function resolveSsoAction({
  route,
  page,
  pathname,
  authEmail,
  redirectParam,
  origin,
}: Input): Action | null {
  if (page.accessType !== "sso") return null;

  // Skip the gate for NextAuth's own routes so signin/callback can complete.
  if (pathname.startsWith("/api/auth/")) return null;

  const hasSession = !!authEmail;
  const isOnLogin = pathname.endsWith("/login");
  const signInOrigin = process.env.DASHBOARD_BASE_URL ?? origin;

  if (!hasSession) {
    const callbackUrl =
      redirectParam ?? `${origin}${buildExternalPath(route, "")}`;
    const signInUrl = new URL(`${signInOrigin}/api/auth/signin/okta`);
    signInUrl.searchParams.set("callbackUrl", callbackUrl);
    return {
      type: "redirect",
      url: signInUrl,
      reason: "sso-gate-in",
    };
  }

  if (hasSession && isOnLogin) {
    const target = redirectParam ?? buildExternalPath(route, "");
    return {
      type: "redirect",
      url: new URL(`${origin}${target}`),
      reason: "sso-gate-out",
    };
  }

  return null;
}

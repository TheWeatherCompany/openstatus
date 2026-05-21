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
 * uses (Okta) passes. No per-page email-domain configuration — Okta itself
 * is the source of truth for who can view the page; the IdP's user
 * directory enforces membership.
 *
 * The dashboard's session cookie is shared across
 * `*.openstatus.<env>.mercury.weather.com` via NextAuth's
 * `cookies.sessionToken.options.domain` (driven by AUTH_COOKIE_DOMAIN), so
 * a dashboard login is enough to satisfy the gate on any status-page
 * subdomain.
 *
 * Flow:
 *   - No session → redirect to /api/auth/signin/okta with `callbackUrl`
 *     pointing back at the original page URL.
 *   - Session present + on /login → bounce to the originally-requested URL
 *     or page root (gate-out after a callback completes).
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

  if (!hasSession) {
    const callbackUrl =
      redirectParam ?? `${origin}${buildExternalPath(route, "")}`;
    const signInUrl = new URL(`${origin}/api/auth/signin/okta`);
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

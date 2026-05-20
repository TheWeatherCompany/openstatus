import type { DefaultSession } from "next-auth";
import NextAuth, { AuthError } from "next-auth";
import type { Provider } from "next-auth/providers";

import { db, eq } from "@openstatus/db";
import { viewer } from "@openstatus/db/src/schema";

import { getValidCustomDomain } from "@/lib/domain";
import { getQueryClient, trpc } from "@/lib/trpc/server";
import { headers } from "next/headers";
import { adapter } from "./adapter";
import { OktaProvider, ResendProvider } from "./providers";

export type { DefaultSession };

// Fork addition (TWC self-host): when AUTH_COOKIE_DOMAIN is set (the chart's
// shared-ingress domain, e.g. ".openstatus.dev.mercury.weather.com"), NextAuth
// scopes the session cookie to that domain. This is what makes the dashboard's
// session reachable from every per-tenant status-page subdomain — and lets the
// SSO page-access gate ride on the same cookie. Leave unset to fall back to
// upstream behavior (host-scoped cookie).
const cookieDomain = process.env.AUTH_COOKIE_DOMAIN;

function buildProviders(): Provider[] {
  const providers: Provider[] = [ResendProvider];
  if (
    process.env.AUTH_OKTA_ID &&
    process.env.AUTH_OKTA_SECRET &&
    process.env.AUTH_OKTA_ISSUER
  ) {
    providers.push(OktaProvider);
  }
  return providers;
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  debug: process.env.NODE_ENV === "development",
  adapter,
  providers: buildProviders(),
  ...(cookieDomain
    ? {
        cookies: {
          sessionToken: {
            name: "__Secure-authjs.session-token",
            options: {
              domain: cookieDomain,
              httpOnly: true,
              sameSite: "lax",
              path: "/",
              secure: true,
            },
          },
        },
      }
    : {}),
  callbacks: {
    async signIn(params) {
      const _headers = await headers();
      const host = _headers.get("host");

      if (!host) throw new AuthError("No host found");

      const protocol = _headers.get("x-forwarded-proto") || "https";
      const req = new Request(`${protocol}://${host}`, {
        headers: new Headers(_headers),
      });
      const { prefix } = getValidCustomDomain(req);

      if (!prefix || !params.user.email) return false;

      // For Okta SSO sign-ins, skip the per-page email-domain validation
      // (the proxy's resolveSsoAction enforces page.authEmailDomains post-auth).
      // The session-cookie domain config above makes this auth reusable
      // across every status-page subdomain — no per-page handshake needed.
      if (params.account?.provider === "okta") {
        return true;
      }

      const queryClient = getQueryClient();
      // NOTE: throws an error if the email domain is not allowed
      const query = await queryClient.fetchQuery(
        trpc.statusPage.validateEmailDomain.queryOptions({
          slug: prefix,
          email: params.user.email,
        }),
      );

      if (!query) return false;

      if (params.account?.provider === "resend") {
        // if the user is new, the id is the verification_token and not the viewer id, so we cannot update the viewer
        if (Number.isNaN(Number(params.user.id))) return true;
        await db
          .update(viewer)
          .set({ updatedAt: new Date() })
          .where(eq(viewer.id, Number(params.user.id)))
          .run();

        return true;
      }

      return false;
    },
    redirect: async (params) => {
      return params.url;
    },
    async session(params) {
      return params.session;
    },
  },
});

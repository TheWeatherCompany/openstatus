import type { DefaultSession } from "next-auth";
import NextAuth from "next-auth";
import type { Provider } from "next-auth/providers";

import { Events, setupAnalytics } from "@openstatus/analytics";
import { db, eq } from "@openstatus/db";
import { user } from "@openstatus/db/src/schema";

import { WelcomeEmail, sendEmail } from "@openstatus/emails";
import { headers } from "next/headers";
import { adapter } from "./adapter";
import {
  GitHubProvider,
  GoogleProvider,
  OktaProvider,
  ResendProvider,
} from "./providers";

export type { DefaultSession };

/**
 * Build the enabled-provider list based on which credentials are present in
 * the environment. Lives here (server-only auth handler module) rather than
 * in ./providers.ts so OUR code doesn't read `process.env.*` from a file
 * that crosses the client/server boundary (Next.js 16 / Turbopack rejects
 * that). Empty/missing env vars = provider not registered = no UI button.
 *
 * Magic-link (Resend) is gated by its own dedicated env var,
 * MAGIC_LINK_ENABLED=true, so operators can run with SELF_HOST=true (which
 * activates the rest of the fork's gated codepaths: Vercel-API skip,
 * customDomain-rejection skip, etc.) WITHOUT exposing a magic-link login
 * option. NODE_ENV=development also enables it for local-dev convenience.
 */
function buildProviders(): Provider[] {
  const providers: Provider[] = [];

  if (process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET) {
    providers.push(GitHubProvider);
  }
  if (process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET) {
    providers.push(GoogleProvider);
  }
  // Okta gated on NextAuth v5's auto-discovery names (AUTH_OKTA_*) — same
  // convention as the other OAuth providers above. providers.ts passes
  // nothing to Okta(), so NextAuth reads these env vars directly.
  if (
    process.env.AUTH_OKTA_ID &&
    process.env.AUTH_OKTA_SECRET &&
    process.env.AUTH_OKTA_ISSUER
  ) {
    providers.push(OktaProvider);
  }
  if (
    process.env.NODE_ENV === "development" ||
    process.env.MAGIC_LINK_ENABLED === "true"
  ) {
    providers.push(ResendProvider);
  }

  return providers;
}

// Fork addition (TWC self-host): when AUTH_COOKIE_DOMAIN is set (e.g.
// ".openstatus.dev.mercury.weather.com"), NextAuth issues the session cookie
// scoped to that domain. The status-page subdomains share that same cookie,
// so an Okta sign-in on the dashboard is enough to satisfy the SSO page-access
// gate on `<slug>.openstatus.<env>.mercury.weather.com`. Leave unset to fall
// back to upstream's host-scoped cookies (no cross-subdomain sharing).
const cookieDomain = process.env.AUTH_COOKIE_DOMAIN;

export const { handlers, signIn, signOut, auth } = NextAuth({
  // debug: true,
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
      // We keep updating the user info when we loggin in

      if (params.account?.provider === "google") {
        if (!params.profile) return true;
        if (Number.isNaN(Number(params.user.id))) return true;

        await db
          .update(user)
          .set({
            firstName: params.profile.given_name,
            lastName: params.profile.family_name || "",
            photoUrl: params.profile.picture,
            // keep the name in sync
            name: `${params.profile.given_name} ${
              params.profile.family_name || ""
            }`.trim(),
            updatedAt: new Date(),
          })
          .where(eq(user.id, Number(params.user.id)))
          .run();
      }
      if (params.account?.provider === "github") {
        if (!params.profile) return true;
        if (Number.isNaN(Number(params.user.id))) return true;

        await db
          .update(user)
          .set({
            name: params.profile.name,
            photoUrl: String(params.profile.avatar_url),
            updatedAt: new Date(),
          })
          .where(eq(user.id, Number(params.user.id)))
          .run();
      }

      // REMINDER: only used in dev mode
      if (params.account?.provider === "resend") {
        if (Number.isNaN(Number(params.user.id))) return true;
        await db
          .update(user)
          .set({ updatedAt: new Date() })
          .where(eq(user.id, Number(params.user.id)))
          .run();
      }

      return true;
    },
    async session(params) {
      return params.session;
    },
    // Fork addition (TWC self-host): allow post-auth redirects to any
    // subdomain within AUTH_COOKIE_DOMAIN scope. NextAuth v5's default
    // redirect callback strips cross-origin callbackUrl values back to
    // baseUrl — which breaks the SSO page-access flow, where status-page
    // hands the Okta dance to the dashboard (apex) with
    // `callbackUrl=https://<slug>.openstatus.<env>.mercury.weather.com/`.
    // Without this callback the user finishes Okta auth and lands on the
    // dashboard instead of bouncing back to the slug.
    //
    // Security: we only allow hosts within the SAME suffix already trusted
    // for cookie sharing — `*.openstatus.<env>.mercury.weather.com` plus
    // the apex itself. Any external URL still snaps back to baseUrl.
    async redirect({ url, baseUrl }) {
      if (url.startsWith("/")) return `${baseUrl}${url}`;
      if (url.startsWith(baseUrl)) return url;

      const cookieDomain = process.env.AUTH_COOKIE_DOMAIN;
      if (cookieDomain) {
        try {
          const target = new URL(url);
          // AUTH_COOKIE_DOMAIN is `.openstatus.<env>.mercury.weather.com`.
          // Allow both `<slug>.openstatus.<env>...` (endsWith match) AND
          // the apex `openstatus.<env>...` (when prefixing a dot matches).
          if (
            target.hostname.endsWith(cookieDomain) ||
            `.${target.hostname}` === cookieDomain
          ) {
            return url;
          }
        } catch {
          // Not a parseable URL → fall through to baseUrl.
        }
      }
      return baseUrl;
    },
  },
  events: {
    // That should probably done in the callback method instead
    async createUser(params) {
      if (!params.user.id || !params.user.email) {
        throw new Error("User id & email is required");
      }

      // this means the user has already been created with clerk
      if (params.user.tenantId) return;

      await sendEmail({
        from: "Thibault from OpenStatus <thibault@openstatus.dev>",
        subject: "Welcome to OpenStatus.",
        to: [params.user.email],
        react: WelcomeEmail(),
      });

      const analytics = await setupAnalytics({
        userId: `usr_${params.user.id}`,
        email: params.user.email,
        location: (await headers()).get("x-forwarded-for") ?? undefined,
        userAgent: (await headers()).get("user-agent") ?? undefined,
      });

      await analytics.track(Events.CreateUser);
    },

    async signIn(params) {
      if (params.isNewUser) return;
      if (!params.user.id || !params.user.email) return;

      const analytics = await setupAnalytics({
        userId: `usr_${params.user.id}`,
        email: params.user.email,
        location: (await headers()).get("x-forwarded-for") ?? undefined,
        userAgent: (await headers()).get("user-agent") ?? undefined,
      });

      await analytics.track(Events.SignInUser);
    },
  },
  pages: {
    signIn: "/login",
    newUser: "/onboarding",
  },
  // basePath: "/api/auth", // default is `/api/auth`
  // secret: process.env.AUTH_SECRET, // default is `AUTH_SECRET`
  debug: process.env.NODE_ENV === "development",
});

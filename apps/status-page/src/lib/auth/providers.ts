import { getQueryClient, trpc } from "@/lib/trpc/server";
import { EmailClient } from "@openstatus/emails";
import Okta from "next-auth/providers/okta";
import Resend from "next-auth/providers/resend";
import { getValidCustomDomain } from "../domain";

// Fork addition (TWC self-host): Okta SSO provider for SSO-gated status pages.
// NextAuth v5 auto-discovers AUTH_OKTA_ID / AUTH_OKTA_SECRET / AUTH_OKTA_ISSUER
// — same convention the dashboard uses. The status-page auth handler exposes
// /api/auth/signin/okta on the per-tenant subdomain so the SSO resolver
// (apps/status-page/src/lib/proxy/resolve-sso-action.ts) can redirect to it.
export const OktaProvider = Okta({
  allowDangerousEmailAccountLinking: true,
});

export const ResendProvider = Resend({
  apiKey: undefined,
  async sendVerificationRequest(params) {
    const url = params.url;
    const email = params.identifier;

    const emailClient = new EmailClient({
      apiKey: process.env.RESEND_API_KEY ?? "",
    });

    const { prefix } = getValidCustomDomain(params.request);

    if (!prefix) return;

    const queryClient = getQueryClient();
    const query = await queryClient.fetchQuery(
      trpc.statusPage.validateEmailDomain.queryOptions({ slug: prefix, email }),
    );

    if (!query) return;

    await emailClient.sendStatusPageMagicLink({
      page: query.page.title,
      link: url,
      to: params.identifier,
    });
  },
});

export const subdomainSafeList = [
  "api",
  "app",
  "www",
  "docs",
  "checker",
  "time",
  "help",
  "data-table",
  "light",
  "workflows",
  "template",
  "ssh",
  "themes",
  "shop",
  "skills",
  "cli",
];

export const pageAccessTypes = [
  "public",
  "password",
  "email-domain",
  "ip-restriction",
  // Fork addition (TWC self-host): gate the page on a valid NextAuth session
  // from the same OAuth provider the dashboard uses (Okta). With
  // `authEmailDomains` also set, the gate enforces "authenticated AND in
  // domain". Without `authEmailDomains`, any successfully-authed user passes.
  "sso",
] as const;

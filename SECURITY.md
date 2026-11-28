# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

- Use GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) on this repository, or
- email the maintainer listed in `package.json` / the repository profile.

Include: affected endpoint or file, reproduction steps, impact, and any suggested fix.
Expect an initial response within 7 days.

## Scope

In scope: the Worker (`src/`), CLI (`cli/`), subscription page (`src/page.ts`),
migrations (`migrations/`), and the deployment scripts (`scripts/`).

Out of scope: vulnerabilities in Cloudflare's platform itself, in the browser's
Web Push implementation, or in third-party push services (Apple / FCM / Mozilla).

## Design notes

The threat model, implemented controls and known gaps live in
[`docs/SECURITY.md`](docs/SECURITY.md). Read that before reporting a design-level
concern — several trade-offs there are deliberate.

## Secrets

Never commit: `VAPID_PRIVATE_KEY`, `ADMIN_TOKEN`, `API keys`, `wrangler.toml`
with real ids. `wrangler.toml` is gitignored; use `wrangler.toml.example`.

# Security Policy

## Reporting a vulnerability

Please report privately through GitHub's **"Report a vulnerability"** (Security advisories) on this repository rather than a public issue. Include steps to reproduce. We aim to acknowledge within 7 days. This is a volunteer project; there is no bounty.

## Design

- **Loopback only.** The server listens on `127.0.0.1`. Put your own authenticated HTTPS proxy in front if others need access.
- **Password sign-in** (scrypt), throttled, with hashed session tokens. Single user: no roles.
- **No telemetry, no auto-update.** Outbound requests go only to the sources you use, and to a local model if you run one.
- **Secrets** are kept in the macOS Keychain, or an owner-only file elsewhere. They are never written to reports or logs.
- **Licensed data.** GovWin IQ, G2X and newsletter content stay on your machine; use them only as your own licences allow.

## Your responsibilities

Rotate any key you expose and run `npm run scan:secrets` before publishing a fork.

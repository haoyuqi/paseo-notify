# Security Policy

## Supported Versions

Security fixes are applied to the latest release on `main`.

| Version | Supported |
| --- | --- |
| `0.1.x` (latest) | Yes |
| `< 0.1.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately via [GitHub Security Advisories](https://github.com/haoyuqi/paseo-notify/security/advisories/new). Include:

- A clear description of the issue and potential impact.
- Reproduction steps or a minimal proof of concept using synthetic data.
- Affected Paseo and `paseo-notify` versions.

Please keep real bearer tokens, `config.json` files, private notification bodies, and personal attachments out of reports.

## Security Model Notes

`paseo-notify` is designed for personal Paseo daemons:

- Local submission relies on an owner-only Unix socket (`0600`) inside an owner-only state directory (`0700`) and per-caller bearer tokens in `config.json` (`0600`).
- Caller tokens isolate local submitters on the submission API, not Paseo daemon recipients. Any client authorized on the daemon can view event details over Paseo plugin RPC.
- Non-sensitive notifications include `title` and up to the first 120 characters of `body` in push payloads. Set `"sensitive": true` to send a generic push summary instead.

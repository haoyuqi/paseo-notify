# Security Policy

## Supported Versions

Security fixes are applied to the latest release on `main`.

| Version | Supported |
| --- | --- |
| `0.2.x` (latest) | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately via [GitHub Security Advisories](https://github.com/haoyuqi/paseo-notify/security/advisories/new). Include:

- A clear description of the issue and potential impact.
- Reproduction steps or a minimal proof of concept using synthetic data.
- Affected Paseo and `paseo-notify` versions.

Please keep real bearer tokens, `config.json` / `callers/*.json` files, private notification bodies, and personal attachments out of reports.

## Security & Privacy Model

`paseo-notify` is designed for personal Paseo daemons:

- **Private HTTP submission & host-only state**: Event submission uses a plaintext HTTP/1.1 listener bound strictly to a private IPv4 or IPv6 literal (`127.0.0.1:6766` by default; public and wildcard binds such as `0.0.0.0` or `::` are rejected). All plugin state (`config.json`, `callers/<callerId>.json`, `events.sqlite`, and `attachments/`) lives inside an owner-only state directory (`0700`). Config files require owner-only permissions (`0600` or `0400`) and store only `sha256:` hashes of structured or migrated caller tokens. The owner-only migration backup `config.v0.1.bak` retains plaintext legacy credentials. Protect it until rotation and secure disposal.
- **Submitter vs. recipient isolation**: Caller tokens isolate submitters on the HTTP submission API, not Paseo daemon recipients. Any client authorized on the daemon can view event details and attachments over Paseo plugin RPC.
- **Push & model boundaries**: Non-sensitive notifications include `title` and up to the first 120 characters of `body` in push payloads (delivered via Paseo's push path, including Expo on mobile). Setting `"sensitive": true` (or enforcing `policy.requireSensitive: true`) replaces them with `"Paseo Notify"` / `"Open Paseo to view this notification."`. Event data is never sent to a model provider until the user explicitly confirms starting a conversation.
- **Attachment previews**: Images preview on all Paseo clients; PDFs preview on web/desktop (mobile displays a limitation notice).

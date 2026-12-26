# Project agent guide

Follow the user's environment, safety, and authorization instructions.

## Reading order

- [README.md](README.md) describes the project for users.
- [docs/guide.md](docs/guide.md) defines the user-facing configuration and HTTP contract. Keep both language editions in sync.
- [docs/code-map.md](docs/code-map.md) maps modules, entrypoints, and runtime paths as they are implemented.
- [docs/code-standards.md](docs/code-standards.md) records implementation, privacy, and testing conventions.

Verify documentation against the source before changing code. Update the relevant documentation in the same change, including the README when user-facing behavior changes. Record why a documentation update is unnecessary when applicable.

## Boundaries

- Authorize HTTP event submissions and restrict submitters to their own events.
- Keep full event content and attachments on the server by default. Authorize access through Paseo and use a generic push summary for sensitive events.
- Start an Agent only after user confirmation and reuse the conversation associated with the event on subsequent opens.
- Keep credentials, private event contents, and attachment data out of logs and test fixtures.

## Verification

Use isolated temporary directories and test fixtures for automated checks. Verify phone and Mac behavior on the target clients when it affects acceptance, and report which checks remain pending.

## Delivery

- Branch from `main` using `<type>/<issue-number>-<kebab-case-description>`, or omit the issue number when there is no issue.
- Use `<type>(<scope>): <imperative summary>` for commit messages and PR titles, in lowercase English and within 72 characters.
- Follow Semantic Versioning (SemVer) for all project releases.
- Keep changes focused and record verification results.
- Obtain explicit user authorization before committing, pushing, or opening or merging pull requests.

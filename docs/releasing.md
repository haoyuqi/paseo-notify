# Releasing Paseo Notify

## GitHub distribution

GitHub is the initial distribution channel. Paseo accepts the public repository directly. The plugin shares Paseo's SDK, React Native, and Zod supplied by the host, and installs its production runtime dependency through the `build` command declared in `paseo-plugin.json`. Development uses `npm ci` for type checking and tests.

The release gate includes the regular CI suite. The daemon integration test packs the plugin with `npm pack`, unpacks it into a temporary directory, installs production dependencies cleanly without the repository's `node_modules`, and verifies startup and runtime behavior against an isolated Paseo daemon. The package file list includes the manifest, both TypeScript entries, and all imported plugin modules.

### Create the release

1. Make sure `package.json` and `package-lock.json` contain the release version, and the release changes have been merged into `main`.
2. Push a new stable tag from the selected commit on `main`. For the first release, use `v0.1.0`.

   ```sh
   git fetch origin main
   git tag -a v0.1.0 origin/main -m 'v0.1.0'
   git push origin refs/tags/v0.1.0
   ```

3. [Release](../.github/workflows/release.yml) validates the tag and commit, runs CI, generates notes, and creates the GitHub Release. If the run fails, rerun it from GitHub Actions. A rerun preserves an existing release.

Run the workflow manually on `main` and download the `release-notes` artifact to preview the notes. Leave the tag input blank to preview the current version and commit on `main`, or supply an existing release tag. The preview does not create a tag or release.

### AI release notes

To generate release notes with AI, configure these GitHub Actions repository secrets.

| Secret | Value |
| --- | --- |
| `RELEASE_NOTES_BASE_URL` | HTTPS API base URL, including its version path if required. The workflow appends `/chat/completions`. |
| `RELEASE_NOTES_TOKEN` | Bearer token for the API. |
| `RELEASE_NOTES_MODEL` | Model ID accepted by the gateway. |

The request sends commit subjects from the release history and asks for English and Simplified Chinese notes. The workflow falls back to linked Git history when AI configuration is missing or the API fails. Inspect the notes job for the fallback message.

## Publish to npm

Choose an npm scope you control. The examples below use `@haoyuqi/paseo-notify` as a candidate. Confirm scope ownership before changing the package identity. Keep the Paseo manifest ID `paseo-notify` for existing installations.

1. Change `package.json` to the chosen npm name, remove `"private": true`, set `"publishConfig": {"access": "public"}`, and refresh `package-lock.json`. The repository URL and package file allowlist are already declared.
2. Run the regular CI suite. Use `npm pack --dry-run --ignore-scripts` to inspect the file list and `npm pack --ignore-scripts` to create the release tarball. Verify that the tarball contains the manifest, both runtime entries, and the imported module directories. Keep any credentials and runtime data outside the package. Because the plugin declares installed production dependencies, include a publishable `npm-shrinkwrap.json` when submitting an npm release for Paseo registry review.
3. For the first publish, sign in as an npm maintainer with 2FA and run `npm publish ./haoyuqi-paseo-notify-0.1.0.tgz --access public` against the verified tarball. Use the actual filename if the scope or version differs. npm versions cannot be reused.
4. In an isolated Paseo daemon, install the exact package with `paseo plugin install npm:@haoyuqi/paseo-notify@0.1.0`. Verify plugin startup, text notification delivery, and opening the event.
5. For later versions, bind the publishing workflow in npm's **Settings → Trusted publishing**. Use a GitHub-hosted runner, a supported Node/npm combination, and grant `id-token: write` to the npm publishing job. Validate the new binding with a successful publish within the npm activation window. Publish the exact tarball that passed validation.

Paseo's public plugin catalog accepts both GitHub and npm sources. Submit a specific tag or npm version, and provide an English screenshot of the notification screen using synthetic data. Review approves a pinned revision or package version before catalog installation becomes available.

[Paseo publishing guide](https://paseo.sh/docs/plugins/publishing) · [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) · [Paseo registry submission](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml)

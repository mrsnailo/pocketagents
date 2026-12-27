# PocketAgents releases

PocketAgents releases are **agent-decided**. Normal PR merges to `main` (features, bug fixes, refactors) do **not** trigger release CI. Release CI runs only when a release decision is made and the root `VERSION` file is updated.

A release can be initiated either by:
1. **Agent decision**: Merging a PR into `main` that modifies `VERSION`. The GitHub Actions workflow `.github/workflows/release.yml` triggers via `push.paths: ['VERSION']`, reads the new version, validates test gates, builds and signs APKs, verifies size (< 80 MB), generates `SHA256SUMS.txt`, creates the git tag `v<VERSION>`, and publishes the GitHub Release.
2. **Pushing a version tag**: Pushing `v*` tag directly (`git push origin v0.3.0`).
3. **Manual dispatch**: Using **Actions → Release → Run workflow**.

## Agent release decision (`scripts/agent-release-decide.sh`)

Agents working on the codebase can run the decision helper:

```bash
# Analyze commits since last release and recommend bump level:
./scripts/agent-release-decide.sh

# Apply the bump across VERSION, runtime/package.json, and android/app/build.gradle.kts:
./scripts/agent-release-decide.sh --apply
```

The script evaluates conventional commits since the previous release tag:
- Any `feat!:` or `BREAKING CHANGE:` ➔ **Major** bump (e.g. `0.2.0` ➔ `1.0.0`)
- Any `feat:` ➔ **Minor** bump (e.g. `0.2.0` ➔ `0.3.0`)
- Otherwise (`fix:`, `perf:`, `chore:`, etc.) ➔ **Patch** bump (e.g. `0.2.0` ➔ `0.2.1`)

The agent commits the updated version files (`chore(release): bump version to vX.Y.Z`). When that PR merges to `main`, release CI runs automatically.

## Release checklist

- [ ] Review and merge the intended changes; confirm CI is green.
- [ ] Check out the intended release branch and ensure `git status --porcelain` is empty.
- [ ] Install Node 24, JDK 21, Android SDK platform 35 and build tools 35.0.0;
      set `JAVA_HOME` and `ANDROID_HOME` for your machine. On this project's Mac,
      the helper defaults `JAVA_HOME` to `/opt/homebrew/opt/openjdk@21`.
- [ ] Install runtime dependencies (`cd runtime && npm install`). If this generates
      a lockfile, review and commit it before running the clean-tree helper.
- [ ] Run `./scripts/release.sh v0.3.0` (or omit the argument for a prompt).
      Use a new version above the current version; prereleases such as
      `v0.3.0-rc.1` are supported. Android and runtime versions must start in sync.
- [ ] The helper increments Android `versionCode`, updates `versionName` and
      `runtime/package.json`, and updates existing lockfile metadata. It runs
      `npm run build && npm test` and `./gradlew testDebugUnitTest assembleDebug`,
      enforces the debug APK size, commits the version changes and creates an
      annotated tag. A failed gate leaves edits available to inspect, without
      creating the release commit or tag. Fix the failure and restore or commit
      the edits before retrying from a clean tree.
- [ ] Review the version commit, then run `git push origin HEAD` and
      `git push origin v0.3.0`. The tag push starts the release workflow.
- [ ] Watch the **Release** Actions run. Confirm runtime coverage tests, Android
      tests, both APK builds, size checks and publication succeed.
- [ ] Download assets, verify checksums and smoke-test the installable APK on a
      device before announcing the release.

For a retry or manual release, use **Actions → Release → Run workflow**, supplying
an existing tag and optionally selecting **Mark as prerelease**. Run the workflow
from the default branch containing the release workflow. Versions containing a
prerelease suffix are always marked prerelease; the checkbox also allows a stable
version tag to be marked prerelease. Manual runs build the tag, not the selected
branch. Retrying a tag updates its release assets; do not move published tags.
Repository Actions must allow the workflow's `contents: write` permission.

## Optional release signing

Without signing secrets the release includes `app-release-unsigned.apk`, which
must be signed before installation. `app-debug.apk` is signed with the runner's
throwaway debug key and is intended for testing. That key may change between runs,
so debug APKs may require uninstalling an older debug build (which deletes its data).

To publish an installable release APK, create or reuse a release keystore and add
these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64 encoding of the keystore file |
| `KEYSTORE_PASSWORD` | Keystore password |
| `KEY_ALIAS` | Signing key alias inside the keystore |
| `KEY_PASSWORD` | Signing key password (set even if identical to the store password) |

For example, create a key locally (the command prompts for passwords):

```bash
keytool -genkeypair -v -keystore pocketagents-release.jks \
  -alias pocketagents -keyalg RSA -keysize 4096 -validity 10000
# macOS; copy this output into ANDROID_KEYSTORE_BASE64:
base64 -i pocketagents-release.jks | tr -d '\n'
```

Keep the keystore outside the repository, back it up securely, and preserve the
same key for future upgrades. Never commit the keystore or passwords. The workflow
decodes the keystore into runner temporary storage, signs using SDK `apksigner`
with passwords passed through environment variables, verifies the signature, and
removes the temporary keystore. If the keystore secret is set, all other signing
secrets are required; missing or invalid credentials fail the release. Signing
produces `app-release.apk` in place of the unsigned release asset. Size checks and
checksums run after signing.

## Artifacts and verification

Every release contains:

- `app-release-unsigned.apk`, or `app-release.apk` when signing is configured.
- `app-debug.apk` for testing.
- `index.js`, the standalone ESM runtime bundle targeting Node 24.
- `SHA256SUMS.txt`, hashing the exact three assets above using their download names.

The workflow packages the existing Gradle app as defined in this repository. The
current Gradle configuration does not embed the runtime bundle or Node native
libraries; publishing `index.js` alongside the APK does not add that integration.
Hardware and on-phone runtime acceptance remain separate release checks.

Download all assets into the same directory, then verify on Linux:

```bash
sha256sum -c SHA256SUMS.txt
```

On macOS:

```bash
shasum -a 256 -c SHA256SUMS.txt
```

All three files should report `OK`. Checksums detect corruption; verify the release
APK's signer against your trusted signing certificate when checking publisher
identity (`apksigner verify --print-certs app-release.apk`).

#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"
[[ -z "$(git status --porcelain)" ]] || fail 'Working directory must be clean (including untracked files).'
git symbolic-ref --quiet HEAD >/dev/null || fail 'Check out a branch before releasing.'
[[ $# -le 1 ]] || fail 'Usage: ./scripts/release.sh [vX.Y.Z[-prerelease]]'
tag=${1:-}
if [[ -z "$tag" ]]; then
  read -r -p 'Release tag (e.g. v0.3.0): ' tag
fi
[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]] || fail 'Expected vX.Y.Z or vX.Y.Z-prerelease.'
git check-ref-format "refs/tags/$tag"
if git show-ref --verify --quiet "refs/tags/$tag"; then
  fail "Tag $tag already exists locally."
fi
remote_tag=$(git ls-remote --tags origin "refs/tags/$tag")
[[ -z "$remote_tag" ]] || fail "Tag $tag already exists on origin."
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 24 ]] || fail 'Node 24 is required.'
# Use the repository's standard macOS JDK if JAVA_HOME was not supplied.
if [[ -z "${JAVA_HOME:-}" && -d /opt/homebrew/opt/openjdk@21 ]]; then
  export JAVA_HOME=/opt/homebrew/opt/openjdk@21
fi

RELEASE_TAG="$tag" node --input-type=module <<'JS'
import fs from 'node:fs';
const version = process.env.RELEASE_TAG.slice(1);
const file = 'runtime/package.json';
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
const parse = value => {
  const [core, ...suffix] = value.split('-');
  return { core: core.split('.').map(BigInt), pre: suffix.join('-').split('.').filter(Boolean) };
};
const next = parse(version), current = parse(pkg.version);
function compare(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length ? -1 : b.pre.length ? 1 : 0;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xn = /^[0-9]+$/.test(x), yn = /^[0-9]+$/.test(y);
    if (xn && yn) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (xn !== yn) return xn ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}
if (compare(next, current) <= 0) throw new Error('Release version must advance the current runtime version');
// Reject numeric prerelease identifiers with leading zeros (SemVer).
if (version.split('-').slice(1).join('-').split('.').some(id => /^0[0-9]+$/.test(id))) {
  throw new Error('Numeric prerelease identifiers cannot have leading zeros');
}
const gradleFile = 'android/app/build.gradle.kts';
let gradle = fs.readFileSync(gradleFile, 'utf8');
const codes = [...gradle.matchAll(/\bversionCode\s*=\s*(\d+)/g)];
const names = [...gradle.matchAll(/\bversionName\s*=\s*"([^"]+)"/g)];
if (codes.length !== 1 || names.length !== 1 || names[0][1] !== pkg.version) {
  throw new Error('Expected one versionCode and matching Android/runtime versions');
}
const code = Number(codes[0][1]) + 1;
if (code > 2100000000) throw new Error('Android versionCode limit exceeded');
gradle = gradle.replace(codes[0][0], `versionCode = ${code}`)
  .replace(names[0][0], `versionName = "${version}"`);
pkg.version = version;
fs.writeFileSync(gradleFile, gradle);
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
fs.writeFileSync('VERSION', version + '\n');
// Keep tracked npm lockfile workspace metadata in sync, when present.
for (const lockFile of ['package-lock.json', 'runtime/package-lock.json']) {
  if (!fs.existsSync(lockFile)) continue;
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  if (lockFile.startsWith('runtime/')) {
    lock.version = version;
    if (lock.packages?.['']) lock.packages[''].version = version;
  } else if (lock.packages?.runtime) lock.packages.runtime.version = version;
  fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n');
}
JS

# On failure retain the version edits for inspection; never commit or tag failed gates.
trap 'printf "Release stopped. Inspect version edits and fix the failing gate before retrying.\n" >&2' ERR
(cd runtime && npm run build && npm test)
(cd android && ./gradlew testDebugUnitTest assembleDebug)
apk=android/app/build/outputs/apk/debug/app-debug.apk
[[ -f "$apk" ]] || fail "Missing APK: $apk"
bytes=$(wc -c < "$apk")
(( bytes < 80000000 )) || fail "$apk is $bytes bytes; must be below 80000000."
printf 'Debug APK: %s bytes\n' "$bytes"
git add android/app/build.gradle.kts runtime/package.json VERSION
for lock in package-lock.json runtime/package-lock.json; do
  if git ls-files --error-unmatch "$lock" >/dev/null 2>&1; then git add "$lock"; fi
done
git commit -m "chore(release): bump version to $tag"
git tag -a "$tag" -m "Release $tag"
trap - ERR
printf '\nCreated %s locally. Publish the commit and trigger the release with:\n' "$tag"
printf '  git push origin HEAD\n  git push origin %s\n' "$tag"

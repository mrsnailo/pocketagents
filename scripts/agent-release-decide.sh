#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"

mode="check"
if [[ "${1:-}" == "--apply" ]]; then
  mode="apply"
fi

# 1. Determine last release tag
last_tag=$(git describe --tags --abbrev=0 2>/dev/null || echo "")
if [[ -z "$last_tag" ]]; then
  range="HEAD"
  printf "No previous release tag found. Analyzing all commits up to HEAD.\n"
else
  range="${last_tag}..HEAD"
  printf "Analyzing commits since latest release %s (%s)...\n" "$last_tag" "$range"
fi

# 2. Get commit subjects in range
commits=$(git log --oneline "$range" 2>/dev/null || git log --oneline -n 20)
if [[ -z "$commits" ]]; then
  printf "No commits found in range %s. Nothing to release.\n" "$range"
  exit 0
fi

# 3. Analyze conventional commits to determine bump type
has_breaking=false
has_feat=false
fix_count=0
feat_count=0
breaking_count=0

while IFS= read -r line; do
  msg="${line#* }"
  if [[ "$msg" =~ (BREAKING[[:space:]]CHANGE|!:) ]]; then
    has_breaking=true
    breaking_count=$((breaking_count + 1))
  elif [[ "$msg" =~ ^feat(\([a-zA-Z0-9_-]+\))?: ]]; then
    has_feat=true
    feat_count=$((feat_count + 1))
  elif [[ "$msg" =~ ^(fix|perf|refactor|test|chore|docs)(\([a-zA-Z0-9_-]+\))?: ]]; then
    fix_count=$((fix_count + 1))
  fi
done <<< "$commits"

bump="patch"
if [[ "$has_breaking" == true ]]; then
  bump="major"
elif [[ "$has_feat" == true ]]; then
  bump="minor"
fi

# 4. Read current version from VERSION file or runtime/package.json
current_version="0.1.0"
if [[ -f VERSION ]]; then
  current_version=$(tr -d '[:space:]' < VERSION)
elif [[ -f runtime/package.json ]]; then
  current_version=$(node -p 'require("./runtime/package.json").version')
fi

# 5. Compute next version
next_version=$(node -e "
  const current = '$current_version';
  const bump = '$bump';
  const parts = current.split('.').map(Number);
  if (bump === 'major') {
    parts[0] += 1; parts[1] = 0; parts[2] = 0;
  } else if (bump === 'minor') {
    parts[1] += 1; parts[2] = 0;
  } else {
    parts[2] += 1;
  }
  process.stdout.write(parts.join('.'));
")

printf "\n======================================================\n"
printf "AGENT RELEASE DECISION SUMMARY\n"
printf "======================================================\n"
printf "Previous Version : %s\n" "$current_version"
printf "Decided Bump     : %s (breaking: %d, features: %d, fixes: %d)\n" "$bump" "$breaking_count" "$feat_count" "$fix_count"
printf "Next Version     : %s (tag: v%s)\n" "$next_version" "$next_version"
printf "Commits Analyzed :\n"
printf "%s\n" "$commits"
printf "======================================================\n"

if [[ "$mode" == "apply" ]]; then
  printf "\nApplying version %s across repository...\n" "$next_version"
  
  # Update VERSION
  printf "%s\n" "$next_version" > VERSION
  
  # Update runtime/package.json
  node -e "
    const fs = require('fs');
    const pkg = JSON.parse(fs.readFileSync('runtime/package.json', 'utf8'));
    pkg.version = '$next_version';
    fs.writeFileSync('runtime/package.json', JSON.stringify(pkg, null, 2) + '\n');
  "
  
  # Update android/app/build.gradle.kts
  node -e "
    const fs = require('fs');
    let gradle = fs.readFileSync('android/app/build.gradle.kts', 'utf8');
    const codes = [...gradle.matchAll(/\bversionCode\s*=\s*(\d+)/g)];
    const names = [...gradle.matchAll(/\bversionName\s*=\s*\"([^\"]+)\"/g)];
    if (codes.length && names.length) {
      const code = Number(codes[0][1]) + 1;
      gradle = gradle.replace(codes[0][0], 'versionCode = ' + code)
                     .replace(names[0][0], 'versionName = \"$next_version\"');
      fs.writeFileSync('android/app/build.gradle.kts', gradle);
    }
  "
  
  printf "Updated: VERSION, runtime/package.json, android/app/build.gradle.kts\n"
  printf "Ready to commit:\n"
  printf "  git add VERSION runtime/package.json android/app/build.gradle.kts\n"
  printf "  git commit -m \"chore(release): bump version to v%s\"\n" "$next_version"
  printf "\nWhen merged into main, GitHub Actions release.yml will automatically run and publish release v%s!\n" "$next_version"
else
  printf "\nRun with --apply to apply this version bump:\n"
  printf "  ./scripts/agent-release-decide.sh --apply\n"
fi

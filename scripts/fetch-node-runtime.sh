#!/usr/bin/env bash
# Fetch the pinned nodejs-mobile arm64 runtime and build the launcher that
# executes it from the APK's nativeLibraryDir.
#
# Android 10+ forbids executing binaries from app-writable storage, so the node
# runtime has to be packaged as jniLibs/<abi>/lib*.so (the only location the
# package manager extracts with exec permission). This script produces:
#
#   app/src/main/jniLibs/arm64-v8a/libnode.so      stripped nodejs-mobile Node 24
#   app/src/main/jniLibs/arm64-v8a/libnode_bin.so  launcher (calls node::Start)
#
# Both are build artifacts and are git-ignored: the runtime is reproducible from
# the pinned release below (SHA-256 verified).
#
# Usage: ./scripts/fetch-node-runtime.sh [abi]     (default: arm64-v8a)
# Requires: ANDROID_NDK_HOME (or an NDK under $ANDROID_HOME/ndk), curl, unzip, shasum.
set -euo pipefail

ABI="${1:-arm64-v8a}"
NODE_VERSION="24.20.0-0"
ARCHIVE="nodejs-mobile-android-${NODE_VERSION}.zip"
URL="https://github.com/digidem/nodejs-mobile/releases/download/v${NODE_VERSION}/${ARCHIVE}"
SHA256="f5ffbaf4f2679fa9180b0758c637c2f8fc8828300f95129badf213a028fb37bb"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$REPO_ROOT/android/app"
CACHE_DIR="$REPO_ROOT/android/.cache/nodejs-mobile"
DEST_DIR="$APP_DIR/src/main/jniLibs/$ABI"
NDK_API="${NDK_API:-31}"  # minSdk; nodejs-mobile needs API 31+

log() { printf '[fetch-node-runtime] %s\n' "$*"; }

find_ndk() {
  if [[ -n "${ANDROID_NDK_HOME:-}" && -d "$ANDROID_NDK_HOME" ]]; then
    printf '%s\n' "$ANDROID_NDK_HOME"
    return
  fi
  local sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
  local latest
  latest="$(ls -d "$sdk"/ndk/* 2>/dev/null | sort -V | tail -1 || true)"
  if [[ -n "$latest" ]]; then
    printf '%s\n' "$latest"
    return
  fi
  echo "error: no Android NDK found (set ANDROID_NDK_HOME or install one under $sdk/ndk)" >&2
  exit 1
}

NDK_DIR="$(find_ndk)"
TOOLCHAIN="$NDK_DIR/toolchains/llvm/prebuilt/darwin-x86_64"
[[ -d "$TOOLCHAIN" ]] || TOOLCHAIN="$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64"

mkdir -p "$CACHE_DIR" "$DEST_DIR"

if [[ ! -f "$CACHE_DIR/$ARCHIVE" ]]; then
  log "downloading nodejs-mobile $NODE_VERSION"
  curl -fSL --retry 3 -o "$CACHE_DIR/$ARCHIVE.part" "$URL"
  mv "$CACHE_DIR/$ARCHIVE.part" "$CACHE_DIR/$ARCHIVE"
fi

log "verifying sha256"
ACTUAL="$(shasum -a 256 "$CACHE_DIR/$ARCHIVE" | awk '{print $1}')"
if [[ "$ACTUAL" != "$SHA256" ]]; then
  echo "error: checksum mismatch for $ARCHIVE" >&2
  echo "  expected $SHA256" >&2
  echo "  actual   $ACTUAL" >&2
  exit 1
fi

log "extracting bin/$ABI/libnode.so"
rm -rf "$CACHE_DIR/extracted"
mkdir -p "$CACHE_DIR/extracted"
unzip -q -o "$CACHE_DIR/$ARCHIVE" "bin/$ABI/libnode.so" -d "$CACHE_DIR/extracted"
cp "$CACHE_DIR/extracted/bin/$ABI/libnode.so" "$DEST_DIR/libnode.so"

log "stripping libnode.so"
"$TOOLCHAIN/bin/llvm-strip" --strip-unneeded "$DEST_DIR/libnode.so"

log "copying libc++_shared.so"
LIBCXX="$TOOLCHAIN/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so"
[[ -f "$LIBCXX" ]] && cp "$LIBCXX" "$DEST_DIR/libc++_shared.so"

log "compiling node launcher for android$NDK_API/$ABI"
"$TOOLCHAIN/bin/aarch64-linux-android${NDK_API}-clang++" \
  -O2 -fPIE -pie -s -static-libstdc++ \
  -o "$DEST_DIR/libnode_bin.so" \
  "$APP_DIR/src/main/cpp/node_launcher.cpp"
chmod 755 "$DEST_DIR/libnode_bin.so"

log "done"
ls -lh "$DEST_DIR"

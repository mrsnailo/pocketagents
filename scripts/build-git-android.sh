#!/usr/bin/env bash
# Cross-compile the bundled git binaries for Android (docs/git-integration-design.md §3.1).
#
# Android 10+ only executes binaries the package manager extracted into the APK's
# nativeLibraryDir, so git ships the same way as the Node runtime: as jniLibs named
# lib*.so. This script produces two stripped PIE executables:
#
#   android/app/src/main/jniLibs/<abi>/libgit.so              git (all builtins)
#   android/app/src/main/jniLibs/<abi>/libgit_remote_http.so  git-remote-https (smart HTTP)
#
# Both are build artifacts (git-ignored, like libnode*.so). The runtime symlinks them
# into files/git/exec/{git,git-remote-https} and runs git with GIT_EXEC_PATH pointing
# there (runtime/src/git/env.ts).
#
# Sources (pinned; SHA-256 must match the digest the upstream project publishes):
#   zlib     1.3.2   github.com/madler/zlib release asset
#   OpenSSL  3.5.9   github.com/openssl/openssl release asset (.sha256 published) — LTS
#   curl     8.23.0  github.com/curl/curl release asset
#   expat    2.10.0  github.com/libexpat/libexpat release asset
#   git      2.56.0  kernel.org (sha256sums.asc)
#
# Dependencies are static archives; the executables link only bionic (libc, libm, libdl).
# curl is built for HTTP(S) only (no FTP/LDAP/SMB/... , no HTTP/2, IDN, PSL, brotli/zstd)
# with OpenSSL. Android names its system CA files by OpenSSL's *old* subject hash, which
# OpenSSL 3 cannot use as a CAPATH, so the runtime concatenates the system CAs into a PEM
# bundle and passes GIT_SSL_CAINFO (runtime/src/git/env.ts).
# expat is built per the design (http-push/DAV); only git-http-push links it and that
# program is not shipped, so it does not affect the outputs.
#
# Git build: RUNTIME_PREFIX, NO_PERL, NO_PYTHON, NO_TCLTK, NO_GETTEXT, NO_RUST,
# NO_INSTALL_HARDLINKS, NO_SVN_TESTS; NO_OPENSSL for git itself (SHA-1DC + built-in
# SHA-256; only git-remote-https links OpenSSL through curl). The compiled-in prefix is a
# path that never exists on a device: RUNTIME_PREFIX cannot derive a prefix from
# .../lib/arm64/libgit.so either, so git never reads system config, templates or
# helpers from an unexpected place — the runtime always supplies GIT_EXEC_PATH, HOME,
# GIT_CONFIG_NOSYSTEM=1 and init.templateDir="".
#
# Reproducibility: pinned sources + checksums, pinned NDK API level, LC_ALL=C,
# SOURCE_DATE_EPOCH, -ffile-prefix-map, stripped output. Downloads and per-component
# builds are cached under android/.cache/git-android/ (git-ignored); a component is
# rebuilt when its recipe stamp changes. Use --clean to rebuild everything.
#
# Usage:   ./scripts/build-git-android.sh [--clean] [abi]      (default abi: arm64-v8a)
# Requires: Android NDK (ANDROID_NDK_HOME, or the newest under $ANDROID_HOME/ndk —
#           r27 tested), curl, shasum, tar with xz, GNU make, perl (OpenSSL Configure).
set -euo pipefail

CLEAN=0
if [[ "${1:-}" == "--clean" ]]; then CLEAN=1; shift; fi
ABI="${1:-arm64-v8a}"
case "$ABI" in
  arm64-v8a) TRIPLE="aarch64-linux-android"; OPENSSL_TARGET="android-arm64" ;;
  *) echo "error: unsupported ABI '$ABI' (only arm64-v8a is packaged)" >&2; exit 1 ;;
esac
API=29

ZLIB_VERSION="1.3.2"
ZLIB_URL="https://github.com/madler/zlib/releases/download/v${ZLIB_VERSION}/zlib-${ZLIB_VERSION}.tar.xz"
ZLIB_SHA256="d7a0654783a4da529d1bb793b7ad9c3318020af77667bcae35f95d0e42a792f3"

OPENSSL_VERSION="3.5.9"
OPENSSL_URL="https://github.com/openssl/openssl/releases/download/openssl-${OPENSSL_VERSION}/openssl-${OPENSSL_VERSION}.tar.gz"
OPENSSL_SHA256="603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a"

CURL_VERSION="8.23.0"
CURL_URL="https://github.com/curl/curl/releases/download/curl-${CURL_VERSION//./_}/curl-${CURL_VERSION}.tar.xz"
CURL_SHA256="8dadd7d2536a314f982ad05a651b713f426bf7d02cc2c76cffb9796f2218e6c5"

EXPAT_VERSION="2.10.0"
EXPAT_URL="https://github.com/libexpat/libexpat/releases/download/R_${EXPAT_VERSION//./_}/expat-${EXPAT_VERSION}.tar.xz"
EXPAT_SHA256="c624ba2998fc65df1163a49641ff3f9ab73138b11641d92c86bee0fb01b1bc7f"

GIT_VERSION="2.56.0"
GIT_URL="https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz"
GIT_SHA256="26c56c296b38c0695b26fa95f475f1d01704d2d38e73465ca30b0b2f5dc789d3"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE_DIR="$REPO_ROOT/android/.cache/git-android"
DL_DIR="$CACHE_DIR/downloads"
WORK_DIR="$CACHE_DIR/$ABI"
SRC_DIR="$WORK_DIR/src"
PREFIX="$WORK_DIR/prefix"
DEST_DIR="$REPO_ROOT/android/app/src/main/jniLibs/$ABI"
# Never exists on a device; see header.
GIT_PREFIX="/nonexistent/pocketagents-git"

export LC_ALL=C
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1767225600}" # 2026-01-01T00:00:00Z
JOBS="$( (sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4) | head -1)"

log() { printf '[build-git-android] %s\n' "$*" >&2; }
die() { printf '[build-git-android] error: %s\n' "$*" >&2; exit 1; }

find_ndk() {
  if [[ -n "${ANDROID_NDK_HOME:-}" && -d "$ANDROID_NDK_HOME" ]]; then
    printf '%s\n' "$ANDROID_NDK_HOME"; return
  fi
  local sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}" latest
  latest="$(ls -d "$sdk"/ndk/* 2>/dev/null | sort -V | tail -1 || true)"
  [[ -n "$latest" ]] || die "no Android NDK found (set ANDROID_NDK_HOME or install one under $sdk/ndk)"
  printf '%s\n' "$latest"
}

NDK_DIR="$(find_ndk)"
TOOLCHAIN=""
for host in darwin-x86_64 linux-x86_64; do
  [[ -d "$NDK_DIR/toolchains/llvm/prebuilt/$host" ]] && { TOOLCHAIN="$NDK_DIR/toolchains/llvm/prebuilt/$host"; break; }
done
[[ -n "$TOOLCHAIN" ]] || die "no LLVM toolchain under $NDK_DIR"
NDK_REVISION="$(sed -n 's/^Pkg.Revision *= *//p' "$NDK_DIR/source.properties" 2>/dev/null || echo unknown)"

export PATH="$TOOLCHAIN/bin:$PATH"
export ANDROID_NDK_ROOT="$NDK_DIR" ANDROID_NDK_HOME="$NDK_DIR"
CC="$TOOLCHAIN/bin/${TRIPLE}${API}-clang"
AR="$TOOLCHAIN/bin/llvm-ar"
RANLIB="$TOOLCHAIN/bin/llvm-ranlib"
STRIP="$TOOLCHAIN/bin/llvm-strip"
[[ -x "$CC" ]] || die "missing compiler $CC"

# Shared compile/link flags. 16 KB page alignment keeps the executables loadable on
# 16 KB-page devices (Android 15+).
BASE_CFLAGS="-O2 -fPIC -ffunction-sections -fdata-sections -ffile-prefix-map=$WORK_DIR=. -ffile-prefix-map=$TOOLCHAIN=ndk"
BASE_LDFLAGS="-Wl,--gc-sections -Wl,-z,max-page-size=16384 -Wl,--build-id=none"

# --------------------------------------------------------------------------------------
# Download + verify + extract
# --------------------------------------------------------------------------------------
fetch() { # name url sha256
  local name="$1" url="$2" sha="$3" file actual
  file="$DL_DIR/$(basename "$url")"
  mkdir -p "$DL_DIR"
  if [[ ! -f "$file" ]]; then
    log "downloading $name"
    curl -fSL --retry 3 --proto '=https' --tlsv1.2 -o "$file.part" "$url"
    mv "$file.part" "$file"
  fi
  actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  if [[ "$actual" != "$sha" ]]; then
    rm -f "$file"
    die "checksum mismatch for $(basename "$file"): expected $sha, got $actual (deleted; re-run to retry)"
  fi
  printf '%s\n' "$file"
}

# Rebuild a component only when its recipe changes. The stamp covers the source checksum,
# the NDK revision, API level and flags; callers append component-specific options.
stamp_ok() { [[ -f "$PREFIX/.stamp-$1" && "$(cat "$PREFIX/.stamp-$1")" == "$2" ]]; }
stamp_set() { printf '%s' "$2" > "$PREFIX/.stamp-$1"; }

unpack() { # archive dir-name -> prints source dir (fresh copy)
  local archive="$1" dir="$SRC_DIR/$2"
  rm -rf "$dir"
  mkdir -p "$SRC_DIR"
  tar -xf "$archive" -C "$SRC_DIR"
  [[ -d "$dir" ]] || die "expected $dir after extracting $(basename "$archive")"
  printf '%s\n' "$dir"
}

if [[ "$CLEAN" == 1 ]]; then
  log "cleaning $WORK_DIR"
  rm -rf "$WORK_DIR"
fi
mkdir -p "$PREFIX/lib" "$PREFIX/include"

COMMON_STAMP="ndk=$NDK_REVISION api=$API cflags=$BASE_CFLAGS ldflags=$BASE_LDFLAGS"

# --------------------------------------------------------------------------------------
# zlib
# --------------------------------------------------------------------------------------
ZLIB_TGZ="$(fetch zlib "$ZLIB_URL" "$ZLIB_SHA256")"
ZLIB_STAMP="$ZLIB_SHA256 $COMMON_STAMP"
if ! stamp_ok zlib "$ZLIB_STAMP"; then
  log "building zlib $ZLIB_VERSION"
  src="$(unpack "$ZLIB_TGZ" "zlib-$ZLIB_VERSION")"
  (
    cd "$src"
    CC="$CC" AR="$AR" RANLIB="$RANLIB" CFLAGS="$BASE_CFLAGS" CHOST="$TRIPLE" \
      ./configure --static --prefix="$PREFIX" >/dev/null
    make -j"$JOBS" libz.a >/dev/null
    make install >/dev/null
  )
  stamp_set zlib "$ZLIB_STAMP"
fi

# --------------------------------------------------------------------------------------
# OpenSSL (TLS client only; static, no engines/modules/apps)
# --------------------------------------------------------------------------------------
OPENSSL_OPTS=(no-shared no-module no-engine no-dso no-legacy no-tests no-docs no-apps
  no-comp no-ui-console no-ssl3 no-dtls no-srp no-weak-ssl-ciphers no-quic no-autoload-config)
OPENSSL_TGZ="$(fetch openssl "$OPENSSL_URL" "$OPENSSL_SHA256")"
OPENSSL_STAMP="$OPENSSL_SHA256 $COMMON_STAMP ${OPENSSL_OPTS[*]}"
if ! stamp_ok openssl "$OPENSSL_STAMP"; then
  log "building OpenSSL $OPENSSL_VERSION"
  src="$(unpack "$OPENSSL_TGZ" "openssl-$OPENSSL_VERSION")"
  (
    cd "$src"
    # OpenSSL's android targets locate clang through ANDROID_NDK_ROOT + PATH.
    CC=clang ./Configure "$OPENSSL_TARGET" "-D__ANDROID_API__=$API" \
      --prefix="$PREFIX" --libdir=lib --openssldir=/system/etc/security \
      "${OPENSSL_OPTS[@]}" $BASE_CFLAGS >/dev/null
    make -j"$JOBS" build_libs >/dev/null
    make install_dev >/dev/null
  )
  stamp_set openssl "$OPENSSL_STAMP"
fi

# --------------------------------------------------------------------------------------
# curl (HTTP/HTTPS only)
# --------------------------------------------------------------------------------------
CURL_OPTS=(--disable-shared --enable-static --with-openssl="$PREFIX" --with-zlib="$PREFIX"
  --with-ca-path=/system/etc/security/cacerts --without-ca-bundle --without-ca-fallback
  --enable-http --enable-proxy --enable-ipv6 --disable-ftp --disable-file --disable-ldap
  --disable-ldaps --disable-rtsp --disable-dict --disable-telnet --disable-tftp --disable-pop3
  --disable-imap --disable-smb --disable-smtp --disable-gopher --disable-mqtt --disable-ipfs
  --disable-websockets --disable-manual --disable-docs --disable-ntlm --disable-kerberos-auth
  --disable-negotiate-auth --disable-aws --disable-unix-sockets --disable-alt-svc --disable-hsts
  --disable-curldebug --without-libpsl --without-brotli --without-zstd --without-nghttp2
  --without-nghttp3 --without-ngtcp2 --without-libidn2 --without-librtmp --without-libssh2
  --without-libssh --without-libgsasl)
CURL_TGZ="$(fetch curl "$CURL_URL" "$CURL_SHA256")"
CURL_STAMP="$CURL_SHA256 $OPENSSL_SHA256 $ZLIB_SHA256 $COMMON_STAMP ${CURL_OPTS[*]}"
if ! stamp_ok curl "$CURL_STAMP"; then
  log "building curl $CURL_VERSION"
  src="$(unpack "$CURL_TGZ" "curl-$CURL_VERSION")"
  (
    cd "$src"
    CC="$CC" AR="$AR" RANLIB="$RANLIB" CFLAGS="$BASE_CFLAGS" LDFLAGS="$BASE_LDFLAGS" \
      CPPFLAGS="-I$PREFIX/include" LIBS="-ldl" \
      ./configure --host="$TRIPLE" --prefix="$PREFIX" "${CURL_OPTS[@]}" >/dev/null
    make -j"$JOBS" -C lib >/dev/null
    make -C lib install >/dev/null
    make -C include install >/dev/null
  )
  stamp_set curl "$CURL_STAMP"
fi

# --------------------------------------------------------------------------------------
# expat
# --------------------------------------------------------------------------------------
EXPAT_OPTS=(--disable-shared --enable-static --without-docbook --without-examples --without-tests
  --without-xmlwf)
EXPAT_TGZ="$(fetch expat "$EXPAT_URL" "$EXPAT_SHA256")"
EXPAT_STAMP="$EXPAT_SHA256 $COMMON_STAMP ${EXPAT_OPTS[*]}"
if ! stamp_ok expat "$EXPAT_STAMP"; then
  log "building expat $EXPAT_VERSION"
  src="$(unpack "$EXPAT_TGZ" "expat-$EXPAT_VERSION")"
  (
    cd "$src"
    CC="$CC" AR="$AR" RANLIB="$RANLIB" CFLAGS="$BASE_CFLAGS" LDFLAGS="$BASE_LDFLAGS" \
      ./configure --host="$TRIPLE" --prefix="$PREFIX" "${EXPAT_OPTS[@]}" >/dev/null
    make -j"$JOBS" -C lib >/dev/null
    make -C lib install >/dev/null
  )
  stamp_set expat "$EXPAT_STAMP"
fi

# --------------------------------------------------------------------------------------
# git
# --------------------------------------------------------------------------------------
GIT_TGZ="$(fetch git "$GIT_URL" "$GIT_SHA256")"
# Cross-compile through config.mak (not ./configure). The uname_* overrides go on the make
# command line so config.mak.uname picks its Linux recipe; config.mak adapts it to bionic.
# SHELL_PATH_CQ_SQ sets only the compiled-in shell (Android has no /bin/sh; git needs one
# for `!`-style credential helpers) while host build scripts keep running under /bin/sh.
GIT_UNAME=(uname_S=Linux uname_M=aarch64 uname_O=Android uname_R=0 uname_V=0 uname_P=aarch64
  'SHELL_PATH_CQ_SQ="/system/bin/sh"')
# bionic has no thread cancellation (so nothing can cancel git's threads): the only use,
# run-command.c's fork guard, becomes a no-op through a forced-include shim.
GIT_COMPAT_H="$WORK_DIR/android-compat.h"
cat > "$GIT_COMPAT_H" <<'EOF'
/* Generated by scripts/build-git-android.sh: bionic lacks pthread cancellation. */
#ifndef POCKETAGENTS_ANDROID_COMPAT_H
#define POCKETAGENTS_ANDROID_COMPAT_H
#include <pthread.h>
#ifndef PTHREAD_CANCEL_ENABLE
#define PTHREAD_CANCEL_ENABLE 0
#define PTHREAD_CANCEL_DISABLE 1
static inline int pocketagents_setcancelstate(int state, int *old)
{
	(void)state;
	if (old)
		*old = PTHREAD_CANCEL_ENABLE;
	return 0;
}
#define pthread_setcancelstate pocketagents_setcancelstate
#endif
#endif
EOF
GIT_CONFIG_MAK="$(cat <<EOF
CC = $CC
AR = $AR
CFLAGS = $BASE_CFLAGS -I$PREFIX/include -include $GIT_COMPAT_H
LDFLAGS = $BASE_LDFLAGS -L$PREFIX/lib
prefix = $GIT_PREFIX
RUNTIME_PREFIX = YesPlease
NO_PERL = YesPlease
NO_PYTHON = YesPlease
NO_TCLTK = YesPlease
NO_GETTEXT = YesPlease
NO_RUST = YesPlease
NO_INSTALL_HARDLINKS = YesPlease
NO_SVN_TESTS = YesPlease
NO_OPENSSL = YesPlease
NO_REGEX = YesPlease
# bionic passwd entries have a NULL pw_gecos; git would crash deriving a default ident.
NO_GECOS_IN_PWENT = YesPlease
# bionic has pthreads in libc and no libpthread/librt to link.
PTHREAD_LIBS =
NEEDS_LIBRT =
# bionic declares sync_file_range only for _GNU_SOURCE consumers; core.fsync falls back to fsync.
HAVE_SYNC_FILE_RANGE =
# The fsmonitor daemon needs a long-lived background process; never used here.
FSMONITOR_DAEMON_BACKEND =
FSMONITOR_OS_SETTINGS =
ZLIB_PATH = $PREFIX
CURLDIR = $PREFIX
CURL_CFLAGS = -I$PREFIX/include
CURL_LDFLAGS = -L$PREFIX/lib -lcurl -lssl -lcrypto -lz -ldl
EXPATDIR = $PREFIX
EOF
)"
GIT_STAMP="$GIT_SHA256 $(shasum -a 256 "$GIT_COMPAT_H" | cut -c1-16) $CURL_STAMP $EXPAT_STAMP ${GIT_UNAME[*]} $GIT_CONFIG_MAK"
GIT_SRC="$SRC_DIR/git-$GIT_VERSION"
if ! stamp_ok git "$GIT_STAMP" || [[ ! -f "$GIT_SRC/git" || ! -f "$GIT_SRC/git-remote-http" ]]; then
  log "building git $GIT_VERSION"
  src="$(unpack "$GIT_TGZ" "git-$GIT_VERSION")"
  printf '%s\n' "$GIT_CONFIG_MAK" > "$src/config.mak"
  (
    cd "$src"
    # A non-existent GIT_DIR keeps GIT-VERSION-GEN from describing the enclosing PocketAgents
    # checkout, so the embedded build metadata comes from the tarball alone.
    GIT_DIR="$SRC_DIR/.no-repository" make -j"$JOBS" "${GIT_UNAME[@]}" git git-remote-http >/dev/null
  )
  stamp_set git "$GIT_STAMP"
fi

# --------------------------------------------------------------------------------------
# Install into jniLibs
# --------------------------------------------------------------------------------------
mkdir -p "$DEST_DIR"
"$STRIP" --strip-all -o "$DEST_DIR/libgit.so" "$GIT_SRC/git"
"$STRIP" --strip-all -o "$DEST_DIR/libgit_remote_http.so" "$GIT_SRC/git-remote-http"
chmod 755 "$DEST_DIR/libgit.so" "$DEST_DIR/libgit_remote_http.so"

# Fail if anything beyond bionic's public libraries is needed at run time.
for bin in libgit.so libgit_remote_http.so; do
  needed="$("$TOOLCHAIN/bin/llvm-readelf" -d "$DEST_DIR/$bin" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort | tr '\n' ' ')"
  for lib in $needed; do
    case "$lib" in libc.so|libm.so|libdl.so) ;; *) die "$bin needs unexpected shared library $lib" ;; esac
  done
  log "$bin needs: $needed"
done

log "done (git $GIT_VERSION, curl $CURL_VERSION, OpenSSL $OPENSSL_VERSION, zlib $ZLIB_VERSION, expat $EXPAT_VERSION; NDK $NDK_REVISION, API $API)"
ls -l "$DEST_DIR/libgit.so" "$DEST_DIR/libgit_remote_http.so"
shasum -a 256 "$DEST_DIR/libgit.so" "$DEST_DIR/libgit_remote_http.so"

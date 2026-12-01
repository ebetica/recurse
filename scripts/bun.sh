#!/usr/bin/env bash
# Print the path of the Bun release this checkout pins, downloading it first
# when it is missing. .bun-version names the release and scripts/bun.sha256 the
# SHA-256 of each platform's zip: only a download matching a checksum committed
# in this checkout is unpacked or run, and a system Bun is never used.
# install.sh, ./recurse, scripts/setup.sh and the supervisor's update path run it.
#
# A release lives in <checkout>/.recurse/bun/<version>/{bun,bunx}. Downloads
# unpack in a private temporary directory and the verified binary is renamed
# into place last, so an interrupted or concurrent run never leaves a partial
# binary there. .recurse/bun/bin links to the pinned release for PATH. Moving
# the pin keeps the release it replaced (a running server may still execute it
# until it restarts) and removes older ones. Only downloads are verified; an
# installed release is trusted like the checkout's other files. The download
# must use HTTPS. RECURSE_BUN_DOWNLOAD_URL replaces the GitHub release base URL
# for mirrors, or plain HTTP on loopback for tests; the checksum still decides.
set -euo pipefail
umask 077

log() { printf '\033[36m[recurse]\033[0m %s\n' "$*" >&2; }
fail() {
  printf '[recurse] error: %s\n' "$*" >&2
  exit 1
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
VERSION="$(tr -d '[:space:]' < "$ROOT/.bun-version")"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail "$ROOT/.bun-version must name one Bun version, such as 1.4.2"
fi
STORE="$ROOT/.recurse/bun"
EXE="$STORE/$VERSION/bun"
DOWNLOAD=""
trap 'if [ -n "$DOWNLOAD" ]; then rm -rf -- "$DOWNLOAD"; fi' EXIT
trap 'exit 1' HUP INT TERM

# Bun's release name for this machine, chosen as Bun's own installer does.
# Since Bun 1.4.0 one x64 build selects CPU features at run time.
release_target() {
  local name
  case "$(uname -s) $(uname -m)" in
    "Linux x86_64") name=linux-x64 ;;
    "Linux aarch64" | "Linux arm64") name=linux-aarch64 ;;
    "Darwin x86_64")
      name=darwin-x64
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
        name=darwin-aarch64
      fi ;;
    "Darwin arm64") name=darwin-aarch64 ;;
    *) fail "Recurse's Bun runs on Linux or macOS on x64 or arm64, not $(uname -sm)" ;;
  esac
  if [[ "$name" = linux-* ]] &&
    { [ -f /etc/alpine-release ] || [[ "$(ldd --version 2>&1 || true)" = *musl* ]]; }; then
    name="$name-musl"
  fi
  printf '%s\n' "$name"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1"
  else
    shasum -a 256 -- "$1"
  fi | { read -r sum _ && printf '%s\n' "$sum"; }
}

download() {
  local target zip expected="" sum name url proto=https actual binary reported
  target="$(release_target)"
  zip="bun-$target.zip"
  while read -r sum name; do
    if [ "$name" = "$zip" ]; then expected="$sum"; fi
  done < "$ROOT/scripts/bun.sha256"
  if [[ ! "$expected" =~ ^[0-9a-f]{64}$ ]]; then
    fail "scripts/bun.sha256 pins no checksum for $zip"
  fi
  command -v curl >/dev/null 2>&1 ||
    fail "curl is required to download Bun; install the curl package"
  command -v unzip >/dev/null 2>&1 ||
    fail "unzip is required to install Bun; install the unzip package (for example: sudo apt-get install unzip)"
  mkdir -p "$STORE"
  find "$STORE" -maxdepth 1 -name '.download.*' -mmin +1440 -exec rm -rf -- {} +
  DOWNLOAD="$(mktemp -d "$STORE/.download.XXXXXX")"
  url="${RECURSE_BUN_DOWNLOAD_URL:-https://github.com/oven-sh/bun/releases/download}/bun-v$VERSION/$zip"
  case "$url" in http://127.0.0.1:*) proto=http ;; esac
  log "downloading Bun $VERSION ($target)…"
  curl -fsSL --proto "=$proto" --proto-redir '=https' -o "$DOWNLOAD/$zip" "$url" ||
    fail "could not download $url"
  actual="$(sha256 "$DOWNLOAD/$zip")"
  if [ "$actual" != "$expected" ]; then
    fail "$url has SHA-256 $actual, but scripts/bun.sha256 pins $expected; refusing it"
  fi
  unzip -q "$DOWNLOAD/$zip" "bun-$target/bun" -d "$DOWNLOAD" ||
    fail "could not unpack bun-$target/bun from $zip"
  binary="$DOWNLOAD/bun-$target/bun"
  chmod 700 "$binary"
  reported="$("$binary" --version 2>/dev/null || true)"
  if [ "$reported" != "$VERSION" ]; then
    fail "$zip holds a Bun that reports ${reported:-no version}, not $VERSION"
  fi
  mkdir -p "$STORE/$VERSION"
  ln -s bun "$DOWNLOAD/bunx"
  mv -f -- "$DOWNLOAD/bunx" "$STORE/$VERSION/bunx"
  mv -f -- "$binary" "$EXE"
  log "installed Bun $VERSION → $EXE"
}

# Point .recurse/bun/bin at the pinned release; when that moves the pin, keep
# the release it replaced and remove older ones.
link_bin() {
  local previous name path
  mkdir -p "$STORE/bin"
  previous="$(readlink "$STORE/bin/bun" 2>/dev/null || true)"
  [ "$previous" != "../$VERSION/bun" ] || return 0
  for name in bun bunx; do
    ln -s "../$VERSION/$name" "$STORE/bin/.$name.$$"
    mv -f -- "$STORE/bin/.$name.$$" "$STORE/bin/$name"
  done
  previous="${previous#../}"
  previous="${previous%/bun}"
  for path in "$STORE"/*; do
    name="${path##*/}"
    if [[ "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [ ! -L "$path" ] &&
      [ "$name" != "$VERSION" ] && [ "$name" != "$previous" ]; then
      rm -rf -- "$path"
    fi
  done
}

if [ ! -x "$EXE" ]; then download; fi
link_bin
printf '%s\n' "$EXE"

#!/usr/bin/env bash
# Print the path of the ripgrep release this checkout pins, downloading it first
# when it is missing. Message search (src/search/query.worker.ts) runs only
# <checkout>/.recurse/ripgrep/bin/rg, never an rg from PATH. RIPGREP_VERSION
# names the release and scripts/ripgrep.sha256 the SHA-256 of each platform's
# archive: only a download matching a checksum committed in this checkout is
# unpacked or run. Linux uses ripgrep's static musl builds, which also run on
# glibc systems.
# ./recurse, scripts/setup.sh, generation builds, managed worktree dependencies
# and tests/check.sh run it.
#
# A release lives in <checkout>/.recurse/ripgrep/<version>/rg. Downloads unpack
# in a private temporary directory and the verified binary is renamed into place
# last, so an interrupted or concurrent run never leaves a partial binary there.
# .recurse/ripgrep/bin/rg links to the pinned release. Moving the pin keeps the
# release it replaced (a running server may still execute it until it
# restarts) and removes older ones.
set -euo pipefail
umask 077

RIPGREP_VERSION="16.0.0"

fail() {
  printf '[recurse] error: %s\n' "$*" >&2
  exit 1
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
STORE="$ROOT/.recurse/ripgrep"
EXE="$STORE/$RIPGREP_VERSION/rg"
DOWNLOAD=""
trap 'if [ -n "$DOWNLOAD" ]; then rm -rf -- "$DOWNLOAD"; fi' EXIT
trap 'exit 1' HUP INT TERM

release_target() {
  case "$(uname -s) $(uname -m)" in
    "Linux x86_64") echo x86_64-unknown-linux-musl ;;
    "Linux aarch64" | "Linux arm64") echo aarch64-unknown-linux-musl ;;
    "Darwin x86_64")
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
        echo aarch64-apple-darwin
      else
        echo x86_64-apple-darwin
      fi ;;
    "Darwin arm64") echo aarch64-apple-darwin ;;
    *) fail "Recurse's ripgrep runs on Linux or macOS on x64 or arm64, not $(uname -sm)" ;;
  esac
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1"
  else
    shasum -a 256 -- "$1"
  fi | { read -r sum _ && printf '%s\n' "$sum"; }
}

download() {
  local name archive expected="" sum file url actual reported
  name="ripgrep-$RIPGREP_VERSION-$(release_target)"
  archive="$name.tar.gz"
  while read -r sum file; do
    if [ "$file" = "$archive" ]; then expected="$sum"; fi
  done < "$ROOT/scripts/ripgrep.sha256"
  if [[ ! "$expected" =~ ^[0-9a-f]{64}$ ]]; then
    fail "scripts/ripgrep.sha256 pins no checksum for $archive"
  fi
  command -v curl >/dev/null 2>&1 ||
    fail "curl is required to download ripgrep; install the curl package"
  mkdir -p "$STORE"
  find "$STORE" -maxdepth 1 -name '.download.*' -mmin +1440 -exec rm -rf -- {} +
  DOWNLOAD="$(mktemp -d "$STORE/.download.XXXXXX")"
  url="https://github.com/BurntSushi/ripgrep/releases/download/$RIPGREP_VERSION/$archive"
  printf '\033[36m[recurse]\033[0m downloading ripgrep %s…\n' "$RIPGREP_VERSION" >&2
  curl -fsSL --proto =https --proto-redir '=https' -o "$DOWNLOAD/$archive" "$url" ||
    fail "could not download $url"
  actual="$(sha256 "$DOWNLOAD/$archive")"
  if [ "$actual" != "$expected" ]; then
    fail "$url has SHA-256 $actual, but scripts/ripgrep.sha256 pins $expected; refusing it"
  fi
  tar -xzf "$DOWNLOAD/$archive" -C "$DOWNLOAD" "$name/rg" ||
    fail "could not unpack $name/rg from $archive"
  chmod 700 "$DOWNLOAD/$name/rg"
  reported="$("$DOWNLOAD/$name/rg" --version 2>/dev/null | head -1 || true)"
  if [[ "$reported" != "ripgrep $RIPGREP_VERSION"* ]]; then
    fail "$archive holds a ripgrep that reports ${reported:-no version}, not $RIPGREP_VERSION"
  fi
  mkdir -p "$STORE/$RIPGREP_VERSION"
  mv -f -- "$DOWNLOAD/$name/rg" "$EXE"
}

# Point .recurse/ripgrep/bin/rg at the pinned release; when that moves the pin,
# keep the release it replaced and remove older ones.
link_bin() {
  local previous name path
  mkdir -p "$STORE/bin"
  previous="$(readlink "$STORE/bin/rg" 2>/dev/null || true)"
  [ "$previous" != "../$RIPGREP_VERSION/rg" ] || return 0
  ln -s "../$RIPGREP_VERSION/rg" "$STORE/bin/.rg.$$"
  mv -f -- "$STORE/bin/.rg.$$" "$STORE/bin/rg"
  previous="${previous#../}"
  previous="${previous%/rg}"
  for path in "$STORE"/*; do
    name="${path##*/}"
    if [[ "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [ ! -L "$path" ] &&
      [ "$name" != "$RIPGREP_VERSION" ] && [ "$name" != "$previous" ]; then
      rm -rf -- "$path"
    fi
  done
}

if [ ! -x "$EXE" ]; then download; fi
link_bin
printf '%s\n' "$EXE"

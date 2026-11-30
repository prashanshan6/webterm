#!/bin/sh
# Install webterm for the current user. No root needed.
#
#   curl -fsSL https://raw.githubusercontent.com/prashanshan6/webterm/main/install.sh | sh
#
# Puts the program and the browser it drives in ~/.local/lib/webterm and a
# `webterm` command in ~/.local/bin. Run it again to update.
#
# Settings (environment variables):
#   WEBTERM_VERSION   a release to install, such as 0.1.1 (default: the latest)
#   WEBTERM_INSTALL   where the program goes   (default: ~/.local/lib/webterm)
#   WEBTERM_BIN       where the command goes   (default: ~/.local/bin)
#   WEBTERM_ARCHIVE   install from this downloaded archive instead of fetching one

set -eu

REPOSITORY="prashanshan6/webterm"

say() { printf '%s\n' "$*"; }
fail() { printf 'webterm install: %s\n' "$*" >&2; exit 1; }

# Everything runs from this function, called on the last line, so that a
# download cut off half way cannot run half a script.
main() {
  system=$(uname -s)
  machine=$(uname -m)
  case "$system" in
    Linux) ;;
    Darwin) fail "there is no ready-made macOS build yet. To run from source: https://github.com/$REPOSITORY#run-it-from-source" ;;
    *) fail "unsupported system: $system. On Windows, run this inside WSL." ;;
  esac
  case "$machine" in
    x86_64 | amd64) target="linux-x64" ;;
    *) fail "unsupported processor: $machine. Only x86-64 has a ready-made build (there is no Linux ARM build of the browser)." ;;
  esac

  install_dir=${WEBTERM_INSTALL:-"$HOME/.local/lib/webterm"}
  bin_dir=${WEBTERM_BIN:-"$HOME/.local/bin"}
  archive_name="webterm-$target.tar.gz"
  if [ -n "${WEBTERM_VERSION:-}" ]; then
    base="https://github.com/$REPOSITORY/releases/download/v${WEBTERM_VERSION#v}"
  else
    base="https://github.com/$REPOSITORY/releases/latest/download"
  fi

  command -v tar >/dev/null 2>&1 || fail "tar is needed to unpack the download"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT INT TERM

  if [ -n "${WEBTERM_ARCHIVE:-}" ]; then
    [ -f "$WEBTERM_ARCHIVE" ] || fail "no such file: $WEBTERM_ARCHIVE"
    archive=$WEBTERM_ARCHIVE
    say "Installing from $archive"
  else
    archive="$work/$archive_name"
    say "Downloading $base/$archive_name (about 170 MB)"
    fetch "$base/$archive_name" "$archive" || fail "the download failed. Check the connection, or that this version exists."
    if fetch "$base/$archive_name.sha256" "$work/sha256" 2>/dev/null; then
      expected=$(cut -d ' ' -f 1 < "$work/sha256")
      actual=$(checksum "$archive")
      if [ -z "$actual" ]; then
        say "Not checked: neither sha256sum nor shasum is installed."
      elif [ "$expected" != "$actual" ]; then
        fail "the download does not match its checksum; it is damaged or was altered. Nothing was installed."
      else
        say "Checksum matches."
      fi
    else
      say "Not checked: this release has no checksum file."
    fi
  fi

  # Unpack beside the destination and swap it in, so that a failure leaves
  # any existing installation as it was.
  parent=$(dirname "$install_dir")
  mkdir -p "$parent" "$bin_dir"
  staging=$(mktemp -d "$parent/.webterm-install.XXXXXX")
  trap 'rm -rf "$work" "$staging"' EXIT INT TERM
  tar -xzf "$archive" -C "$staging" || fail "the archive could not be unpacked"
  [ -x "$staging/webterm/webterm" ] || fail "the archive does not hold a webterm program"
  if [ -e "$install_dir" ]; then
    [ -x "$install_dir/webterm" ] || fail "$install_dir exists and is not a webterm installation; move it away or set WEBTERM_INSTALL"
    rm -rf "$install_dir"
  fi
  mv "$staging/webterm" "$install_dir"
  ln -sf "$install_dir/webterm" "$bin_dir/webterm"

  say ""
  say "Installed webterm $("$bin_dir/webterm" --version 2>/dev/null || echo '(version unknown)') in $install_dir"
  say ""
  # The browser needs shared libraries that a minimal server may lack; this
  # says which, and the command that installs them.
  "$bin_dir/webterm" --doctor || true
  say ""
  case ":$PATH:" in
    *":$bin_dir:"*) say "Run:  webterm https://example.com" ;;
    *)
      say "$bin_dir is not on your PATH. Add it (and put the same line in your shell's startup file):"
      say "  export PATH=\"$bin_dir:\$PATH\""
      say "Or run it by its full name:  $bin_dir/webterm https://example.com"
      ;;
  esac
}

# fetch <url> <file>
fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    fail "curl or wget is needed to download"
  fi
}

# checksum <file>: its SHA-256, or nothing if no tool for it is installed
checksum() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

main "$@"

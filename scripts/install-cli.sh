#!/usr/bin/env bash
# Installs the rewindkey CLI at CLI_VERSION from CLI_BASE_URL and refuses it unless its SHA-256 matches
# the checksum published beside it. Nothing is run from a download that was not verified.
set -euo pipefail
: "${CLI_VERSION:?}" "${CLI_BASE_URL:?}"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=linux-x86_64 ;;
  Linux-aarch64) target=linux-aarch64 ;;
  Darwin-arm64) target=macos-aarch64 ;;
  *) echo "::error::no rewindkey CLI for $(uname -s) $(uname -m)"; exit 1 ;;
esac
case "$CLI_BASE_URL" in https://*) ;; *) echo "::error::cli-base-url must be https"; exit 1 ;; esac
name="rewindkey-${CLI_VERSION}-${target}.tar.gz"
dir="${RUNNER_TEMP:-/tmp}/rewindkey-cli"
mkdir -p "$dir"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$dir/$name" "$CLI_BASE_URL/$name"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$dir/$name.sha256" "$CLI_BASE_URL/$name.sha256"
want="$(cut -d' ' -f1 < "$dir/$name.sha256")"
if command -v sha256sum >/dev/null; then got="$(sha256sum "$dir/$name" | cut -d' ' -f1)"; else got="$(shasum -a 256 "$dir/$name" | cut -d' ' -f1)"; fi
if [ "$want" != "$got" ]; then echo "::error::the rewindkey CLI download does not match its checksum"; exit 1; fi
tar -xzf "$dir/$name" -C "$dir"
echo "$dir" >> "${GITHUB_PATH:-/dev/null}"

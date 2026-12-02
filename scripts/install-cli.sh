#!/usr/bin/env bash
# Installs the rewindkey CLI from the release host and refuses it unless the release is genuine: the
# signature of SHA256SUMS must verify against the release public key below (ECDSA P-256 over SHA-256,
# the check `rewindkey update` makes), and the archive must match its line in SHA256SUMS. Nothing is
# run from a download that was not verified. The layout is the one cli-publish.sh uploads:
#   <host>/cli/latest                              the newest version, as text
#   <host>/cli/<version>/rewindkey-<version>-<target>.tar.gz
#   <host>/cli/<version>/SHA256SUMS and SHA256SUMS.sig
# CLI_VERSION is a version (1.2.3) or "latest". REWINDKEY_RELEASE_HOST replaces the host (the tests'
# loopback server); a replaced host gains nothing, because the embedded key still has to verify.
set -euo pipefail

# release-constants:begin
RELEASE_HOST_DEFAULT='https://dl.rewindkey.com'
RELEASE_KEY='-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE3RXM92V86GgsccDBguy7ZJJVnFJn
EY85d10RvNagIeho9/W2cN3Wn1ZvhMWyI0Ng2s3WbShXw4wcbHREDh97Kg==
-----END PUBLIC KEY-----'
# release-constants:end

fail() { echo "::error::$*"; exit 1; }

: "${CLI_VERSION:?}"
host="${REWINDKEY_RELEASE_HOST:-$RELEASE_HOST_DEFAULT}"
host="${host%/}"
case "$host" in
  https://*) proto=(--proto '=https' --tlsv1.2) ;;
  http://127.0.0.1 | http://127.0.0.1:* | http://localhost | http://localhost:*) proto=() ;;
  *) fail "the release host must be https" ;;
esac
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-musl ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-musl ;;
  Darwin-arm64) target=aarch64-apple-darwin ;;
  Darwin-x86_64) target=x86_64-apple-darwin ;;
  *) fail "no rewindkey CLI for $(uname -s) $(uname -m)" ;;
esac
command -v openssl >/dev/null || fail "openssl is needed to check the rewindkey CLI download"

dir="${RUNNER_TEMP:-/tmp}/rewindkey-cli"
rm -rf "$dir"
mkdir -p "$dir/unpacked"

get() { # get <path under host> <file>
  curl --fail --silent --show-error --location ${proto[@]+"${proto[@]}"} -o "$2" "$host/$1" || fail "could not download $1 from the release host"
}

version="$CLI_VERSION"
if [ "$version" = latest ]; then
  get cli/latest "$dir/latest"
  version="$(tr -d ' \r\n' < "$dir/latest")"
fi
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail "the rewindkey CLI version must look like 1.2.3 or be latest"

name="rewindkey-${version}-${target}.tar.gz"
for file in "$name" SHA256SUMS SHA256SUMS.sig; do get "cli/$version/$file" "$dir/$file"; done

printf '%s\n' "$RELEASE_KEY" > "$dir/key.pem"
mismatch="the rewindkey CLI download does not match what Rewindkey published"
openssl dgst -sha256 -verify "$dir/key.pem" -signature "$dir/SHA256SUMS.sig" "$dir/SHA256SUMS" > /dev/null 2>&1 || fail "$mismatch (signature)"
want="$(awk -v n="$name" '$2 == n { print $1 }' "$dir/SHA256SUMS")"
case "$want" in '' | *[!0-9a-f]*) fail "$mismatch (no checksum for $name)" ;; esac
if command -v sha256sum >/dev/null; then got="$(sha256sum "$dir/$name" | cut -d' ' -f1)"; else got="$(shasum -a 256 "$dir/$name" | cut -d' ' -f1)"; fi
[ "$want" = "$got" ] || fail "$mismatch (checksum)"

tar -xzf "$dir/$name" -C "$dir/unpacked" rewindkey || fail "$mismatch (archive)"
[ -f "$dir/unpacked/rewindkey" ] || fail "$mismatch (archive)"
chmod 755 "$dir/unpacked/rewindkey"
echo "$dir/unpacked" >> "${GITHUB_PATH:-/dev/null}"
echo "installed rewindkey $version for $target"

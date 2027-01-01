#!/bin/sh
# Builds the web page into web/dist. Needs wasm-ld, at least as new as Clang; to choose one, set
# BLOOD_WASM_LD.
set -eu
cd "$(dirname "$0")/.."

ld=${BLOOD_WASM_LD:-}
if [ -z "$ld" ]; then
    rust=$(rustc --print sysroot 2>/dev/null || true)
    for name in wasm-ld-18 wasm-ld "$rust"/lib/rustlib/*/bin/gcc-ld/wasm-ld; do
        if command -v "$name" > /dev/null; then ld=$(command -v "$name"); break; fi
    done
fi
[ -n "$ld" ] || { echo "no wasm-ld found: install lld-18, or set BLOOD_WASM_LD" >&2; exit 1; }

# The linker must let the functions that the page provides be undefined. Blood 0.0.29 can only pass
# that flag to every linker, and the native one refuses it, so it goes in here.
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
sed -n '/extern service/,/^}/s/.* = "\(bw_[a-z_]*\)"$/\1/p' src/web.blood > "$tmp/page-functions"
printf '#!/bin/sh\nexec "%s" "$@" "--allow-undefined-file=%s"\n' "$ld" "$tmp/page-functions" > "$tmp/wasm-ld"
chmod +x "$tmp/wasm-ld"

mkdir -p web/dist
BLOOD_WASM_LD="$tmp/wasm-ld" blood build bloodymoq.web --target wasm32-unknown-unknown --emit cdylib --release -o web/dist/bloodymoq.wasm
cp web/index.html web/page.js web/dist/

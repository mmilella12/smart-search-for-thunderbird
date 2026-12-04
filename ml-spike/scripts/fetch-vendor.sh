#!/bin/sh
# Fetches the exact npm packages the spike ran with into $SPIKE_DATA/vendor-src/ (unpacked):
# transformers.js 4.3.2 (dist/transformers.js bundles onnxruntime-web's JS) and the onnxruntime-web
# build it pins (the .wasm / .mjs files run-spike.sh copies into the test add-on).
set -eu
DEST="${SPIKE_DATA:-$HOME/Hack-week-tests/ml-spike}/vendor-src"
mkdir -p "$DEST"
cd "$DEST"
npm pack @huggingface/transformers@4.3.2 onnxruntime-web@1.31.0-dev.20260914-8d85527a0
for t in huggingface-transformers-4.3.2.tgz onnxruntime-web-1.31.0-dev.20260914-8d85527a0.tgz; do
  d=${t%.tgz}
  rm -rf "$d" && mkdir -p "$d" && tar -xzf "$t" -C "$d"
done
ls -d "$DEST"/*/package/dist

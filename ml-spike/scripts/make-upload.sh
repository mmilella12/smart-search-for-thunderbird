#!/bin/sh
# Assembles $SPIKE_DATA/upload/: the files to publish on a Hugging Face repo for the add-on
# (the granite copy with an int8 vocabulary, made by scripts/quant-s7.py), with
# model-card/README.md as its README and quant-s7.py as export-recipe.py. Prints the sha256s.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
DATA=${SPIKE_DATA:-$HOME/Hack-week-tests/ml-spike}
SRC=$DATA/models-quant/granite-gathers8-only
OUT=$DATA/upload
[ -s "$SRC/onnx/model_quantized.onnx" ] || { echo "make-upload: run scripts/quant-s7.py first ($SRC missing)" >&2; exit 1; }
rm -rf "$OUT" && mkdir -p "$OUT/onnx"
cp -l "$SRC/onnx/model_quantized.onnx" "$OUT/onnx/" 2> /dev/null || cp "$SRC/onnx/model_quantized.onnx" "$OUT/onnx/"
cp "$SRC/config.json" "$SRC/tokenizer.json" "$SRC/tokenizer_config.json" "$SRC/special_tokens_map.json" "$OUT/"
cp "$HERE/model-card/README.md" "$OUT/README.md"
cp "$HERE/scripts/quant-s7.py" "$OUT/export-recipe.py"
cd "$OUT" && sha256sum onnx/model_quantized.onnx tokenizer.json config.json tokenizer_config.json special_tokens_map.json

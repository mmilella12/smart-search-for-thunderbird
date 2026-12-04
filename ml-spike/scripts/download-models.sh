#!/bin/sh
# Downloads the ONNX models used by the Thunderbird spike, from pinned revisions,
# into $SPIKE_DATA/models/<repo id>/ (the layout transformers.js expects under localModelPath).
# SPIKE_DATA defaults to ~/Hack-week-tests/ml-spike (outside the repo: see ../README.md).
set -eu
M="${SPIKE_DATA:-$HOME/Hack-week-tests/ml-spike}/models"

get() { # repo revision file
  dest="$M/$1/$3"
  if [ -s "$dest" ]; then echo "have $1/$3"; return; fi
  mkdir -p "$(dirname "$dest")"
  echo "get  $1/$3"
  curl -sSfL --retry 3 -o "$dest.part" "https://huggingface.co/$1/resolve/$2/$3"
  mv "$dest.part" "$dest"
}

GTE=onnx-community/gte-multilingual-base; GTE_REV=2edbf5e672aab465f9ed4c154a8b61791c082c69
for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json onnx/model_quantized.onnx onnx/model.onnx; do
  get $GTE $GTE_REV $f || echo "  (missing $f)"
done

E5=Xenova/multilingual-e5-small; E5_REV=761b726dd34fb83930e26aab4e9ac3899aa1fa78
for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json onnx/model_quantized.onnx; do
  get $E5 $E5_REV $f || echo "  (missing $f)"
done

GR=ibm-granite/granite-embedding-107m-multilingual; GR_REV=d6cffd338414d6a1c1f5decfad5fec62eebc90d5
for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json model.onnx; do
  get $GR $GR_REV $f || echo "  (missing $f)"
done
echo DONE

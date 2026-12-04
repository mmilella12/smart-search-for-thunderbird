---
license: apache-2.0
base_model: ibm-granite/granite-embedding-107m-multilingual
library_name: transformers.js
pipeline_tag: feature-extraction
tags:
  - onnx
  - sentence-similarity
  - multilingual
---

# granite-embedding-107m-multilingual: ONNX, int8 vocabulary

A smaller ONNX copy of [ibm-granite/granite-embedding-107m-multilingual](https://huggingface.co/ibm-granite/granite-embedding-107m-multilingual)
(revision `d6cffd338414d6a1c1f5decfad5fec62eebc90d5`, Apache-2.0), made for the
[Smart Search](https://github.com/mmilella12/thunderbird-smart-search) Thunderbird add-on, which
runs it with transformers.js / onnxruntime-web in a Worker.

- **What changed:** only the vocabulary table (the `Gather` of the word embeddings, 250k × 384) is
  quantized to int8 (`onnxruntime.quantization.quantize_dynamic`, `op_types_to_quantize=["Gather"]`,
  `QInt8`). Every MatMul stays fp32. 428 MB → 140 MB.
- **Accuracy:** cosine against the PyTorch model (sentence-transformers, CLS pooling, normalized,
  256 tokens) on 254 Italian and English texts: min 0.9972, mean 0.9996. The same in Thunderbird 140
  (onnxruntime-web WASM) once a truncated input keeps its final `</s>` (see below).
- **Speed** (onnxruntime-web, 1 WASM thread, Ryzen 7 7840U): ~4.8 texts/s at 256 tokens, a short
  query in ~6 ms. Peak memory ~1 GB.

## Use

CLS pooling, then L2 normalization, no prefix. 384 dimensions (not Matryoshka-trained: keep all 384).

transformers.js 4.x truncates *after* adding the special tokens, so a text longer than
`max_length` loses its final `</s>` and its vector drifts (cosine down to ~0.80). Put it back:
set the last token of every row that reached `max_length` to `</s>` (id 2).

## Files

| File | Bytes | sha256 |
|---|---|---|
| `onnx/model_quantized.onnx` | 139559660 | `1b41aa1317930f4b020b8df8a3181df6dd09b511b4933daec4f1ac2febd7e759` |
| `tokenizer.json` | 9081382 | `7fc9e475f2ac473f070052d92b0c46ec2b91d9cd672935feb6fd837a65d33f78` |
| `config.json` | 697 | `aa3b6a5d1d6efeacdb844fb8ba773556463af2195003ad5e70a6f014d11be9cf` |
| `tokenizer_config.json` | 462 | `740c9d63e16f34a7915b4c2be299db105d1fd2e6753f2a981769a353f8902280` |
| `special_tokens_map.json` | 238 | `58dc0a3d15e3bad4861bcf2dee770ea327344d185182d4c5d2bf253285e53a83` |

`export-recipe.py` is the script that made it (the `granite-gathers8-only` variant).

# ML spike: semantic search inside the add-on (2026-12-03)

**Verdict: go, with `granite-embedding-107m-multilingual`** (our ONNX copy with an int8 vocabulary,
140 MB). Running on one WASM thread in Thunderbird 140, it embeds **~4.8 emails/s at 256 tokens**
(8.5/s on realistic mails sorted by length) with vectors that match PyTorch (cosine ≥ 0.997). A
query takes ~6 ms, and peak memory is ~1 GB, back to ~250 MB after `worker.terminate()`. 12 months
of mail (~20k messages) take about 1–1.5 h of idle CPU.

`gte-multilingual-base` is a **no-go on the CPU**: 0.5–1 emails/s, and its ready-made q8 is
inaccurate.

Setup: Thunderbird 140.7.1 ESR headless, Linux, AMD Ryzen 7 PRO 7840U, transformers.js 4.3.2 +
onnxruntime-web 1.31.0-dev.20260914, module Worker of the background page. `crossOriginIsolated=false`,
no SharedArrayBuffer (so 1 thread), no `navigator.gpu`, `Float16Array` present.

## Results

All numbers come from Thunderbird with the `</s>` fix (see "Findings"), except where marked.
"Cos" is the cosine against the official PyTorch model (sentence-transformers, 256 tokens), over
254 Italian and English texts.

| Model / file | Size | Cos min / mean | emails/s, 256 tok, batch 4 | Realistic, sorted | Query | Peak RSS |
|---|---|---|---|---|---|---|
| **granite, int8 vocabulary only (ours)** | **140 MB** | **0.9972 / 0.9996** | **4.8** | **8.5/s** | **6 ms** | **1.0 GB** |
| granite, nbits8 + int8 vocabulary (ours) | 109 MB | 0.9970 / 0.9995 | 4.3 (128 tok: 9.0; 512: 1.9) | 8.0/s | 20 ms | 0.9 GB |
| granite, q8 per-channel (ours) | 107 MB | 0.982 / 0.992 | 7.8 | 14.4/s | 4 ms | 0.9 GB |
| granite fp32 (IBM official) | 428 MB | 0.9981 / 1.000 | 4.8 | 8.3/s | 6 ms | 2.1 GB |
| e5-small q8 (Xenova) | 118 MB | 0.989 / 0.995 | 3.6–4.0 | 6.7/s | 11 ms | 1.0 GB |
| gte q8 (onnx-community) | 340 MB | 0.86 / 0.935 * | 1.0 (128 tok: 2.1) | 1.6/s | 55 ms | 1.7 GB |
| gte nbits8 + int8 vocabulary (ours) | 354 MB | 0.9987 / 0.9997 | 0.54 | 0.9/s | 330 ms | 1.7 GB |

\* measured before the `</s>` fix. In Python ORT this file gives 0.903 / 0.934, so the file itself is
inaccurate.

- **Batch size** hardly matters (1, 4 and 8 are within ±10 %).
- **Token count** is nearly linear: 128 tokens ≈ 2× faster than 256, and 512 ≈ 2× slower.
- **Length sorting** (less padding) gives +60 %.
- **Load time:** 1.3–2.6 s from extension files, 6.3 s through the Cache API custom cache (gte, 340 MB).

## Findings

1. **transformers.js 4.3.2 drops the final `</s>` when it truncates.** Python keeps `<s>` + 254 tokens
   + `</s>`; transformers.js gives `<s>` + 255 tokens. With CLS pooling this pulls truncated texts
   down to cosine ~0.80, even with the fp32 model. It looked like a quantization error until fp32
   showed the same numbers. **Fix in the Worker:** a row that reached `max_length` gets `</s>` as
   its last token. After that, granite fp32 gives 0.9981 min, the same as in Python.
2. **The ready-made gte q8 files are inaccurate** (0.93 mean), whatever the kernels. Default
   `quantize_dynamic` recipes (u8, s8 per-channel, MatMul-only) don't fix gte either. Block-wise
   8-bit (MatMulNBits) does (0.9987), but gte is too slow anyway.
3. **Quantizing only the vocabulary table** (250k × 384 `Gather`, 75 % of granite's bytes) shrinks
   granite from 428 to 140 MB. Accuracy stays the same and speed is unchanged: fp32 MatMuls are as
   fast as int8 ones in this WASM build, and the queries are faster.
4. **Granite is not Matryoshka-trained.** Cutting it to 256 dims drops top-10 agreement with the
   full vector to 0.77 (Python, synthetic corpus). So keep all **384 dims**, as int8: 38 MB per
   100k mails.
5. **Plain `ort-wasm-simd-threaded.wasm` (14.3 MB) works** as well as the default `.asyncify`
   (27 MB), at the same speed or slightly faster. Ship the plain one. transformers.js otherwise
   loads it from jsdelivr, so `wasmPaths` must point at `vendor/ort/`.
6. **Delivery from Hugging Face works from `moz-extension://`** with no host permission:
   - CORS is OK, and `Range` gives 206 through the CDN redirect;
   - 340 MB downloaded in 3.7 s, sha256 (`crypto.subtle.digest`) in 0.8 s, `cache.put` in 0.9 s;
   - `X-Linked-ETag` is not visible to the page, so the sha256 is pinned in the code;
   - `env.useCustomCache` + a Cache API cache loads with 0 network fetches.
7. **`browser.trial.ml` doesn't exist in Thunderbird 140** (`messenger.trial` is undefined, and the
   `trialML` permission is not recognized).
8. **RAM** goes back to ~230–370 MB after `worker.terminate()`: terminating after indexing works.

## What the build uses

- **Model:**
  - our copy, made by `scripts/quant-s7.py`, assembled by `scripts/make-upload.sh` with `model-card/README.md` (to be published on a Hugging Face repo);
  - CLS pooling, normalize, no prefix, 256 tokens, 384 dims;
  - stored as int8 with a per-vector max-abs scale.
- **Runtime files** (in the `.xpi`):
  - `transformers.js` 4.3.2 `dist/transformers.js` (1.35 MB, already bundles onnxruntime-web's JS);
  - `ort-wasm-simd-threaded.mjs` + `ort-wasm-simd-threaded.wasm` (14.3 MB) from onnxruntime-web
    `1.31.0-dev.20260914-8d85527a0`, the version transformers.js 4.3.2 pins.
- **transformers.js settings:**
  - `env.allowLocalModels = false`, `env.useBrowserCache = false`, `env.useWasmCache = false`;
  - `env.useCustomCache = true` with a Cache API adapter;
  - `wasm.wasmPaths = {mjs, wasm}` pointing into the extension, `wasm.numThreads = 1`, `wasm.proxy = false`;
  - `AutoTokenizer` + `AutoModel` with `dtype: "q8"` (`onnx/model_quantized.onnx`), `device: "wasm"`;
  - CLS taken from `logits[:, 0]`.
- **Batch of 4 at 256 tokens:** ~0.85 s, so a query never waits more than ~1 s behind indexing.

## How to run it again
Steps and data location: [README.md](README.md). The code lives in this folder. The data (models,
venv, vendored packages, reference vectors, work directory) lives in `$SPIKE_DATA`, by default
`~/Hack-week-tests/ml-spike`.

Raw results in `results/`:
- `results-tb140.txt`: all models, delivery, trial.ml; cosines before the `</s>` fix;
- `results-s7.txt`: granite variants before the fix;
- `results-s7b.txt`: after the fix;
- `python-report.json`: ONNX vs PyTorch in Python, top-10 overlap, synthetic topic precision.

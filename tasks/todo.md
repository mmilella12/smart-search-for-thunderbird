# Semantic search (branch `test-semantic`, nothing committed)

Plan: `~/.claude/plans/pasted-content-id-c125-semantic-index-eventual-tower.md`.
Decisions (2026-12-03): spike then build · model granite-107m (spike: ~5 emails/s), our quantized file on the user's HF repo · encrypted vectors on disk like the text · last 12 months · no Python backend · min TB stays 128.0.1 · quality test (50 queries) skipped for now.

## Part 1: Spike (code and report in `ml-spike/` on this branch; data in `~/Hack-week-tests/ml-spike/`)
- [x] 1. Python reference vectors (gte official, granite, e5-small) + granite q8 export + ONNX vs PyTorch check
- [x] 2. Vendor copy of transformers.js 4.3.2 + onnxruntime-web, minimal file list
- [x] 3. Thunderbird driver: load, tensor names, emails/s (128/256/512 tokens × batch 1/4/8), cosine vs Python, RAM, int8 256-d vs float 768-d
- [x] 4. Delivery: custom cache without network; fetch from huggingface.co (CORS, Range, sha256)
- [x] 5. `browser.trial.ml` (1 h time box)
- [x] S7. WASM accuracy of our quantized granite (fp32 in TB, nbits8 accuracy_level, int8 vocab only)
- [x] 6. Report `ML-SPIKE.md` → go / no-go, model, batch size → **checkpoint with the user**
  - Go: granite, int8 vocabulary only (140 MB), ~4.8 emails/s, cos ≥ 0.997 after the `</s>` fix. Report: `ml-spike/ML-SPIKE.md`; upload folder `~/Hack-week-tests/ml-spike/upload/` (rebuilt by `ml-spike/scripts/make-upload.sh`)

## Part 2: Build (only on go) — not started: the user chose to stop at the spike (2026-12-03)
- [ ] B1 vendor script + build.py, embed-spec, model-store, embed-worker, embedder, CSP
- [ ] B2 vector-db, embed-clean, semantic-indexer, text-indexer onStored, IndexStore.recentCopies, background wiring
- [ ] B3 vector-search-worker, vectors.js, search.js strategy, search page (mode, badges, status), options page (turn on / off)
- [ ] B4 docs (README, docs/DESCRIPTION.md)
- [ ] Tests: jtest unit + integration, Thunderbird `semantic` phase, existing suites still green

## Review
- **Spike verdict: go, with granite-embedding-107m-multilingual.** Our ONNX copy (only the 250k × 384 vocabulary table quantized to int8, 140 MB) embeds ~4.8 emails/s at 256 tokens on 1 WASM thread in TB 140 (8.5/s on realistic mails sorted by length). Query 6 ms, peak RAM ~1 GB, freed by `worker.terminate()`. gte-multilingual-base: no-go on the CPU (0.5–1 emails/s).
- **A bug the measurements found:** transformers.js 4.3.2 drops the final `</s>` when it truncates, so long texts drifted to cosine ~0.80 even with the fp32 model. Worked around in the spike Worker (last token of a truncated row = `</s>`); after that, fp32 and our file match PyTorch (≥ 0.997).
- **Assumptions the spike disproved:**
  - the onnx-community gte q8 is not usable (cosine 0.93 vs PyTorch);
  - granite is not Matryoshka (keep 384 dims, not 256);
  - `browser.trial.ml` doesn't exist in TB 140;
  - Hugging Face's `X-Linked-ETag` isn't visible to the page (pin the sha256).
- Confirmed: HF download from `moz-extension://` (CORS, Range); Cache API custom cache with no network; plain 14 MB WASM; no CSP or manifest change needed.
- Not tested: TB 128 and 153+, WebGPU, Windows / macOS, real mail quality (the 50-query test was skipped).
- Moved into the branch on 2026-12-04: `ml-spike/` (code, configs, report, results, model card; uncommitted). The gigabytes stay in `$SPIKE_DATA` = `~/Hack-week-tests/ml-spike`, because jtest's build test copies the whole repo.
- Ready if the build resumes: `~/Hack-week-tests/ml-spike/upload/` (model files + README card) to publish on a Hugging Face repo; the build plan is in the plan file (B1–B4, updated with the spike's numbers).

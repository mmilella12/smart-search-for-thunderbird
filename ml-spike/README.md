# ML spike: semantic search inside the add-on

The go/no-go measurements for a "Similar meaning" search (one embedding per mail, computed inside
Thunderbird with transformers.js + onnxruntime-web). **Report and verdict: [ML-SPIKE.md](ML-SPIKE.md)**:
go, with `granite-embedding-107m-multilingual`. The build was not started.

None of this ships in the add-on: `scripts/build.py` packages only its `CONTENTS`, and
`jtest/thunderbird/run.sh` copies only those.

## Where the data lives
Models (~2 GB downloaded, ~6 GB of quantized variants), the Python venv, the vendored npm packages,
the reference vectors and the Thunderbird work directory live **outside the repo**, in `$SPIKE_DATA`
(default `~/Hack-week-tests/ml-spike`). jtest's build test copies the whole repository on every
`npm test`, so gigabytes must not sit inside it.

## Layout

| Path | What |
|---|---|
| `ML-SPIKE.md` | report: results, findings, what a build would use |
| `run-spike.sh` | runs `ext-src/` in headless Thunderbird; RSS sampler + RAM per phase (`scripts/ram-summary.py`) |
| `ext-src/` | the throwaway test add-on: `driver.js` (background page), `embed-worker.js` (module Worker with the `</s>` fix) |
| `configs/` | driver runs: `spike.json` (all models + delivery + trial.ml), `s7.json` / `s7b.json` (accuracy before / after the `</s>` fix), `smoke.json` |
| `scripts/make-corpus.py` | deterministic Italian/English corpus (30 sentences, 200 mails, 12 long mails, 24 queries) |
| `scripts/reference.py` | PyTorch reference vectors + ONNX (onnxruntime CPU) vs PyTorch cosine |
| `scripts/quant-*.py` | the quantization variants (`quant-s7.py` makes the chosen file) |
| `scripts/tok-check.mjs` | shows the transformers.js truncation bug (`</s>` dropped) |
| `scripts/download-models.sh`, `fetch-vendor.sh`, `make-upload.sh` | setup and the Hugging Face upload folder |
| `model-card/README.md` | model card for the published copy |
| `results/` | raw output of the runs reported in ML-SPIKE.md |

## Running it again
From the repository root, with `SPIKE_DATA` unset (default) or pointing elsewhere:

```sh
D=${SPIKE_DATA:-$HOME/Hack-week-tests/ml-spike}
python3 -m venv "$D/.venv"
"$D/.venv/bin/pip" install torch --index-url https://download.pytorch.org/whl/cpu
"$D/.venv/bin/pip" install sentence-transformers onnxruntime onnx onnx_ir tokenizers numpy
sh ml-spike/scripts/download-models.sh            # ~2.1 GB, pinned revisions
sh ml-spike/scripts/fetch-vendor.sh               # transformers.js 4.3.2 + onnxruntime-web
python3 -I ml-spike/scripts/make-corpus.py
"$D/.venv/bin/python" -I ml-spike/scripts/reference.py   # ~5 min, writes ref/ and python-report.json
"$D/.venv/bin/python" -I ml-spike/scripts/quant-s7.py    # granite variants (others: quant-*.py)
CONFIG=configs/s7b.json sh ml-spike/run-spike.sh > results.txt   # Thunderbird, ~10 min
sh ml-spike/scripts/make-upload.sh                # $D/upload/, ready for Hugging Face
```

`THUNDERBIRD=~/Hack-week-tests/tb-bin/128.14.0esr/thunderbird/thunderbird` picks another Thunderbird.
`configs/spike.json` also downloads 340 MB from Hugging Face (the delivery test). `quant-gather.py`
needs `quant-nbits.py` to have run first.

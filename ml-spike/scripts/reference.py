"""Python reference for the ML spike.

1. PyTorch (sentence-transformers) vectors from the official models, pinned revisions:
   sentences, mails (truncated to 256 tokens) and queries -> ../ref/ref-<model>.json
2. The same texts through the ONNX files the add-on would use (onnxruntime CPU,
   tokenizer.json, same truncation, same pooling): cosine vs PyTorch.
3. Quantizes granite's fp32 ONNX to q8 (dynamic, int8 weights) first.
4. Ranking check on the 24 queries x 200 mails: top-10 overlap of
   768-d (384 for small models) float vs 256-d int8 (per-vector max-abs scale).

Data (models, venv, outputs) live outside the repo, in $SPIKE_DATA (default ~/Hack-week-tests/ml-spike):
jtest's build test copies the whole repository, so gigabytes of models must not sit in it.
Run: $SPIKE_DATA/.venv/bin/python -I ml-spike/scripts/reference.py
"""
import json
import os
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

DATA = Path(os.environ.get("SPIKE_DATA", Path.home() / "Hack-week-tests" / "ml-spike"))
MODELS = DATA / "models"
REF = DATA / "ref"
TOKENS = 256

SPECS = {
    "gte": {
        "hub": "Alibaba-NLP/gte-multilingual-base", "rev": "6dde5e2ebcac02a5459a3cf310346901fa1dc8ff",
        "dir": MODELS / "onnx-community/gte-multilingual-base",
        "onnx": ["onnx/model_quantized.onnx", "onnx/model.onnx"], "pool": "cls", "doc": "", "query": "",
    },
    "granite": {
        "hub": "ibm-granite/granite-embedding-107m-multilingual", "rev": "d6cffd338414d6a1c1f5decfad5fec62eebc90d5",
        "dir": MODELS / "ibm-granite/granite-embedding-107m-multilingual",
        "onnx": ["onnx/model_quantized.onnx", "onnx/model.onnx"], "pool": "cls", "doc": "", "query": "",
    },
    "e5": {
        "hub": "intfloat/multilingual-e5-small", "rev": None,
        "dir": MODELS / "Xenova/multilingual-e5-small",
        "onnx": ["onnx/model_quantized.onnx"], "pool": "mean", "doc": "passage: ", "query": "query: ",
    },
}


def quantize_granite():
    src = SPECS["granite"]["dir"] / "onnx/model.onnx"
    dst = SPECS["granite"]["dir"] / "onnx/model_quantized.onnx"
    if dst.exists():
        return
    from onnxruntime.quantization import QuantType, quantize_dynamic
    t = time.time()
    quantize_dynamic(str(src), str(dst), weight_type=QuantType.QInt8)
    print(f"granite q8: {dst.stat().st_size / 1e6:.1f} MB in {time.time() - t:.0f} s")


def l2(x):
    return x / np.linalg.norm(x, axis=-1, keepdims=True)


def texts_of(corpus, spec):
    docs = [spec["doc"] + s for s in corpus["sentences"]]
    docs += [spec["doc"] + m["subject"] + "\n" + m["body"] for m in corpus["mails"]]
    queries = [spec["query"] + q["text"] for q in corpus["queries"]]
    return docs, queries


def torch_vectors(name, spec, docs, queries):
    from sentence_transformers import SentenceTransformer
    model = SentenceTransformer(spec["hub"], revision=spec["rev"], device="cpu")
    model.max_seq_length = TOKENS
    print(f"{name}: pooling module = {model[1]}")
    t = time.time()
    d = model.encode(docs, normalize_embeddings=True, batch_size=16, convert_to_numpy=True)
    q = model.encode(queries, normalize_embeddings=True, batch_size=16, convert_to_numpy=True)
    print(f"{name}: torch {len(docs) + len(queries)} texts in {time.time() - t:.1f} s")
    return d.astype(np.float32), q.astype(np.float32)


def onnx_vectors(spec, file, texts):
    tok = Tokenizer.from_file(str(spec["dir"] / "tokenizer.json"))
    tok.enable_truncation(TOKENS)
    tok.enable_padding()
    sess = ort.InferenceSession(str(spec["dir"] / file), providers=["CPUExecutionProvider"])
    names = [i.name for i in sess.get_inputs()]
    out = []
    for i in range(0, len(texts), 16):
        enc = tok.encode_batch(texts[i:i + 16])
        ids = np.array([e.ids for e in enc], dtype=np.int64)
        mask = np.array([e.attention_mask for e in enc], dtype=np.int64)
        feed = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in names:
            feed["token_type_ids"] = np.zeros_like(ids)
        tokens = sess.run(None, feed)[0]  # token_embeddings / logits / last_hidden_state
        if spec["pool"] == "cls":
            v = tokens[:, 0]
        else:
            m = mask[..., None].astype(np.float32)
            v = (tokens * m).sum(1) / m.sum(1)
        out.append(l2(v))
    return np.concatenate(out).astype(np.float32)


def int8_256(x, dims=256):
    x = l2(x[:, :dims])
    scale = np.abs(x).max(axis=1, keepdims=True) / 127
    q = np.round(x / scale).astype(np.int8)
    return q, scale


def top10_overlap(docs, queries, n_sent):
    mails = docs[n_sent:]
    full = queries @ mails.T
    q8, scale = int8_256(mails)
    qq = l2(queries[:, :256])
    small = (qq @ q8.T.astype(np.float32)) * scale.T
    ov = []
    for a, b in zip(full, small):
        ov.append(len(set(np.argsort(-a)[:10]) & set(np.argsort(-b)[:10])) / 10)
    return float(np.mean(ov)), float(np.min(ov))


def topic_precision(corpus, docs, queries, n_sent, dims=None):
    """Share of the top-10 mails whose topic is the query's topic (synthetic sanity check)."""
    mails = docs[n_sent:]
    if dims:
        mails, queries = l2(mails[:, :dims]), l2(queries[:, :dims])
    s = queries @ mails.T
    hits, cross = [], []
    for qi, q in enumerate(corpus["queries"]):
        top = np.argsort(-s[qi])[:10]
        hits.append(np.mean([corpus["mails"][j]["topic"] == q["topic"] for j in top]))
        cross.append(np.mean([corpus["mails"][j]["lang"] != q["lang"] for j in top]))
    return float(np.mean(hits)), float(np.mean(cross))


def main():
    corpus = json.loads((REF / "corpus.json").read_text())
    n_sent = len(corpus["sentences"])
    quantize_granite()
    report = {}
    for name, spec in SPECS.items():
        docs, queries = texts_of(corpus, spec)
        d, q = torch_vectors(name, spec, docs, queries)
        (REF / f"ref-{name}.json").write_text(json.dumps({
            "model": spec["hub"], "revision": spec["rev"], "tokens": TOKENS, "pool": spec["pool"],
            "docPrefix": spec["doc"], "queryPrefix": spec["query"],
            "docs": np.round(d, 6).tolist(), "queries": np.round(q, 6).tolist(),
        }))
        r = {"dims": int(d.shape[1])}
        for file in spec["onnx"]:
            t = time.time()
            od = onnx_vectors(spec, file, docs)
            oq = onnx_vectors(spec, file, queries)
            cos = np.concatenate([(od * d).sum(1), (oq * q).sum(1)])
            r[file] = {"cos_min": round(float(cos.min()), 5), "cos_mean": round(float(cos.mean()), 5),
                       "seconds": round(time.time() - t, 1)}
            print(f"{name} {file}: cosine vs torch min {cos.min():.5f} mean {cos.mean():.5f}")
        r["top10_overlap_256int8_vs_full"] = top10_overlap(d, q, n_sent)
        r["topic_precision_full"] = topic_precision(corpus, d, q, n_sent)
        r["topic_precision_256"] = topic_precision(corpus, d, q, n_sent, dims=256)
        report[name] = r
        print(name, json.dumps(r))
    (REF / "python-report.json").write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    os.environ.setdefault("HF_HOME", str(DATA / "hf-home"))
    main()

"""Which int8 recipe keeps gte / granite close to PyTorch?
Quantizes the fp32 ONNX with several recipes into $SPIKE_DATA/models-quant/<model>/<recipe>/onnx/model_quantized.onnx
(+ tokenizer files, so the Thunderbird driver can load them as local models) and prints
the cosine vs the PyTorch reference (ref/ref-<model>.json) on all docs + queries."""
import json
import shutil
import sys
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from onnxruntime.quantization import QuantType, quantize_dynamic

sys.path.insert(0, str(Path(__file__).resolve().parent))
from reference import DATA as ROOT, SPECS, onnx_vectors, texts_of  # noqa: E402

RECIPES = {
    "constb-u8": dict(weight_type=QuantType.QUInt8, extra_options={"MatMulConstBOnly": True}),
    "constb-s8-pc": dict(weight_type=QuantType.QInt8, per_channel=True, extra_options={"MatMulConstBOnly": True}),
    "constb-u8-nogather": dict(weight_type=QuantType.QUInt8, op_types_to_quantize=["MatMul"], extra_options={"MatMulConstBOnly": True}),
}

corpus = json.loads((ROOT / "ref/corpus.json").read_text())
which = sys.argv[1:] or ["granite", "gte"]
for name in which:
    spec = SPECS[name]
    ref = json.loads((ROOT / f"ref/ref-{name}.json").read_text())
    docs, queries = texts_of(corpus, spec)
    rd, rq = np.array(ref["docs"], dtype=np.float32), np.array(ref["queries"], dtype=np.float32)
    for recipe, options in RECIPES.items():
        out_dir = ROOT / "models-quant" / f"{name}-{recipe}"
        (out_dir / "onnx").mkdir(parents=True, exist_ok=True)
        for f in ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"]:
            if (spec["dir"] / f).exists():
                shutil.copy2(spec["dir"] / f, out_dir / f)
        dst = out_dir / "onnx/model_quantized.onnx"
        t = time.time()
        if not dst.exists():
            quantize_dynamic(str(spec["dir"] / "onnx/model.onnx"), str(dst), **options)
        qs = time.time() - t
        local = dict(spec, dir=out_dir)
        od = onnx_vectors(local, "onnx/model_quantized.onnx", docs)
        oq = onnx_vectors(local, "onnx/model_quantized.onnx", queries)
        cos = np.concatenate([(od * rd).sum(1), (oq * rq).sum(1)])
        print(f"{name} {recipe}: {dst.stat().st_size / 1e6:.0f} MB (quantized in {qs:.0f} s): "
              f"cosine vs torch min {cos.min():.5f} mean {cos.mean():.5f}", flush=True)

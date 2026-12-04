"""nbits8 MatMuls + int8 vocabulary table (Gather): size and cosine vs PyTorch."""
import json, shutil, sys, time
from pathlib import Path
import numpy as np
from onnxruntime.quantization import QuantType, quantize_dynamic
sys.path.insert(0, str(Path(__file__).resolve().parent))
from reference import DATA as ROOT, SPECS, onnx_vectors, texts_of
corpus = json.loads((ROOT / "ref/corpus.json").read_text())
for name in sys.argv[1:] or ["granite", "gte"]:
    spec = SPECS[name]
    ref = json.loads((ROOT / f"ref/ref-{name}.json").read_text())
    docs, queries = texts_of(corpus, spec)
    rd, rq = np.array(ref["docs"], dtype=np.float32), np.array(ref["queries"], dtype=np.float32)
    src_dir = ROOT / "models-quant" / f"{name}-nbits8"
    for wt in (QuantType.QUInt8, QuantType.QInt8):
        tag = f"{name}-nbits8-gather{'u8' if wt == QuantType.QUInt8 else 's8'}"
        out_dir = ROOT / "models-quant" / tag
        (out_dir / "onnx").mkdir(parents=True, exist_ok=True)
        for f in ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"]:
            if (src_dir / f).exists(): shutil.copy2(src_dir / f, out_dir / f)
        dst = out_dir / "onnx/model_quantized.onnx"
        t = time.time()
        try:
            if not dst.exists():
                quantize_dynamic(str(src_dir / "onnx/model_quantized.onnx"), str(dst), weight_type=wt, op_types_to_quantize=["Gather"])
            local = dict(spec, dir=out_dir)
            od = onnx_vectors(local, "onnx/model_quantized.onnx", docs)
            oq = onnx_vectors(local, "onnx/model_quantized.onnx", queries)
            cos = np.concatenate([(od * rd).sum(1), (oq * rq).sum(1)])
            print(f"{tag}: {dst.stat().st_size/1e6:.0f} MB ({time.time()-t:.0f} s): cosine min {cos.min():.5f} mean {cos.mean():.5f}", flush=True)
        except Exception as e:
            print(f"{tag}: failed: {type(e).__name__}: {str(e)[:300]}", flush=True)

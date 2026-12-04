"""gte with block-wise MatMulNBits (4 and 8 bits, block 32): cosine vs PyTorch."""
import json, shutil, sys, time
from pathlib import Path
import numpy as np, onnx
from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer, DefaultWeightOnlyQuantConfig
sys.path.insert(0, str(Path(__file__).resolve().parent))
from reference import DATA as ROOT, SPECS, onnx_vectors, texts_of
corpus = json.loads((ROOT / "ref/corpus.json").read_text())
for name in sys.argv[1:] or ["gte"]:
    spec = SPECS[name]
    ref = json.loads((ROOT / f"ref/ref-{name}.json").read_text())
    docs, queries = texts_of(corpus, spec)
    rd, rq = np.array(ref["docs"], dtype=np.float32), np.array(ref["queries"], dtype=np.float32)
    for bits in (8, 4):
        out_dir = ROOT / "models-quant" / f"{name}-nbits{bits}"
        (out_dir / "onnx").mkdir(parents=True, exist_ok=True)
        for f in ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"]:
            if (spec["dir"] / f).exists(): shutil.copy2(spec["dir"] / f, out_dir / f)
        dst = out_dir / "onnx/model_quantized.onnx"
        t = time.time()
        try:
            if not dst.exists():
                model = onnx.load(str(spec["dir"] / "onnx/model.onnx"))
                cfg = DefaultWeightOnlyQuantConfig(block_size=32, is_symmetric=True, bits=bits)
                q = MatMulNBitsQuantizer(model, algo_config=cfg)
                q.process()
                q.model.save_model_to_file(str(dst), use_external_data_format=False)
            local = dict(spec, dir=out_dir)
            od = onnx_vectors(local, "onnx/model_quantized.onnx", docs)
            oq = onnx_vectors(local, "onnx/model_quantized.onnx", queries)
            cos = np.concatenate([(od * rd).sum(1), (oq * rq).sum(1)])
            print(f"{name} nbits{bits}: {dst.stat().st_size/1e6:.0f} MB ({time.time()-t:.0f} s): cosine min {cos.min():.5f} mean {cos.mean():.5f}", flush=True)
        except Exception as e:
            print(f"{name} nbits{bits}: failed: {type(e).__name__}: {str(e)[:300]}", flush=True)

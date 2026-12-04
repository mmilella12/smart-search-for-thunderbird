"""S7 variants of granite: accuracy_level=1 nbits8 (with and without int8 vocab), int8 vocab only."""
import json, shutil, sys, time
from pathlib import Path
import numpy as np, onnx
from onnxruntime.quantization import QuantType, quantize_dynamic
from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer, DefaultWeightOnlyQuantConfig
sys.path.insert(0, str(Path(__file__).resolve().parent))
from reference import DATA as ROOT, SPECS, onnx_vectors, texts_of
spec = SPECS["granite"]
corpus = json.loads((ROOT / "ref/corpus.json").read_text())
ref = json.loads((ROOT / "ref/ref-granite.json").read_text())
docs, queries = texts_of(corpus, spec)
rd, rq = np.array(ref["docs"], dtype=np.float32), np.array(ref["queries"], dtype=np.float32)
Q = ROOT / "models-quant"

def prepare(tag):
    d = Q / tag
    (d / "onnx").mkdir(parents=True, exist_ok=True)
    for f in ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"]:
        shutil.copy2(spec["dir"] / f, d / f)
    return d / "onnx/model_quantized.onnx"

def check(tag):
    local = dict(spec, dir=Q / tag)
    od = onnx_vectors(local, "onnx/model_quantized.onnx", docs)
    oq = onnx_vectors(local, "onnx/model_quantized.onnx", queries)
    cos = np.concatenate([(od * rd).sum(1), (oq * rq).sum(1)])
    size = (Q / tag / "onnx/model_quantized.onnx").stat().st_size / 1e6
    print(f"{tag}: {size:.0f} MB: python cosine min {cos.min():.5f} mean {cos.mean():.5f}", flush=True)

src = str(spec["dir"] / "onnx/model.onnx")
dst = prepare("granite-nbits8-al1")
if not dst.exists():
    q = MatMulNBitsQuantizer(onnx.load(src), algo_config=DefaultWeightOnlyQuantConfig(block_size=32, is_symmetric=True, bits=8, accuracy_level=1))
    q.process(); q.model.save_model_to_file(str(dst), use_external_data_format=False)
check("granite-nbits8-al1")
dst2 = prepare("granite-nbits8-al1-gathers8")
if not dst2.exists():
    quantize_dynamic(str(dst), str(dst2), weight_type=QuantType.QInt8, op_types_to_quantize=["Gather"])
check("granite-nbits8-al1-gathers8")
dst3 = prepare("granite-gathers8-only")
if not dst3.exists():
    quantize_dynamic(src, str(dst3), weight_type=QuantType.QInt8, op_types_to_quantize=["Gather"])
check("granite-gathers8-only")

// ML spike: embedding Worker (module Worker of the background page).
// Messages in:  {type:"load", modelId, dtype, wasm:{mjs,wasm}, pool, cache:"local"|"custom", cacheName}
//               {type:"embed", id, texts, tokens}
// Messages out: {type:"loaded", ms, outputs, inputs, fetches} | {type:"embedded", id, ms, vectors:Float32Array[], tokens:[]}
//               {type:"error", message, stack}
import { env, AutoTokenizer, AutoModel } from "./vendor/transformers.js";

const fetches = [];
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  fetches.push(String(input?.url ?? input));
  return realFetch(input, init);
};

let tokenizer = null;
let model = null;
let pool = "cls";

function l2(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

async function load(msg) {
  const t0 = performance.now();
  env.allowLocalModels = msg.cache === "local";
  env.allowRemoteModels = msg.cache !== "local";
  env.localModelPath = new URL("./models/", import.meta.url).href;
  env.useBrowserCache = false;
  env.useWasmCache = false;
  if (msg.cache === "custom") {
    const cache = await caches.open(msg.cacheName);
    env.useCustomCache = true;
    env.customCache = {
      match: (req) => cache.match(req),
      put: async () => { throw new Error("spike: no writes to the custom cache"); },
    };
  }
  const wasm = env.backends.onnx.wasm;
  wasm.wasmPaths = msg.wasm;
  wasm.numThreads = 1;
  wasm.proxy = false;
  pool = msg.pool;
  tokenizer = await AutoTokenizer.from_pretrained(msg.modelId);
  model = await AutoModel.from_pretrained(msg.modelId, { dtype: msg.dtype, device: "wasm" });
  const session = model.sessions?.model ?? Object.values(model.sessions ?? {})[0];
  postMessage({
    type: "loaded",
    ms: performance.now() - t0,
    inputs: session?.inputNames ?? null,
    outputs: session?.outputNames ?? null,
    fetches: fetches.splice(0),
    crossOriginIsolated: globalThis.crossOriginIsolated ?? null,
    sab: typeof SharedArrayBuffer !== "undefined",
    hasGpu: Boolean(globalThis.navigator?.gpu),
  });
}

async function embed(msg) {
  const t0 = performance.now();
  const inputs = tokenizer(msg.texts, { padding: true, truncation: true, max_length: msg.tokens });
  // transformers.js truncates after adding the special tokens, so a truncated row loses its
  // final </s>; Python (tokenizers / sentence-transformers) keeps it. Put it back.
  const eos = BigInt(tokenizer.sep_token_id ?? tokenizer.eos_token_id ?? 2);
  {
    const [rows, seq] = inputs.input_ids.dims;
    const ids = inputs.input_ids.data;
    const am = inputs.attention_mask.data;
    for (let b = 0; b < rows; b++) {
      let n = 0;
      for (let s = 0; s < seq; s++) if (Number(am[b * seq + s])) n++;
      if (n === msg.tokens && ids[b * seq + n - 1] !== eos) ids[b * seq + n - 1] = eos;
    }
  }
  const needsTypes = model.sessions?.model?.inputNames?.includes("token_type_ids");
  if (needsTypes && !inputs.token_type_ids) {
    const { Tensor } = await import("./vendor/transformers.js");
    inputs.token_type_ids = new Tensor("int64", new BigInt64Array(inputs.input_ids.data.length), inputs.input_ids.dims);
  }
  const t1 = performance.now();
  const out = await model(inputs);
  const t2 = performance.now();
  const tokens = out.last_hidden_state ?? out.token_embeddings ?? out.logits;
  const [batch, seq, dims] = tokens.dims;
  const data = tokens.data;
  const mask = inputs.attention_mask.data;
  const vectors = [];
  const lengths = [];
  for (let b = 0; b < batch; b++) {
    const v = new Float32Array(dims);
    let count = 0;
    for (let s = 0; s < seq; s++) if (Number(mask[b * seq + s])) count++;
    lengths.push(count);
    if (pool === "cls") {
      v.set(data.subarray(b * seq * dims, b * seq * dims + dims));
    } else {
      for (let s = 0; s < seq; s++) {
        if (!Number(mask[b * seq + s])) continue;
        const off = (b * seq + s) * dims;
        for (let d = 0; d < dims; d++) v[d] += data[off + d];
      }
      for (let d = 0; d < dims; d++) v[d] /= count;
    }
    vectors.push(l2(v));
  }
  postMessage({ type: "embedded", id: msg.id, ms: t2 - t0, tokenizeMs: t1 - t0, inferMs: t2 - t1, vectors, lengths, seq });
}

onmessage = async ({ data: msg }) => {
  try {
    if (msg.type === "load") await load(msg);
    else if (msg.type === "embed") await embed(msg);
  } catch (e) {
    postMessage({ type: "error", id: msg.id, message: String(e?.message ?? e), stack: String(e?.stack ?? "").slice(0, 1500), fetches: fetches.splice(0) });
  }
};
postMessage({ type: "ready" });

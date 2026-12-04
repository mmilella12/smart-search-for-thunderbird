// ML spike driver: runs in the background page of a throwaway add-on in headless Thunderbird.
// Prints "[TEST] ..." lines (and "[TEST] MARK <label>" for the RAM sampler of run-spike.sh),
// ends with "[TEST] DONE".
const out = (text) => dump(`[TEST] ${text}\n`);
const mark = (label) => out(`MARK ${label} ${Date.now()}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (path) => messenger.runtime.getURL(path);
const json = async (path) => (await fetch(url(path))).json();
const fmt = (n, d = 1) => Number(n).toFixed(d);

const WASM = {
  asyncify: { mjs: url("vendor/ort/ort-wasm-simd-threaded.asyncify.mjs"), wasm: url("vendor/ort/ort-wasm-simd-threaded.asyncify.wasm") },
  plain: { mjs: url("vendor/ort/ort-wasm-simd-threaded.mjs"), wasm: url("vendor/ort/ort-wasm-simd-threaded.wasm") },
  jsep: { mjs: url("vendor/ort/ort-wasm-simd-threaded.jsep.mjs"), wasm: url("vendor/ort/ort-wasm-simd-threaded.jsep.wasm") },
};

function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

class EmbedWorker {
  constructor() {
    this.worker = new Worker(new URL("./embed-worker.js", import.meta.url), { type: "module" });
    this.waiting = new Map();
    this.next = 1;
    this.ready = new Promise((resolve, reject) => {
      this.onReady = resolve;
      this.worker.onerror = (e) => reject(new Error(`worker error: ${e.message} ${e.filename}:${e.lineno}`));
    });
    this.worker.onmessage = ({ data }) => {
      if (data.type === "ready") return this.onReady();
      const id = data.id ?? "load";
      const w = this.waiting.get(id);
      if (!w) return out(`unexpected message ${JSON.stringify(data).slice(0, 300)}`);
      this.waiting.delete(id);
      if (data.type === "error") w.reject(Object.assign(new Error(data.message), { stack: data.stack, fetches: data.fetches }));
      else w.resolve(data);
    };
  }
  call(message, id) {
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage(message);
    });
  }
  load(options) {
    return this.call({ type: "load", ...options }, "load");
  }
  embed(texts, tokens) {
    const id = this.next++;
    return this.call({ type: "embed", id, texts, tokens }, id);
  }
  terminate() {
    this.worker.terminate();
  }
}

async function embedAll(worker, texts, tokens, batch) {
  const vectors = [];
  const lengths = [];
  let ms = 0;
  for (let i = 0; i < texts.length; i += batch) {
    const r = await worker.embed(texts.slice(i, i + batch), tokens);
    vectors.push(...r.vectors);
    lengths.push(...r.lengths);
    ms += r.ms;
  }
  return { vectors, ms, lengths };
}

async function runModel(run, corpus) {
  out(`--- ${run.name}: ${run.modelId} dtype=${run.dtype} wasm=${run.wasm} pool=${run.pool}`);
  mark(`${run.name}:start`);
  const worker = new EmbedWorker();
  try {
    await worker.ready;
    const loaded = await worker.load({ modelId: run.modelId, dtype: run.dtype, wasm: WASM[run.wasm], pool: run.pool, cache: run.cache ?? "local", cacheName: run.cacheName });
    out(`load ${run.name}: ${fmt(loaded.ms, 0)} ms; inputs ${JSON.stringify(loaded.inputs)} outputs ${JSON.stringify(loaded.outputs)}; ` +
        `crossOriginIsolated=${loaded.crossOriginIsolated} SharedArrayBuffer=${loaded.sab} navigator.gpu=${loaded.hasGpu}; network fetches during load: ${loaded.fetches.length}` +
        (loaded.fetches.length ? ` ${JSON.stringify(loaded.fetches.slice(0, 5))}` : ""));
    mark(`${run.name}:loaded`);

    if (run.cosine !== false) {
      const ref = await json(`ref/ref-${run.ref}.json`);
      const docs = corpus.sentences.map((s) => ref.docPrefix + s).concat(corpus.mails.map((m) => ref.docPrefix + m.subject + "\n" + m.body));
      const queries = corpus.queries.map((q) => ref.queryPrefix + q.text);
      const d = await embedAll(worker, docs, 256, 8);
      const q = await embedAll(worker, queries, 256, 8);
      const cos = d.vectors.map((v, i) => cosine(v, ref.docs[i])).concat(q.vectors.map((v, i) => cosine(v, ref.queries[i])));
      const min = Math.min(...cos);
      const mean = cos.reduce((a, b) => a + b, 0) / cos.length;
      out(`cosine ${run.name} vs PyTorch: min ${fmt(min, 5)} mean ${fmt(mean, 5)} over ${cos.length} texts`);
      const nS = corpus.sentences.length;
      const nD = docs.length;
      const describe = (i) => (i < nS ? `sentence ${i}` : i < nD ? `mail ${i - nS} (${corpus.mails[i - nS].lang}, ${docs[i].length} chars, tokens ${d.lengths?.[i] ?? "?"})` : `query ${i - nD}`);
      const worst = cos.map((c, i) => [c, i]).sort((a, b) => a[0] - b[0]).slice(0, 4);
      out(`worst ${run.name}: ${worst.map(([c, i]) => `${fmt(c, 4)} ${describe(i)}`).join("; ")}; below 0.99: ${cos.filter((c) => c < 0.99).length}`);
      out(`realistic ${run.name}: ${corpus.mails.length + corpus.sentences.length} texts (avg ~770 chars mails) at <=256 tokens, batch 8: ` +
          `${fmt(d.ms / docs.length, 0)} ms/text, ${fmt((docs.length / d.ms) * 1000, 2)} texts/s`);
      // Sorted by length (less padding), batch 8.
      const order = docs.map((t, i) => [t.length, i]).sort((a, b) => a[0] - b[0]).map((x) => docs[x[1]]);
      const sorted = await embedAll(worker, order, 256, 8);
      out(`realistic-sorted ${run.name}: ${fmt(sorted.ms / docs.length, 0)} ms/text, ${fmt((docs.length / sorted.ms) * 1000, 2)} texts/s`);
      mark(`${run.name}:cosine`);
    }

    const tokensList = run.speedTokens ?? [128, 256, 512];
    const batches = run.speedBatches ?? [1, 4, 8];
    const long = corpus.long.map((m) => (run.docPrefix ?? "") + m.subject + "\n" + m.body);
    await worker.embed(long.slice(0, 1), 128); // warm-up
    for (const tokens of tokensList) {
      for (const batch of batches) {
        const texts = long.slice(0, 8);
        const t0 = performance.now();
        let infer = 0;
        let seq = 0;
        for (let i = 0; i < texts.length; i += batch) {
          const r = await worker.embed(texts.slice(i, i + batch), tokens);
          infer += r.inferMs;
          seq = r.seq;
        }
        const wall = performance.now() - t0;
        out(`speed ${run.name} tokens=${tokens} (seq ${seq}) batch=${batch}: ${fmt(wall / texts.length, 0)} ms/email ` +
            `(inference ${fmt(infer / texts.length, 0)}), ${fmt((texts.length / wall) * 1000, 2)} emails/s`);
      }
    }
    // Query latency: a short query, batch 1.
    const ql = [];
    for (const q of corpus.queries.slice(0, 6)) ql.push((await worker.embed([(run.queryPrefix ?? "") + q.text], 64)).ms);
    out(`query ${run.name}: ${ql.map((x) => fmt(x, 0)).join(", ")} ms`);
    mark(`${run.name}:speed`);
  } catch (e) {
    out(`ERROR ${run.name}: ${e.message}\n${e.stack}\nfetches: ${JSON.stringify(e.fetches ?? [])}`);
  } finally {
    worker.terminate();
    mark(`${run.name}:terminated`);
    await sleep(8000);
    mark(`${run.name}:after`);
  }
}

async function delivery(config, corpus) {
  out("--- delivery: Hugging Face from moz-extension://, Cache API, custom cache");
  const base = `https://huggingface.co/${config.delivery.modelId}/resolve/${config.delivery.revision}/`;
  try {
    const r = await fetch(base + "config.json");
    out(`config.json: status ${r.status} type ${r.type} redirected ${r.redirected} x-linked-etag=${r.headers.get("x-linked-etag")} etag=${r.headers.get("etag")}`);
  } catch (e) {
    out(`config.json fetch failed: ${e.message}`);
  }
  try {
    const r = await fetch(base + config.delivery.file, { headers: { Range: "bytes=0-1048575" } });
    const body = await r.arrayBuffer();
    out(`range: status ${r.status} type ${r.type} content-range=${r.headers.get("content-range")} x-linked-etag=${r.headers.get("x-linked-etag")} ` +
        `x-linked-size=${r.headers.get("x-linked-size")} bytes=${body.byteLength} final url host=${new URL(r.url).host}`);
  } catch (e) {
    out(`range fetch failed: ${e.message}`);
  }
  const cache = await caches.open("spike-models");
  if (config.delivery.fullDownload) {
    mark("download:start");
    try {
      const t0 = performance.now();
      const r = await fetch(base + config.delivery.file);
      const reader = r.body.getReader();
      const parts = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.byteLength;
      }
      const t1 = performance.now();
      const blob = new Blob(parts);
      parts.length = 0;
      const buffer = await blob.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", buffer);
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const t2 = performance.now();
      out(`download: ${fmt(got / 1e6)} MB in ${fmt((t1 - t0) / 1000)} s (${fmt(got / 1e6 / ((t1 - t0) / 1000))} MB/s); ` +
          `sha256 in ${fmt((t2 - t1) / 1000)} s: ${hex === config.delivery.sha256 ? "matches" : "MISMATCH " + hex}`);
      await cache.put(base + config.delivery.file, new Response(blob, { headers: { "content-length": String(blob.size) } }));
      out(`cache.put done in ${fmt((performance.now() - t2) / 1000)} s`);
    } catch (e) {
      out(`download failed: ${e.message}`);
    }
    mark("download:end");
  } else {
    const r = await fetch(url(`models/${config.delivery.modelId}/${config.delivery.file}`));
    await cache.put(base + config.delivery.file, new Response(await r.blob()));
  }
  for (const f of config.delivery.small) {
    const r = await fetch(url(`models/${config.delivery.modelId}/${f}`));
    await cache.put(base + f, new Response(await r.blob()));
  }
  out(`cache keys: ${(await cache.keys()).map((k) => k.url.slice(base.length)).join(", ")}`);
  // A Worker that loads from the custom cache: no network fetch expected.
  await runModel({ ...config.delivery.run, cache: "custom", cacheName: "spike-models", speedTokens: [256], speedBatches: [4] }, corpus);
  await caches.delete("spike-models");
}

async function trialML(config) {
  out("--- browser.trial.ml");
  try {
    out(`messenger.trial=${typeof messenger.trial} browser.trial=${typeof browser?.trial} ml=${typeof (messenger.trial ?? browser?.trial)?.ml}`);
    const perms = await messenger.permissions.getAll();
    out(`permissions: ${JSON.stringify(perms.permissions)}`);
    const ml = (messenger.trial ?? browser?.trial)?.ml;
    if (!ml) return;
    const t0 = performance.now();
    await ml.createEngine({ taskName: "feature-extraction", modelId: config.trialML.modelId, modelHub: "huggingface", dtype: "q8" });
    out(`createEngine ok in ${fmt(performance.now() - t0, 0)} ms`);
    const t1 = performance.now();
    const res = await ml.runEngine({ args: ["La fattura di marzo è stata pagata ieri."], options: { pooling: "cls", normalize: true } });
    out(`runEngine ok in ${fmt(performance.now() - t1, 0)} ms: ${JSON.stringify(res).slice(0, 200)}`);
  } catch (e) {
    out(`trial.ml failed: ${e.message}`);
  }
}

async function main() {
  const config = await json("spike-config.json");
  const corpus = await json("ref/corpus.json");
  out(`Thunderbird ${(await messenger.runtime.getBrowserInfo()).version}; hardwareConcurrency ${navigator.hardwareConcurrency}; ` +
      `crossOriginIsolated=${globalThis.crossOriginIsolated} SharedArrayBuffer=${typeof SharedArrayBuffer !== "undefined"} ` +
      `Float16Array=${typeof Float16Array !== "undefined"} navigator.gpu=${Boolean(navigator.gpu)} caches=${typeof caches}`);
  await sleep(3000);
  mark("baseline");
  for (const phase of config.phases) {
    if (phase === "models") for (const run of config.runs) await runModel(run, corpus);
    else if (phase === "delivery") await delivery(config, corpus);
    else if (phase === "trialml") await trialML(config);
  }
  out("DONE");
}

main().catch((e) => out(`DONE crashed: ${e.message}\n${e.stack}`));

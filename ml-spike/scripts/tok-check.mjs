// Shows the transformers.js truncation bug found by the spike: at max_length 256 it keeps <s> + 255
// tokens and drops the final </s>; Python (tokenizers, sentence-transformers) keeps <s> + 254 + </s>.
// Tokenizes mail 28 of the corpus with transformers.js (web bundle) in Node, files served from disk.
// Usage: node ml-spike/scripts/tok-check.mjs [$SPIKE_DATA]   (needs vendor-src/, models/, ref/corpus.json)
import fs from "node:fs";
import os from "node:os";
const root = process.argv[2] ?? process.env.SPIKE_DATA ?? `${os.homedir()}/Hack-week-tests/ml-spike`;
const T = await import(root + "/vendor-src/huggingface-transformers-4.3.2/package/dist/transformers.js");
const { env, AutoTokenizer } = T;
env.allowLocalModels = false;
env.useBrowserCache = false;
env.useCustomCache = true;
env.customCache = {
  match: async (req) => {
    const u = String(req.url ?? req);
    const m = u.match(/huggingface\.co\/(.+?)\/resolve\/[^/]+\/(.+)$/);
    const path = `${root}/models/${m[1]}/${m[2]}`;
    return fs.existsSync(path) ? new Response(fs.readFileSync(path)) : undefined;
  },
  put: async () => {},
};
const corpus = JSON.parse(fs.readFileSync(root + "/ref/corpus.json", "utf8"));
const tok = await AutoTokenizer.from_pretrained("ibm-granite/granite-embedding-107m-multilingual");
const m = corpus.mails[28];
const text = m.subject + "\n" + m.body;
const enc = tok(text, { truncation: true, max_length: 256, return_tensor: false });
const ids = Array.from(enc.input_ids, Number);
console.log(JSON.stringify({ n: ids.length, head: ids.slice(0, 8), tail: ids.slice(-6) }));
const full = Array.from(tok(text, { return_tensor: false }).input_ids, Number);
console.log(JSON.stringify({ full: full.length, tail: full.slice(-4) }));

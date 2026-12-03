// lib/text-search-worker.js: searchTexts() on a real (fake-indexeddb) index,
// and the Worker's message handler.
import "fake-indexeddb/auto";
import "../helpers/silence-console.mjs";
import { before, suite, test } from "node:test";
import assert from "node:assert/strict";
import { copyOf, keyOf, openIndex } from "../../lib/index-db.js";
import { searchTexts } from "../../lib/text-search-worker.js";
import { EXTRACTOR_VERSION } from "../../lib/body.js";

const inbox = { id: "a1:/Inbox", accountId: "a1", path: "/Inbox" };
const header = (name) => ({ headerMessageId: `${name}@x`, size: 100, date: "2024-01-01T00:00:00Z", folder: inbox, subject: name });
const key = (name) => keyOf(header(name));
// The stored texts: name → fields of the texts record.
const TEXTS = {
  m0: { subject: "First", body: "the needle is here" },
  m1: { subject: "Needle in the subject", body: "x" },
  m2: { subject: "Second", body: "only haystack" },
  m3: { subject: "Secret", body: "decrypted needle", encrypted: true, decrypted: true },
  m4: { subject: "Files", body: "needle with files", attachments: 2, attachmentNames: ["a.pdf", "b.zip"] },
  m5: { subject: "Case", body: "Needle with a capital" },
  m6: { subject: "Weekly report", body: "needle in a report" },
  m7: { subject: "Nothing", body: "nothing to see" },
};
// Candidates, by rank: a message without a key (null), one without a text (m8), one not in the index at all.
const KEYS = [key("m0"), null, key("m2"), key("m8"), key("m3"), key("m4"), key("m5"), key("m6"), key("m7"), key("m1"), "a1\0unknown@x\x001"];
const RANK = Object.fromEntries(KEYS.map((k, rank) => [k, rank]));
const rankOf = (name) => RANK[key(name)];

let store;
before(async () => {
  store = await openIndex();
  const names = [...Object.keys(TEXTS), "m8", ...Array.from({ length: 40 }, (_, i) => `extra${i}`)];
  await store.addCopies(names.map((name) => copyOf(header(name))));
  const record = (name, fields) => ({
    key: key(name), v: EXTRACTOR_VERSION, subject: "", body: "", encrypted: false, decrypted: false, attachments: 0, attachmentNames: [], ...fields,
  });
  await store.putTexts(Object.entries(TEXTS).map(([name, fields]) => record(name, fields)));
});

/** Adds the 40 extra texts (not candidates): the Worker then fetches the candidates one by one instead of reading every page. */
async function addExtraTexts() {
  const extra = Array.from({ length: 40 }, (_, i) => ({
    key: key(`extra${i}`), v: EXTRACTOR_VERSION, subject: "extra", body: "needle", encrypted: false, decrypted: false, attachments: 0,
  }));
  await store.putTexts(extra);
}

/** The store, recording which reading methods searchTexts() calls. `textKeys` may add keys that have no text. */
function spy(target, { extraKeys = [] } = {}) {
  const calls = [];
  const wrapped = new Proxy(target, {
    get(object, name) {
      const value = object[name];
      if (typeof value !== "function") return value;
      return async (...args) => {
        calls.push(name);
        const result = await value.apply(object, args);
        return name === "textKeys" ? [...result, ...extraKeys].sort() : result;
      };
    },
  });
  return { store: wrapped, calls };
}

/** Runs searchTexts() and gathers what it posts. */
async function run(request, target = store) {
  const posted = [];
  await searchTexts(target, { keys: KEYS, mode: "substring", caseSensitive: false, ...request }, (message, transfer) => posted.push({ message, transfer }));
  const types = posted.map((p) => p.message.type);
  const batches = posted.filter((p) => p.message.type === "batch").map((p) => p.message);
  return {
    posted,
    types,
    coverage: posted.find((p) => p.message.type === "coverage")?.message,
    done: posted.find((p) => p.message.type === "done")?.message,
    hits: batches.flatMap((b) => b.hits).sort((a, b) => a.rank - b.rank),
    hitRanks: batches.flatMap((b) => b.hits.map((h) => h.rank)).sort((a, b) => a - b),
    checked: batches.flatMap((b) => [...b.checked]).sort((a, b) => a - b),
    decrypted: batches.reduce((sum, b) => sum + b.decrypted, 0),
  };
}

const ranks = (...names) => names.map(rankOf).sort((a, b) => a - b);

suite("searchTexts", () => {
  test("coverage first, then the hits and the checked ranks, then done", async () => {
    const r = await run({ query: "needle" });
    assert.equal(r.types[0], "coverage");
    assert.equal(r.types.at(-1), "done");
    assert.ok(r.types.slice(1, -1).every((type) => type === "batch") && r.types.length >= 3);
    assert.deepEqual([...r.coverage.uncovered], [1, 3, 10], "no key, no text, not in the index");
    assert.deepEqual(r.hitRanks, ranks("m0", "m1", "m3", "m4", "m5", "m6"));
    assert.deepEqual(r.checked, ranks("m2", "m7"));
    assert.equal(r.decrypted, 1);
    assert.deepEqual([...r.done.missing], []);
  });

  test("a hit carries what the page shows", async () => {
    const r = await run({ query: "needle" });
    const secret = r.hits.find((h) => h.rank === rankOf("m3"));
    assert.deepEqual(secret, {
      rank: rankOf("m3"), encrypted: true, decrypted: true, attachments: 0, attachmentNames: [],
      subject: [{ text: "Secret", hit: false }],
      snippets: [[{ text: "decrypted ", hit: false }, { text: "needle", hit: true }]],
    });
    const inSubject = r.hits.find((h) => h.rank === rankOf("m1"));
    assert.deepEqual(inSubject.subject, [{ text: "Needle", hit: true }, { text: " in the subject", hit: false }]);
    assert.deepEqual(inSubject.snippets, []);
    const files = r.hits.find((h) => h.rank === rankOf("m4"));
    assert.deepEqual([files.attachments, files.attachmentNames], [2, ["a.pdf", "b.zip"]]);
  });

  test("the arrays are posted as transferables", async () => {
    const { posted } = await run({ query: "needle" });
    for (const { message, transfer } of posted) {
      const array = message.uncovered ?? message.checked ?? message.missing;
      assert.ok(array instanceof Int32Array, message.type);
      assert.deepEqual(transfer, [array.buffer], message.type);
    }
  });

  test("filters: encrypted only, subject, attachment; combine; case; whole words", async () => {
    assert.deepEqual((await run({ query: "needle", filters: { encryptedOnly: true } })).hitRanks, ranks("m3"));
    assert.deepEqual((await run({ query: "needle", filters: { subject: "REPORT" } })).hitRanks, ranks("m6"));
    assert.deepEqual((await run({ query: "", filters: { hasAttachment: true } })).hitRanks, ranks("m4"));
    assert.deepEqual((await run({ query: "needle haystack", combine: "all" })).hitRanks, []);
    assert.deepEqual((await run({ query: "needle haystack", combine: "any" })).hitRanks, ranks("m0", "m1", "m2", "m3", "m4", "m5", "m6"));
    assert.deepEqual((await run({ query: "Needle", caseSensitive: true })).hitRanks, ranks("m1", "m5"));
    assert.deepEqual((await run({ query: "needl", mode: "word" })).hitRanks, []);
    assert.deepEqual((await run({ query: "needl", mode: "substring" })).hitRanks.length, 6);
  });

  test("every candidate with a text is answered once: as a hit or as checked", async () => {
    const r = await run({ query: "needle" });
    const answered = [...r.hitRanks, ...r.checked].sort((a, b) => a - b);
    assert.deepEqual(answered, ranks("m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"));
  });

  test("no candidate has a text: coverage and done only", async () => {
    const posted = [];
    await searchTexts(store, { keys: [null, key("m8")], query: "needle", mode: "substring", caseSensitive: false }, (m) => posted.push(m));
    assert.deepEqual(posted.map((m) => m.type), ["coverage", "done"]);
    assert.deepEqual([...posted[0].uncovered], [0, 1]);
  });

  test("most stored texts are candidates: every text is read in pages", async () => {
    const { store: spied, calls } = spy(store);
    const r = await run({ query: "needle" }, spied);
    assert.ok(calls.includes("textPage") && !calls.includes("getTexts"), calls.join());
    assert.equal(r.hitRanks.length, 6);
  });

  test("a text listed but gone when read is reported as missing (pages)", async () => {
    const ghost = KEYS[10];
    const { store: spied } = spy(store, { extraKeys: [ghost] });
    const r = await run({ query: "needle" }, spied);
    assert.deepEqual([...r.coverage.uncovered], [1, 3]);
    assert.deepEqual([...r.done.missing], [10]);
  });

  suite("few candidates among many texts", () => {
    before(addExtraTexts);

    test("the candidates are fetched one by one, same results", async () => {
      const { store: spied, calls } = spy(store);
      const r = await run({ query: "needle" }, spied);
      assert.ok(calls.includes("getTexts") && !calls.includes("textPage"), calls.join());
      assert.deepEqual(r.hitRanks, ranks("m0", "m1", "m3", "m4", "m5", "m6"));
      assert.deepEqual(r.checked, ranks("m2", "m7"));
      assert.equal(r.decrypted, 1);
    });

    test("a text listed but gone when read is reported as missing (one by one)", async () => {
      const { store: spied } = spy(store, { extraKeys: [KEYS[10]] });
      const r = await run({ query: "needle" }, spied);
      assert.deepEqual([...r.done.missing], [10]);
    });
  });
});

suite("the Worker's message handler", () => {
  test("a search request: the same messages, through postMessage", async () => {
    const posted = [];
    globalThis.postMessage = (message) => posted.push(message);
    try {
      await globalThis.onmessage({ data: { type: "search", keys: KEYS, query: "needle", mode: "substring", caseSensitive: false } });
    } finally {
      delete globalThis.postMessage;
    }
    assert.equal(posted[0].type, "coverage");
    assert.equal(posted.at(-1).type, "done");
    assert.equal(posted.filter((m) => m.type === "batch").flatMap((m) => m.hits).length, 6);
  });

  test("other messages are ignored; a failure is posted as an error", async () => {
    const posted = [];
    globalThis.postMessage = (message) => posted.push(message);
    try {
      await globalThis.onmessage({ data: { type: "something else" } });
      await globalThis.onmessage({ data: null });
      assert.deepEqual(posted, []);
      await globalThis.onmessage({ data: { type: "search", keys: KEYS, mode: "substring" } }); // no query
    } finally {
      delete globalThis.postMessage;
    }
    assert.equal(posted.length, 1);
    assert.equal(posted[0].type, "error");
    assert.equal(typeof posted[0].message, "string");
  });
});

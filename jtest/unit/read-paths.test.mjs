// readMessage() / analyzeMessage() (lib/reader.js): which reads Thunderbird is asked for, and what they cost.
// - plain read with decodeContent: false, text decoded by decodeRawContent() (plan, point 3)
// - placeholder subject ("...") → straight to the decrypting read (plan, point 2a)
// - time of each read and outcome in the stats (plan, point 1)
// The test that turns off the raw reads (Thunderbird without decodeContent) runs last: it changes the module's state.
import { test } from "node:test";
import assert from "node:assert/strict";
import "../helpers/silence-console.mjs";

const { readMessage, analyzeMessage, newReadStats, summarize, textRecord } = await import(new URL("../../lib/reader.js", import.meta.url));
const { log } = await import(new URL("../../lib/log.js", import.meta.url));

// --- Fake getFull --------------------------------------------------------------
const calls = []; // [id, decrypt, decodeContent]
let behaviours = new Map(); // id → {plain(options), decrypt()} each returning a tree or throwing
let refuseDecodeContent = false; // a Thunderbird whose schema does not know decodeContent
globalThis.messenger = {
  messages: {
    async getFull(id, options) {
      calls.push([id, options.decrypt, options.decodeContent]);
      if (refuseDecodeContent && "decodeContent" in options) {
        throw new Error('Type error for parameter options (Unexpected property "decodeContent") for messages.getFull.');
      }
      const behaviour = behaviours.get(id);
      return structuredClone(options.decrypt ? behaviour.decrypt() : behaviour.plain(options));
    },
  },
  messengerUtilities: { convertToPlainText: async (html) => html.replace(/<[^>]+>/g, " ").trim() },
};
const fail = (text = "Error reading message") => () => {
  throw new Error(text);
};
/** A plain read: raw (rawBody) when decodeContent is false, as Thunderbird 128.x+ does; decoded otherwise. */
const plainTree = (text, { status = "none", html = false } = {}) => (options) => ({
  contentType: "message/rfc822", decryptionStatus: status, headers: {},
  parts: [{
    contentType: html ? "text/html" : "text/plain",
    headers: { "content-type": [`${html ? "text/html" : "text/plain"}; charset=utf-8`], "content-transfer-encoding": ["base64"] },
    ...(options.decodeContent === false ? { rawBody: Buffer.from(text).toString("base64") } : { body: text }),
  }],
});
const skipped = () => ({ contentType: "message/rfc822", decryptionStatus: "skipped", headers: {}, parts: [{ contentType: "multipart/encrypted", headers: {} }] });
const decrypted = (text, subject) => () => ({
  contentType: "message/rfc822", decryptionStatus: "success", headers: {},
  parts: [{
    contentType: "multipart/mixed", headers: { "content-type": ['multipart/mixed; protected-headers="v1"'], ...(subject ? { subject: [subject] } : {}) },
    parts: [{ contentType: "text/plain", headers: {}, body: text }],
  }],
});
const notDecrypted = () => ({ contentType: "message/rfc822", decryptionStatus: "fail", headers: {} });
let nextId = 1;
function message(subject, behaviour, extra = {}) {
  const id = nextId++;
  behaviours.set(id, behaviour);
  return { id, subject, size: 2048, headerMessageId: `m${id}@x`, folder: { accountId: "a1", path: "/Inbox" }, ...extra };
}
const callsOf = (m) => calls.filter(([id]) => id === m.id).map(([, decrypt, decodeContent]) => (decrypt ? "decrypt" : `plain${decodeContent === false ? "-raw" : ""}`));

// --- Plain mail -------------------------------------------------------------------
test("plain mail: one raw plain read, text decoded here", async () => {
  const m = message("Hello", { plain: plainTree("caffè e fattura"), decrypt: fail() });
  const stats = newReadStats();
  const full = await readMessage(m, stats);
  assert.deepEqual(callsOf(m), ["plain-raw"]);
  assert.equal(full.parts[0].body, "caffè e fattura");
  assert.equal("rawBody" in full.parts[0], false);
  assert.equal(stats.plainMs.length, 1);
  assert.equal(stats.decryptMs.length, 0);
  assert.equal(stats.decryptingReads, 0);
  assert.deepEqual(stats.outcomes, { none: 1, success: 0, fail: 0 });
});

test("plain mail with an inline PGP block Thunderbird did not report: decrypting read too", async () => {
  const armored = "-----BEGIN PGP MESSAGE-----\n\nhQEMA\n-----END PGP MESSAGE-----";
  const m = message("Inline", { plain: plainTree(armored), decrypt: decrypted("the inline secret") });
  const full = await readMessage(m);
  assert.deepEqual(callsOf(m), ["plain-raw", "decrypt"]);
  assert.equal(full.decryptionStatus, "success");
});

test("inline PGP block Thunderbird cannot decrypt (status fail, no parts, as TB 140): the text around it is searched", async () => {
  const armored = "-----BEGIN PGP MESSAGE-----\n\nhQEMA1234\n-----END PGP MESSAGE-----";
  const m = message("Inline, no key", { plain: plainTree(`inlinebefore words\n${armored}\ninlineafter words`), decrypt: notDecrypted });
  const stats = newReadStats();
  const analysis = await analyzeMessage(m, stats);
  assert.deepEqual(callsOf(m), ["plain-raw", "decrypt"]);
  assert.match(analysis.body, /inlinebefore words/);
  assert.match(analysis.body, /inlineafter words/);
  assert.doesNotMatch(analysis.body, /BEGIN PGP|hQEMA/, "the block is not searched");
  assert.equal(analysis.encrypted, true);
  assert.equal(analysis.decrypted, false);
  assert.match(analysis.failReason, /keys locked or missing/);
  assert.equal(analysis.full.decryptionStatus, "fail");
  assert.deepEqual(stats.outcomes, { none: 0, success: 0, fail: 1 });
});

// --- Encrypted mail with a normal subject ----------------------------------------
test("encrypted, normal subject: plain read first (skipped), then the decrypting read", async () => {
  const m = message("Quarterly report", { plain: skipped, decrypt: decrypted("secret numbers") });
  const stats = newReadStats();
  const full = await readMessage(m, stats);
  assert.deepEqual(callsOf(m), ["plain-raw", "decrypt"]);
  assert.equal(full.decryptionStatus, "success");
  assert.equal(stats.decryptingReads, 1);
  assert.equal(stats.plainMs.length, 1);
  assert.equal(stats.decryptMs.length, 1);
  assert.deepEqual(stats.outcomes, { none: 0, success: 1, fail: 0 });
});

test("plain read fails, decrypting read works (malformed S/MIME)", async () => {
  const m = message("Signed", { plain: fail(), decrypt: decrypted("smime text") });
  const full = await readMessage(m);
  assert.deepEqual(callsOf(m), ["plain-raw", "decrypt"]);
  assert.equal(full.decryptionStatus, "success");
});

test("both reads fail: the decrypting read's error is thrown", async () => {
  const m = message("Offline", { plain: fail("plain error"), decrypt: fail("Error reading message 42") });
  await assert.rejects(readMessage(m), /Error reading message 42/);
});

// --- Placeholder subject (point 2a) ----------------------------------------------
for (const subject of ["...", "…", "[...]", "Encrypted Message", "p≡p"]) {
  test(`subject ${JSON.stringify(subject)}: only the decrypting read`, async () => {
    const m = message(subject, { plain: fail("must not be read"), decrypt: decrypted("protected body", "Real subject") });
    const stats = newReadStats();
    const analysis = await analyzeMessage(m, stats);
    assert.deepEqual(callsOf(m), ["decrypt"]);
    assert.equal(analysis.subject, "Real subject");
    assert.equal(analysis.body, "protected body");
    assert.equal(analysis.encrypted, true);
    assert.equal(analysis.decrypted, true);
    assert.equal(stats.plainMs.length, 0);
    assert.equal(stats.decryptingReads, 1);
    assert.deepEqual(stats.outcomes, { none: 0, success: 1, fail: 0 });
  });
}

test("placeholder subject, keys locked (status fail): one read, failReason", async () => {
  const m = message("...", { plain: fail("must not be read"), decrypt: notDecrypted });
  const stats = newReadStats();
  const analysis = await analyzeMessage(m, stats);
  assert.deepEqual(callsOf(m), ["decrypt"]);
  assert.match(analysis.failReason, /keys locked or missing/);
  assert.equal(analysis.encrypted, true);
  assert.equal(analysis.decrypted, false);
  assert.deepEqual(stats.outcomes, { none: 0, success: 0, fail: 1 });
  assert.equal(textRecord("k", m, analysis), null, "an undecrypted text is never stored");
});

test("placeholder subject, decrypting read throws: the plain read follows, as before (PGP/MIME without the key)", async () => {
  const m = message("...", { plain: skipped, decrypt: fail("Error reading message 7") });
  const stats = newReadStats();
  const full = await readMessage(m, stats);
  assert.deepEqual(callsOf(m), ["decrypt", "plain-raw"]);
  assert.equal(full.decryptionStatus, "fail");
  assert.match(full.failReason, /no matching secret key/);
  assert.match(full.thunderbirdError, /Error reading message 7/);
  assert.deepEqual(stats.outcomes, { none: 0, success: 0, fail: 1 });
  assert.equal(stats.decryptMs.length, 1);
  assert.equal(stats.plainMs.length, 1);
});

test("placeholder subject on a plain message, decrypting read throws: the plain tree is used", async () => {
  const m = message("...", { plain: plainTree("just dots in the subject"), decrypt: fail() });
  const stats = newReadStats();
  const analysis = await analyzeMessage(m, stats);
  assert.deepEqual(callsOf(m), ["decrypt", "plain-raw"]);
  assert.equal(analysis.body, "just dots in the subject");
  assert.equal(analysis.encrypted, false);
  assert.deepEqual(stats.outcomes, { none: 1, success: 0, fail: 0 });
});

test("placeholder subject on a plain message, decrypting read works: one read", async () => {
  const m = message("...", { plain: fail("must not be read"), decrypt: () => ({ ...plainTree("dots")({}), decryptionStatus: "none" }) });
  const analysis = await analyzeMessage(m);
  assert.deepEqual(callsOf(m), ["decrypt"]);
  assert.equal(analysis.body, "dots");
  assert.equal(analysis.encrypted, false);
});

test("placeholder subject, both reads fail: the decrypting read's error is thrown", async () => {
  const m = message("...", { plain: fail("plain error"), decrypt: fail("Error reading message 9") });
  await assert.rejects(readMessage(m), /Error reading message 9/);
  assert.deepEqual(callsOf(m), ["decrypt", "plain-raw"]);
});

// --- Measurements -----------------------------------------------------------------
test("analyzeMessage fills every measurement", async () => {
  const stats = newReadStats();
  await analyzeMessage(message("A", { plain: plainTree("<p>html body</p>", { html: true }), decrypt: fail() }, { size: 1000 }), stats);
  await analyzeMessage(message("B", { plain: plainTree("plain body"), decrypt: fail() }, { size: 3000 }), stats);
  await analyzeMessage(message("...", { plain: fail(), decrypt: decrypted("x") }, { size: undefined }), stats);
  assert.equal(stats.readMs.length, 3);
  assert.equal(stats.extractMs.length, 3);
  assert.equal(stats.textChars.length, 3);
  assert.deepEqual(stats.sizes, [1000, 3000], "a message without a size adds none");
  assert.equal(stats.htmlParts, 1);
  assert.equal(stats.plainMs.length, 2);
  assert.equal(stats.decryptMs.length, 1);
  assert.ok(stats.readMs.every((ms) => ms >= 0) && stats.plainMs.every((ms) => ms >= 0));
});

test("no stats object: nothing is measured, nothing breaks", async () => {
  const analysis = await analyzeMessage(message("C", { plain: plainTree("ok"), decrypt: fail() }));
  assert.equal(analysis.body, "ok");
});

test("summarize: average, nearest-rank p95, maximum; null for no values", () => {
  assert.equal(summarize([]), null);
  assert.deepEqual(summarize([5]), { avg: 5, p95: 5, max: 5 });
  const values = Array.from({ length: 100 }, (_, i) => 100 - i); // 100 … 1, unsorted on purpose
  assert.deepEqual(summarize(values), { avg: 50.5, p95: 95, max: 100 });
  assert.deepEqual(summarize([10, 2, 33]), { avg: 15, p95: 33, max: 33 }, "numeric sort, not string sort");
});

test("newReadStats: fresh objects every time", () => {
  const a = newReadStats();
  a.plainMs.push(1);
  a.outcomes.none++;
  assert.deepEqual(newReadStats(), {
    decryptingReads: 0, plainMs: [], decryptMs: [], outcomes: { none: 0, success: 0, fail: 0 },
    readMs: [], extractMs: [], textChars: [], sizes: [], htmlParts: 0,
  });
});

// --- Thunderbird without decodeContent (last: it changes the module's state) ------
test("a read error in the plain read does not turn the raw reads off", async () => {
  const m = message("Broken", { plain: fail("Error reading message 77"), decrypt: fail("Error reading message 77") });
  await assert.rejects(readMessage(m));
  const next = message("Fine", { plain: plainTree("still raw"), decrypt: fail() });
  await readMessage(next);
  assert.deepEqual(callsOf(next), ["plain-raw"]);
});

test("Thunderbird refuses decodeContent: plain read again without it, once logged, never asked again", async () => {
  refuseDecodeContent = true;
  const entries = [];
  const unsubscribe = log.subscribe((entry) => entry && entries.push(entry));
  // Several reads at once (the text index, a live search) are all refused: one log line still.
  const first = ["", " b", " c", " d"].map((suffix) => message(`Old Thunderbird${suffix}`, { plain: plainTree(`decoded by Thunderbird${suffix}`), decrypt: fail() }));
  const fulls = await Promise.all(first.map((m) => readMessage(m)));
  for (const m of first) assert.deepEqual(callsOf(m), ["plain-raw", "plain"], m.subject);
  assert.equal(fulls[0].parts[0].body, "decoded by Thunderbird");
  const second = message("Old Thunderbird 2", { plain: plainTree("again"), decrypt: fail() });
  await readMessage(second);
  assert.deepEqual(callsOf(second), ["plain"]);
  unsubscribe();
  assert.equal(entries.filter((e) => /decodeContent/.test(e.text)).length, 1);
});

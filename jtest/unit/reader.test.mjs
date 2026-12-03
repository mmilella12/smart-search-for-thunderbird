// lib/reader.js: reading one message (plain read first, decrypting read only
// for encrypted mail), what is extracted from it, and the record the text
// index stores. The messages here have a real subject (not a placeholder),
// so the plain read always comes first.
import "../helpers/silence-console.mjs";
import { beforeEach, suite, test } from "node:test";
import assert from "node:assert/strict";
import { analyzeMessage, readMessage, textRecord } from "../../lib/reader.js";
import { EXTRACTOR_VERSION } from "../../lib/body.js";
import { createFakeThunderbird, folder } from "../helpers/fake-thunderbird.mjs";
import { PGP_BLOCK, attachment, message, mixed, part, pgpEncrypted, protectedHeaders, text } from "../helpers/mime.mjs";

const inbox = folder("a1", "/Inbox");
let tb;
beforeEach(() => {
  tb = createFakeThunderbird({ accounts: [{ id: "a1", folders: [inbox] }], readDelayMs: 0 }).install();
});

/** A mail whose getFull() result is full(decrypt). */
const mail = (full, extra = {}) => tb.add({ headerMessageId: `m${tb.nextId}@x`, size: 100, folder: inbox, subject: "Hello", full, ...extra });
/** The `decrypt` option of each read of a mail, in order. */
const readsOf = (m) => tb.readLog.filter(([id]) => id === m.id).map(([, decrypt]) => decrypt);
/** A stats object; fields added to analyzeMessage() later are created on first use. */
const newStats = () => new Proxy({ decryptingReads: 0, readMs: [], extractMs: [], textChars: [] }, {
  get: (target, name) => (name in target || typeof name !== "string" ? target[name] : (target[name] = [])),
});

const plainTree = () => message([mixed(text("plain body"), attachment("application/pdf", "a.pdf"))], { decryptionStatus: "none" });
const skippedTree = () => message([mixed(text("public intro"), pgpEncrypted())], { decryptionStatus: "skipped" });
const decryptedTree = () => message([protectedHeaders("Secret subject", [text("secret body"), attachment("image/png", "b.png")])],
  { subject: "...", decryptionStatus: "success" });
const fails = (messageText) => () => {
  throw new Error(messageText);
};

suite("readMessage", () => {
  test("plain mail: one plain read, the tree as it is", async () => {
    const tree = plainTree();
    const m = mail(() => tree);
    const stats = newStats();
    assert.equal(await readMessage(tb.header(m), stats), tree);
    assert.deepEqual(readsOf(m), [false]);
    assert.equal(stats.decryptingReads, 0);
  });

  test("decryption skipped: a second, decrypting read", async () => {
    const m = mail((decrypt) => (decrypt ? decryptedTree() : skippedTree()));
    const stats = newStats();
    const full = await readMessage(tb.header(m), stats);
    assert.equal(full.decryptionStatus, "success");
    assert.equal(full.failReason, undefined);
    assert.deepEqual(readsOf(m), [false, true]);
    assert.equal(stats.decryptingReads, 1);
  });

  test("encrypted content Thunderbird did not report: a decrypting read too", async () => {
    for (const encrypted of [pgpEncrypted(), part("application/x-pkcs7-mime", { name: "smime.p7m" }), text(`x ${PGP_BLOCK}`)]) {
      const m = mail((decrypt) => (decrypt ? decryptedTree() : message([mixed(text("x"), encrypted)], { decryptionStatus: "none" })));
      assert.equal((await readMessage(tb.header(m))).decryptionStatus, "success");
      assert.deepEqual(readsOf(m), [false, true], encrypted.contentType);
    }
  });

  test("the decrypting read returns fail (a tree without parts): the plain read's tree, marked as failed, with a reason", async () => {
    const m = mail((decrypt) => (decrypt ? { contentType: "message/rfc822", decryptionStatus: "fail" } : skippedTree()));
    const full = await readMessage(tb.header(m));
    assert.equal(full.decryptionStatus, "fail");
    assert.equal(typeof full.failReason, "string");
    assert.ok(full.failReason.length > 0);
    assert.deepEqual(full.parts, skippedTree().parts, "the plain parts are kept (Thunderbird 140: text around an inline PGP block)");
  });

  test("the decrypting read throws after a plain read: the undecrypted tree, marked as failed", async () => {
    const original = skippedTree();
    const m = mail((decrypt) => {
      if (decrypt) throw new Error("Error reading message 7");
      return original;
    });
    const stats = newStats();
    const full = await readMessage(tb.header(m), stats);
    assert.equal(full.decryptionStatus, "fail");
    assert.equal(typeof full.failReason, "string");
    assert.equal(full.thunderbirdError, "Error reading message 7");
    assert.equal(full.parts, original.parts, "the parts of the plain read are kept");
    assert.equal(original.decryptionStatus, "skipped", "the plain read's tree is not changed");
    assert.equal(stats.decryptingReads, 1);
  });

  test("both reads throw: the error of the decrypting read", async () => {
    const m = mail((decrypt) => fails(decrypt ? "decrypting read failed" : "plain read failed")());
    const stats = newStats();
    await assert.rejects(readMessage(tb.header(m), stats), /decrypting read failed/);
    assert.deepEqual(readsOf(m), [false, true]);
    assert.equal(stats.decryptingReads, 1);
  });

  test("an unreadable message (both reads throw)", async () => {
    const m = mail(undefined, { readError: true });
    await assert.rejects(readMessage(tb.header(m)), /Error reading message/);
  });

  test("the plain read throws, the decrypting read works: the decrypted tree", async () => {
    const m = mail((decrypt) => (decrypt ? decryptedTree() : fails("malformed S/MIME")()));
    const full = await readMessage(tb.header(m));
    assert.equal(full.decryptionStatus, "success");
    assert.equal(full.thunderbirdError, undefined);
    assert.deepEqual(readsOf(m), [false, true]);
  });
});

suite("analyzeMessage", () => {
  test("plain mail: header subject, body, attachments, not encrypted", async () => {
    const tree = plainTree();
    const m = mail(() => tree);
    const analysis = await analyzeMessage(tb.header(m));
    assert.deepEqual(analysis, {
      full: tree, subject: "Hello", body: "plain body", encrypted: false, decrypted: false, attachments: 1, attachmentNames: ["a.pdf"],
      failReason: undefined,
    });
  });

  test("decrypted mail: the protected subject and the attachments inside", async () => {
    const m = mail((decrypt) => (decrypt ? decryptedTree() : skippedTree()), { subject: "..." });
    const analysis = await analyzeMessage(tb.header(m));
    assert.equal(analysis.subject, "Secret subject");
    assert.equal(analysis.body, "secret body");
    assert.equal(analysis.attachments, 1);
    assert.deepEqual(analysis.attachmentNames, ["b.png"]);
    assert.deepEqual([analysis.encrypted, analysis.decrypted, analysis.failReason], [true, true, undefined]);
  });

  test("decryption fails: encrypted, not decrypted, with a reason; the plain text around the ciphertext is searched", async () => {
    const m = mail((decrypt) => (decrypt ? { contentType: "message/rfc822", decryptionStatus: "fail" } : skippedTree()));
    const analysis = await analyzeMessage(tb.header(m));
    assert.deepEqual([analysis.encrypted, analysis.decrypted, analysis.body, analysis.subject, analysis.attachments],
      [true, false, "public intro", "Hello", 0]);
    assert.ok(analysis.failReason);
  });

  test("the decrypting read throws: only the plain text around the ciphertext is searched", async () => {
    const m = mail((decrypt) => (decrypt ? fails("no secret key")() : skippedTree()));
    const analysis = await analyzeMessage(tb.header(m));
    assert.deepEqual([analysis.encrypted, analysis.decrypted, analysis.body, analysis.attachments], [true, false, "public intro", 0]);
    assert.ok(analysis.failReason);
  });

  test("an inline PGP block still there after decryption: removed, the message counts as not decrypted", async () => {
    const inline = () => message([text(`Hi ${PGP_BLOCK} bye`)], { decryptionStatus: "none" });
    const m = mail(inline);
    const analysis = await analyzeMessage(tb.header(m));
    assert.deepEqual(readsOf(m), [false, true]);
    assert.equal(analysis.body, "Hi   bye");
    assert.deepEqual([analysis.encrypted, analysis.decrypted], [true, false]);
    assert.ok(analysis.failReason);
  });

  test("a decrypted message quoting an armored block: the block is removed, the message stays decrypted", async () => {
    const quoting = () => message([text(`My reply.\n> ${PGP_BLOCK}`)], { decryptionStatus: "success" });
    const m = mail((decrypt) => (decrypt ? quoting() : skippedTree()));
    const analysis = await analyzeMessage(tb.header(m));
    assert.equal(analysis.body, "My reply.\n>  ");
    assert.deepEqual([analysis.encrypted, analysis.decrypted, analysis.failReason], [true, true, undefined]);
  });

  test("stats: second reads, read and extraction times, text length", async () => {
    const stats = newStats();
    await analyzeMessage(tb.header(mail(plainTree)), stats);
    await analyzeMessage(tb.header(mail((decrypt) => (decrypt ? decryptedTree() : skippedTree()))), stats);
    assert.equal(stats.decryptingReads, 1);
    assert.equal(stats.readMs.length, 2);
    assert.equal(stats.extractMs.length, 2);
    assert.ok([...stats.readMs, ...stats.extractMs].every((ms) => typeof ms === "number" && ms >= 0));
    assert.deepEqual(stats.textChars, ["Hello".length + "plain body".length, "Secret subject".length + "secret body".length]);
  });

  test("without stats", async () => {
    assert.equal((await analyzeMessage(tb.header(mail(plainTree)))).body, "plain body");
  });
});

suite("textRecord", () => {
  const analysis = {
    full: {}, subject: "S", body: "B", encrypted: true, decrypted: true, attachments: 2, attachmentNames: ["a.pdf", "b.png"], failReason: undefined,
  };

  test("the record to store: the extracted text and the extractor version", () => {
    const before = Date.now();
    const record = textRecord("a1\0m@x\x00100", { headersOnly: false }, analysis);
    const { indexedAt, ...rest } = record;
    assert.deepEqual(rest, {
      key: "a1\0m@x\x00100", v: EXTRACTOR_VERSION, subject: "S", body: "B", encrypted: true, decrypted: true, attachments: 2,
      attachmentNames: ["a.pdf", "b.png"],
    });
    assert.ok(indexedAt >= before && indexedAt <= Date.now());
  });

  test("nothing to store: no key, not decrypted, or only the headers downloaded", () => {
    assert.equal(textRecord(null, {}, analysis), null);
    assert.equal(textRecord("k", {}, { ...analysis, decrypted: false, failReason: "keys locked" }), null);
    assert.equal(textRecord("k", { headersOnly: true }, analysis), null);
  });
});

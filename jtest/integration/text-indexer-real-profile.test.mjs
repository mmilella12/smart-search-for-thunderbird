// Text indexer changes for the real profile (tasks/indexing-real-profile-plan.md), on fake-indexeddb
// and a fake Thunderbird:
// - point 1: a log line on the speed of each pass (every minute and at the end), pauses for searches;
// - point 2a: a placeholder subject ("...") is read with one decrypting read;
// - point 2b: encrypted (placeholder) messages after the plain ones, before Junk/Trash;
// - point 2c: messages not decrypted remembered across restarts (meta "undecryptable"), tried again
//   after 7 days or when a search decrypts one of them; forgotten when gone or when the index is deleted.
// The tests share one database and run in order: each phase is a restart of the text indexer.
import "fake-indexeddb/auto";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import "../helpers/silence-console.mjs";

const lib = (path) => import(new URL(`../../lib/${path}`, import.meta.url));
const { openIndex, keyOf, copyOf } = await lib("index-db.js");
const { createTextIndexer } = await lib("text-indexer.js");
const { EXTRACTOR_VERSION } = await lib("body.js");
const { log } = await lib("log.js");

// --- Fake Thunderbird -------------------------------------------------------------
const inbox = { id: "a1:/Inbox", accountId: "a1", path: "/Inbox", name: "Inbox", specialUse: ["inbox"], subFolders: [] };
const trash = { id: "a1:/Trash", accountId: "a1", path: "/Trash", name: "Trash", specialUse: ["trash"], subFolders: [] };
const mail = []; // {id, headerMessageId, size, date, folder, subject, body, crypto?: "ok" | "fail" | "nokey"}
const calls = []; // [id, "plain" | "decrypt"] in the order getFull() is called
let readHook = null; // async (message) => {}: runs before a read returns
const header = ({ body, crypto, ...rest }) => ({ ...rest, folder: { ...rest.folder } });
globalThis.messenger = {
  accounts: { list: async () => [{ id: "a1", type: "imap", name: "A", rootFolder: { subFolders: [inbox, trash] } }] },
  messages: {
    async query({ folderId }) {
      const ids = [folderId].flat();
      return { id: null, messages: mail.filter((m) => ids.includes(m.folder.id)).map(header) };
    },
    async continueList() {
      throw new Error("one page only");
    },
    async abortList() {},
    async getFull(id, { decrypt, decodeContent }) {
      calls.push([id, decrypt ? "decrypt" : "plain"]);
      const m = mail.find((x) => x.id === id);
      await readHook?.(m);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const text = decodeContent === false
        ? { contentType: "text/plain", headers: { "content-type": ["text/plain; charset=utf-8"] }, rawBody: m.body }
        : { contentType: "text/plain", headers: {}, body: m.body };
      if (m.crypto && !decrypt) return { contentType: "message/rfc822", decryptionStatus: "skipped", headers: {}, parts: [{ contentType: "multipart/encrypted", headers: {} }] };
      if (m.crypto === "fail") return { contentType: "message/rfc822", decryptionStatus: "fail", headers: {} };
      if (m.crypto === "nokey") throw new Error(`Error reading message ${id}`);
      return { contentType: "message/rfc822", decryptionStatus: m.crypto ? "success" : "none", headers: {}, parts: [text] };
    },
  },
  idle: { setDetectionInterval() {}, queryState: async () => "active", onStateChanged: { addListener() {} } },
};
let nextId = 1;
function addMail(name, { folder = inbox, hour = 0, subject = `Subject ${name}`, crypto, body = `body of ${name}` } = {}) {
  const m = { id: nextId++, name, headerMessageId: `${name}@x`, size: 1000 + nextId, date: new Date(Date.UTC(2024, 0, 1, hour)).toISOString(),
    folder, subject, author: "A <a@x>", recipients: ["me@x"], ccList: [], bccList: [], body, crypto };
  mail.push(m);
  return m;
}
const byName = (name) => mail.find((m) => m.name === name);
const keyOfName = (name) => keyOf(header(byName(name)));
const readsOf = (name) => calls.filter(([id]) => id === byName(name).id).map(([, kind]) => kind);
const firstReadOrder = () => [...new Set(calls.map(([id]) => id))].map((id) => mail.find((m) => m.id === id).name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(test, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}
const entries = [];
log.subscribe((entry) => entry && entries.push(entry));
const logged = (pattern) => entries.filter((entry) => pattern.test(entry.text));

const store = await openIndex();
async function index() {
  await store.addCopies(mail.map((m) => copyOf(header(m))).filter(Boolean));
}
/** A text indexer as background.js creates it, started after "Thunderbird's start", run until its pass logged its end. */
async function runPass(texts, { start = true } = {}) {
  if (start) texts.start({ after: Promise.resolve() });
  await waitFor(() => texts.status().state === "ready", "the pass");
  await texts.settled();
  await sleep(30); // the end of the pass is logged after its last writes
}
const newTextIndexer = () => createTextIndexer({ log, store: () => store, delays: { start: 5 } });
const undecryptableKeys = async () => new Map((await store.getMeta("undecryptable")) ?? []);

// Inbox: two plain messages, two encrypted with a protected subject; Trash: one of each.
addMail("plain-old", { hour: 1 });
addMail("plain-new", { hour: 2 });
addMail("enc-new", { hour: 3, subject: "...", crypto: "ok", body: "secret new" });
addMail("enc-old", { hour: 0, subject: "...", crypto: "ok", body: "secret old" });
addMail("trash-plain", { hour: 5, folder: trash });
addMail("trash-enc", { hour: 4, folder: trash, subject: "...", crypto: "ok" });
// Not decryptable: keys locked (status "fail", placeholder subject), no key (Thunderbird throws, normal subject).
addMail("locked", { hour: 6, subject: "...", crypto: "fail" });
addMail("nokey", { hour: 7, subject: "Normal subject", crypto: "nokey" });
addMail("doomed", { hour: 8, subject: "...", crypto: "fail" }); // deleted later
await index();

let texts;
test("pass at startup: plain mail first (newest first), then encrypted, then Junk/Trash", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  texts = newTextIndexer();
  // Hold the last read, so that the pass is still running when a minute passes.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  readHook = (m) => (m.name === "trash-enc" ? held : undefined);
  texts.start({ after: Promise.resolve() });
  await waitFor(() => readsOf("trash-enc").length > 0, "the last read");
  await sleep(30);
  // Point 1: one line per minute while the pass runs.
  mock.timers.tick(60 * 1000);
  const minute = logged(/^Index: text index \(startup\): \d+ read in/);
  assert.equal(minute.length, 1, "one progress line after a minute");
  assert.match(minute[0].text, /\d+ read in \d+ s \([\d.]+\/s, 4 at a time\); encrypted \d+ % \(decrypting read (avg \d+ \/ p95 \d+ ms|none), \d+ not decrypted\); plain read avg \d+ \/ p95 \d+ ms; size avg \d+ \/ p95 \d+ KB; extraction avg [\d.]+ ms \(0 HTML parts\); paused for searches 0 s\./);
  release();
  readHook = null;
  await runPass(texts, { start: false });
  mock.timers.reset();
  // Point 2b: plain mail first, then encrypted (placeholder subject), then Trash (plain before encrypted
  // there too); newest first in each group. "nokey" is encrypted but has a normal subject: not known in advance.
  assert.deepEqual(firstReadOrder(),
    ["nokey", "plain-new", "plain-old", "doomed", "locked", "enc-new", "enc-old", "trash-plain", "trash-enc"]);
});

test("point 2a: a placeholder subject gets only the decrypting read; a normal one the plain read first", () => {
  for (const name of ["enc-new", "enc-old", "trash-enc", "locked", "doomed"]) assert.deepEqual(readsOf(name), ["decrypt"], name);
  for (const name of ["plain-new", "plain-old", "trash-plain"]) assert.deepEqual(readsOf(name), ["plain"], name);
  assert.deepEqual(readsOf("nokey"), ["plain", "decrypt"]);
});

test("point 1: the end of the pass logs its speed and the outcome of the reads", () => {
  const end = logged(/^Index: text index \(startup, end of the pass\): 9 read in/);
  assert.equal(end.length, 1);
  assert.deepEqual(end[0].details.outcomes, { none: 3, success: 3, fail: 3 });
  assert.equal(end[0].details.decryptingReads, 6);
  assert.match(end[0].text, /encrypted 67 % \(decrypting read avg \d+ \/ p95 \d+ ms, 3 not decrypted\)/);
  assert.equal(end[0].details.read, 9);
  assert.ok(end[0].details.sizeKB.avg >= 0 && end[0].details.plainReadMs.avg >= 0);
  const status = texts.status();
  assert.equal(status.texts, 6);
  assert.deepEqual(status.skippedBy, { readError: 0, notDecrypted: 3, headersOnly: 0, notListed: 0 });
});

test("point 2c: the messages not decrypted are saved in the meta record, with the time", async () => {
  const saved = await undecryptableKeys();
  assert.deepEqual([...saved.keys()].sort(), ["doomed", "locked", "nokey"].map(keyOfName).sort());
  for (const time of saved.values()) assert.ok(Date.now() - time < 60 * 1000);
  texts.stop();
});

test("restart: the messages not decrypted are not read again, and are counted as not decrypted", async () => {
  calls.length = 0;
  entries.length = 0;
  texts = newTextIndexer();
  await runPass(texts);
  assert.deepEqual(calls, [], "nothing read: the texts are stored, the others were not decrypted a moment ago");
  assert.deepEqual(texts.status().skippedBy, { readError: 0, notDecrypted: 3, headersOnly: 0, notListed: 0 });
  assert.equal(logged(/3 messages not decrypted at an earlier pass/).length, 1);
});

test("a search decrypts a message that could not be decrypted: every one not decrypted is read again", async () => {
  calls.length = 0;
  byName("locked").crypto = "ok"; // e.g. the Primary Password was entered
  const record = { key: keyOfName("locked"), v: EXTRACTOR_VERSION, subject: "Real", body: "unlocked", encrypted: true, decrypted: true, attachments: 0 };
  assert.equal(texts.storeFromSearch([record]), 1);
  assert.equal(logged(/a search decrypted a message that could not be decrypted before/).length, 1);
  await waitFor(() => readsOf("nokey").length > 0 && texts.status().state === "ready", "the rescan");
  await texts.settled();
  assert.deepEqual(readsOf("locked"), [], "the one the search decrypted is stored, not read");
  assert.deepEqual(readsOf("nokey"), ["plain", "decrypt"]);
  assert.deepEqual(readsOf("doomed"), ["decrypt"]);
  const saved = await undecryptableKeys();
  assert.deepEqual([...saved.keys()].sort(), ["doomed", "nokey"].map(keyOfName).sort(), "still not decryptable: remembered again");
  assert.equal((await store.getTexts([keyOfName("locked")]))[0].body, "unlocked");
});

test("a search that decrypts a message never seen as undecryptable changes nothing", async () => {
  calls.length = 0;
  const record = { key: keyOfName("enc-new"), v: EXTRACTOR_VERSION, subject: "x", body: "secret new", encrypted: true, decrypted: true, attachments: 0 };
  texts.storeFromSearch([record]);
  await sleep(50);
  await texts.settled();
  assert.deepEqual(calls, []);
  texts.stop();
});

test("after 7 days a message not decrypted is tried again; gone messages are forgotten", async () => {
  const saved = await undecryptableKeys();
  saved.set(keyOfName("nokey"), Date.now() - 8 * 24 * 3600 * 1000);
  await store.setMeta("undecryptable", [...saved]);
  mail.splice(mail.indexOf(byName("doomed")), 1); // deleted in Thunderbird
  calls.length = 0;
  texts = newTextIndexer();
  await runPass(texts);
  assert.deepEqual(readsOf("nokey"), ["plain", "decrypt"], "tried again");
  const after = await undecryptableKeys();
  assert.deepEqual([...after.keys()], [keyOfName("nokey")], "the deleted message is forgotten");
  assert.ok(Date.now() - after.get(keyOfName("nokey")) < 60 * 1000, "with the time of the new attempt");
  texts.stop();
});

test("a message decrypted at its new attempt leaves the meta record", async () => {
  byName("nokey").crypto = "ok";
  await store.setMeta("undecryptable", [[keyOfName("nokey"), Date.now() - 8 * 24 * 3600 * 1000]]);
  texts = newTextIndexer();
  await runPass(texts);
  assert.deepEqual([...(await undecryptableKeys()).keys()], []);
  assert.equal((await store.getTexts([keyOfName("nokey")]))[0].body, "body of nokey");
  texts.stop();
});

test("point 1: the time paused for searches is in the line at the end of the pass", async () => {
  addMail("late", { hour: 9 });
  await index();
  entries.length = 0;
  texts = newTextIndexer();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  readHook = (m) => (m.name === "late" ? held : undefined);
  texts.start({ after: Promise.resolve() });
  await waitFor(() => readsOf("late").length > 0, "the read");
  // A search starts while the read runs, and ends 1.1 s later: then the read ends, and the pass.
  const page = {};
  texts.setSearching(page, true);
  await sleep(1100);
  texts.setSearching(page, false);
  release();
  readHook = null;
  await runPass(texts, { start: false });
  const end = logged(/end of the pass/);
  assert.equal(end.length, 1);
  assert.equal(end[0].details.pausedSeconds, 1);
  assert.match(end[0].text, /paused for searches 1 s\./);
  texts.stop();
});

test("Delete index forgets the messages not decrypted: they are read again", async () => {
  byName("enc-old").crypto = "fail";
  await store.setMeta("undecryptable", [[keyOfName("enc-old"), Date.now()]]);
  texts = newTextIndexer();
  await runPass(texts);
  calls.length = 0;
  await store.clearAll(); // what indexer.reset() does, before its new first build
  await index();
  texts.reset({ after: Promise.resolve() });
  await waitFor(() => readsOf("enc-old").length > 0, "the read after Delete index");
  await texts.settled();
  assert.deepEqual(readsOf("enc-old"), ["decrypt"]);
  assert.deepEqual([...(await undecryptableKeys()).keys()], [keyOfName("enc-old")]);
  texts.stop();
});

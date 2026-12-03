// The header index (lib/indexer.js), the text index (lib/text-indexer.js) and
// the hybrid search (lib/search.js) together, on fake-indexeddb with a fake
// Thunderbird and a fake Worker running lib/text-search-worker.js.
// The tests share one mailbox and one index and run in order: each one starts
// from the state the previous ones left. After a failure the rest is skipped.
import "fake-indexeddb/auto";
import "../helpers/silence-console.mjs";
import { after, suite } from "node:test";
import assert from "node:assert/strict";
import { createFakeThunderbird, folder } from "../helpers/fake-thunderbird.mjs";
import { installFakeWorker } from "../helpers/fake-worker.mjs";
import { attachment, message, mixed, text } from "../helpers/mime.mjs";
import { clearTexts, deleteText, putRecord } from "../helpers/idb.mjs";
import { sequence, sleep } from "../helpers/steps.mjs";
import { copyOf, keyOf } from "../../lib/index-db.js";
import { log } from "../../lib/log.js";
import { createIndexer } from "../../lib/indexer.js";
import { createTextIndexer } from "../../lib/text-indexer.js";
import { resolveMessage, search } from "../../lib/search.js";
import { EXTRACTOR_VERSION } from "../../lib/body.js";

// --- The mailbox --------------------------------------------------------------------------
const folders = [
  folder("a1", "/Inbox", { name: "Inbox", specialUse: ["inbox"] }),
  folder("a1", "/Work", { name: "Work" }),
  folder("a1", "/Trash", { name: "Trash", specialUse: ["trash"] }),
];
// A second account, empty until the "candidates from the index" tests.
const folders2 = [folder("a2", "/Inbox", { name: "Inbox", specialUse: ["inbox"] })];
const tb = createFakeThunderbird({ accounts: [{ id: "a1", name: "A", folders }, { id: "a2", name: "B", folders: folders2 }] }).install();
const { mail, header } = tb;
const worker = installFakeWorker();
const step = sequence();

function addMail(i, extra = {}) {
  return tb.add({
    headerMessageId: `m${i}@x`, size: 1000 + i, date: new Date(Date.UTC(2024, 0, 1) + i * 3600e3).toISOString(),
    folder: folders[i % 2], subject: `Subject ${i}`, author: `P${i % 5} <p${i % 5}@x>`, recipients: ["me@x"], ccList: i % 3 ? [] : ["boss@x"],
    bccList: [], body: `Body of ${i}. ${i % 4 === 0 ? "needle here." : ""} words`, ...extra,
  });
}
/** Another copy of a mail (a Gmail label, a copy in another folder), with a new id. */
const copyMail = (m, extra = {}) => tb.add({ ...m, id: undefined, ...extra });

for (let i = 0; i < 40; i++) addMail(i);
addMail(100, { headerMessageId: "same@x", size: 10, body: "first needle" });
addMail(101, { headerMessageId: "same@x", size: 20, body: "second needle, longer", folder: folders[1] });
addMail(102, { crypto: "ok", subject: "...", body: "secret needle" });
addMail(103, { crypto: "fail", subject: "..." });
addMail(104, { readError: true });
addMail(105, { folder: folders[2], body: "trash needle" });
// Filler, so that folders are not tiny: a query per folder must cost less than listing everything.
for (let i = 1000; i < 2000; i++) addMail(i, { subject: `Filler ${i}`, body: `Filler ${i} words` });
const TOTAL = mail.length; // 1046

// --- The background page, wired as in background.js ------------------------------------------
let texts;
const indexer = createIndexer({
  log, onAdded: (messages) => texts.added(messages), onFirstBuild: () => texts.firstBuild(), delays: { eventCheck: 60 * 60 * 1000 },
});
texts = createTextIndexer({ log, store: () => indexer.store(), delays: { start: 50 } });
const listen = indexer.listen; // registered later, by the counters test
indexer.listen = () => {};
after(() => {
  indexer.stop();
  texts.stop();
});

let store;
let readsDuringBuild;
let firstQueries;

// The counts shown in the status line come from in-memory totals: they must equal a real count.
async function exactCounts(label) {
  texts.updateCount(); // background.js does it at every indexer status change
  await sleep(5);
  const totals = store.totals();
  const indexerStatus = indexer.status();
  const textStatus = texts.status();
  const real = await store.counts();
  assert.deepEqual(totals, real, `${label}: totals = real count`);
  for (const name of ["messages", "copies", "folders"]) assert.equal(indexerStatus[name], real[name], `${label}: status ${name}`);
  assert.equal(textStatus.texts, real.texts, `${label}: text status`);
  return real;
}
const afterEvent = async () => {
  await sleep(20);
  await indexer.settled();
  await texts.settled();
};

suite("header index and text index", () => {
  step("first build: the header index is built, the texts are read meanwhile", async () => {
    firstQueries = tb.queries.length;
    const started = indexer.start();
    texts.start({ after: started });
    await started;
    readsDuringBuild = tb.readLog.length;
    store = indexer.store();
    assert.ok(store);
  });

  step("header index: same Message-ID, different sizes = two messages", async () => {
    const counts = await store.counts();
    assert.equal(counts.messages, TOTAL);
    assert.equal(counts.copies, TOTAL);
    const keys = mail.filter((m) => m.headerMessageId === "same@x").map(keyOf);
    assert.equal(new Set(keys).size, 2);
  });

  step("first build: texts read while the list is built, each once, one listing, encrypted after plain, Junk/Trash last", async () => {
    await texts.settled();
    const firstReads = tb.readLog.slice(); // [id, decrypt] in order, from the start
    const status = texts.status();
    assert.equal(status.state, "ready");
    assert.equal(status.texts, TOTAL - 2); // not the undecryptable one, not the unreadable one
    assert.deepEqual(status.skippedBy, { readError: 1, notDecrypted: 1, headersOnly: 0, notListed: 0 });
    assert.ok(readsDuringBuild > 0 && readsDuringBuild < firstReads.length, `reading started during the header build (${readsDuringBuild})`);
    // Every message read once: the plain read (encrypted or unreadable ones also get a decrypting read),
    // or for a placeholder subject ("...": protected subject) only the decrypting read.
    const placeholder = (m) => m.subject === "...";
    const first = [...new Set(firstReads.map(([id]) => id))];
    assert.equal(first.length, TOTAL, "every message read");
    for (const m of mail) {
      const reads = firstReads.filter(([id]) => id === m.id).map(([, decrypt]) => (decrypt ? "decrypt" : "plain"));
      const expected = placeholder(m) ? ["decrypt"] : m.crypto || m.readError ? ["plain", "decrypt"] : ["plain"];
      assert.deepEqual(reads, expected, `reads of ${m.headerMessageId} (${m.subject})`);
    }
    // One listing: the header build's, one query per folder; the text index lists nothing.
    const listed = tb.queries.slice(firstQueries);
    assert.ok(!listed.some((q) => Array.isArray(q.folderId)), "no second listing of every folder");
    assert.deepEqual(listed.map((q) => q.folderId).sort(), ["a1:/Inbox", "a1:/Trash", "a1:/Work", "a2:/Inbox"]);
    // Order: Trash last; in each folder (folders are announced one after the other) the plain mail newest
    // first, then the encrypted mail (placeholder subject) newest first.
    const read = first.map((id) => mail.find((m) => m.id === id));
    assert.equal(read.findIndex((m) => m.folder.path === "/Trash"), read.length - 1, "Trash read last");
    for (const path of ["/Inbox", "/Work"]) {
      const inFolder = read.filter((m) => m.folder.path === path);
      const expected = [...inFolder].sort((a, b) => placeholder(a) - placeholder(b) || (a.date < b.date) - (a.date > b.date));
      assert.ok(inFolder.some(placeholder), `${path} holds an encrypted message`);
      assert.deepEqual(inFolder.map((m) => m.headerMessageId), expected.map((m) => m.headerMessageId),
        `${path}: plain mail newest first, then encrypted`);
    }
    // A startup with an index already built still lists, to find the missing texts.
    const startup = createTextIndexer({ log, store: () => store, delays: { start: 10 } });
    const queriesBefore = tb.queries.length;
    startup.start({ after: Promise.resolve() });
    await sleep(50);
    await startup.settled();
    startup.stop();
    assert.ok(tb.queries.slice(queriesBefore).some((q) => Array.isArray(q.folderId)), "a normal startup lists the messages");
    // Another pass reads nothing again (the failures wait for the next session).
    const before = tb.reads;
    texts.rescan("test");
    await sleep(20);
    await texts.settled();
    assert.equal(tb.reads, before);
  });

  step("counters: exact after the first build and after every kind of event", async () => {
    const built = await exactCounts("first build");
    assert.deepEqual(built, { messages: TOTAL, copies: TOTAL, folders: 4, texts: TOTAL - 2 });
    listen();
    // New mail: one message, one copy, its text.
    const fresh = addMail(5000, { folder: folders[0], body: "counted needle" });
    tb.fire("messages.onNewMailReceived", folders[0], { messages: [header(fresh)] });
    await afterEvent();
    let now = await exactCounts("new mail");
    assert.deepEqual(now, { ...built, messages: built.messages + 1, copies: built.copies + 1, texts: built.texts + 1 });
    // A copy in another folder (like a Gmail label): one more copy, same message, same text.
    const copy = copyMail(fresh, { folder: folders[1] });
    tb.fire("messages.onCopied", { messages: [header(fresh)] }, { messages: [header(copy)] });
    await afterEvent();
    now = await exactCounts("copy");
    assert.deepEqual(now, { ...built, messages: built.messages + 1, copies: built.copies + 2, texts: built.texts + 1 });
    // Move the copy to Trash: same counts.
    const before = header(copy);
    copy.folder = folders[2];
    copy.id = tb.nextId++;
    tb.fire("messages.onMoved", { messages: [before] }, { messages: [header(copy)] });
    await afterEvent();
    now = await exactCounts("move");
    assert.deepEqual(now, { ...built, messages: built.messages + 1, copies: built.copies + 2, texts: built.texts + 1 });
    // Delete both copies: the message and its text go.
    mail.splice(mail.indexOf(fresh), 1);
    mail.splice(mail.indexOf(copy), 1);
    tb.fire("messages.onDeleted", { messages: [header(fresh), header(copy)] });
    await afterEvent();
    now = await exactCounts("deletion");
    assert.deepEqual(now, built);
  });

  step("decrypted text is stored like plain text", async () => {
    const [record] = await store.getTexts([keyOf(mail.find((m) => m.crypto === "ok"))]);
    assert.equal(record.encrypted, true);
    assert.equal(record.decrypted, true);
    assert.equal(record.body, "secret needle");
    assert.equal(record.v, EXTRACTOR_VERSION);
  });

  step("differential: new mail is read first; a moved copy is not read again", async () => {
    const m = addMail(200, { body: "brand new needle" });
    await store.addCopies([copyOf(header(m))]); // as the indexer does before announcing it
    const before = tb.reads;
    texts.added([header(m)]);
    await texts.settled();
    assert.equal(tb.reads - before, 1);
    assert.ok((await store.getTexts([keyOf(m)]))[0]);
    // Gmail label / move: a new copy of a stored message is not read again.
    texts.added([{ ...header(m), folder: { ...folders[1] } }]);
    await texts.settled();
    assert.equal(tb.reads - before, 1);
    await store.removeCopies([copyOf(header(m)).key]);
    mail.pop();
  });

  step("a text for a message not in the list (yet) is dropped, and retried when it is added", async () => {
    const m = addMail(201, { body: "not listed yet" });
    texts.added([header(m)]);
    await texts.settled();
    assert.equal(texts.status().skippedBy.notListed, 1);
    assert.equal((await store.getTexts([keyOf(m)]))[0], undefined);
    await store.addCopies([copyOf(header(m))]);
    texts.added([header(m)]);
    await texts.settled();
    assert.equal(texts.status().skippedBy.notListed, 0);
    assert.ok((await store.getTexts([keyOf(m)]))[0]);
    await store.removeCopies([copyOf(header(m)).key]);
    mail.pop();
  });

  step("stale texts (older extractor): completed without a read when they can, else extracted again", async () => {
    const stale = mail.slice(0, 3).map(keyOf);
    const records = await store.getTexts(stale);
    // Version 2 added the attachment names: a version 1 text without attachments is completed as it
    // is; one with attachments, or without their number, is read again.
    // ("old": the body of the texts that must be read again; the one completed keeps its real body.)
    const old = records.map(({ attachmentNames, ...r }, i) => ({ ...r, v: 1, body: i === 0 ? r.body : "old" }));
    old[1].attachments = 1;
    delete old[2].attachments;
    await store.putTexts(old);
    assert.deepEqual((await store.staleTextKeys(EXTRACTOR_VERSION)).sort(), [...stale].sort());
    const reads = tb.readLog.length;
    const lines = [];
    const unsubscribe = log.subscribe((entry) => entry && lines.push(entry.text));
    texts.rescan("stale");
    await sleep(20);
    await texts.settled();
    unsubscribe();
    assert.deepEqual(await store.staleTextKeys(EXTRACTOR_VERSION), []);
    const [kept, ...reread] = await store.getTexts(stale);
    assert.deepEqual([kept.v, kept.body, kept.attachmentNames], [EXTRACTOR_VERSION, records[0].body, []], "completed, not read");
    for (const record of reread) assert.deepEqual([record.v, record.body === "old", record.attachmentNames], [EXTRACTOR_VERSION, false, []]);
    assert.deepEqual(tb.readLog.slice(reads).map(([id]) => id).sort(), [mail[1].id, mail[2].id].sort(), "only those two read");
    assert.ok(lines.some((line) => /, 1 of them completed without reading the message/.test(line)), lines.join("\n"));
  });

  step("paused while a search runs", async () => {
    const page = {};
    texts.setSearching(page, true);
    const m = addMail(300, { body: "paused needle" });
    await store.addCopies([copyOf(header(m))]); // as the indexer does before announcing it
    const before = tb.reads;
    texts.added([header(m)]);
    await sleep(30);
    assert.equal(tb.reads, before, "no read while searching");
    assert.equal(texts.status().state, "paused");
    texts.setSearching(page, false);
    await texts.settled();
    assert.equal(tb.reads - before, 1);
    assert.ok((await store.getTexts([keyOf(m)]))[0]);
  });

  step("texts from a search: validated, and only for known messages", async () => {
    assert.equal(texts.storeFromSearch([{ key: "x", subject: "", body: "", v: EXTRACTOR_VERSION - 1 }, null, 5]), 0);
    const known = keyOf(mail[5]);
    assert.equal(texts.storeFromSearch([{ key: known, subject: "s", body: "from search", v: EXTRACTOR_VERSION }]), 1);
    await texts.settled();
    assert.equal((await store.getTexts([known]))[0].body, "from search");
  });

  step("removing a message removes its text; orphans are cleaned", async () => {
    const m = mail.find((x) => x.headerMessageId === "m7@x");
    const key = keyOf(m);
    const locKey = `a1\0${m.folder.path}\0${m.headerMessageId}\0${m.size}`;
    const removed = await store.removeCopies([locKey]);
    assert.equal(removed.messages, 1);
    assert.equal((await store.getTexts([key]))[0], undefined);
    // An orphan text (should never happen): Verify & repair removes it.
    await putRecord("texts", { key: "a1\0ghost@x\x001", v: 1, subject: "", body: "" });
    assert.equal(await store.removeOrphanTexts(), 1);
    mail.splice(mail.indexOf(m), 1);
    await indexer.verify({ reason: "test" });
    await exactCounts("after Verify & repair");
    assert.equal(indexer.status().lastVerify.differences, 0);
  });

  step("textPage pages through every text in key order", async () => {
    const all = await store.textKeys();
    const seen = [];
    for (let after = null; ;) {
      const page = await store.textPage(after, 7);
      seen.push(...page.map((r) => r.key));
      if (page.length < 7) break;
      after = page.at(-1).key;
    }
    assert.deepEqual(seen, all);
  });
});

// --- Hybrid search ---------------------------------------------------------------------------
async function run(query, filters = {}, signal) {
  const results = [];
  let progress;
  for await (const r of search({ query, mode: "substring", caseSensitive: false, filters, signal, onProgress: (p) => (progress = p) })) {
    results.push({
      rank: r.rank, id: r.message.id, subject: r.subject, snippets: r.snippets, encrypted: r.encrypted, decrypted: r.decrypted,
      attachments: r.attachments, attachmentNames: r.attachmentNames,
    });
  }
  results.sort((a, b) => a.rank - b.rank);
  return { results, progress };
}
async function liveOnly(query, filters) {
  worker.mode = "construct";
  try {
    return await run(query, filters);
  } finally {
    worker.mode = "ok";
  }
}

suite("hybrid search", () => {
  step("same results as a search that reads everything live", async () => {
    for (const [query, filters] of [["needle", {}], ["needle", { includeJunkTrash: true }], ["body", { to: "boss" }], ["", { encryptedOnly: true }],
      ["needle", { inFolder: "work" }], ["subject 1", {}]]) {
      const live = await liveOnly(query, filters);
      const hybrid = await run(query, filters);
      assert.deepEqual(hybrid.results, live.results, `${query} ${JSON.stringify(filters)}`);
      assert.equal(live.progress.cached, 0);
      assert.ok(hybrid.progress.cached > 0, "some from the index");
      assert.equal(hybrid.progress.done, hybrid.progress.total);
    }
  });

  step("attachment names: the same live and from the text index; has:attachment keeps only those mails", async () => {
    const files = [
      addMail(450, { full: () => message([mixed(text("files needle"), attachment("application/pdf", "fattura.pdf"), attachment("image/png", "foto.png"))]) }),
      addMail(451, { body: "no files needle" }),
    ];
    await store.addCopies(files.map((m) => copyOf(header(m))));
    texts.added(files.map(header));
    await texts.settled();
    const [record] = await store.getTexts([keyOf(files[0])]);
    assert.deepEqual([record.attachments, record.attachmentNames], [2, ["fattura.pdf", "foto.png"]]);
    for (const filters of [{}, { hasAttachment: true }]) {
      const live = await liveOnly("needle", filters);
      const hybrid = await run("needle", filters);
      assert.deepEqual(hybrid.results, live.results, JSON.stringify(filters));
      assert.ok(hybrid.progress.cached > 0, "some from the index");
      const found = hybrid.results.find((r) => r.id === files[0].id);
      assert.deepEqual([found.attachments, found.attachmentNames], [2, ["fattura.pdf", "foto.png"]]);
      const plain = hybrid.results.find((r) => r.id === files[1].id);
      if (filters.hasAttachment) assert.deepEqual(hybrid.results.map((r) => r.id), [files[0].id]);
      else assert.deepEqual([plain.attachments, plain.attachmentNames], [0, []]);
    }
    await store.removeCopies(files.map((m) => copyOf(header(m)).key));
    mail.splice(mail.indexOf(files[0]), files.length);
  });

  step("only the messages without a text are read live", async () => {
    const before = tb.reads;
    const { progress } = await run("needle");
    // Two never cached, read live: the one not decrypted (subject "...": only the decrypting read)
    // and the unreadable one (plain read, then the decrypting read is tried too).
    assert.equal(progress.cached, progress.total - 2);
    assert.equal(tb.reads - before, 3);
  });

  step("the Worker fails: everything is read live, same results", async () => {
    const reference = await liveOnly("needle");
    worker.mode = "error";
    try {
      const failed = await run("needle");
      assert.deepEqual(failed.results, reference.results);
      assert.equal(failed.progress.done, failed.progress.total);
    } finally {
      worker.mode = "ok";
    }
  });

  step("a text removed during the search: its message is read live", async () => {
    const reference = await liveOnly("needle");
    // A text removed after the Worker listed the keys: its message must be read live.
    worker.beforeDeliver = async (message, request) => {
      if (message.type !== "coverage") return;
      await deleteText(request.keys.find((k, rank) => k && !message.uncovered.includes(rank)));
    };
    try {
      const dropped = await run("needle");
      assert.deepEqual(dropped.results, reference.results);
      assert.equal(dropped.progress.done, dropped.progress.total);
    } finally {
      worker.beforeDeliver = null;
    }
  });

  step("uploads: texts read live are sent to the background page", async () => {
    tb.uploads.length = 0;
    const m = addMail(400, { body: "uploaded needle" });
    await run("uploaded");
    assert.ok(tb.uploads.some((r) => r.key === keyOf(m) && r.body === "uploaded needle"));
    assert.ok(!tb.uploads.some((r) => r.key === keyOf(mail.find((x) => x.crypto === "fail"))), "undecryptable text never uploaded");
  });

  step("cancel stops the search", async () => {
    const controller = new AbortController();
    const results = [];
    tb.readHook = async () => sleep(5);
    try {
      const stream = search({ query: "body", mode: "substring", caseSensitive: false, signal: controller.signal });
      setTimeout(() => controller.abort(), 1);
      for await (const r of stream) results.push(r);
    } finally {
      tb.readHook = null;
    }
    // The stream ends (no hang, no error) once aborted.
  });

  step("filters only, without terms, and no filters at all", async () => {
    const { results } = await run("", { from: "P1" });
    assert.ok(results.length > 0 && results.every((r) => r.snippets.length === 0));
    await assert.rejects(run("", {}), /at least one word/);
    await assert.rejects(run("x", { inFolder: "nope" }), /No folder matches in:nope/);
  });
});

// --- Candidates from the index (instead of Thunderbird's listing) --------------------------------
const sources = []; // "index" or {listing: reason}, one per search
log.subscribe((entry) => {
  if (entry?.text?.startsWith("Candidates: from the saved index")) sources.push("index");
  else if (entry?.text?.startsWith("Candidates: from Thunderbird's listing")) sources.push({ listing: entry.text });
});
const prepare = (budgetMs = 1500) => (list) => indexer.prepareSearch({ folders: list, budgetMs });
async function runBoth(query, filters = {}, { mode = "substring", prepareIndex = prepare() } = {}) {
  const once = async (prepareFn) => {
    const raw = [];
    let progress;
    sources.length = 0;
    for await (const r of search({ query, mode, caseSensitive: false, filters, prepareIndex: prepareFn, onProgress: (p) => (progress = p) })) raw.push(r);
    raw.sort((a, b) => a.rank - b.rank);
    const results = raw.map((r) => ({
      rank: r.rank, key: `${r.message.headerMessageId}|${r.message.size}`, subject: r.subject, snippets: r.snippets,
      folders: r.folders.map((f) => `${f.accountId}${f.path}`), encrypted: r.encrypted, decrypted: r.decrypted,
      attachments: r.attachments, attachmentNames: r.attachmentNames,
    }));
    return { results, raw, progress, source: sources[0] };
  };
  return { listing: await once(undefined), index: await once(prepareIndex) };
}
const hoursAfterNewYear = (hours) => new Date(Date.UTC(2024, 0, 1) + hours * 3600e3);
const listingReason = (r) => (typeof r.index.source === "object" ? r.index.source.listing : `index (${r.index.source})`);

suite("candidates from the index", () => {
  step("mail that arrived without an event is found by the count check before the search", async () => {
    // A second account with mail, a Gmail-like label copy (same message in Inbox and Work), new mail in Work.
    for (let i = 0; i < 6; i++) addMail(600 + i, { folder: folders2[0], body: `second account needle ${i}` });
    const label = addMail(700, { folder: folders[0], body: "labelled twice needle" });
    copyMail(label, { folder: folders[1] });
    const fresh = addMail(701, { folder: folders[1], body: "arrived without an event needle" });
    const { index } = await runBoth("needle");
    assert.equal(index.source, "index", JSON.stringify(index.source));
    assert.ok(index.results.some((r) => r.key === `${fresh.headerMessageId}|${fresh.size}`), "the new message is found");
    assert.equal((await store.counts()).copies, mail.length);
  });

  step("index and listing give the same results, for every filter", async () => {
    const at = hoursAfterNewYear;
    const cases = [
      ["needle", {}], ["needle", { includeJunkTrash: true }], ["body", { to: "boss" }], ["body", { cc: "boss" }], ["body", { bcc: "me" }],
      ["", { from: "P1" }], ["", { encryptedOnly: true }], ["needle", { inFolder: "work" }], ["needle", { inFolder: "inbox" }],
      ["subject 1", {}], ["", { subject: "Subject 1" }], ["words", { subject: "subject 1" }],
      // Exact boundaries: message 5 is at fromDate (included), message 20 at toDate (excluded).
      ["body", { fromDate: at(5), toDate: at(20) }], ["", { toDate: at(3) }], ["needle", { fromDate: at(30) }],
      ["needle", { folderIds: ["a1:/Work"] }], ["needle", { folderIds: ["a1:/Trash", "a2:/Inbox"] }],
      ["needle", { excludeAccountIds: ["a2"] }], ["needle", { excludeAccountIds: ["a1"] }],
      ["labelled", {}], ["has:none", {}],
    ];
    for (const [query, filters] of cases) {
      for (const mode of ["substring", "word"]) {
        const { listing, index } = await runBoth(query, filters, { mode });
        const label = `${mode} ${query} ${JSON.stringify(filters)}`;
        assert.deepEqual(index.results, listing.results, label);
        assert.equal(index.source, "index", `${label}: ${JSON.stringify(index.source)}`);
        assert.equal(typeof listing.source, "object", label);
        for (const field of ["total", "done", "duplicates", "errors", "undecryptable"]) {
          assert.equal(index.progress?.[field], listing.progress?.[field], `${label}: ${field}`);
        }
      }
    }
  });

  step("dates that repeat (page fields without the year): same results from the index and the listing", async () => {
    const cases = [
      [{ dateParts: [{ unit: "day", from: 2, to: 3 }] }, (date) => date.getDate() >= 2 && date.getDate() <= 3],
      [{ dateParts: [{ unit: "monthDay", from: 102, to: 103 }] }, (date) => date.getMonth() === 0 && date.getDate() >= 2 && date.getDate() <= 3],
      [{ dateParts: [{ unit: "day", from: 25, to: 2 }] }, (date) => date.getDate() >= 25 || date.getDate() <= 2], // over the month end
      [{ fromDate: new Date(2024, 0, 1), dateParts: [{ unit: "day", from: 2, to: null }] }, (date) => date.getDate() >= 2],
    ];
    for (const [filters, wanted] of cases) {
      for (const query of ["needle", ""]) {
        const { listing, index } = await runBoth(query, filters);
        const label = `${query} ${JSON.stringify(filters)}`;
        assert.deepEqual(index.results, listing.results, label);
        assert.equal(index.source, "index", label);
        const all = (await runBoth(query, { fromDate: new Date(2000, 0, 1) })).listing.results.length; // a filter that keeps everything
        assert.ok(listing.results.length > 0 && listing.results.length < all, `${label}: narrows (${listing.results.length} of ${all})`);
        for (const r of listing.raw) assert.ok(wanted(new Date(r.message.date)), `${label}: ${r.message.date}`);
      }
    }
  });

  step("Gmail label copies are one candidate with all their folders", async () => {
    const { index } = await runBoth("labelled");
    assert.equal(index.results.length, 1);
    assert.deepEqual(index.results[0].folders, ["a1/Inbox", "a1/Work"]);
    assert.equal(index.progress.duplicates, 1);
  });

  step("results carry a light message without id; opening looks it up, also after a restart", async () => {
    await texts.settled(); // the text of the message added in this suite is stored
    const { index } = await runBoth('"labelled twice"');
    const [result] = index.raw;
    assert.equal(result.message.id, undefined, "found through the text index: no MessageHeader");
    assert.equal(result.message.folder.path, "/Inbox");
    let found = await resolveMessage(result.message, result.folders);
    const inInbox = mail.find((m) => m.headerMessageId === "m700@x" && m.folder.path === "/Inbox");
    assert.equal(found.id, inInbox.id);
    // A restart: every MessageHeader id changes. The light message still resolves.
    for (const m of mail) m.id += 10000;
    found = await resolveMessage(result.message, result.folders);
    assert.equal(found.id, inInbox.id);
    // Gone from Inbox: the copy in Work is used. Gone from both: null.
    mail.splice(mail.indexOf(inInbox), 1);
    found = await resolveMessage(result.message, result.folders);
    assert.equal(found.folder.path, "/Work");
    mail.splice(mail.findIndex((m) => m.headerMessageId === "m700@x"), 1);
    assert.equal(await resolveMessage(result.message, result.folders), null);
    // A MessageHeader is returned as it is.
    const real = found ?? mail[0];
    assert.equal(await resolveMessage(real), real);
  });

  step("a candidate read live is looked up first; a deleted one is reported, not read", async () => {
    // A message without a stored text is read live, with its real MessageHeader.
    const target = mail.find((m) => m.headerMessageId === "m4@x");
    const [text] = await store.getTexts([keyOf(target)]);
    await deleteText(keyOf(target));
    const before = tb.reads;
    const { index, listing } = await runBoth("needle");
    assert.deepEqual(index.results, listing.results);
    const readLive = index.raw.find((r) => r.message.headerMessageId === "m4@x");
    assert.equal(readLive?.message.id, target.id, "read live: the real MessageHeader");
    await store.putTexts([text]);
    // Deleted after the index check: the lookup finds nothing, the message counts as an error.
    const victim = mail.find((m) => m.crypto === "fail");
    const prepareThenDelete = async (list) => {
      const decision = await indexer.prepareSearch({ folders: list, budgetMs: 1500 });
      mail.splice(mail.indexOf(victim), 1);
      return decision;
    };
    const gone = (await runBoth("needle", {}, { prepareIndex: prepareThenDelete })).index;
    assert.equal(gone.source, "index");
    assert.equal(gone.progress.errors, listing.progress.errors + 1);
    assert.ok(tb.reads > before);
    mail.push(victim);
    await indexer.prepareSearch({ folders: [victim.folder], budgetMs: Infinity });
  });

  step("fallbacks to Thunderbird's listing: not asked, verifying, too slow, counts that differ", async () => {
    // No prepareIndex at all.
    assert.match((await runBoth("needle", {}, { prepareIndex: null })).index.source.listing, /not asked/);
    // The index is busy (Verify & repair).
    const verifying = indexer.verify({ reason: "test" });
    let r = await runBoth("needle");
    assert.match(listingReason(r), /the index is verifying/);
    assert.deepEqual(r.index.results, r.listing.results);
    await verifying;
    // The catch-up does not finish in time.
    addMail(800, { folder: folders[1], body: "late needle" });
    r = await runBoth("needle", {}, { prepareIndex: prepare(0) });
    assert.match(listingReason(r), /did not finish/);
    assert.ok(r.index.results.some((x) => x.key.startsWith("m800@x")), "the listing finds the new mail");
    await indexer.settled();
    // A folder whose count cannot be caught up (Thunderbird counts more than it lists).
    tb.countBias.set("a1:/Work", 40);
    r = await runBoth("needle");
    assert.match(listingReason(r), /still differ/);
    assert.deepEqual(r.index.results, r.listing.results);
    tb.countBias.clear();
    await indexer.prepareSearch({ folders: [folders[1]], budgetMs: Infinity });
  });

  step("a folder Thunderbird cannot count: its index copies are used", async () => {
    const getFolderInfo = tb.messenger.folders.getFolderInfo;
    tb.messenger.folders.getFolderInfo = async (id) => {
      if (id === "a2:/Inbox") throw new Error("NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE");
      return getFolderInfo(id);
    };
    let r;
    try {
      r = await runBoth("second account");
    } finally {
      tb.messenger.folders.getFolderInfo = getFolderInfo;
    }
    assert.equal(r.index.source, "index");
    assert.equal(r.index.results.length, 6);
  });

  step("new mail without a stored text yet: looked up with one query per folder, not one per message", async () => {
    const page = {};
    texts.setSearching(page, true); // no text read meanwhile
    for (let i = 0; i < 205; i++) addMail(3000 + i, { folder: folders[1], body: `bulk ${i} needle` });
    const query = tb.messenger.messages.query;
    const queries = [];
    tb.messenger.messages.query = (info) => {
      queries.push(info);
      return query(info);
    };
    let r;
    try {
      r = await runBoth("bulk");
    } finally {
      tb.messenger.messages.query = query;
    }
    const indexQueries = queries.slice(queries.findIndex((q) => Array.isArray(q.folderId)) + 1); // after the listing run
    assert.equal(r.index.source, "index", listingReason(r));
    assert.deepEqual(r.index.results, r.listing.results);
    assert.equal(r.index.results.length, 205);
    assert.ok(r.index.raw.every((x) => x.message.id !== undefined), "read live: real MessageHeaders");
    // Lookups have a date range (the catch-up of Work before the search only a start date).
    const lookups = indexQueries.filter((q) => q.toDate && !Array.isArray(q.folderId)).map((q) => q.folderId).sort();
    // Work: the old undecryptable message alone (the ~500 copies between are not worth returning), then the
    // new mail with the filler that has no text; Inbox: the unreadable message. Not one query per message (207).
    assert.deepEqual(lookups, ["a1:/Inbox", "a1:/Work", "a1:/Work"], JSON.stringify(lookups));
    assert.ok(!indexQueries.some((q) => q.headerMessageId), "no lookup one by one");
    texts.setSearching(page, false);
    await texts.settled();
    r = await runBoth("bulk");
    assert.equal(r.index.source, "index");
    const stored = new Set(await store.textKeys());
    const uncovered = mail.filter((m) => m.folder.path !== "/Trash" && !stored.has(keyOf(m)));
    // Never stored: the undecryptable and the unreadable message, and the text the "text removed" test deleted.
    assert.equal(uncovered.length, 3, JSON.stringify(uncovered.map((m) => m.headerMessageId)));
    assert.equal(r.index.progress.total - r.index.progress.cached, uncovered.length, "every bulk message from the text index");
  });

  step("no stored text at all: looking up would cost more than listing", async () => {
    // Delete index, text index still building.
    const saved = await store.textPage(null, 100000);
    await clearTexts();
    try {
      const r = await runBoth("needle");
      assert.match(listingReason(r), /no text in the index yet .*looking them up would take about \d+ ms, the listing \d+ ms/);
      assert.deepEqual(r.index.results, r.listing.results);
    } finally {
      await store.putTexts(saved);
    }
  });
});

// --- Rebuilds ----------------------------------------------------------------------------------
suite("rebuilds", () => {
  step("first build from an empty store: the same mail in several folders, and twice in one folder", async () => {
    const label = addMail(6000, { folder: folders[0], body: "label build needle" });
    const labelCopies = [label, copyMail(label, { folder: folders[1] }), copyMail(label, { folder: folders[2] })];
    const twin = addMail(6001, { folder: folders[1], body: "twin build" });
    const twinCopy = copyMail(twin); // same Message-ID and size in the same folder
    const rebuilt = indexer.reset();
    texts.reset({ after: rebuilt });
    await rebuilt;
    await sleep(50);
    await texts.settled();
    const real = await exactCounts("first build with label copies");
    assert.equal(real.messages, new Set(mail.map(keyOf)).size);
    assert.equal(real.copies, new Set(mail.map((m) => copyOf(header(m)).key)).size);
    assert.equal(real.copies, mail.length - 1, "the twin is one copy");
    const labelKey = keyOf(label);
    const records = await store.getMessages([labelKey]);
    assert.equal(records.size, 1);
    const located = (await store.folderLocations(folders.map((f) => `a1\0${f.path}`))).flat().filter((l) => l.message === labelKey);
    assert.deepEqual(located.map((l) => l.path).sort(), ["/Inbox", "/Trash", "/Work"]);
    assert.ok((await store.getTexts([labelKey]))[0], "the labelled message has its text");
    for (const m of [...labelCopies, twin, twinCopy]) mail.splice(mail.indexOf(m), 1);
    // addCopies() without reads: each call's result and the totals stay exact (not only after the end-of-build count).
    const known = new Set([labelKey]);
    const one = { ...header(label), headerMessageId: "blind@x", folder: { ...folders[0] } };
    const before = store.totals();
    let r = await store.addCopies([copyOf(one)], { newFolder: true, knownMessages: known });
    assert.equal(r.added.length, 1);
    assert.equal(r.messages, 1);
    assert.ok(known.has(keyOf(one)), "the new message key is known once committed");
    r = await store.addCopies([copyOf({ ...one, folder: { ...folders[1] } })], { newFolder: true, knownMessages: known });
    assert.equal(r.added.length, 1);
    assert.equal(r.messages, 0, "a second copy of a known message writes no messages record");
    assert.deepEqual(store.totals(), { ...before, messages: before.messages + 1, copies: before.copies + 2 });
    assert.deepEqual(store.totals(), await store.counts());
    await store.removeCopies([copyOf(one).key, copyOf({ ...one, folder: { ...folders[1] } }).key]);
  });

  step("adaptive reads: 8 at a time when Thunderbird is idle, 4 when in use", async () => {
    tb.readHook = () => sleep(3);
    const rebuildReads = async () => {
      tb.maxInFlight = 0;
      const rebuilt = indexer.reset();
      texts.reset({ after: rebuilt });
      await rebuilt;
      await texts.settled();
      return tb.maxInFlight;
    };
    try {
      tb.fire("idle.onStateChanged", "idle");
      assert.equal(await rebuildReads(), 8);
      tb.fire("idle.onStateChanged", "locked");
      assert.equal(await rebuildReads(), 8);
      tb.fire("idle.onStateChanged", "active");
      assert.equal(await rebuildReads(), 4);
    } finally {
      tb.readHook = null;
    }
  });

  step("Delete index: everything goes, then it is built again", async () => {
    const rebuilt = indexer.reset();
    texts.reset({ after: rebuilt });
    await rebuilt;
    assert.equal((await store.counts()).texts, 0);
    await sleep(50);
    await texts.settled();
    const counts = await store.counts();
    assert.equal(counts.messages, mail.length);
    assert.equal(counts.texts, mail.length - 2);
    await exactCounts("after Delete index");
  });
});

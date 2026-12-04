// Test driver, loaded by background.html in the COPY of the extension made by run.sh.
// Prints "[TEST] ok|FAIL|skip ..." lines and a last "[TEST] DONE ..." line. Phases (PHASES in run.sh):
// - generated: ~305 generated messages; header index, live vs text index vs index candidates,
//   delete/move, import without events, Verify & repair, the real search page (page-test.js).
// - corpus: the MIME fixtures of corpus/ against corpus/expected.json, live and from the text index.
// - crypto: S/MIME and OpenPGP messages that Thunderbird can decrypt (keys made by run.sh).
// - raw: every message of the profile read raw (decodeContent: false) and decoded by decodeRawContent(),
//   against Thunderbird's own decoding.
// - options: the real options page (options-test.js): Verify & repair, Delete index and its confirmation.
// Also checked: which reads lib/reader.js asks Thunderbird for (getFull() is wrapped), the
// undecryptable messages remembered in the meta record, and the speed line of the text pass.
import { resolveMessage, search } from "./lib/search.js";
import { log } from "./lib/log.js";
import { buildMatcher } from "./lib/matchers.js";
import { parseQuery } from "./lib/query.js";
import { keyOf, openIndex } from "./lib/index-db.js";
import { analyzeMessage } from "./lib/reader.js";
import {
  countAttachments, decodeRawContent, describeStructure, extractSubject, extractText, hasEncryptedContent, isPlaceholderSubject,
} from "./lib/body.js";

const out = (text) => dump(`[TEST] ${text}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let passed = 0;
let skipped = 0;
const check = (ok, text) => {
  if (ok) passed++;
  else failures++;
  out(`${ok ? "ok  " : "FAIL"} ${text}`);
  return ok;
};
const skip = (text) => {
  skipped++;
  out(`skip ${text}`);
};
async function waitFor(test, what, timeoutMs = 120000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const fetchExtension = (path) => fetch(messenger.runtime.getURL(path));

// --- Generated mail -----------------------------------------------------------
const crlf = (text) => text.replace(/\r?\n/g, "\r\n");
function eml({ id, date, from, to, cc, subject, text, html, attachment, raw }) {
  const head = [
    `Message-ID: <${id}>`, `Date: ${date.toUTCString()}`, `From: ${from}`, `To: ${to}`, cc ? `Cc: ${cc}` : null,
    `Subject: ${subject}`, "MIME-Version: 1.0",
  ].filter(Boolean);
  if (raw) return crlf(`${head.join("\n")}\n${raw}`);
  const parts = [];
  if (html) parts.push(`Content-Type: text/html; charset=utf-8\n\n${html}`);
  else parts.push(`Content-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: 8bit\n\n${text}`);
  if (attachment) {
    parts.push(`Content-Type: application/pdf; name="${attachment}"\nContent-Disposition: attachment; filename="${attachment}"\n`
      + `Content-Transfer-Encoding: base64\n\nJVBERi0xLjQKJcfsj6IKMSAwIG9iago8PD4+CmVuZG9iagp0cmFpbGVyCjw8Pj4KJSVFT0YK`);
  }
  if (parts.length === 1) return crlf(`${head.join("\n")}\n${parts[0]}\n`);
  return crlf(`${head.join("\n")}\nContent-Type: multipart/mixed; boundary="b1"\n\n`
    + parts.map((p) => `--b1\n${p}\n`).join("") + "--b1--\n");
}
function generated() {
  const list = [];
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < 300; i++) {
    const words = ["Lorem ipsum dolor sit amet", `numero ${i}`];
    if (i % 5 === 0) words.push("la fattura è allegata");
    if (i % 3 === 0) words.push("ci vediamo alla riunione\nalle 10:30");
    if (i % 11 === 0) words.push("PROJECT-X status update");
    if (i % 7 === 0) words.push("un caffè, grazie; caffeina no");
    const text = words.join(". ") + ".";
    list.push({
      folder: i % 10 === 0 ? "Archive2" : "Test",
      id: `msg${i}@example.com`,
      date: new Date(start + i * 3600 * 1000),
      from: `Person ${i % 7} <p${i % 7}@example.com>`,
      to: i % 2 ? "Me <me@example.com>" : "Team <team@example.com>",
      cc: i % 4 === 0 ? "Boss <boss@example.com>" : null,
      subject: i % 13 === 0 ? `Fattura ${i}` : `Message ${i}`,
      text,
      html: i % 4 === 1 ? `<html><body><p>${words.join("</p><p>")}</p></body></html>` : null,
      attachment: i % 6 === 0 ? `invoice-${i}.pdf` : null,
    });
  }
  // Same Message-ID, different size: two messages.
  list.push({ folder: "Test", id: "dup@example.com", date: new Date(start - 86400000), from: "A <a@example.com>", to: "me@example.com",
    subject: "Duplicate id", text: "alpha unique-one" });
  // (Thunderbird's import refuses a Message-ID already in the destination folder.)
  list.push({ folder: "Archive2", id: "dup@example.com", date: new Date(start - 2 * 86400000), from: "A <a@example.com>", to: "me@example.com",
    subject: "Duplicate id", text: "beta unique-two, with some more text to change the size" });
  // The same message in two folders (like a Gmail label): one candidate, two folders.
  for (const folder of ["Test", "Archive2"]) {
    list.push({ folder, id: "label@example.com", date: new Date(start - 3 * 86400000), from: "L <l@example.com>", to: "me@example.com",
      subject: "Labelled", text: "this one is labelled twice" });
  }
  // Encrypted to a key Thunderbird does not have: never cached, always read live.
  list.push({ folder: "Test", id: "pgp@example.com", date: new Date(start - 4 * 86400000), from: "P <p@example.com>", to: "me@example.com",
    subject: "...", raw: 'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="e1"\n\n'
      + "--e1\nContent-Type: application/pgp-encrypted\n\nVersion: 1\n\n"
      + '--e1\nContent-Type: application/octet-stream; name="encrypted.asc"\n\n'
      + "-----BEGIN PGP MESSAGE-----\n\nhQEMA1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh\n=abcd\n-----END PGP MESSAGE-----\n\n--e1--\n" });
  return list;
}

// --- Searches compared live vs from the text index ------------------------------
const SEARCHES = [
  { label: "fattura", text: "fattura" },
  { label: "phrase over a line break", text: '"riunione alle"' },
  { label: "whole word caffè", text: "caffè", mode: "word" },
  { label: "duplicate id one", text: "unique-one" },
  { label: "duplicate id two", text: "unique-two" },
  { label: "labelled", text: "labelled" },
  { label: "from + has:attachment", text: 'from:"Person 3" has:attachment lorem' },
  { label: "to: any recipient", text: "to:boss project-x" },
  { label: "cc:", text: "cc:boss fattura" },
  { label: "in:Archive2", text: "in:archive2 lorem" },
  { label: "date range", text: "after:2024-01-05 before:2024-01-08 lorem" },
  { label: "subject filter", text: "subject:fattura lorem" },
  { label: "filters only: is:encrypted", text: "is:encrypted" },
  { label: "case-sensitive", text: "PROJECT-X", caseSensitive: true },
  { label: "substring caff", text: "caff" },
  { label: "whole word caff", text: "caff", mode: "word" },
  { label: "subject: substring", text: "subject:fatt lorem" },
  { label: "subject: whole word", text: "subject:fatt lorem", mode: "word" },
  { label: "whole word fattura", text: "fattura", mode: "word" },
];
let api = null; // the background page's indexer and text indexer
const sources = []; // "index" / "listing: reason", one per search
const passLines = []; // the speed lines of the text passes ("Index: text index (...): N read in ...")
let rawFallbacks = 0; // lib/reader.js: "cannot return the raw content" (Thunderbird without decodeContent)
log.subscribe((entry) => {
  if (entry?.text?.startsWith("Candidates: from the saved index")) sources.push("index");
  else if (entry?.text?.startsWith("Candidates: from Thunderbird's listing")) sources.push(`listing: ${entry.text}`);
  else if (/^Index: text index \(.*\): \d+ read in/.test(entry?.text ?? "")) passLines.push(entry.text);
  else if (/cannot return the raw content/.test(entry?.text ?? "")) rawFallbacks++;
});

// Every getFull() call (lib/reader.js shares this background page's messenger), while `reads` is a list.
let reads = null;
function recordReads() {
  const getFull = messenger.messages.getFull.bind(messenger.messages);
  messenger.messages.getFull = async (id, options) => {
    const call = { id, decrypt: options?.decrypt !== false, raw: options?.decodeContent === false, error: null };
    reads?.push(call);
    try {
      return await getFull(id, options);
    } catch (error) {
      call.error = error?.message ?? String(error);
      throw error;
    }
  };
}
/** The reads of one message, e.g. "raw, decrypt (error)"; a refused decodeContent read is left out. */
const readsOf = (calls, id) => calls.filter((c) => c.id === id && !(c.raw && /decodeContent/.test(c.error ?? "")))
  .map((c) => `${c.decrypt ? "decrypt" : c.raw ? "raw" : "plain"}${c.error ? " (error)" : ""}`).join(", ");
async function runSearch({ text, mode = "substring", caseSensitive = false, index = false, budgetMs = 1500 }) {
  const { query, filters, problems } = parseQuery(text);
  if (problems.length) throw new Error(problems.join("; "));
  let last = null;
  const raw = [];
  const started = performance.now();
  sources.length = 0;
  const prepareIndex = index ? (folders) => api.indexer.prepareSearch({ folders, budgetMs }) : undefined;
  for await (const result of search({ query, mode, caseSensitive, combine: "all", filters, prepareIndex, onProgress: (p) => (last = p) })) {
    raw.push(result);
  }
  raw.sort((a, b) => a.rank - b.rank);
  // Results from the index have no MessageHeader id: compare by message key.
  const results = raw.map((result) => ({
    rank: result.rank, msg: `${result.message.headerMessageId}|${result.message.size}`, subject: result.subject, snippets: result.snippets,
    folders: result.folders.map((f) => f.path).sort(), encrypted: result.encrypted, decrypted: result.decrypted,
    attachments: result.attachments, attachmentNames: result.attachmentNames,
  }));
  return { results, raw, progress: last, ms: performance.now() - started, source: sources[0] };
}
const ids = (found) => found.results.map((r) => r.msg.slice(0, r.msg.lastIndexOf("|")));

// search() runs in this background page here, and runtime.sendMessage does not reach the
// sender's own listeners: the uploaded texts are handed over directly, or dropped (live checks).
let dropUploads = false;
function routeUploads(texts) {
  const sendMessage = messenger.runtime.sendMessage.bind(messenger.runtime);
  messenger.runtime.sendMessage = (message) => {
    if (message?.type !== "smartSearch.texts.store") return sendMessage(message);
    return Promise.resolve(dropUploads ? 0 : texts.storeFromSearch(message.records));
  };
}

async function folderNamed(root, name) {
  const fresh = await messenger.folders.get(root.id, true).catch(() => root);
  return (fresh.subFolders ?? []).find((f) => f.name === name) ?? messenger.folders.create(root.id, name);
}

// --- Phase 1: generated mail ------------------------------------------------------
async function phaseGenerated(root, hold) {
  const { indexer, texts } = api;
  // The empty profile's build at startup was a first build: from then on new mail is read at once.
  // Hold the text index (as a running search does) so that the first searches run live.
  texts.setSearching(hold, true);
  const folders = {};
  for (const name of ["Test", "Archive2"]) folders[name] = await folderNamed(root, name);
  const mail = generated();
  for (const [i, m] of mail.entries()) {
    try {
      await messenger.messages.import(new File([eml(m)], "m.eml", { type: "message/rfc822" }), folders[m.folder].id);
    } catch (error) {
      throw new Error(`import ${i} (${m.id}) failed: ${error} ${error?.message ?? ""}`);
    }
  }
  out(`imported ${mail.length} messages`);

  // Header index: imports fire no events, the count check finds them.
  await indexer.catchUp({ budgetMs: Infinity });
  await waitFor(async () => {
    await indexer.catchUp({ budgetMs: Infinity });
    const s = indexer.status();
    return s.state === "ready" && s.copies === mail.length ? s : null;
  }, "the header index", 120000).catch(() => {});
  const header = indexer.status();
  out(`header index: ${JSON.stringify({ state: header.state, messages: header.messages, copies: header.copies })}`);
  // 300 + 2 duplicates (different sizes) + 1 labelled (2 copies) + 1 PGP = 304 messages, 305 copies.
  check(header.messages === 304 && header.copies === 305, `header index has 304 messages / 305 copies (${header.messages} / ${header.copies})`);

  // Searches before the text index is built: all live.
  const store = await openIndex();
  check((await store.counts()).texts === 0, "no texts before the first pass");
  const live = {};
  for (const s of SEARCHES) live[s.label] = await runSearch(s);
  check(live.fattura.progress.cached === 0, "first search: nothing from the text index");
  out(`live search "fattura": ${live.fattura.results.length} found, ${live.fattura.progress.done} checked in ${live.fattura.ms.toFixed(0)} ms`);
  // The texts read live were sent to the background page.
  await sleep(500);
  await texts.settled();
  const afterLive = (await store.counts()).texts;
  check(afterLive === 303, `texts stored from live searches: ${afterLive} (303 expected: all but the PGP one)`);

  // Expectations on the live results.
  check(live["duplicate id one"].results.length === 1 && live["duplicate id two"].results.length === 1,
    "same Message-ID with different sizes: both messages found, separately");
  check(live.labelled.results.length === 1 && live.labelled.results[0].folders.length === 2, "labelled message: one result, two folders");
  check(live["filters only: is:encrypted"].results.length === 1 && live["filters only: is:encrypted"].results[0].decrypted === false,
    "is:encrypted alone lists the undecryptable message");
  check(live["phrase over a line break"].results.length === 100, `phrase across a line break: ${live["phrase over a line break"].results.length} (100 expected)`);
  check(live["whole word caffè"].results.length === 43, `whole word caffè: ${live["whole word caffè"].results.length} (43 expected)`);
  check(live["to: any recipient"].results.length === 7, `to:boss (Cc) project-x: ${live["to: any recipient"].results.length} (7 expected)`);
  check(live["from + has:attachment"].results.length === 7, `from + has:attachment: ${live["from + has:attachment"].results.length} (7 expected)`);
  check(live["in:Archive2"].results.length === 30, `in:archive2 lorem: ${live["in:Archive2"].results.length} (30 expected)`);
  check(live["subject filter"].results.length === 24, `subject:fattura lorem: ${live["subject filter"].results.length} (24 expected: 0, 13 … 299)`);
  check(live["substring caff"].results.length === 43 && live["whole word caff"].results.length === 0,
    `caff: substring ${live["substring caff"].results.length} (43 expected), whole word ${live["whole word caff"].results.length} (0 expected)`);
  check(live["subject: substring"].results.length === 24 && live["subject: whole word"].results.length === 0,
    `subject:fatt: substring ${live["subject: substring"].results.length} (24), whole word ${live["subject: whole word"].results.length} (0)`);
  check(live["whole word fattura"].results.length === live.fattura.results.length,
    `whole word fattura: ${live["whole word fattura"].results.length}, same as substring (${live.fattura.results.length})`);

  // Attachment names in the results: invoice-N.pdf for msgN (generated()).
  const withFiles = live["from + has:attachment"].results;
  const misnamed = withFiles.filter((r) => JSON.stringify(r.attachmentNames) !== JSON.stringify([`invoice-${r.msg.match(/^msg(\d+)@/)?.[1]}.pdf`]));
  check(withFiles.length > 0 && misnamed.length === 0, `attachment names in ${withFiles.length} live results: ${JSON.stringify(withFiles[0]?.attachmentNames)}`
    + (misnamed.length ? `; wrong: ${misnamed.slice(0, 3).map((r) => `${r.msg} ${JSON.stringify(r.attachmentNames)}`).join(", ")}` : ""));
  const noFiles = live.fattura.results.filter((r) => !r.attachments);
  check(noFiles.length > 0 && noFiles.every((r) => Array.isArray(r.attachmentNames) && r.attachmentNames.length === 0),
    `no attachments: an empty list of names (${noFiles.length} results)`);

  // Delete the index, let the text pass build it. Released only after the reset: released before,
  // the old pass would start reading the PGP message (the only one without a text) for nothing.
  passLines.length = 0;
  reads = [];
  const rebuilt = indexer.reset();
  texts.reset({ after: rebuilt });
  texts.setSearching(hold, false);
  await rebuilt;
  await waitFor(() => texts.status().state === "ready" && texts.status().texts > 0, "the text pass", 120000);
  await texts.settled();
  const passReads = reads;
  reads = null;
  const textStatus = texts.status();
  out(`text index: ${JSON.stringify(textStatus)}`);
  check(textStatus.texts === 303 && textStatus.skippedBy.notDecrypted === 1, "text pass: 303 texts, the PGP message skipped (not decrypted)");
  await checkPassReads(folders, passReads, store);

  // The same searches from the text index: identical results.
  for (const s of SEARCHES) {
    const cached = await runSearch(s);
    const same = JSON.stringify(cached.results) === JSON.stringify(live[s.label].results);
    check(same, `${s.label}: ${cached.results.length} found, same as live (${cached.progress.cached}/${cached.progress.total} from the index, `
      + `${cached.ms.toFixed(0)} ms vs ${live[s.label].ms.toFixed(0)} ms live)`);
    if (!same) out(`  live: ${JSON.stringify(live[s.label].results).slice(0, 600)}\n  index: ${JSON.stringify(cached.results).slice(0, 600)}`);
  }
  // Candidates from the index instead of Thunderbird's listing: identical results again.
  for (const s of SEARCHES) {
    const fromIndex = await runSearch({ ...s, index: true });
    const same = JSON.stringify(fromIndex.results) === JSON.stringify(live[s.label].results);
    check(same && fromIndex.source === "index", `index path, ${s.label}: ${fromIndex.results.length} found, same as live: ${same}`
      + ` (${fromIndex.source}; ${fromIndex.progress.cached}/${fromIndex.progress.total} from the text index, ${fromIndex.ms.toFixed(0)} ms)`);
    if (!same) out(`  live: ${JSON.stringify(live[s.label].results).slice(0, 600)}\n  index: ${JSON.stringify(fromIndex.results).slice(0, 600)}`);
  }
  const labelled = await runSearch({ text: "labelled", index: true });
  check(labelled.results.length === 1 && labelled.results[0].folders.length === 2 && labelled.raw[0].message.id === undefined,
    `index path: labelled message is one result with two folders, a light message (id ${labelled.raw[0]?.message.id})`);
  // Opening it: looked up in Thunderbird.
  let t = performance.now();
  const opened = await resolveMessage(labelled.raw[0].message, labelled.raw[0].folders);
  check(opened?.headerMessageId === "label@example.com" && Number.isInteger(opened.id),
    `resolveMessage: found the MessageHeader (id ${opened?.id}) in ${(performance.now() - t).toFixed(1)} ms`);
  // Lookup cost (sets MAX_INDEX_LOOKUPS): every light result of "lorem", one by one.
  const loremIndex = await runSearch({ text: "lorem", index: true });
  const light = loremIndex.raw.filter((r) => r.message.id === undefined).slice(0, 200);
  t = performance.now();
  let resolved = 0;
  for (const r of light) if (await resolveMessage(r.message, r.folders)) resolved++;
  const each = (performance.now() - t) / Math.max(light.length, 1);
  check(resolved === light.length, `lookups: ${resolved}/${light.length} resolved, ${each.toFixed(2)} ms each (folders of ~250 messages)`);
  out(`timing lorem: index path ${loremIndex.ms.toFixed(0)} ms vs listing ${(await runSearch({ text: "lorem" })).ms.toFixed(0)} ms`);

  const all = await runSearch({ text: "lorem" });
  check(all.progress.cached === all.progress.total - 1 || all.progress.cached === all.progress.total,
    `lorem: ${all.progress.cached} of ${all.progress.total} from the index`);

  // Changes: a deleted message takes its text with it; a moved one keeps it.
  const list = await messenger.messages.query({ folderId: folders.Test.id, headerMessageId: "msg1@example.com" });
  await messenger.messages.delete([list.messages[0].id], true);
  const moved = await messenger.messages.query({ folderId: folders.Test.id, headerMessageId: "msg2@example.com" });
  await messenger.messages.move([moved.messages[0].id], folders.Archive2.id);
  await sleep(1000);
  await indexer.catchUp({ budgetMs: Infinity });
  await sleep(1500);
  const after = await store.counts();
  check(after.messages === 303 && after.texts === 302, `after delete + move: ${after.messages} messages, ${after.texts} texts (303 / 302 expected)`);
  const movedSearch = await runSearch({ text: '"numero 2."' });
  check(movedSearch.results.length === 1 && movedSearch.results[0].folders[0].endsWith("Archive2")
    && movedSearch.progress.cached === movedSearch.progress.total - 1,
  `moved message found, in its new folder, with everything but the PGP message from the index (${movedSearch.progress.cached}/${movedSearch.progress.total})`);

  // Mail that arrives without an event (import): the count check finds it before the search.
  await messenger.messages.import(new File([eml({ id: "noevent@example.com", date: new Date(Date.UTC(2024, 6, 1)), from: "Q <q@example.com>",
    to: "me@example.com", subject: "No event", text: "noeventunique lorem" })], "m.eml"), folders.Test.id);
  const timedOut = await runSearch({ text: "noeventunique", index: true, budgetMs: 0 });
  check(/did not finish/.test(timedOut.source ?? "") && timedOut.results.length === 1,
    `catch-up timeout: Thunderbird's listing used, new mail found (${timedOut.source}; ${timedOut.results.length} found)`);
  await indexer.settled();
  await messenger.messages.import(new File([eml({ id: "noevent2@example.com", date: new Date(Date.UTC(2024, 6, 2)), from: "Q <q@example.com>",
    to: "me@example.com", subject: "No event 2", text: "noeventunique2 lorem" })], "m.eml"), folders.Test.id);
  const noEvent = await runSearch({ text: "noeventunique2", index: true });
  check(noEvent.source === "index" && noEvent.results.length === 1,
    `import without event: found through the index after the count check (${noEvent.source}; ${noEvent.results.length} found)`);

  // Verify & repair (called directly: its button may move off the search page): no differences after all that.
  const verified = await indexer.verify({ reason: "test" });
  check(verified.differences === 0, `Verify & repair: ${verified.differences} differences`);

  // The real search page: a new message (not indexed yet) is read live and its text uploaded.
  await messenger.messages.import(new File([eml({ id: "new@example.com", date: new Date(Date.UTC(2025, 0, 1)), from: "N <n@example.com>",
    to: "me@example.com", subject: "Brand new", text: "fattura newunique" })], "m.eml"), folders.Test.id);
  let pageResult = null;
  let optionsOpened = null; // the options page, opened by the page's "Index settings…" (options-test.js without #test)
  const pageDone = new Promise((resolve) => messenger.runtime.onMessage.addListener((m) => {
    if (m?.type === "test.pageDone") {
      pageResult = m;
      resolve();
    }
    if (m?.type === "test.optionsOpened") optionsOpened = m;
  }));
  // tabs.create() never answers if Thunderbird's main window is not ready: do not wait forever.
  const opening = messenger.tabs.create({ url: messenger.runtime.getURL("search/search.html") });
  const tab = await Promise.race([opening, sleep(60000).then(() => null)]);
  if (tab) await Promise.race([pageDone, sleep(240000)]);
  await sleep(1000);
  if (pageResult) {
    failures += pageResult.failures;
    passed += pageResult.passed;
    skipped += pageResult.skipped ?? 0;
  }
  check(Boolean(pageResult), `search page test finished (${pageResult ? `${pageResult.passed} ok, ${pageResult.failures} failed`
    : tab ? "no answer in 240 s" : "tabs.create() did not answer in 60 s"})`);
  if (pageResult) await waitFor(() => optionsOpened, "the options page", 30000).catch(() => {});
  check(Boolean(optionsOpened), `"Index settings…" opened the options page${optionsOpened ? ` (${optionsOpened.where})` : ": no answer in 30 s"}`);
  const [newHeader] = (await messenger.messages.query({ folderId: folders.Test.id, headerMessageId: "new@example.com" })).messages;
  const [newText] = await store.getTexts([keyOf(newHeader)]);
  check(Boolean(newText) && newText.body.includes("newunique"), "page search: the new message's text was uploaded and saved");
  if (tab) await messenger.tabs.remove(tab.id).catch(() => {});

  // Whole-word matching speed in SpiderMonkey: literal + boundary check vs lookbehind regex (information only).
  const WORD = String.raw`[\p{L}\p{M}\p{N}_]`;
  const lorem = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. "
    + "Il caffè è pronto, la riunione è alle 10:30 nella sala Verdi. Fattura numero 2024-118 allegata. ";
  const big = lorem.repeat(Math.ceil(25e6 / lorem.length));
  for (const [q, cs] of [["fattura", false], ["ut", false], ["caffè", false], ["invoice", false], ["e", false], ["Fattura", true]]) {
    const regex = new RegExp(`(?<!${WORD})(?:${q})(?!${WORD})`, cs ? "gu" : "giu");
    let started = performance.now();
    let n = 0;
    for (const _ of big.matchAll(regex)) n++;
    const old = performance.now() - started;
    started = performance.now();
    const hits = buildMatcher({ query: q, mode: "word", caseSensitive: cs }).find(big).length;
    const now = performance.now() - started;
    check(n === hits, `whole word ${JSON.stringify(q)} cs=${cs} on 25M chars: ${hits} hits, as the lookbehind regex (${n}); `
      + `lookbehind ${old.toFixed(0)} ms, matcher ${now.toFixed(0)} ms`);
  }

  // A result found through the index whose message was deleted since: opening it finds nothing.
  const doomed = await runSearch({ text: '"numero 6."', index: true }); // plain text (5 is HTML)
  const doomedMessage = doomed.raw[0]?.message;
  const real = await resolveMessage(doomedMessage, doomed.raw[0].folders);
  await messenger.messages.delete([real.id], true);
  await sleep(500);
  const goneAfter = await resolveMessage(doomedMessage, doomed.raw[0].folders);
  check(doomedMessage?.id === undefined && real && goneAfter === null, `deleted message: the light result resolves to null (${goneAfter})`);
}

/**
 * The reads of the first text pass over the generated mail (tasks/indexing-real-profile-plan.md):
 * one plain read per message, raw where Thunderbird has decodeContent; the PGP message (subject
 * "...") gets the decrypting read first. Then the undecryptable message remembered in the meta
 * record, and the speed line at the end of the pass.
 */
async function checkPassReads(folders, calls, store) {
  const plainRead = rawFallbacks ? "plain" : "raw";
  const headers = [];
  for (const folder of Object.values(folders)) {
    let page = await messenger.messages.list(folder.id);
    headers.push(...page.messages);
    while (page.id) {
      page = await messenger.messages.continueList(page.id);
      headers.push(...page.messages);
    }
  }
  const pgp = headers.find((h) => h.headerMessageId === "pgp@example.com");
  const read = headers.filter((h) => calls.some((c) => c.id === h.id));
  const wrong = read.filter((h) => h !== pgp && readsOf(calls, h.id) !== plainRead);
  check(read.length === 304 && wrong.length === 0, `text pass reads: ${read.length} messages read (304 expected, one copy each), `
    + `every plain one with a single ${plainRead} read`
    + (wrong.length ? `: ${wrong.length} others, e.g. ${wrong.slice(0, 5).map((h) => `${h.headerMessageId}: ${readsOf(calls, h.id)}`).join("; ")}` : ""));
  const pgpReads = pgp ? readsOf(calls, pgp.id) : "";
  check(pgpReads === "decrypt" || pgpReads === `decrypt (error), ${plainRead}`,
    `text pass reads: the PGP message with subject "..." is read decrypting first: ${pgpReads || "not read"}`);

  const remembered = (await store.getMeta("undecryptable")) ?? [];
  check(remembered.length === 1 && remembered[0][0] === keyOf(pgp) && Number.isFinite(remembered[0][1]),
    `undecryptable messages remembered (meta record): ${JSON.stringify(remembered.map(([key]) => key))}, the PGP message expected`);

  const end = passLines.find((line) => /end of the pass\): \d+ read in/.test(line));
  check(Number(end?.match(/\): (\d+) read in/)?.[1]) === 304, `speed line at the end of the pass, 304 read: ${end ?? (passLines.join(" | ") || "none")}`);
}

// --- Helpers for the corpus and crypto phases ---------------------------------------
/** LF → CRLF (bare LFs only), on bytes: the fixtures may hold 8-bit text. */
function toCrlf(bytes) {
  let extra = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10 && bytes[i - 1] !== 13) extra++;
  const result = new Uint8Array(bytes.length + extra);
  for (let i = 0, j = 0; i < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i - 1] !== 13) result[j++] = 13;
    result[j++] = bytes[i];
  }
  return result;
}
const latin1 = (bytes) => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return text;
};
const fromLatin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
/** `size` pseudo-random bytes as base64 in 76-char lines, `needle` (base64) at the start of a line in the middle. */
function bigBase64(size, needle) {
  const bytes = new Uint8Array(size);
  let x = 0x2545f491;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    bytes[i] = x & 0xff;
  }
  const inserted = fromLatin1(atob(needle));
  bytes.set(inserted, 57 * Math.floor(size / 2 / 57)); // 57 bytes = one 76-char line
  const text = btoa(latin1(bytes));
  return text.match(/.{1,76}/g).join("\r\n");
}
async function importFile(bytes, name, folderId) {
  await messenger.messages.import(new File([bytes], name, { type: "message/rfc822" }), folderId);
}
async function headerOf(folderId, headerMessageId) {
  const { messages } = await messenger.messages.query({ folderId, headerMessageId });
  return messages[0] ?? null;
}
const queryOf = (q) => (typeof q === "string" ? { q, mode: "substring" } : { mode: "substring", ...q });
const label = ({ q, mode }) => `${JSON.stringify(q)}${mode === "word" ? " (whole word)" : ""}`;

/** Holds the text index and drops the texts searches upload: every search reads live. */
function liveOnly(hold, on) {
  dropUploads = on;
  api.texts.setSearching(hold, on);
}

// --- Phase 2: MIME fixtures (corpus/*.eml) ---------------------------------------
async function phaseCorpus(root, hold) {
  const { indexer, texts } = api;
  const spec = await (await fetchExtension("corpus/expected.json")).json();
  const folder = await folderNamed(root, spec.folder);
  const where = `in:${spec.folder}`;
  liveOnly(hold, true);
  for (const m of spec.messages) {
    let bytes = toCrlf(new Uint8Array(await (await fetchExtension(`corpus/${m.file}`)).arrayBuffer()));
    if (m.fill) bytes = fromLatin1(latin1(bytes).replace(m.fill.marker, bigBase64(m.fill.bytes, m.fill.needle)));
    await importFile(bytes, m.file, folder.id);
  }
  out(`corpus: imported ${spec.messages.length} fixtures into ${spec.folder}`);
  await indexer.catchUp({ budgetMs: Infinity });

  // Live: what the reader extracts, and every query.
  const headers = {};
  const live = {};
  for (const m of spec.messages) {
    const header = (headers[m.file] = await headerOf(folder.id, m.messageId));
    if (!check(Boolean(header), `corpus ${m.file}: imported (${m.messageId})`)) continue;
    const a = await analyzeMessage(header);
    const problems = [];
    if (a.subject !== m.subject) problems.push(`subject ${JSON.stringify(a.subject)}, expected ${JSON.stringify(m.subject)}`);
    if (a.attachments !== m.attachments) problems.push(`${a.attachments} attachments, expected ${m.attachments}`);
    if (m.attachmentNames && JSON.stringify(a.attachmentNames) !== JSON.stringify(m.attachmentNames)) {
      problems.push(`attachment names ${JSON.stringify(a.attachmentNames)}, expected ${JSON.stringify(m.attachmentNames)}`);
    }
    if (a.encrypted !== m.encrypted || a.decrypted !== m.decrypted) {
      problems.push(`encrypted ${a.encrypted} / decrypted ${a.decrypted}, expected ${m.encrypted} / ${m.decrypted}`);
    }
    if (m.maxBodyChars && a.body.length > m.maxBodyChars) problems.push(`${a.body.length} chars of body text, at most ${m.maxBodyChars} expected`);
    check(problems.length === 0, `corpus ${m.file}: reader: subject, ${a.attachments} attachments ${JSON.stringify(a.attachmentNames)}, `
      + `${a.encrypted ? (a.decrypted ? "decrypted" : "not decrypted") : "not encrypted"}, ${a.body.length} chars of text`
      + (problems.length ? `: ${problems.join("; ")}` : ""));
    if (problems.length) {
      out(`  structure:\n${describeStructure(a.full)}\n  text: ${JSON.stringify(a.body.slice(0, 400))}`);
    }
    live[m.file] = {};
    const wrong = [];
    for (const [list, want] of [[m.find ?? [], true], [m.notFind ?? [], false]]) {
      for (const query of list.map(queryOf)) {
        const found = await runSearch({ text: `${where} ${query.q}`, mode: query.mode });
        live[m.file][label(query)] = found;
        if (found.progress?.cached) wrong.push(`${label(query)}: ${found.progress.cached} from the text index (live expected)`);
        if (ids(found).includes(m.messageId) !== want) wrong.push(`${label(query)} ${want ? "not found" : "found"}`);
      }
    }
    check(wrong.length === 0, `corpus ${m.file}: live search: ${(m.find ?? []).length} queries find it, ${(m.notFind ?? []).length} do not`
      + (wrong.length ? `: ${wrong.join("; ")}` : ""));
    if (wrong.length && !problems.length) {
      // What the reader had to search, next to what Thunderbird's plain (not decrypting) read has.
      const plain = await messenger.messages.getFull(header.id, { decrypt: false });
      out(`  read by the extension (decryptionStatus ${a.full.decryptionStatus}): ${JSON.stringify(a.body.slice(0, 300))}`
        + `\n  structure:\n${describeStructure(a.full)}\n  plain read (decryptionStatus ${plain.decryptionStatus}):\n${describeStructure(plain)}`);
    }
  }

  // The text index: the background page reads the new messages once released.
  liveOnly(hold, false);
  const indexed = spec.messages.filter((m) => m.indexed && headers[m.file]);
  const keys = indexed.map((m) => keyOf(headers[m.file]));
  await waitFor(async () => (await indexer.store().getTexts(keys)).every(Boolean), "the corpus texts", 120000).catch(() => {});
  await texts.settled();
  for (const m of spec.messages) {
    if (!headers[m.file]) continue;
    const [record] = await indexer.store().getTexts([keyOf(headers[m.file])]);
    if (!m.indexed) {
      check(!record, `corpus ${m.file}: no text stored (it could not be decrypted)${record ? `, but one is: ${JSON.stringify(record).slice(0, 200)}` : ""}`);
      continue;
    }
    const problems = [];
    if (!record) problems.push("no text stored");
    else {
      if (record.subject !== m.subject) problems.push(`subject ${JSON.stringify(record.subject)}`);
      if (record.attachments !== m.attachments) problems.push(`${record.attachments} attachments`);
      if (m.attachmentNames && JSON.stringify(record.attachmentNames) !== JSON.stringify(m.attachmentNames)) {
        problems.push(`attachment names ${JSON.stringify(record.attachmentNames)}`);
      }
      if (record.encrypted !== m.encrypted || record.decrypted !== m.decrypted) problems.push(`encrypted ${record.encrypted} / decrypted ${record.decrypted}`);
      if (m.maxBodyChars && record.body.length > m.maxBodyChars) problems.push(`${record.body.length} chars of body text`);
    }
    check(problems.length === 0, `corpus ${m.file}: text index record (subject, ${m.attachments} attachments, encrypted ${m.encrypted})`
      + (problems.length ? `: ${problems.join("; ")}` : ""));
  }
  // Every query again, from the text index, then with the candidates from the index: the same results.
  const notIndexed = spec.messages.filter((m) => !m.indexed).length;
  for (const index of [false, true]) {
    for (const m of spec.messages) {
      if (!headers[m.file]) continue;
      const wrong = [];
      for (const query of [...(m.find ?? []), ...(m.notFind ?? [])].map(queryOf)) {
        const found = await runSearch({ text: `${where} ${query.q}`, mode: query.mode, index });
        const before = live[m.file][label(query)];
        if (JSON.stringify(found.results) !== JSON.stringify(before.results)) {
          wrong.push(`${label(query)}: ${JSON.stringify(ids(found))} vs live ${JSON.stringify(ids(before))}`);
        }
        const total = found.progress?.total ?? 0;
        if (total && found.progress.cached < total - notIndexed) wrong.push(`${label(query)}: only ${found.progress.cached}/${total} from the text index`);
        if (index && found.source !== "index") wrong.push(`${label(query)}: candidates ${found.source}`);
      }
      check(wrong.length === 0, `corpus ${m.file}: ${index ? "index path" : "text index"}: same results as live`
        + (wrong.length ? `: ${wrong.join("; ")}` : ""));
    }
  }
}

// --- Phase 3: encrypted mail Thunderbird can decrypt (keys and messages made by run.sh) ---------------
/** The values of every Subject header in a getFull() tree. */
function subjectsIn(part, found = []) {
  found.push(...(part.headers?.subject ?? []));
  for (const child of part.parts ?? []) subjectsIn(child, found);
  return found;
}

/** The content types (without parameters, lower case) of every part in a getFull() tree. */
function typesIn(part, found = []) {
  found.push((part.contentType ?? "").split(";")[0].trim().toLowerCase());
  for (const child of part.parts ?? []) typesIn(child, found);
  return found;
}

async function phaseCrypto(root, hold) {
  const { indexer, texts } = api;
  const status = await (await fetchExtension("crypto/status.json")).json();
  const kinds = { smime: "S/MIME", openpgp: "OpenPGP" };
  for (const [kind, name] of Object.entries(kinds)) {
    if (!status[kind].ready) skip(`${name}: no keys or messages (${status[kind].reason})`);
  }
  const messages = status.messages.filter((m) => status[m.kind].ready);
  if (!messages.length) return;
  const folder = await folderNamed(root, "Crypto");
  liveOnly(hold, true);
  for (const m of messages) {
    await importFile(toCrlf(new Uint8Array(await (await fetchExtension(`crypto/${m.file}`)).arrayBuffer())), m.file, folder.id);
  }
  out(`crypto: imported ${messages.map((m) => m.file).join(", ")}`);
  await indexer.catchUp({ budgetMs: Infinity });
  const headers = {};
  const decryptedOk = {};
  // Whether Thunderbird's decrypted tree has the real subject at all: if not, the extension cannot find it.
  const subjectAvailable = {};
  for (const m of messages) {
    const what = `${kinds[m.kind]} ${m.file}`;
    const header = (headers[m.file] = await headerOf(folder.id, m.messageId));
    if (!check(Boolean(header), `${what}: imported, subject in Thunderbird's list ${JSON.stringify(header?.subject)}`)) continue;
    let full = null;
    let error = null;
    try {
      full = await messenger.messages.getFull(header.id, { decrypt: true });
    } catch (e) {
      error = e;
    }
    decryptedOk[m.file] = check(full?.decryptionStatus === "success",
      `${what}: getFull(decrypt: true).decryptionStatus = ${full?.decryptionStatus ?? `error: ${error?.message ?? error}`}`);
    const subjects = full ? subjectsIn(full) : [];
    subjectAvailable[m.file] = subjects.includes(m.subject);
    reads = [];
    const a = await analyzeMessage(header);
    const calls = reads;
    reads = null;
    // A "..." subject hides a protected one: only the decrypting read; otherwise the plain read first.
    const placeholder = isPlaceholderSubject(header.subject);
    const want = placeholder ? "decrypt" : `${rawFallbacks ? "plain" : "raw"}, decrypt`;
    check(readsOf(calls, header.id) === want, `${what}: reads ${readsOf(calls, header.id)} (${want} expected: subject ${JSON.stringify(header.subject)})`);
    const words = [m.bodyWord, ...(m.alsoFind ?? [])]; // alsoFind: plain text around an inline PGP block
    const missing = words.filter((w) => !a.body.includes(w));
    check(a.encrypted && a.decrypted && !missing.length,
      `${what}: reader: encrypted ${a.encrypted}, decrypted ${a.decrypted}, body has ${words.join(", ")}`
      + `${missing.length ? `: missing ${missing.join(", ")}` : ""}${a.failReason ? `; ${a.failReason}` : ""}`
      + `${a.full.thunderbirdError ? ` (${a.full.thunderbirdError})` : ""}`);
    if (!a.decrypted) out(`  structure:\n${describeStructure(a.full)}`);
    // Only parts of the encryption (version part, ciphertext, signature, the sender's public key): no attachments.
    const typesMissing = (m.typesInside ?? []).filter((type) => !typesIn(a.full).includes(type));
    check(a.attachments === 0 && !typesMissing.length,
      `${what}: reader: ${a.attachments} attachments ${JSON.stringify(a.attachmentNames)} (0 expected)`
      + `${m.typesInside?.length ? `, decrypted tree has ${m.typesInside.join(", ")}` : ""}`
      + `${typesMissing.length ? `: missing ${typesMissing.join(", ")}` : ""}`);
    if (a.subject === m.subject) check(true, `${what}: reader: subject ${JSON.stringify(a.subject)}`);
    else if (decryptedOk[m.file] && !subjectAvailable[m.file]) {
      skip(`${what}: protected subject ${JSON.stringify(m.subject)} not in the tree Thunderbird's getFull() returns `
        + `(Subject headers there: ${JSON.stringify(subjects)}), so the extension cannot find it`);
    } else check(false, `${what}: reader: subject ${JSON.stringify(a.subject)}, ${JSON.stringify(m.subject)} expected`);
    const queries = [...words, `is:encrypted ${m.bodyWord}`];
    if (subjectAvailable[m.file]) queries.push(m.subjectWord, `subject:${m.subjectWord}`);
    const wrong = [];
    for (const q of queries) {
      const found = await runSearch({ text: `in:Crypto ${q}` });
      const hit = found.results.find((r) => r.msg.startsWith(`${m.messageId}|`));
      if (!hit) wrong.push(`${JSON.stringify(q)} not found`);
      else if (!hit.decrypted) wrong.push(`${JSON.stringify(q)}: found but decrypted false`);
    }
    check(wrong.length === 0, `${what}: live search finds ${queries.map((q) => JSON.stringify(q)).join(", ")} (decrypted)`
      + (wrong.length ? `: ${wrong.join("; ")}` : ""));
    const withAttachment = `has:attachment ${m.bodyWord}`;
    const attachmentHit = (await runSearch({ text: `in:Crypto ${withAttachment}` })).results.some((r) => r.msg.startsWith(`${m.messageId}|`));
    check(!attachmentHit, `${what}: live search does not find ${JSON.stringify(withAttachment)}`);
  }
  liveOnly(hold, false);
  const keys = messages.filter((m) => headers[m.file] && decryptedOk[m.file]).map((m) => keyOf(headers[m.file]));
  await waitFor(async () => (await indexer.store().getTexts(keys)).every(Boolean), "the decrypted texts", 60000).catch(() => {});
  await texts.settled();
  // The messages that could not be decrypted (if any) are read live; all the others come from the index.
  const undecrypted = messages.filter((m) => !decryptedOk[m.file]).length;
  for (const m of messages) {
    if (!headers[m.file]) continue;
    const what = `${kinds[m.kind]} ${m.file}`;
    const [record] = await indexer.store().getTexts([keyOf(headers[m.file])]);
    const subjectOk = !subjectAvailable[m.file] || record?.subject === m.subject;
    check(record?.decrypted === true && record.encrypted === true && subjectOk && record.body.includes(m.bodyWord) && record.attachments === 0,
      `${what}: text index record: ${record ? `encrypted ${record.encrypted}, decrypted ${record.decrypted}, subject ${JSON.stringify(record.subject)}, `
        + `body has ${m.bodyWord}: ${record.body.includes(m.bodyWord)}, ${record.attachments} attachments` : "none"}`);
    const found = await runSearch({ text: `in:Crypto ${m.bodyWord}` });
    const hit = found.results.find((r) => r.msg.startsWith(`${m.messageId}|`));
    check(Boolean(hit?.decrypted) && found.progress.cached === found.progress.total - undecrypted,
      `${what}: found from the text index (${found.progress.cached}/${found.progress.total} from the index), decrypted ${hit?.decrypted}`);
  }
}

// --- Phase 4: raw reads (decodeContent: false + decodeRawContent()) vs Thunderbird's decoding -------------
/** Every message of the account, folder by folder. */
async function allMessages(root) {
  const list = [];
  const walk = async (folder) => {
    let page = await messenger.messages.list(folder.id);
    list.push(...page.messages);
    while (page.id) {
      page = await messenger.messages.continueList(page.id);
      list.push(...page.messages);
    }
    for (const sub of folder.subFolders ?? []) await walk(sub);
  };
  const fresh = await messenger.folders.get(root.id, true);
  for (const folder of fresh.subFolders ?? []) await walk(folder);
  return list;
}

/** Where two getFull() trees differ in what lib/body.js uses, or null. */
function treeDifference(a, b, path = "1") {
  for (const field of ["contentType", "name", "decryptionStatus", "body"]) {
    if (a[field] === b[field]) continue;
    const [x, y] = [a[field], b[field]];
    if (typeof x !== "string" || typeof y !== "string") return `part ${path} ${field}: ${JSON.stringify(x)?.slice(0, 80)} vs ${JSON.stringify(y)?.slice(0, 80)}`;
    let at = 0;
    while (x[at] === y[at]) at++;
    return `part ${path} ${field} (${x.length} vs ${y.length} chars) differs at ${at}: `
      + `${JSON.stringify(x.slice(Math.max(at - 20, 0), at + 40))} vs ${JSON.stringify(y.slice(Math.max(at - 20, 0), at + 40))}`;
  }
  if (JSON.stringify(a.headers) !== JSON.stringify(b.headers)) return `part ${path} headers differ`;
  if ((a.parts?.length ?? 0) !== (b.parts?.length ?? 0)) return `part ${path}: ${a.parts?.length ?? 0} vs ${b.parts?.length ?? 0} subparts`;
  for (const [i, part] of (a.parts ?? []).entries()) {
    const difference = treeDifference(part, b.parts[i], `${path}.${i + 1}`);
    if (difference) return difference;
  }
  return null;
}

async function extracted(tree, subject) {
  return JSON.stringify([await extractText(tree), extractSubject(tree, subject), countAttachments(tree), hasEncryptedContent(tree)]);
}

/** The plain read as before (Thunderbird decodes every part) vs the raw read decoded by lib/body.js. */
async function phaseRaw(root) {
  const browser = await messenger.runtime.getBrowserInfo();
  const messages = await allMessages(root);
  const get = (id, options) => messenger.messages.getFull(id, options).then((tree) => ({ tree }), (error) => ({ error: error?.message ?? String(error) }));
  const probe = await get(messages[0].id, { decrypt: false, decodeContent: false });
  if (probe.error && /decodeContent/.test(probe.error)) {
    skip(`raw reads: Thunderbird ${browser.version} has no decodeContent (${probe.error}): the plain read decodes everything, as before`);
    check(rawFallbacks === 1, `raw reads: lib/reader.js fell back to the decoded plain read once and said so (${rawFallbacks} log lines)`);
    return;
  }
  check(rawFallbacks === 0, `raw reads: Thunderbird ${browser.version} has decodeContent, lib/reader.js never fell back (${rawFallbacks} log lines)`);
  let sameTree = 0;
  let sameText = 0;
  let bothFailed = 0;
  const treeDiffs = [];
  const textDiffs = [];
  const ms = { decoded: 0, raw: 0 };
  for (const header of messages) {
    let started = performance.now();
    const decoded = await get(header.id, { decrypt: false });
    ms.decoded += performance.now() - started;
    started = performance.now();
    const raw = await get(header.id, { decrypt: false, decodeContent: false });
    if (raw.tree) decodeRawContent(raw.tree);
    ms.raw += performance.now() - started;
    const what = `${header.headerMessageId} (${header.subject})`;
    if (decoded.error || raw.error) {
      if (decoded.error && raw.error) bothFailed++;
      else textDiffs.push(`${what}: decoded ${decoded.error ?? "ok"}, raw ${raw.error ?? "ok"}`);
      continue;
    }
    const difference = treeDifference(decoded.tree, raw.tree);
    if (difference) treeDiffs.push(`${what}: ${difference}`);
    else sameTree++;
    const [want, got] = [await extracted(decoded.tree, header.subject), await extracted(raw.tree, header.subject)];
    if (want === got) sameText++;
    else textDiffs.push(`${what}: ${want.slice(0, 200)} vs ${got.slice(0, 200)}`);
  }
  const compared = messages.length - bothFailed;
  check(textDiffs.length === 0, `raw reads: ${messages.length} messages, text, subject, attachments and encrypted the same as with Thunderbird's `
    + `decoding for ${sameText}/${compared} (${bothFailed} unreadable both ways)${textDiffs.length ? `: ${textDiffs.slice(0, 5).join(" | ")}` : ""}`);
  check(treeDiffs.length === 0, `raw reads: identical trees (types, names, headers, bodies) for ${sameTree}/${compared}`
    + (treeDiffs.length ? `: ${treeDiffs.slice(0, 5).join(" | ")}` : ""));
  out(`raw reads: all ${messages.length} messages read decoded in ${ms.decoded.toFixed(0)} ms, raw + decodeRawContent() in ${ms.raw.toFixed(0)} ms`);
}

// --- Phase 5: the options page (Verify & repair, Delete index), driven by options-test.js ---------------
async function phaseOptions() {
  const { indexer, texts } = api;
  const store = await openIndex();
  await indexer.settled();
  await texts.settled();
  const before = await store.counts();
  const rememberedBefore = ((await store.getMeta("undecryptable")) ?? []).map(([key]) => key).sort();
  out(`options: index before: ${JSON.stringify(before)}, ${rememberedBefore.length} undecryptable remembered`);
  let result = null;
  const done = new Promise((resolve) => messenger.runtime.onMessage.addListener((m) => {
    if (m?.type === "test.counts") return store.counts();
    if (m?.type === "test.optionsDone") {
      result = m;
      resolve();
    }
    return undefined;
  }));
  const opening = messenger.tabs.create({ url: messenger.runtime.getURL("options/options.html#test") });
  const tab = await Promise.race([opening, sleep(60000).then(() => null)]);
  if (tab) await Promise.race([done, sleep(400000)]);
  if (result) {
    failures += result.failures;
    passed += result.passed;
  }
  check(Boolean(result), `options page test finished (${result ? `${result.passed} ok, ${result.failures} failed`
    : tab ? "no answer in 400 s" : "tabs.create() did not answer in 60 s"})`);
  if (tab) await messenger.tabs.remove(tab.id).catch(() => {});
  if (!result?.deleted) return;

  // Delete and rebuild: the same index again once the text pass is over, the same undecryptable messages remembered.
  await waitFor(async () => {
    await texts.settled();
    const s = texts.status();
    return s.state === "ready" && s.texts === before.texts;
  }, "the text pass after Delete index", 240000).catch(() => {});
  await texts.settled();
  const after = await store.counts();
  const rememberedAfter = ((await store.getMeta("undecryptable")) ?? []).map(([key]) => key).sort();
  check(JSON.stringify(after) === JSON.stringify(before), `options: after Delete and rebuild, the index again: ${JSON.stringify(after)}`);
  check(JSON.stringify(rememberedAfter) === JSON.stringify(rememberedBefore),
    `options: the same ${rememberedAfter.length} undecryptable messages remembered after the rebuild (${rememberedBefore.length} before)`);
}

async function main() {
  const config = await (await fetchExtension("test-config.json")).json().catch(() => ({ phases: "all" }));
  const phases = config.phases === "all" ? ["generated", "corpus", "crypto", "raw", "options"] : config.phases.split(",").map((p) => p.trim());
  const browser = await messenger.runtime.getBrowserInfo();
  out(`driver started: ${browser.name} ${browser.version}, phases ${phases.join(", ")}`);
  api = await waitFor(() => globalThis.__smartSearch, "the background page");
  routeUploads(api.texts);
  recordReads();
  const account = await waitFor(async () => (await messenger.accounts.list(true)).find((a) => a.type === "none"), "Local Folders");
  const hold = {}; // holds the text index like a page running a search
  const run = { generated: phaseGenerated, corpus: phaseCorpus, crypto: phaseCrypto, raw: phaseRaw, options: phaseOptions };
  for (const phase of phases) {
    if (!run[phase]) throw new Error(`unknown phase ${phase}`);
    const started = Date.now();
    await run[phase](account.rootFolder, hold);
    out(`phase ${phase} done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }
  const counts = `${passed} ok, ${failures} failed, ${skipped} skipped`;
  out(failures ? `DONE with ${failures} failures (${counts})` : `DONE all passed (${counts})`);
}

main().catch((error) => out(`DONE crashed: ${error} ${error?.message ?? ""} ${error?.stack ?? ""}`));

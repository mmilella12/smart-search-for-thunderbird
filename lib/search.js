// Search orchestration. Owner: Person A.
//
// Thunderbird's own search (messages.query with `body` or `fullText`) has no
// index either: it reads, parses and decrypts every candidate message, like
// this code. But it has no whole-word or regex mode, returns no snippets,
// lists folder by folder, and matches `subject` against its database, where
// an encrypted message is "..." until opened in Thunderbird. So the text
// search is done here, on the subject and body extracted by lib/reader.js
// (getFull() decrypts OpenPGP and S/MIME messages, TB 125+).
//
// The extracted text of most messages is already saved in the text index
// (TODO.md step 4, built by lib/text-indexer.js in the background page): a
// Worker (lib/text-search-worker.js) matches those, and only the others are
// read live with getFull(). Both run the same matchText(), so they find the
// same messages. The texts read live are sent to the background page, which
// adds them to the index for the next search.
//
// The candidates (the messages of the folders searched) come from the saved
// header index when the background page confirms it is up to date for those
// folders; otherwise from Thunderbird's listing, as before the index existed
// (see listCandidatesFromIndex()). A candidate from the index has no
// MessageHeader: it is looked up in Thunderbird only when it must be read
// live, or opened (resolveMessage()).
import { buildSubjectFilter, buildTermMatchers, includesIgnoreCase, matchText } from "./matchers.js";
import { describeStructure, isPlaceholderSubject } from "./body.js";
import { folderKey, keyOf, openIndex } from "./index-db.js";
import { findMessage } from "./indexer.js";
import { analyzeMessage, textRecord } from "./reader.js";
import { errorText, log } from "./log.js";

const READS_IN_FLIGHT = 16; // messages read live at the same time
// Thunderbird pauses 25 ms after each page of a listing (100 messages by
// default): 25 s per 100k messages. Bigger pages remove most of that pause;
// Thunderbird's main thread is blocked while it fills a page, so they stay
// small enough not to freeze it, and a page still comes at least every second
// (autoPaginationTimeout, default 1000 ms) to update the progress bar.
const MESSAGES_PER_PAGE = 1000;
const LOG_PREVIEW_CHARS = 300; // text preview of each encrypted message in the log
const INSPECT_PREVIEW_CHARS = 2000; // text preview of an inspected message
const STORE_BATCH = 20; // texts read live, sent to the background page this many at a time
// Cost of messages.query(), measured in Thunderbird 140 (Local Folders): about
// 4 ms per query, plus 6 µs per message of each folder queried (it checks
// every one, whatever the criteria), plus 75 µs per message returned (page
// pauses included). The candidates from the index that must be read live are
// looked up with one query per folder, over their date range, only when that
// costs less than Thunderbird's listing of every folder searched.
const QUERY_MS = 4;
const SCAN_MS_PER_MESSAGE = 0.006;
const LIST_MS_PER_MESSAGE = 0.075;
// What happens to each candidate (checkCandidates).
const WAITING = 0; // not known yet whether the index has its text
const INDEXED = 1; // the Worker checks it
const LIVE = 2; // read live
const DONE = 3;

/**
 * Searches messages, newest first, and yields the matching ones as they are
 * found. A message matches when the terms are found in its subject or in its
 * body (all terms, or at least one, depending on `combine`). A query of
 * filters only (no terms) matches every message that passes the filters.
 * Junk and Trash folders (with their subfolders) are skipped unless
 * `filters.includeJunkTrash` or `filters.inFolder`; `filters.excludeAccountIds`
 * skips accounts. `filters.encryptedOnly` keeps only encrypted messages
 * (decrypted or not). `filters.to` matches any recipient (To, Cc, Bcc);
 * `filters.inFolder` keeps the folders with that name (see listFolders()).
 * `filters.fromDate` is included, `filters.toDate` excluded. `filters.dateParts`
 * (lib/query.js, addDateRange()) are limits that repeat every year or every
 * month, e.g. March to June of any year. `filters.subject`
 * follows `mode`: whole words in "word" mode, a substring otherwise.
 * `prepareIndex` asks the background page whether the saved index is up to
 * date for the folders searched (lib/indexer.js, prepareSearch()); without
 * it, the candidates always come from Thunderbird's listing.
 * @param {{
 *   query: string,
 *   mode: "substring"|"word"|"regex",
 *   caseSensitive: boolean,
 *   combine?: "all"|"any",
 *   filters?: {from?: string, to?: string, cc?: string, bcc?: string, subject?: string,
 *              fromDate?: Date, toDate?: Date, dateParts?: object[], hasAttachment?: boolean, encryptedOnly?: boolean,
 *              inFolder?: string, folderIds?: string[], excludeAccountIds?: string[], includeJunkTrash?: boolean},
 *   prepareIndex?: (folders: object[]) => Promise<{usable: boolean, reason: string, unreadable?: string[]}>,
 *   signal?: AbortSignal,
 *   onProgress?: (progress: Progress) => void
 * }} opts
 * @yields {{message: object, folders: object[], rank: number, encrypted: boolean, decrypted: boolean,
 *           subject: Array<{text: string, hit: boolean}>,
 *           snippets: Array<Array<{text: string, hit: boolean}>>,
 *           progress: Progress}}
 * Messages are checked newest first, several at a time, and yielded as they
 * are checked, so the order is only roughly newest first: `rank` is the exact
 * position of the message in the newest-first list. `folders` are the folders
 * holding a copy of the message (Gmail labels), the one read first.
 * `message` is a MessageHeader, or, for a message found through the index and
 * not read live, a light copy of its header fields without `id`: see
 * resolveMessage().
 * `encrypted`: the message is encrypted. `decrypted`: it was decrypted, so its
 * body was searched (an undecryptable message can still match on its subject).
 *
 * @typedef {{listing: boolean, listed: number, listTotal: number, done: number, total: number, cached: number,
 *            duplicates: number, decrypted: number, undecryptable: number, errors: number,
 *            notDecrypted: Array<{message: object, reason: string}>}} Progress
 * While `listing`, Thunderbird has listed `listed` messages out of `listTotal`
 * (sum of the folder counts, 0 until known). Then `done` of the `total`
 * messages are checked; `cached` of them come from the text index, the others
 * are read live. `duplicates` copies are skipped, not read.
 * `notDecrypted` lists the encrypted messages whose body could not be searched.
 * It is the same array in every update, filled while the search runs.
 *
 * Every encrypted message read live is recorded in the log (lib/log.js) with
 * its MIME structure, the amount of text read and a preview of it. The end of
 * the search is logged with a summary and the timing of each phase.
 */
export async function* search({ query, mode, caseSensitive, combine = "all", filters = {}, prepareIndex, signal, onProgress }) {
  const matchers = buildTermMatchers({ query, mode, caseSensitive });
  const subjectFilter = buildSubjectFilter(filters.subject, mode);
  if (matchers.length === 0 && !hasFilters(filters)) throw new Error("Type at least one word to search for.");

  const started = performance.now();
  const progress = {
    listing: true, listed: 0, listTotal: 0, done: 0, total: 0, cached: 0, duplicates: 0,
    decrypted: 0, undecryptable: 0, errors: 0, notDecrypted: [],
  };
  const report = () => onProgress?.({ ...progress });
  // Measurements for the end-of-search log entries.
  const stats = {
    source: "listing", decryptingReads: 0, pages: 0, live: 0, readMs: [], extractMs: [], textChars: [], lookupMs: [],
    indexMs: null, indexError: null,
  };
  const context = {
    request: { query, mode, caseSensitive }, matchers, combine, subjectFilter, filters, progress, stats, upload: createTextUpload(),
  };
  const folders = await listFolders(filters);
  const queryInfo = buildQueryInfo(filters, folders);
  log.info("Search started", {
    terms: matchers.map((m) => m.term), mode, combine: mode === "regex" ? "-" : combine, caseSensitive,
    filters, folders: folders.map((folder) => folder.path ?? folder.id),
    sentToThunderbird: { ...queryInfo, folderId: `${folders.length} folders` },
  });
  const state = { progress, report, signal, stats };
  let candidates = await listCandidatesFromIndex(folders, filters, prepareIndex, state);
  if (!candidates) {
    countMessages(folders).then((total) => {
      // Exact folder counts arrive while Thunderbird lists: the bar knows the real total.
      if (!progress.listing || !total) return;
      progress.listTotal = total;
      report();
    });
    candidates = await listCandidates(queryInfo, filters, state);
  }
  const listed = performance.now();
  let completed = false;
  let found = 0;
  try {
    for await (const step of checkCandidates(candidates, context, signal)) {
      if (signal?.aborted) return;
      progress.done += step.checked;
      report();
      for (const { candidate, result } of step.results) {
        found++;
        yield { ...result, folders: candidate.folders, rank: candidate.rank, progress: { ...progress } };
      }
    }
    completed = !signal?.aborted;
  } finally {
    const finished = performance.now();
    const live = stats.live;
    const encrypted = progress.decrypted + progress.undecryptable;
    const seconds = ((finished - started) / 1000).toFixed(1);
    log.info(`Search ${completed ? "finished" : "cancelled"} in ${seconds} s: ${found} found in ${progress.done} messages checked`
      + ` (${progress.cached} from the text index, ${live} read live; ${encrypted} encrypted:`
      + ` ${progress.decrypted} decrypted, ${progress.undecryptable} not decrypted; ${progress.errors} read errors).`
      + ` ${progress.duplicates} duplicate copies skipped, ${stats.decryptingReads} second reads to decrypt.`);
    logTiming({
      listingMs: listed - started, checkingMs: finished - listed, done: progress.done, cached: progress.cached, live,
      messagesPerPage: queryInfo.messagesPerPage, ...stats,
    });
  }
}

/** Whether any filter narrows the search, so that a query without terms is allowed. */
function hasFilters(filters) {
  return Boolean(filters.from || filters.to || filters.cc || filters.bcc || filters.subject || filters.fromDate
    || filters.toDate || filters.dateParts?.length || filters.hasAttachment || filters.encryptedOnly || filters.inFolder
    || filters.folderIds?.length);
}

/**
 * Logs how long each phase took, for comparing searches and settings
 * (TODO.md steps 1-2). With several reads in flight, the time of one read
 * includes waiting for the others: compare messages/s, not read times.
 * The listing phase is Thunderbird's listing, or the read of the saved index
 * (`source`).
 */
function logTiming({
  listingMs, checkingMs, done, cached, live, source, pages, messagesPerPage, readMs, extractMs, textChars, lookupMs, indexMs, indexError,
}) {
  const round = (stat, digits = 0) => stat && Object.fromEntries(
    Object.entries(stat).map(([key, value]) => [key, Number(value.toFixed(digits))]));
  const details = {
    candidatesFrom: source,
    listingSeconds: Number((listingMs / 1000).toFixed(1)),
    pages,
    messagesPerPage,
    checkingSeconds: Number((checkingMs / 1000).toFixed(1)),
    messagesChecked: done,
    messagesPerSecond: Number((done / Math.max(checkingMs / 1000, 0.001)).toFixed(1)),
    fromTextIndex: cached,
    textIndexSeconds: indexMs === null ? null : Number((indexMs / 1000).toFixed(2)),
    textIndexError: indexError,
    readLive: live,
    lookups: lookupMs.length,
    lookupMs: round(summarize(lookupMs), 1),
    readsInFlight: READS_IN_FLIGHT,
    getFullMs: round(summarize(readMs), 1),
    extractTextMs: round(summarize(extractMs), 1),
    textCharacters: round(summarize(textChars)),
  };
  const avgP95 = (stat, unit) => (stat ? `${stat.avg} ${unit} avg / ${stat.p95} ${unit} p95` : "n/a");
  const index = indexMs === null ? "" : ` ${cached} from the text index in ${details.textIndexSeconds} s,`;
  const listing = source === "index" ? `candidates from the index ${details.listingSeconds} s`
    : `listing ${details.listingSeconds} s (${pages} pages)`;
  const lookups = lookupMs.length ? ` ${lookupMs.length} looked up in Thunderbird first (${avgP95(details.lookupMs, "ms")}).` : "";
  log.info(`Timing: ${listing}, checking ${details.checkingSeconds} s`
    + ` (${details.messagesPerSecond} messages/s):${index} ${live} read live (${READS_IN_FLIGHT} reads in flight).`
    + ` Per message read live: getFull ${avgP95(details.getFullMs, "ms")}, text extraction ${avgP95(details.extractTextMs, "ms")},`
    + ` text ${avgP95(details.textCharacters, "characters")}.${lookups}`, details);
}

/**
 * Average, 95th percentile (nearest rank) and maximum of a list of numbers.
 * @returns {{avg: number, p95: number, max: number} | null} null if the list is empty
 */
function summarize(values) {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const sum = sorted.reduce((total, value) => total + value, 0);
  return { avg: sum / sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted[sorted.length - 1] };
}

/**
 * Checks every candidate once: the ones whose text is in the index in the
 * Worker, the others (and, if the Worker fails, every one it has not checked)
 * by reading them live. Yields `{checked, results}` steps: `checked`
 * candidates were checked since the last step, `results` are the matches
 * among them.
 * @param {Array<{message: object, folders: object[], rank: number, key: string|null}>} candidates newest first
 */
async function* checkCandidates(candidates, context, signal) {
  const { progress, stats } = context;
  const total = candidates.length;
  // Already cancelled: the "abort" event will not fire again, and no read would start.
  if (total === 0 || signal?.aborted) return;
  const state = new Uint8Array(total); // WAITING, INDEXED, LIVE or DONE, by rank
  const events = [];
  let wake = null;
  const push = (event) => {
    events.push(event);
    wake?.();
  };
  const onAbort = () => push({ type: "abort" });
  signal?.addEventListener("abort", onAbort);
  const pool = createReadPool((candidate) => scanMessage(candidate, context), signal, (outcome) => push({ type: "live", ...outcome }));
  const readLive = (ranks) => {
    const list = [];
    for (const rank of ranks) {
      if (state[rank] === INDEXED) progress.cached--;
      if (state[rank] !== WAITING && state[rank] !== INDEXED) continue;
      state[rank] = LIVE;
      list.push(candidates[rank]);
    }
    pool.add(list);
  };
  const indexStarted = performance.now();
  const index = searchIndex(candidates, context, push);
  let answered = 0;
  try {
    while (answered < total) {
      if (events.length === 0) {
        await new Promise((resolve) => (wake = resolve));
        wake = null;
        continue;
      }
      const event = events.shift();
      switch (event.type) {
        case "abort":
          return;
        case "coverage": {
          // Every candidate not listed in `uncovered` has its text in the index.
          for (let rank = 0; rank < total; rank++) if (state[rank] === WAITING) state[rank] = INDEXED;
          progress.cached = total;
          readLive(event.uncovered);
          log.info(`Text index: ${progress.cached} of ${total} messages are in the index, ${total - progress.cached} are read live.`);
          break;
        }
        case "batch": {
          const results = [];
          let checked = 0;
          for (const hit of event.hits) {
            if (state[hit.rank] !== INDEXED) continue;
            state[hit.rank] = DONE;
            checked++;
            const candidate = candidates[hit.rank];
            const { encrypted, decrypted, subject, snippets } = hit;
            results.push({ candidate, result: { message: candidate.message, encrypted, decrypted, subject, snippets } });
          }
          for (const rank of event.checked) {
            if (state[rank] !== INDEXED) continue;
            state[rank] = DONE;
            checked++;
          }
          progress.decrypted += event.decrypted;
          answered += checked;
          stats.indexMs = performance.now() - indexStarted; // the last batch gives the Worker's time
          yield { checked, results };
          break;
        }
        case "done":
          // Texts removed after the Worker listed them: read those messages live.
          readLive(event.missing);
          break;
        case "error": {
          stats.indexError = event.message;
          const left = [];
          for (let rank = 0; rank < total; rank++) if (state[rank] === WAITING || state[rank] === INDEXED) left.push(rank);
          const lookups = stats.source === "index" ? " (each looked up in Thunderbird first: the candidates came from the index)" : "";
          log.warn(`Text index: the search in the index failed (${event.message}): ${left.length} messages are read live instead${lookups}.`);
          readLive(left);
          break;
        }
        case "live": {
          const rank = event.item.rank;
          if (state[rank] !== LIVE) break;
          state[rank] = DONE;
          answered++;
          stats.live++;
          if ("error" in event) throw event.error; // scanMessage() handles read errors: this is a bug
          yield { checked: 1, results: event.result ? [{ candidate: event.item, result: event.result }] : [] };
          break;
        }
        default:
          break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    pool.stop();
    index.stop();
    context.upload.flush();
  }
}

/**
 * Starts the Worker that matches the texts stored in the index. It posts
 * events to `push`: "coverage" (the ranks it has no text for), "batch"
 * (ranks checked and hits), "done" (ranks whose text disappeared meanwhile)
 * or "error". See lib/text-search-worker.js.
 * @returns {{stop: () => void}}
 */
function searchIndex(candidates, { request, combine, filters }, push) {
  let worker;
  try {
    worker = new Worker(new URL("./text-search-worker.js", import.meta.url), { type: "module" });
  } catch (error) {
    push({ type: "error", message: errorText(error) });
    return { stop() {} };
  }
  worker.onmessage = ({ data }) => push(data);
  worker.onerror = (event) => {
    event.preventDefault();
    push({ type: "error", message: event.message || "the Worker could not start" });
  };
  worker.postMessage({
    type: "search",
    keys: candidates.map((candidate) => candidate.key),
    ...request,
    combine,
    filters: { subject: filters.subject, encryptedOnly: filters.encryptedOnly, hasAttachment: filters.hasAttachment },
  });
  return { stop: () => worker.terminate() };
}

/**
 * Calls `work` on the items added, with up to READS_IN_FLIGHT calls running,
 * started in the order added, and passes each `{item, result}` (or `{item,
 * error}`) to `onOutcome` as it finishes: a slow message (an IMAP download, a
 * big decryption) does not hold up the others. Starts no new call once
 * `signal` is aborted or stop() is called.
 */
function createReadPool(work, signal, onOutcome) {
  const queue = [];
  let next = 0;
  let running = 0;
  let stopped = false;
  const fill = () => {
    while (running < READS_IN_FLIGHT && next < queue.length && !stopped && !signal?.aborted) {
      const item = queue[next++];
      running++;
      work(item)
        .then((result) => ({ item, result }), (error) => ({ item, error }))
        .then((outcome) => {
          running--;
          if (stopped) return;
          onOutcome(outcome);
          fill();
        });
    }
  };
  return {
    add(items) {
      for (const item of items) queue.push(item);
      fill();
    },
    stop() {
      stopped = true;
    },
  };
}

/**
 * Sends the texts read live to the background page, which adds them to the
 * text index: the next search finds them there. Best effort: if the
 * background page is not ready, the text indexer reads them later.
 */
function createTextUpload() {
  let batch = [];
  const send = () => {
    if (batch.length === 0) return;
    const records = batch;
    batch = [];
    messenger.runtime.sendMessage({ type: "smartSearch.texts.store", records }).catch(() => {});
  };
  return {
    add(record) {
      batch.push(record);
      if (batch.length >= STORE_BATCH) send();
    },
    flush: send,
  };
}

/**
 * Lists the messages to read, newest first. Thunderbird lists them folder by
 * folder and has no sort option, so the whole list (headers only, cheap) is
 * collected and sorted before any message is read.
 * Gmail shows the same message once per label (Inbox, All Mail, each label):
 * copies with the same key (account, Message-ID and size, see keyOf() in
 * lib/index-db.js) are read once, and the candidate keeps the folders of all
 * of them. Two messages that share a Message-ID but differ in size are both read.
 * @returns {Promise<Array<{message: object, folders: object[], rank: number, key: string|null}>>}
 */
async function listCandidates(queryInfo, filters, { progress, report, signal, stats }) {
  const candidates = [];
  const byKey = new Map();
  let page = await messenger.messages.query(queryInfo);
  try {
    for (let pages = 1; ; pages++) {
      stats.pages = pages;
      progress.listed += page.messages.length;
      let excluded = 0;
      let duplicates = 0;
      for (const message of page.messages) {
        if (!matchesHeaderFilters(message, filters)) {
          excluded++;
          continue;
        }
        const key = keyOf(message);
        const first = key && byKey.get(key);
        if (first) {
          first.folders.push(message.folder);
          duplicates++;
          continue;
        }
        const candidate = { message, folders: [message.folder], rank: 0, key };
        if (key) byKey.set(key, candidate);
        candidates.push(candidate);
      }
      progress.duplicates += duplicates;
      const skipped = [duplicates && `${duplicates} duplicate copies`, excluded && `${excluded} excluded by the date, sender or recipient filters`];
      log.info(`Thunderbird listed page ${pages}: ${page.messages.length} messages`
        + (duplicates || excluded ? ` (${skipped.filter(Boolean).join(", ")})` : ""));
      report();
      if (!page.id || signal?.aborted) break;
      page = await messenger.messages.continueList(page.id);
    }
  } finally {
    // Stopped early (cancel, or an error): tell Thunderbird it can stop
    // collecting the rest of the list.
    if (page?.id) messenger.messages.abortList(page.id).catch(() => {});
    progress.listing = false; // also on error: late folder counts are then ignored
  }
  // Stable: same date keeps the listing order.
  candidates.sort((a, b) => timeOf(b.message) - timeOf(a.message));
  candidates.forEach((candidate, index) => (candidate.rank = index));
  progress.total = candidates.length;
  log.info(`${candidates.length} messages to check, newest first (${progress.duplicates} duplicate copies skipped)`);
  report();
  return candidates;
}

/**
 * The candidates from the saved index, with the same output as
 * listCandidates(): the copies stored for the folders searched (in the order
 * of listFolders()), grouped by message key, filtered by date, sender and
 * recipients, newest first. No message is listed by Thunderbird.
 * Used only when `prepareIndex` says the index is up to date for these
 * folders (same copies as Thunderbird counts). The candidates without a
 * stored text must be read live, so they need a MessageHeader: they are
 * looked up first (lookUpCandidates()), when that costs less than the listing.
 * @returns {Promise<Array<{message: object, folders: object[], rank: number, key: string}>|null>}
 *   null: use Thunderbird's listing (the reason is logged)
 */
async function listCandidatesFromIndex(folders, filters, prepareIndex, { progress, report, signal, stats }) {
  const fallback = (reason) => {
    log.info(`Candidates: from Thunderbird's listing, because ${reason}.`);
    return null;
  };
  if (!prepareIndex) return fallback("the saved index was not asked");
  let decision;
  try {
    decision = await prepareIndex(folders);
  } catch (error) {
    return fallback(`the background page did not answer (${errorText(error)})`);
  }
  if (!decision?.usable) return fallback(decision?.reason ?? "the saved index is not ready");

  let perFolder;
  let records;
  let textKeys;
  const byKey = new Map(); // message key → indexes in `folders` of its copies, in folder order
  const firstCopy = new Map(); // message key → locations record of its first copy
  let inRange = 0; // copies in the date range: what Thunderbird's listing would return
  try {
    const store = await getIndexStore();
    perFolder = await store.folderLocations(folders.map((folder) => folderKey(folder.accountId, folder.path)));
    perFolder.forEach((locations, i) => {
      for (const location of locations) {
        if (!inDateRange(location.date, filters)) continue;
        inRange++;
        const copies = byKey.get(location.message);
        if (copies) copies.push(i);
        else {
          byKey.set(location.message, [i]);
          firstCopy.set(location.message, location);
        }
      }
    });
    [records, textKeys] = await Promise.all([store.getMessages([...byKey.keys()]), store.textKeys()]);
  } catch (error) {
    indexStore = null; // e.g. closed for a database upgrade: open it again next time
    return fallback(`the saved index could not be read (${errorText(error)})`);
  }

  const candidates = [];
  const covered = new Set(textKeys);
  const uncovered = new Map(); // index in `folders` of the first copy → candidates without a stored text
  let duplicates = 0;
  for (const [key, copies] of byKey) {
    const record = records.get(key);
    // No record: removed since the copies were read (a deletion just now).
    if (!record || !matchesHeaderFilters(record, filters)) continue;
    const candidateFolders = copies.map((i) => folders[i]);
    duplicates += copies.length - 1;
    const candidate = { message: lightMessage(record, firstCopy.get(key), candidateFolders[0]), folders: candidateFolders, rank: 0, key };
    candidates.push(candidate);
    if (covered.has(key)) continue;
    if (uncovered.has(copies[0])) uncovered.get(copies[0]).push(candidate);
    else uncovered.set(copies[0], [candidate]);
  }
  const lookups = planLookups(uncovered, perFolder);
  const scanned = perFolder.reduce((sum, locations) => sum + locations.length, 0);
  const listingMs = QUERY_MS + scanned * SCAN_MS_PER_MESSAGE + inRange * LIST_MS_PER_MESSAGE;
  if (lookups.ms > listingMs) {
    return fallback(`${lookups.candidates} of the ${candidates.length} messages have no text in the index yet (the text index`
      + ` may still be building): looking them up would take about ${Math.round(lookups.ms)} ms, the listing ${Math.round(listingMs)} ms`);
  }
  const lookupStarted = performance.now();
  const found = await lookUpCandidates(lookups.queries, folders, signal);
  const lookupMs = performance.now() - lookupStarted;
  // Same date: folder order, then key (Thunderbird's listing keeps its own order).
  const position = new Map(folders.map((folder, i) => [folder, i]));
  candidates.sort((a, b) => timeOf(b.message) - timeOf(a.message)
    || position.get(a.folders[0]) - position.get(b.folders[0])
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  candidates.forEach((candidate, index) => (candidate.rank = index));
  Object.assign(progress, { listing: false, listed: scanned, listTotal: scanned, duplicates, total: candidates.length });
  stats.source = "index";
  const unreadable = decision.unreadable?.length
    ? ` Thunderbird cannot count ${decision.unreadable.length} of these folders (${decision.unreadable.join(", ")}): their messages`
      + " come from the index, and cannot be opened until Thunderbird rebuilds the folder (open it in Thunderbird)." : "";
  const lookedUpText = lookups.candidates
    ? ` ${lookups.candidates} without a stored text, read live: ${found} of them looked up in Thunderbird in`
      + ` ${Math.round(lookupMs)} ms (${lookups.queries.length} queries, about ${Math.round(lookups.ms)} ms expected).` : "";
  log.info(`Candidates: from the saved index (${decision.reason}): ${candidates.length} messages to check, newest first`
    + ` (${duplicates} duplicate copies skipped).${lookedUpText}${unreadable}`);
  report();
  return candidates;
}

/**
 * The queries that give the candidates without a stored text their
 * MessageHeaders. Per folder (the folder of their first copy), their dates
 * are split into ranges: a gap becomes two queries when the copies inside it
 * would cost more to return than a query of its own costs (e.g. one old
 * undecryptable message and today's new mail). Each range is a second wider.
 * The index knows the date of every copy, so the cost is known in advance.
 * @param {Map<number, object[]>} uncovered index in `folders` → candidates
 * @param {object[][]} perFolder the locations records of each folder
 * @returns {{queries: Array<{folder: number, fromDate: Date, toDate: Date, candidates: object[]}>, candidates: number, ms: number}}
 */
function planLookups(uncovered, perFolder) {
  const plan = { queries: [], candidates: 0, ms: 0 };
  for (const [folder, list] of uncovered) {
    const dates = Float64Array.from(perFolder[folder], (location) => location.date ?? 0).sort();
    const queryMs = QUERY_MS + dates.length * SCAN_MS_PER_MESSAGE;
    const sorted = [...list].sort((a, b) => timeOf(a.message) - timeOf(b.message));
    let range = null;
    const close = () => {
      const fromDate = new Date(range.from - 1000);
      const toDate = new Date(range.to + 1000);
      plan.queries.push({ folder, fromDate, toDate, candidates: range.candidates });
      plan.ms += queryMs + countBetween(dates, range.from - 1000, range.to + 1000) * LIST_MS_PER_MESSAGE;
    };
    for (const candidate of sorted) {
      const time = timeOf(candidate.message);
      if (range && countBetween(dates, range.to + 1000, time - 1000) * LIST_MS_PER_MESSAGE <= queryMs) {
        range.to = time;
        range.candidates.push(candidate);
        continue;
      }
      if (range) close();
      range = { from: time, to: time, candidates: [candidate] };
    }
    close();
    plan.candidates += list.length;
  }
  return plan;
}

/** How many of the sorted dates are in [from, to]. */
function countBetween(sorted, from, to) {
  if (to < from) return 0;
  const firstAtLeast = (value) => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle] < value) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return firstAtLeast(to + 0.5) - firstAtLeast(from);
}

/**
 * Runs the queries of planLookups() and gives each candidate found its
 * MessageHeader. A candidate not found keeps its light message: it is
 * looked up again, in every folder holding a copy, when it is read
 * (scanMessage()). A query that fails is skipped the same way.
 * @returns {Promise<number>} the candidates found
 */
async function lookUpCandidates(queries, folders, signal) {
  let found = 0;
  for (const { folder, fromDate, toDate, candidates } of queries) {
    if (signal?.aborted) break;
    const wanted = new Map(candidates.map((candidate) => [candidate.key, candidate]));
    let page = null;
    try {
      page = await messenger.messages.query({
        folderId: folders[folder].id, includeSubFolders: false, fromDate, toDate, messagesPerPage: MESSAGES_PER_PAGE,
      });
      for (;;) {
        for (const message of page.messages) {
          const candidate = wanted.get(keyOf(message));
          if (!candidate) continue;
          candidate.message = message;
          wanted.delete(candidate.key);
          found++;
        }
        if (!page.id || wanted.size === 0 || signal?.aborted) break;
        page = await messenger.messages.continueList(page.id);
      }
    } catch (error) {
      log.warn(`Could not look up ${wanted.size} messages in ${folders[folder].path}: ${errorText(error)}`);
    } finally {
      if (page?.id) messenger.messages.abortList(page.id).catch(() => {});
    }
  }
  return found;
}

let indexStore = null; // this page's connection to the saved index, opened on first use

function getIndexStore() {
  indexStore ??= openIndex();
  return indexStore;
}

/**
 * A light copy of a message's header fields, from the index, in place of a
 * MessageHeader: everything the results list shows and the filters check,
 * but no `id` (MessageHeader ids change every session; see resolveMessage()).
 * @param {object} record messages record (lib/index-db.js)
 * @param {object} location locations record of one of its copies
 * @param {object} folder MailFolder of the first copy
 */
function lightMessage(record, location, folder) {
  const { key, accountId, ...fields } = record;
  return { ...fields, date: record.date === null ? null : new Date(record.date), headersOnly: Boolean(location.headersOnly), folder };
}

/**
 * The MessageHeader of a message. A message found through the index has none
 * (no `id`): it is looked up in Thunderbird in each folder holding a copy, in
 * turn (findMessage() in lib/indexer.js, one folder scan each). A
 * MessageHeader is returned as it is.
 * @param {object} message a result's (or candidate's) `message`
 * @param {object[]} [folders] MailFolders holding a copy, in order (the result's `folders`)
 * @returns {Promise<object|null>} null if the message is in none of them any more
 */
export async function resolveMessage(message, folders = [message.folder]) {
  if (message.id !== undefined) return message;
  let failure = null;
  for (const folder of folders) {
    try {
      const found = await findMessage({
        folderId: folder.id, accountId: folder.accountId, path: folder.path, headerMessageId: message.headerMessageId, size: message.size,
      });
      if (found) return found;
    } catch (error) {
      failure = error; // e.g. the folder is gone: try the next one
    }
  }
  if (failure) throw failure;
  return null;
}

/**
 * Runs the same reading, decryption and matching as search() on one message
 * and writes everything it finds to the log: decryption status, MIME
 * structure, subjects, the text read (preview) and the hits of each term.
 * For checking a message that the search should have found. It always reads
 * the message live, never from the text index.
 * @param {object} message MessageHeader
 * @param {{query?: string, mode?: string, caseSensitive?: boolean, combine?: "all"|"any"}} [options]
 */
export async function inspectMessage(message, { query = "", mode = "substring", caseSensitive = false, combine = "all" } = {}) {
  let analysis;
  try {
    analysis = await analyzeMessage(message);
  } catch (error) {
    log.error(`Inspect: could not read "${message.subject}"`, { ...describe(message), error: errorText(error) });
    return;
  }
  const { full, subject, body, encrypted, decrypted, attachments, failReason } = analysis;

  let outcome = "no search words typed";
  let termHits;
  if (query.trim()) {
    try {
      const matchers = buildTermMatchers({ query, mode, caseSensitive });
      ({ outcome, termHits } = matchText(analysis, { matchers, combine, filters: {} }));
    } catch (error) {
      outcome = `invalid search: ${errorText(error)}`;
    }
  }

  const status = !encrypted ? "not encrypted" : decrypted ? "decrypted" : "NOT decrypted";
  const details = {
    ...describe(message),
    decryptionStatus: full.decryptionStatus,
    reason: failReason,
    thunderbirdError: full.thunderbirdError,
    subjectInDatabase: message.subject,
    subjectUsedForSearch: subject,
    bodyCharacters: body.length,
    attachments,
    outcome,
    termHits,
    mimeStructure: describeStructure(full),
    textPreview: preview(body, INSPECT_PREVIEW_CHARS),
  };
  const text = `Inspected "${subject}": ${status}, ${body.length} characters of text read, ${outcome}`;
  if (encrypted && (!decrypted || !body.trim())) log.warn(text, details);
  else log.info(text, details);
}

/**
 * The folders to search, in folder-pane order with archive folders last: of
 * Gmail's copies of a message, the one in Inbox or in a label is read, not the
 * one in "All Mail". Skips the excluded accounts, saved searches (their
 * messages are in real folders too) and, unless asked, Junk and Trash with
 * every folder inside them.
 * `filters.inFolder` keeps only the folders with that name (any letter case),
 * the folders whose path ends with it ("Work/2024"), or the special folder of
 * that kind ("inbox", "sent", "trash"…, whatever its name in the user's
 * language). Junk and Trash are then included when they match.
 * `filters.folderIds`, if given, are used as they are.
 * @returns {Promise<object[]>} MailFolders
 */
async function listFolders(filters) {
  if (filters.folderIds?.length) return Promise.all(filters.folderIds.map((id) => messenger.folders.get(id, false)));
  const excluded = new Set(filters.excludeAccountIds ?? []);
  const wanted = filters.inFolder ? folderNameMatcher(filters.inFolder) : null;
  const skipped = (folder) => folder.isVirtual || folder.isTag || folder.isUnified
    || (!wanted && !filters.includeJunkTrash && folder.specialUse?.some((use) => use === "junk" || use === "trash"));
  const folders = [];
  const walk = (list) => {
    for (const folder of list ?? []) {
      if (skipped(folder)) continue;
      if (!wanted || wanted(folder)) folders.push(folder);
      walk(folder.subFolders);
    }
  };
  for (const account of await messenger.accounts.list(true)) {
    if (!excluded.has(account.id)) walk(account.rootFolder?.subFolders ?? account.folders);
  }
  if (folders.length === 0) {
    throw new Error(wanted
      ? `No folder matches in:${filters.inFolder} in the accounts chosen.`
      : "No folders to search: check the accounts chosen.");
  }
  const isArchive = (folder) => Number(folder.specialUse?.includes("archives") ?? false);
  return folders.sort((a, b) => isArchive(a) - isArchive(b)); // stable
}

/** The test of `filters.inFolder` (see listFolders()). */
function folderNameMatcher(value) {
  const name = value.trim().replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
  return (folder) => (folder.name ?? "").toLocaleLowerCase() === name
    || `/${(folder.path ?? "").replace(/^\/+/, "").toLocaleLowerCase()}`.endsWith(`/${name}`)
    || Boolean(folder.specialUse?.includes(name));
}

/**
 * Sum of the message counts of the folders, from Thunderbird's cached
 * counters (no server round-trip). 0 when unknown.
 */
async function countMessages(folders) {
  const counts = await Promise.all(folders.map((folder) => messenger.folders.getFolderInfo(folder.id)
    .then((info) => info.totalMessageCount ?? 0, () => 0)));
  return counts.reduce((sum, count) => sum + count, 0);
}

/**
 * The folders are listed explicitly (an array needs Thunderbird 128.0.1+), in
 * pages of MESSAGES_PER_PAGE (Thunderbird 128+).
 * Of the other filters, only the ones reliable for encrypted mail go to
 * Thunderbird's query: dates come from the unencrypted Date header. Subject
 * and attachments are hidden inside the encryption, so they are checked after
 * decrypting. The dates sent are a second wider than asked:
 * matchesHeaderFilters() applies the exact range, the same for the listing
 * and for the index.
 */
function buildQueryInfo(filters, folders) {
  const queryInfo = {
    folderId: folders.map((folder) => folder.id), includeSubFolders: false, messagesPerPage: MESSAGES_PER_PAGE,
  };
  if (filters.fromDate) queryInfo.fromDate = new Date(filters.fromDate.getTime() - 1000);
  if (filters.toDate) queryInfo.toDate = new Date(filters.toDate.getTime() + 1000);
  return queryInfo;
}

/** Whether a date (ms, or null) is in the range of the filters: `fromDate` included, `toDate` excluded. */
function inDateRange(time, filters) {
  if (filters.fromDate && !((time ?? 0) >= filters.fromDate.getTime())) return false;
  if (filters.toDate && !((time ?? 0) < filters.toDate.getTime())) return false;
  return true;
}

/**
 * Whether a date (ms) is within the limits that repeat (`filters.dateParts`,
 * lib/query.js): a month and day of every year, or a day of every month, in
 * local time. Both ends are included; a range whose start is after its end
 * goes over the new year (November to February) or the month end.
 */
function inDateParts(time, parts) {
  if (!parts?.length) return true;
  if (!time) return false; // no date: it can't be in March
  const date = new Date(time);
  return parts.every(({ unit, from, to }) => {
    const value = unit === "monthDay" ? (date.getMonth() + 1) * 100 + date.getDate() : date.getDate();
    if (from !== null && to !== null && from > to) return value >= from || value <= to;
    return (from === null || value >= from) && (to === null || value <= to);
  });
}

/**
 * Filters that only need the header fields, checked before the message is
 * read: the date, the sender and the recipients (never encrypted). `to`
 * matches any recipient: To, Cc or Bcc. Takes a MessageHeader, or a messages
 * record of the index (same field names).
 */
function matchesHeaderFilters(message, filters) {
  const time = timeOf(message);
  if (!inDateRange(time, filters) || !inDateParts(time, filters.dateParts)) return false;
  const list = (...lists) => lists.flatMap((addresses) => addresses ?? []).join("\n");
  if (filters.from && !includesIgnoreCase(message.author, filters.from)) return false;
  if (filters.to && !includesIgnoreCase(list(message.recipients, message.ccList, message.bccList), filters.to)) return false;
  if (filters.cc && !includesIgnoreCase(list(message.ccList), filters.cc)) return false;
  if (filters.bcc && !includesIgnoreCase(list(message.bccList), filters.bcc)) return false;
  return true;
}

/**
 * Reads one candidate live, matches it, and hands its text to the text index.
 * A candidate from the index is looked up in Thunderbird first.
 * @returns {Promise<object|null>} the result, or null if it does not match
 */
async function scanMessage({ message: candidateMessage, folders, key }, context) {
  const { progress } = context;
  let message = candidateMessage;
  if (message.id === undefined) {
    const started = performance.now();
    let failure = null;
    try {
      message = await resolveMessage(message, folders);
    } catch (error) {
      message = null;
      failure = error;
    }
    context.stats.lookupMs.push(performance.now() - started);
    if (!message) {
      progress.errors++;
      const why = failure ? `could not be looked up in Thunderbird (${errorText(failure)})`
        : "is no longer in Thunderbird (deleted or moved since the index was checked)";
      log.error(`Message "${candidateMessage.subject}" ${why}`, describe(candidateMessage));
      return null;
    }
  }
  let analysis;
  try {
    analysis = await analyzeMessage(message, context.stats);
  } catch (error) {
    // E.g. an IMAP message not stored offline while the server is unreachable.
    progress.errors++;
    log.error(`Could not read message "${message.subject}"`, { ...describe(message), error: errorText(error) });
    return null;
  }
  const { full, subject, body, encrypted, decrypted, failReason } = analysis;
  const record = textRecord(key, message, analysis);
  if (record) context.upload.add(record);

  if (decrypted) progress.decrypted++;
  if (failReason) {
    progress.undecryptable++;
    progress.notDecrypted.push({ message, reason: failReason });
  }

  if (!encrypted && isPlaceholderSubject(message.subject)) {
    // Thunderbird uses "..." as the subject of encrypted mail. If it did not
    // report this message as encrypted, its encryption was not recognized.
    log.warn(`Subject "${message.subject}" looks like an encrypted message, but Thunderbird did not report it as encrypted`, {
      ...describe(message), decryptionStatus: full.decryptionStatus, bodyCharacters: body.length,
      mimeStructure: describeStructure(full), textPreview: preview(body, LOG_PREVIEW_CHARS),
    });
  }
  if (message.headersOnly) {
    log.warn(`Only the headers of "${message.subject}" are downloaded: its body cannot be searched`, describe(message));
  }

  const { match, outcome, termHits } = matchText(analysis, context);

  if (encrypted) {
    let text;
    if (!decrypted) text = `Could not decrypt "${message.subject}": ${failReason}`;
    else if (!body.trim()) text = `Decrypted "${subject}" but found NO text in it: ${outcome}`;
    else text = `Decrypted "${subject}" (${body.length} characters of text): ${outcome}`;
    log.encrypted(text, {
      ...describe(message),
      decrypted,
      hasText: body.trim().length > 0,
      subjectInDatabase: message.subject,
      subjectUsedForSearch: subject,
      bodyCharacters: body.length,
      outcome,
      termHits,
      reason: failReason,
      decryptionStatus: full.decryptionStatus,
      thunderbirdError: full.thunderbirdError,
      mimeStructure: describeStructure(full),
      textPreview: preview(body, LOG_PREVIEW_CHARS),
    });
  }
  return match ? { message, encrypted, decrypted, subject: match.subject, snippets: match.snippets } : null;
}

/** The fields of a message shown in the log. */
function describe(message) {
  return {
    messageId: message.id,
    headerMessageId: message.headerMessageId,
    author: message.author,
    date: message.date,
    folder: message.folder ? `${message.folder.accountId ?? ""}${message.folder.path ?? message.folder.name ?? ""}` : undefined,
  };
}

function preview(text, length) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length)}…` : flat;
}

/** The message date in milliseconds; messages without a date sort last. */
function timeOf(message) {
  return new Date(message.date).getTime() || 0;
}

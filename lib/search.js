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
import { buildTermMatchers, includesIgnoreCase, matchText } from "./matchers.js";
import { describeStructure, isPlaceholderSubject } from "./body.js";
import { keyOf } from "./index-db.js";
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
 * @param {{
 *   query: string,
 *   mode: "substring"|"word"|"regex",
 *   caseSensitive: boolean,
 *   combine?: "all"|"any",
 *   filters?: {from?: string, to?: string, cc?: string, bcc?: string, subject?: string,
 *              fromDate?: Date, toDate?: Date, hasAttachment?: boolean, encryptedOnly?: boolean,
 *              inFolder?: string, folderIds?: string[], excludeAccountIds?: string[], includeJunkTrash?: boolean},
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
export async function* search({ query, mode, caseSensitive, combine = "all", filters = {}, signal, onProgress }) {
  const matchers = buildTermMatchers({ query, mode, caseSensitive });
  if (matchers.length === 0 && !hasFilters(filters)) throw new Error("Type at least one word to search for.");

  const started = performance.now();
  const progress = {
    listing: true, listed: 0, listTotal: 0, done: 0, total: 0, cached: 0, duplicates: 0,
    decrypted: 0, undecryptable: 0, errors: 0, notDecrypted: [],
  };
  const report = () => onProgress?.({ ...progress });
  // Measurements for the end-of-search log entries.
  const stats = {
    decryptingReads: 0, pages: 0, live: 0, readMs: [], extractMs: [], textChars: [], indexMs: null, indexError: null,
  };
  const context = {
    request: { query, mode, caseSensitive }, matchers, combine, filters, progress, stats, upload: createTextUpload(),
  };
  const folders = await listFolders(filters);
  const queryInfo = buildQueryInfo(filters, folders);
  log.info("Search started", {
    terms: matchers.map((m) => m.term), mode, combine: mode === "regex" ? "-" : combine, caseSensitive,
    filters, folders: folders.map((folder) => folder.path ?? folder.id),
    sentToThunderbird: { ...queryInfo, folderId: `${folders.length} folders` },
  });
  countMessages(folders).then((total) => {
    // Exact folder counts arrive while Thunderbird lists: the bar knows the real total.
    if (!progress.listing || !total) return;
    progress.listTotal = total;
    report();
  });

  const candidates = await listCandidates(queryInfo, filters, { progress, report, signal, stats });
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
    || filters.toDate || filters.hasAttachment || filters.encryptedOnly || filters.inFolder);
}

/**
 * Logs how long each phase took, for comparing searches and settings
 * (TODO.md steps 1-2). With several reads in flight, the time of one read
 * includes waiting for the others: compare messages/s, not read times.
 */
function logTiming({
  listingMs, checkingMs, done, cached, live, pages, messagesPerPage, readMs, extractMs, textChars, indexMs, indexError,
}) {
  const round = (stat, digits = 0) => stat && Object.fromEntries(
    Object.entries(stat).map(([key, value]) => [key, Number(value.toFixed(digits))]));
  const details = {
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
    readsInFlight: READS_IN_FLIGHT,
    getFullMs: round(summarize(readMs), 1),
    extractTextMs: round(summarize(extractMs), 1),
    textCharacters: round(summarize(textChars)),
  };
  const avgP95 = (stat, unit) => (stat ? `${stat.avg} ${unit} avg / ${stat.p95} ${unit} p95` : "n/a");
  const index = indexMs === null ? "" : ` ${cached} from the text index in ${details.textIndexSeconds} s,`;
  log.info(`Timing: listing ${details.listingSeconds} s (${pages} pages), checking ${details.checkingSeconds} s`
    + ` (${details.messagesPerSecond} messages/s):${index} ${live} read live (${READS_IN_FLIGHT} reads in flight).`
    + ` Per message read live: getFull ${avgP95(details.getFullMs, "ms")}, text extraction ${avgP95(details.extractTextMs, "ms")},`
    + ` text ${avgP95(details.textCharacters, "characters")}.`, details);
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
          log.warn(`Text index: the search in the index failed (${event.message}): ${left.length} messages are read live instead.`);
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
      const skipped = [duplicates && `${duplicates} duplicate copies`, excluded && `${excluded} excluded by the sender or recipient filters`];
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
 * @returns {Promise<object[]>} MailFolders (at least `id`)
 */
async function listFolders(filters) {
  if (filters.folderIds?.length) return filters.folderIds.map((id) => ({ id }));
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
 * decrypting.
 */
function buildQueryInfo(filters, folders) {
  const queryInfo = {
    folderId: folders.map((folder) => folder.id), includeSubFolders: false, messagesPerPage: MESSAGES_PER_PAGE,
  };
  if (filters.fromDate) queryInfo.fromDate = filters.fromDate;
  if (filters.toDate) queryInfo.toDate = filters.toDate;
  return queryInfo;
}

/**
 * Filters that only need the MessageHeader, checked before the message is
 * read: the sender and the recipients (never encrypted). `to` matches any
 * recipient: To, Cc or Bcc.
 */
function matchesHeaderFilters(message, filters) {
  const list = (...lists) => lists.flatMap((addresses) => addresses ?? []).join("\n");
  if (filters.from && !includesIgnoreCase(message.author, filters.from)) return false;
  if (filters.to && !includesIgnoreCase(list(message.recipients, message.ccList, message.bccList), filters.to)) return false;
  if (filters.cc && !includesIgnoreCase(list(message.ccList), filters.cc)) return false;
  if (filters.bcc && !includesIgnoreCase(list(message.bccList), filters.bcc)) return false;
  return true;
}

/**
 * Reads one candidate live, matches it, and hands its text to the text index.
 * @returns {Promise<object|null>} the result, or null if it does not match
 */
async function scanMessage({ message, key }, context) {
  const { progress } = context;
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

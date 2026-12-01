// Search orchestration. Owner: Person A.
//
// Thunderbird's own search (messages.query with `body` or `fullText`) has no
// index either: it reads, parses and decrypts every candidate message, like
// this code. But it has no whole-word or regex mode, returns no snippets,
// lists folder by folder, and matches `subject` against its database, where
// an encrypted message is "..." until opened in Thunderbird. So the text
// search is done here: every candidate message is loaded with getFull(),
// which decrypts OpenPGP and S/MIME messages (TB 125+), and the subject and
// body are matched locally.
import { buildTermMatchers, makeSnippets, mergeRanges, toSegments } from "./matchers.js";
import {
  describeStructure, extractSubject, extractText, hasEncryptedContent, hasInlinePgp, isPlaceholderSubject, removePgpBlocks,
} from "./body.js";
import { errorText, log } from "./log.js";

const READS_IN_FLIGHT = 16; // messages read at the same time
// Thunderbird pauses 25 ms after each page of a listing (100 messages by
// default): 25 s per 100k messages. Bigger pages remove most of that pause;
// Thunderbird's main thread is blocked while it fills a page, so they stay
// small enough not to freeze it, and a page still comes at least every second
// (autoPaginationTimeout, default 1000 ms) to update the progress bar.
const MESSAGES_PER_PAGE = 1000;
const MAX_SNIPPETS = 5; // per message
const MAX_MATCHES_PER_TERM = 50; // per message, enough to build the snippets
const LOG_PREVIEW_CHARS = 300; // text preview of each encrypted message in the log
const INSPECT_PREVIEW_CHARS = 2000; // text preview of an inspected message

/**
 * Searches messages, newest first, and yields the matching ones as they are
 * found. A message matches when the terms are found in its subject or in its
 * body (all terms, or at least one, depending on `combine`).
 * Junk and Trash folders (with their subfolders) are skipped unless
 * `filters.includeJunkTrash`; `filters.excludeAccountIds` skips accounts.
 * `filters.encryptedOnly` keeps only encrypted messages (decrypted or not).
 * @param {{
 *   query: string,
 *   mode: "substring"|"word"|"regex",
 *   caseSensitive: boolean,
 *   combine?: "all"|"any",
 *   filters?: {from?: string, subject?: string, fromDate?: Date, toDate?: Date,
 *              hasAttachment?: boolean, encryptedOnly?: boolean, folderIds?: string[],
 *              excludeAccountIds?: string[], includeJunkTrash?: boolean},
 *   signal?: AbortSignal,
 *   onProgress?: (progress: Progress) => void
 * }} opts
 * @yields {{message: object, folders: object[], rank: number, encrypted: boolean, decrypted: boolean,
 *           subject: Array<{text: string, hit: boolean}>,
 *           snippets: Array<Array<{text: string, hit: boolean}>>,
 *           progress: Progress}}
 * Messages are read newest first, several at a time, and yielded as their
 * reads finish, so the order is only roughly newest first: `rank` is the exact
 * position of the message in the newest-first list. `folders` are the folders
 * holding a copy of the message (Gmail labels), the one read first.
 * `encrypted`: the message is encrypted. `decrypted`: it was decrypted, so its
 * body was searched (an undecryptable message can still match on its subject).
 *
 * @typedef {{listing: boolean, listed: number, listTotal: number, done: number, total: number,
 *            duplicates: number, decrypted: number, undecryptable: number, errors: number,
 *            notDecrypted: Array<{message: object, reason: string}>}} Progress
 * While `listing`, Thunderbird has listed `listed` messages out of `listTotal`
 * (sum of the folder counts, 0 until known). Then `done` of the `total`
 * messages to read are read; `duplicates` copies are skipped, not read.
 * `notDecrypted` lists the encrypted messages whose body could not be searched.
 * It is the same array in every update, filled while the search runs.
 *
 * Every encrypted message checked is recorded in the log (lib/log.js) with its
 * MIME structure, the amount of text read and a preview of it. The end of the
 * search is logged with a summary and the timing of each phase.
 */
export async function* search({ query, mode, caseSensitive, combine = "all", filters = {}, signal, onProgress }) {
  const matchers = buildTermMatchers({ query, mode, caseSensitive });
  if (matchers.length === 0) throw new Error("Type at least one word to search for.");

  const started = performance.now();
  const progress = {
    listing: true, listed: 0, listTotal: 0, done: 0, total: 0, duplicates: 0,
    decrypted: 0, undecryptable: 0, errors: 0, notDecrypted: [],
  };
  const report = () => onProgress?.({ ...progress });
  // Measurements for the end-of-search log entries.
  const stats = { decryptingReads: 0, pages: 0, readMs: [], extractMs: [], textChars: [] };
  const context = { matchers, combine, filters, progress, stats };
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
    for await (const { item, result } of readPool(candidates, (c) => scanMessage(c.message, context), signal)) {
      if (signal?.aborted) return;
      progress.done++;
      report();
      if (!result) continue;
      found++;
      yield { ...result, folders: item.folders, rank: item.rank, progress: { ...progress } };
    }
    completed = !signal?.aborted;
  } finally {
    const finished = performance.now();
    const encrypted = progress.decrypted + progress.undecryptable;
    const seconds = ((finished - started) / 1000).toFixed(1);
    log.info(`Search ${completed ? "finished" : "cancelled"} in ${seconds} s: ${found} found in ${progress.done} messages read`
      + ` (${progress.done - encrypted - progress.errors} not encrypted, ${encrypted} encrypted:`
      + ` ${progress.decrypted} decrypted, ${progress.undecryptable} not decrypted; ${progress.errors} read errors).`
      + ` ${progress.duplicates} duplicate copies skipped, ${stats.decryptingReads} second reads to decrypt.`);
    logTiming({
      listingMs: listed - started, readingMs: finished - listed, done: progress.done,
      messagesPerPage: queryInfo.messagesPerPage, ...stats,
    });
  }
}

/**
 * Logs how long each phase took, for comparing searches and settings
 * (TODO.md steps 1-2). With several reads in flight, the time of one read
 * includes waiting for the others: compare messages/s, not read times.
 */
function logTiming({ listingMs, readingMs, done, pages, messagesPerPage, readMs, extractMs, textChars }) {
  const round = (stat, digits = 0) => stat && Object.fromEntries(
    Object.entries(stat).map(([key, value]) => [key, Number(value.toFixed(digits))]));
  const details = {
    listingSeconds: Number((listingMs / 1000).toFixed(1)),
    pages,
    messagesPerPage,
    readingSeconds: Number((readingMs / 1000).toFixed(1)),
    messagesRead: done,
    messagesPerSecond: Number((done / Math.max(readingMs / 1000, 0.001)).toFixed(1)),
    readsInFlight: READS_IN_FLIGHT,
    getFullMs: round(summarize(readMs), 1),
    extractTextMs: round(summarize(extractMs), 1),
    textCharacters: round(summarize(textChars)),
  };
  const avgP95 = (stat, unit) => (stat ? `${stat.avg} ${unit} avg / ${stat.p95} ${unit} p95` : "n/a");
  log.info(`Timing: listing ${details.listingSeconds} s (${pages} pages), reading ${details.readingSeconds} s`
    + ` (${details.messagesPerSecond} messages/s, ${READS_IN_FLIGHT} reads in flight).`
    + ` Per message: getFull ${avgP95(details.getFullMs, "ms")}, text extraction ${avgP95(details.extractTextMs, "ms")},`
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
 * Calls `work` on the items with up to READS_IN_FLIGHT calls running, started
 * in list order, and yields `{item, result}` as each one finishes: a slow
 * message (an IMAP download, a big decryption) does not hold up the others.
 * Starts no new call once `signal` is aborted or the caller stops iterating.
 */
async function* readPool(items, work, signal) {
  const finished = [];
  let next = 0;
  let running = 0;
  let stopped = false;
  let wake = null;
  const fill = () => {
    while (running < READS_IN_FLIGHT && next < items.length && !stopped && !signal?.aborted) {
      const item = items[next++];
      running++;
      work(item)
        .then((result) => ({ item, result }), (error) => ({ item, error }))
        .then((outcome) => {
          running--;
          finished.push(outcome);
          fill();
          wake?.();
        });
    }
  };
  try {
    fill();
    while (running > 0 || finished.length > 0) {
      if (finished.length === 0) {
        await new Promise((resolve) => (wake = resolve));
        wake = null;
        continue;
      }
      const outcome = finished.shift();
      if ("error" in outcome) throw outcome.error;
      yield outcome;
    }
  } finally {
    stopped = true;
  }
}

/**
 * Lists the messages to read, newest first. Thunderbird lists them folder by
 * folder and has no sort option, so the whole list (headers only, cheap) is
 * collected and sorted before any message is read.
 * Gmail shows the same message once per label (Inbox, All Mail, each label):
 * copies with the same Message-ID in the same account are read once, and the
 * candidate keeps the folders of all of them.
 * @returns {Promise<Array<{message: object, folders: object[], rank: number}>>}
 */
async function listCandidates(queryInfo, filters, { progress, report, signal, stats }) {
  const candidates = [];
  const byMessageId = new Map();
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
        const key = message.headerMessageId ? `${message.folder?.accountId}\n${message.headerMessageId}` : null;
        const first = key && byMessageId.get(key);
        if (first) {
          first.folders.push(message.folder);
          duplicates++;
          continue;
        }
        const candidate = { message, folders: [message.folder], rank: 0 };
        if (key) byMessageId.set(key, candidate);
        candidates.push(candidate);
      }
      progress.duplicates += duplicates;
      const skipped = [duplicates && `${duplicates} duplicate copies`, excluded && `${excluded} excluded by the sender filter`];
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
  log.info(`${candidates.length} messages to read, newest first (${progress.duplicates} duplicate copies skipped)`);
  report();
  return candidates;
}

/**
 * Runs the same reading, decryption and matching as search() on one message
 * and writes everything it finds to the log: decryption status, MIME
 * structure, subjects, the text read (preview) and the hits of each term.
 * For checking a message that the search should have found.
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
  const { full, subject, body, encrypted, decrypted, failReason } = analysis;

  let outcome = "no search words typed";
  let termHits;
  if (query.trim()) {
    try {
      const matchers = buildTermMatchers({ query, mode, caseSensitive });
      ({ outcome, termHits } = await evaluate(message, analysis, { matchers, combine, filters: {} }));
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
 * every folder inside them. `filters.folderIds`, if given, are used as they are.
 * @returns {Promise<object[]>} MailFolders (at least `id`)
 */
async function listFolders(filters) {
  if (filters.folderIds?.length) return filters.folderIds.map((id) => ({ id }));
  const excluded = new Set(filters.excludeAccountIds ?? []);
  const skipped = (folder) => folder.isVirtual || folder.isTag || folder.isUnified
    || (!filters.includeJunkTrash && folder.specialUse?.some((use) => use === "junk" || use === "trash"));
  const folders = [];
  const walk = (list) => {
    for (const folder of list ?? []) {
      if (skipped(folder)) continue;
      folders.push(folder);
      walk(folder.subFolders);
    }
  };
  for (const account of await messenger.accounts.list(true)) {
    if (!excluded.has(account.id)) walk(account.rootFolder?.subFolders ?? account.folders);
  }
  if (folders.length === 0) throw new Error("No folders to search: check the accounts chosen.");
  const isArchive = (folder) => Number(folder.specialUse?.includes("archives") ?? false);
  return folders.sort((a, b) => isArchive(a) - isArchive(b)); // stable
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

/** Filters that only need the MessageHeader, checked before the costly getFull(). */
function matchesHeaderFilters(message, filters) {
  if (filters.from && !includesIgnoreCase(message.author, filters.from)) return false;
  return true;
}

/**
 * Reads the message, decrypting it only if it is encrypted. Returns the
 * (decrypted) tree, or for an encrypted message Thunderbird cannot decrypt,
 * the tree with decryptionStatus "fail" plus a `failReason`.
 * @param {object} message MessageHeader
 * @param {{decryptingReads: number}} [stats] counts the second reads
 */
async function readMessage(message, stats) {
  // A plain read first: with decrypt: true Thunderbird also decodes every
  // attachment in memory, which is slow on big ones. Only encrypted messages
  // (about 1-2% of mail) get a second, decrypting read.
  let original = null;
  try {
    original = await messenger.messages.getFull(message.id, { decrypt: false });
    if (original.decryptionStatus !== "skipped" && !hasEncryptedContent(original)) return original;
  } catch {
    // Some malformed encrypted messages only fail the plain read (e.g. S/MIME
    // without smime-type): try the decrypting read before giving up.
  }

  if (stats) stats.decryptingReads++;
  try {
    const full = await messenger.messages.getFull(message.id, { decrypt: true });
    if (full.decryptionStatus === "fail") {
      // Returned (not thrown) when Thunderbird has no access to the keys, e.g.
      // its Primary Password is not unlocked, or decryption failed.
      full.failReason = "Thunderbird could not decrypt it (keys locked or missing)";
    }
    return full;
  } catch (error) {
    // Neither read worked: a real read error, e.g. an IMAP message not stored
    // offline while the server is unreachable.
    if (!original) throw error;
    // For PGP/MIME, Thunderbird throws "Error reading message" instead of
    // returning "fail", e.g. when the message is encrypted to a key it does not
    // have. The undecrypted tree is kept: only its plain text parts are
    // searched, and inline PGP blocks are removed before matching.
    return {
      ...original,
      decryptionStatus: "fail",
      failReason: "decryption error (no matching secret key, or the key could not be unlocked)",
      thunderbirdError: errorText(error),
    };
  }
}

/**
 * Reads (and decrypts) the message and extracts what the search matches:
 * the real subject and the body text.
 * @param {object} message MessageHeader
 * @param {{decryptingReads: number, readMs: number[], extractMs: number[], textChars: number[]}} [stats]
 *   receives the time of the reads and of the text extraction, and the length of the text
 */
async function analyzeMessage(message, stats) {
  const readStarted = performance.now();
  const full = await readMessage(message, stats);
  const extractStarted = performance.now();
  const subject = extractSubject(full, message.subject);
  let body = await extractText(full);
  const extracted = performance.now();

  let encrypted = full.decryptionStatus === "success" || full.decryptionStatus === "fail";
  let decrypted = full.decryptionStatus === "success";
  let failReason = full.failReason;
  if (hasInlinePgp(body)) {
    // An inline PGP block still armored after decryption: Thunderbird could
    // not decrypt it. Search only the plain text around it.
    body = removePgpBlocks(body);
    if (!decrypted) {
      // (A decrypted message may just quote someone else's armored block.)
      encrypted = true;
      failReason ??= "contains an inline PGP block Thunderbird could not decrypt";
    }
  }
  if (failReason) decrypted = false;
  if (stats) {
    stats.readMs.push(extractStarted - readStarted);
    stats.extractMs.push(extracted - extractStarted);
    stats.textChars.push(subject.length + body.length);
  }
  return { full, subject, body, encrypted, decrypted, failReason };
}

async function scanMessage(message, context) {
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

  const { result, outcome, termHits } = await evaluate(message, analysis, context);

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
  return result;
}

/**
 * Applies the encrypted-only filter, the subject filter, the search terms and
 * the attachment filter.
 * `termHits` tells, for each term, how often it was found in subject and body.
 */
async function evaluate(message, { subject, body, encrypted, decrypted }, { matchers, combine, filters }) {
  // Checked here, after reading: Thunderbird's database does not record
  // whether a message is encrypted.
  if (filters.encryptedOnly && !encrypted) {
    return { result: null, outcome: "excluded by the encrypted-only filter" };
  }
  if (filters.subject && !includesIgnoreCase(subject, filters.subject)) {
    return { result: null, outcome: "excluded by the subject filter" };
  }

  const hits = matchers.map((matcher, index) => ({
    subject: matcher.find(subject).map((m) => ({ ...m, terms: new Set([index]) })),
    body: matcher.find(body, MAX_MATCHES_PER_TERM).map((m) => ({ ...m, terms: new Set([index]) })),
  }));
  const termHits = matchers.map((m, i) => ({
    term: m.term, inSubject: hits[i].subject.length, inBody: hits[i].body.length,
  }));
  const found = hits.map((h) => h.subject.length > 0 || h.body.length > 0);
  if (!(combine === "any" ? found.some(Boolean) : found.every(Boolean))) {
    const missing = termHits.filter((t) => !t.inSubject && !t.inBody).map((t) => `"${t.term}"`);
    return { result: null, outcome: `no match (not found: ${missing.join(", ")})`, termHits };
  }

  // Checked last: one extra call, and only for messages that already match.
  // listAttachments() also sees the attachments of decrypted messages.
  if (filters.hasAttachment) {
    const attachments = await messenger.messages.listAttachments(message.id).catch((error) => {
      log.warn(`Could not list the attachments of "${message.subject}"`, { ...describe(message), error: errorText(error) });
      return [];
    });
    if (attachments.length === 0) return { result: null, outcome: "excluded by the attachment filter", termHits };
  }

  const where = [hits.some((h) => h.subject.length) && "subject", hits.some((h) => h.body.length) && "body"];
  return {
    outcome: `MATCH in ${where.filter(Boolean).join(" and ")}`,
    termHits,
    result: {
      message,
      encrypted,
      decrypted,
      subject: toSegments(subject, mergeRanges(hits.flatMap((h) => h.subject))),
      snippets: makeSnippets(body, hits.flatMap((h) => h.body), { max: MAX_SNIPPETS }),
    },
  };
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

function includesIgnoreCase(text, part) {
  return (text ?? "").toLocaleLowerCase().includes(part.trim().toLocaleLowerCase());
}

// Builds the text index: the extracted subject and body of every message
// (TODO.md step 4). Owner: Person A.
//
// Runs in the persistent background page, next to lib/indexer.js (the list of
// messages), and stores into the same database (lib/index-db.js, `texts`).
// - First build (an empty index: first run, Delete index): the messages are
//   read while the indexer lists them, from the headers it announces
//   (firstBuild()), newest first among those announced so far, Junk and
//   Trash last. No wait, and no second listing.
// - Pass at startup, with an index already built: 30 s after Thunderbird
//   starts (and after the indexer's startup check), every folder is listed
//   and the messages without a text are read, newest first, Junk and Trash
//   last. The stored keys are the checkpoint: after a restart, a new pass
//   skips the texts already stored.
// - Differential: the messages the indexer adds (new mail, moves, startup
//   check, Verify & repair) are read before the rest. Each search also sends
//   the texts it had to read live (storeFromSearch).
// - Messages whose subject is a placeholder ("...": encrypted with a
//   protected subject) are read after the other ones, before Junk and Trash:
//   their reads cost the most, and plain mail is then indexed much sooner.
// - Messages that could not be decrypted are remembered across restarts
//   (meta "undecryptable") and tried again after 7 days, or at once when a
//   search decrypts one of them (keys unlocked since).
// - While a search runs, no new read starts: the search reads live too.
// - Every minute during a pass, and at its end, one log line tells the speed
//   and where the time goes (reads, decryption, sizes, pauses).
// - Texts extracted by an older extractor (EXTRACTOR_VERSION in lib/body.js)
//   are extracted again, after the missing ones. Meanwhile the search uses them.
//   Those that upgradeTextRecord() can complete are not read again (e.g. for
//   version 2, the texts of messages without attachments).
// Reading is the same as the live search's (lib/reader.js). A message whose
// text must not be stored (headers only) or that cannot be read is skipped
// until the next session, so it is never retried in a loop.
import { folderKey, keyOf } from "./index-db.js";
import { EXTRACTOR_VERSION, isPlaceholderSubject, upgradeTextRecord } from "./body.js";
import { analyzeMessage, newReadStats, summarize, textRecord } from "./reader.js";
import { errorText } from "./log.js";

const START_DELAY_MS = 30 * 1000; // after Thunderbird starts
const RETRY_MS = 5 * 60 * 1000; // after a failed pass
// Messages read at the same time. getFull() parses on Thunderbird's main
// thread: from 4 to 16 reads gains only 15-35 % (bench/INDEX-BUILD-PERFORMANCE.md
// in the test harness), and the user may be using Thunderbird meanwhile. So 4
// while the user works, 8 when Thunderbird is idle or the screen locked (no
// input for IDLE_AFTER_S, idle API).
const READS_ACTIVE = 4;
const READS_IDLE = 8;
const IDLE_AFTER_S = 60;
const MESSAGES_PER_PAGE = 1000; // as in lib/search.js
const WRITE_BATCH = 200; // texts per write (as TEXT_BATCH in index-db.js: measured −41 % IndexedDB time vs 50)
const WRITE_EVERY_MS = 2000; // ...or at least this often
const STATUS_INTERVAL_MS = 500; // at most this often to onStatus
const SAMPLES = 10; // skipped messages described in the log
const PROGRESS_LOG_MS = 60 * 1000; // a log line on the speed of the pass this often
const UNDECRYPTABLE = "undecryptable"; // meta record: [key, time of the failed decryption] pairs
const UNDECRYPTABLE_RETRY_MS = 7 * 24 * 3600 * 1000; // a message not decrypted is tried again after this
const UNDECRYPTABLE_SAVE_MS = 10 * 1000; // the meta record is written at most this often

/**
 * @typedef {object} TextStatus
 * @property {"waiting"|"listing"|"indexing"|"paused"|"ready"|"error"} state
 * @property {number} texts    stored texts
 * @property {number} pending  messages still to read (this pass and new mail)
 * @property {number} done     texts stored by this pass
 * @property {number} skipped  messages not indexed this session (see skippedBy)
 * @property {{readError: number, notDecrypted: number, headersOnly: number, notListed: number}} skippedBy
 * @property {number|null} rate     messages/s of this pass
 * @property {number} reads    messages read at the same time (more while Thunderbird is idle)
 * @property {number|null} startsAt when the first pass starts (ms), while waiting
 * @property {string|null} error
 */

/**
 * Creates the text indexer of the background page.
 * @param {{log: object, store: () => object|null, onStatus?: (status: TextStatus) => void, delays?: {start?: number}}} options
 *   store: returns the IndexStore once lib/indexer.js has opened it
 */
export function createTextIndexer({ log, store: getStore, onStatus = () => {}, delays = {} }) {
  const { start: startDelay = START_DELAY_MS } = delays;
  const queue = new Map(); // key → item: messages added by the indexer, read first
  let backlog = []; // items of this pass, in reading order
  let next = 0; // position in backlog
  // A first build read as the indexer announces it (firstBuild()): its items,
  // Junk and Trash last then newest first; `keys` holds every key queued, so a
  // message in several folders is read once; `low` is null until the folder
  // tree is read (items wait in `waiting`); `done` once the indexer's build ends.
  let build = null; // {heap, keys, low, waiting, done}
  let streamed = -1; // the generation whose first build was read this way (no listing needed)
  const stored = new Set(); // keys stored since this pass listed the texts (by a read or a search)
  const skipped = new Map(); // key → reason: not indexed this session
  const searching = new Set(); // pages running a search
  let running = 0;
  let readsInFlight = READS_ACTIVE; // READS_IDLE while the user is away (watchIdle())
  let started = false; // a pass has begun: until then, new mail is left to it
  let listing = false;
  let generation = 0; // changes on reset: reads of an older generation are dropped
  let writes = [];
  let writing = Promise.resolve(); // the writes in progress, in order (flush())
  let writeTimer = null;
  let startTimer = null;
  let retryTimer = null;
  let statusTimer = null;
  let progressTimer = null;
  // The pass running: why, since when, skipped messages described in the log,
  // its reads' measurements (lib/reader.js) and the time paused for searches.
  let pass = null; // {reason, startedAt, samples, stats, pausedMs, pausedAt}
  // Messages not decrypted, this session or an earlier one: key → time of the attempt.
  let undecryptable = new Map();
  let undecryptableLoaded = -1; // the generation whose meta record was read
  let undecryptableChanged = false;
  let undecryptableTimer = null;
  let undecryptableSaving = Promise.resolve();
  let rescanPending = null; // a pass to run once the current one ends (reason)
  /** @type {TextStatus} */
  const status = {
    state: "waiting", texts: 0, pending: 0, done: 0, skipped: 0,
    skippedBy: { readError: 0, notDecrypted: 0, headersOnly: 0, notListed: 0 },
    rate: null, reads: READS_ACTIVE, startsAt: null, error: null,
  };

  /** Messages still to read, the ones being read included. */
  function pending() {
    return backlog.length - next + queue.size + (build ? build.heap.size + build.waiting.length : 0) + running;
  }

  /** A first build is still being listed by the indexer: more messages will come. */
  function building() {
    return Boolean(build && !build.done);
  }

  function notify(now = false) {
    status.pending = pending();
    status.reads = readsInFlight;
    status.skipped = skipped.size;
    status.rate = pass && status.done ? Number((status.done / Math.max((Date.now() - pass.startedAt) / 1000, 1)).toFixed(1)) : null;
    if (!listing && status.state !== "waiting" && status.state !== "error") {
      status.state = status.pending === 0 && !building() ? "ready" : searching.size ? "paused" : "indexing";
    }
    if (now) {
      clearTimeout(statusTimer);
      statusTimer = null;
      onStatus({ ...status, skippedBy: { ...status.skippedBy } });
    } else if (!statusTimer) {
      statusTimer = setTimeout(() => {
        statusTimer = null;
        notify(true);
      }, STATUS_INTERVAL_MS);
    }
  }

  /**
   * The number of stored texts, from the store's totals (no IndexedDB read).
   * With `exact`, counted again (linear in the number of records): at the
   * end of each pass.
   */
  async function refreshCount({ exact = false } = {}) {
    const store = getStore();
    if (store) status.texts = ((!exact && store.totals()) || await store.counts()).texts;
  }

  /**
   * Starts the first pass 30 s from now, and not before `after` settles
   * (the indexer's startup job: the texts of messages it does not list yet
   * would be dropped).
   * @param {{after?: Promise<unknown>}} [options]
   */
  function start({ after = Promise.resolve() } = {}) {
    const own = generation;
    status.startsAt = Date.now() + startDelay;
    notify(true);
    const delay = new Promise((resolve) => (startTimer = setTimeout(resolve, startDelay)));
    after.catch(() => {}).then(() => {
      updateCount();
      endBuild(own);
    });
    // A first build already read every message it announced: nothing to list.
    Promise.all([after.catch(() => {}), delay]).then(() => streamed !== own && own === generation && runPass("startup"));
  }

  /** The indexer's build (`after`) has ended: once its messages are read, the pass ends. */
  function endBuild(own) {
    if (own !== generation || !build) return;
    build.done = true;
    pump();
  }

  /** Queues a message announced during a first build. */
  function queueBuild(key, message) {
    if (build.keys.has(key)) return;
    build.keys.add(key);
    const item = {
      key, message: slim(message), time: new Date(message.date).getTime() || 0, low: false,
      encrypted: isPlaceholderSubject(message.subject),
    };
    if (!build.low) return build.waiting.push(item);
    item.low = build.low.has(folderKey(message.folder.accountId, message.folder.path));
    build.heap.push(item);
  }

  /** Takes the number of stored texts from the store's totals (removing messages removes their texts). */
  function updateCount() {
    refreshCount().catch(() => {}).then(() => notify());
  }

  /**
   * Lists every folder and queues the messages without a current text,
   * newest first, then reads them.
   */
  async function runPass(reason) {
    clearTimeout(retryTimer);
    const store = getStore();
    const own = generation;
    started = true;
    listing = true;
    Object.assign(status, { state: "listing", startsAt: null, error: null });
    notify(true);
    try {
      if (!store) throw new Error("the index is not open");
      await flush(); // texts waiting to be written would otherwise look missing
      if (undecryptableLoaded !== own) await loadUndecryptable(store, own);
      stored.clear(); // before reading the keys: a text stored from now on is in one of the two
      const [keys, stale] = await Promise.all([store.textKeys(), store.staleTextKeys(EXTRACTOR_VERSION)]);
      const staleKeys = new Set(stale);
      const current = new Set(keys.filter((key) => !staleKeys.has(key)));
      const { folders, low } = await listFolders();
      const items = [];
      const seen = new Set();
      let remembered = 0;
      for await (const messages of listMessages(folders)) {
        if (own !== generation) return;
        for (const message of messages) {
          const key = keyOf(message);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          if (current.has(key) || skipped.has(key)) continue;
          if (undecryptable.has(key)) {
            // Not decrypted at an earlier pass: searched live until it is tried again.
            skipped.set(key, "notDecrypted");
            status.skippedBy.notDecrypted++;
            remembered++;
            continue;
          }
          items.push({
            key,
            message: slim(message),
            time: new Date(message.date).getTime() || 0,
            stale: staleKeys.has(key),
            low: low.has(folderKey(message.folder.accountId, message.folder.path)),
            encrypted: isPlaceholderSubject(message.subject),
          });
        }
      }
      if (own !== generation) return;
      forgetGone(seen);
      // Missing texts before the ones to extract again; Junk and Trash last;
      // encrypted (placeholder subject) after the others; newest first.
      items.sort((a, b) => a.stale - b.stale || a.low - b.low || a.encrypted - b.encrypted || b.time - a.time);
      backlog = items;
      next = 0;
      beginPass(reason);
      status.done = 0;
      await refreshCount();
      const restale = items.filter((item) => item.stale).length;
      const encrypted = items.filter((item) => item.encrypted).length;
      log.info(`Index: text index (${reason}): ${plural(status.texts, "text")} stored, ${plural(items.length, "message")} to read`
        + (restale ? ` (${restale} of them to extract again with the new extractor)` : "")
        + (encrypted ? `, ${plural(encrypted, "encrypted message")} (subject "...") read after the others` : "") + "."
        + (remembered ? ` ${plural(remembered, "message")} not decrypted at an earlier pass: searched live, tried again 7 days`
          + " after that attempt or as soon as a search decrypts one of them." : ""),
      { reason, stored: status.texts, toRead: items.length, toExtractAgain: restale, encrypted, notDecryptedBefore: remembered,
        messagesListed: seen.size });
    } catch (error) {
      status.state = "error";
      status.error = errorText(error);
      log.error(`Index: the text index could not list the messages (${reason}): ${errorText(error)}. Trying again in 5 minutes.`);
      retryTimer = setTimeout(() => runPass("retry"), RETRY_MS);
      return;
    } finally {
      if (own === generation) listing = false;
    }
    notify(true);
    pump();
  }

  /**
   * Follows the idle state: more reads at a time while the user is away. The
   * state is known only with the "idle" permission; without it, READS_ACTIVE.
   */
  function watchIdle() {
    const idle = globalThis.messenger?.idle;
    if (!idle) return;
    const apply = (state) => {
      const reads = state === "active" ? READS_ACTIVE : READS_IDLE;
      if (reads === readsInFlight) return;
      readsInFlight = reads;
      if (pending()) log.info(`Index: text index: ${reads} reads at a time (Thunderbird ${state === "active" ? "in use" : state}).`);
      pump();
    };
    try {
      idle.setDetectionInterval(IDLE_AFTER_S);
      idle.onStateChanged.addListener(apply);
      idle.queryState(IDLE_AFTER_S).then(apply, () => {});
    } catch (error) {
      log.warn(`Index: text index: the idle state is unknown, ${READS_ACTIVE} reads at a time: ${errorText(error)}`);
    }
  }

  /** Starts reads until `readsInFlight` run, unless a search is running. */
  function pump() {
    while (started && !listing && searching.size === 0 && running < readsInFlight) {
      const item = take();
      if (!item) break;
      running++;
      const own = generation;
      read(item, own).catch((error) => {
        log.error(`Index: text index: unexpected error: ${errorText(error)}`);
      }).finally(() => {
        if (own !== generation) return;
        running--;
        pump();
      });
    }
    if (!listing && pending() === 0 && !building()) finishPass();
    notify();
  }

  /** The next message to read: new mail first, then the first build's, then this pass's list. */
  function take() {
    for (const [key, item] of queue) {
      queue.delete(key);
      return item;
    }
    while (build?.heap.size) {
      const item = build.heap.pop();
      if (!stored.has(item.key) && !skipped.has(item.key)) return item;
    }
    while (next < backlog.length) {
      const item = backlog[next++];
      if (!stored.has(item.key) && !skipped.has(item.key)) return item;
    }
    return null;
  }

  async function read(item, own) {
    const { key, message } = item;
    if (stored.has(key)) return;
    const store = getStore();
    if (!store) return;
    if (item.fromQueue || item.stale) {
      // New mail is often a new copy of a message already stored (a move, a Gmail label);
      // a text from an older extractor may be completed without reading the message.
      const [existing] = await store.getTexts([key]);
      if (own !== generation) return;
      if (existing && existing.v >= EXTRACTOR_VERSION) return;
      const upgraded = existing && upgradeTextRecord(existing);
      if (upgraded) {
        write([upgraded]);
        status.done++;
        if (pass) pass.upgraded++;
        return;
      }
    }
    let analysis;
    try {
      analysis = await analyzeMessage(message, pass?.stats);
    } catch (error) {
      skip(item, "readError", errorText(error));
      return;
    }
    if (own !== generation) return;
    const record = textRecord(key, message, analysis);
    if (!record) {
      if (analysis.failReason) rememberUndecryptable(key, true);
      skip(item, analysis.failReason ? "notDecrypted" : "headersOnly", analysis.failReason ?? "only the headers are downloaded");
      return;
    }
    rememberUndecryptable(key, false);
    write([record]);
    status.done++;
  }

  /** Starts measuring a pass, with a log line on its speed every minute. */
  function beginPass(reason) {
    pass = {
      reason, startedAt: Date.now(), samples: [], stats: newReadStats(), upgraded: 0, pausedMs: 0, pausedAt: searching.size ? Date.now() : null,
    };
    clearInterval(progressTimer);
    progressTimer = setInterval(() => {
      logProgress(pass);
      saveUndecryptable();
    }, PROGRESS_LOG_MS);
  }

  /**
   * Logs how fast the pass reads and where the time goes: how many messages
   * are encrypted and how long their decrypting read takes, the plain reads,
   * the message sizes, the text extraction, and the time paused for searches.
   * @param {object|null} measured the pass
   * @param {number} [now] the end of the pass
   */
  function logProgress(measured, now = Date.now(), final = false) {
    if (!measured) return;
    const { stats, reason, startedAt } = measured;
    const read = stats.readMs.length;
    if (read === 0) return;
    const seconds = Math.max((now - startedAt) / 1000, 0.001);
    const pausedMs = measured.pausedMs + (measured.pausedAt ? now - measured.pausedAt : 0);
    const { none, success, fail } = stats.outcomes;
    const encrypted = success + fail;
    const round = (stat, scale = 1) => stat && { avg: Math.round(stat.avg / scale), p95: Math.round(stat.p95 / scale) };
    const decrypting = round(summarize(stats.decryptMs));
    const plain = round(summarize(stats.plainMs));
    const size = round(summarize(stats.sizes), 1024);
    const extraction = summarize(stats.extractMs);
    const avgP95 = (stat, unit) => (stat ? `avg ${stat.avg} / p95 ${stat.p95} ${unit}` : "none");
    log.info(`Index: text index${final ? ` (${reason}, end of the pass)` : ` (${reason})`}: ${read} read in ${Math.round(seconds)} s`
      + ` (${(read / seconds).toFixed(1)}/s, ${readsInFlight} at a time);`
      + ` encrypted ${Math.round((100 * encrypted) / Math.max(none + encrypted, 1))} % (decrypting read ${avgP95(decrypting, "ms")},`
      + ` ${fail} not decrypted); plain read ${avgP95(plain, "ms")}; size ${avgP95(size, "KB")};`
      + ` extraction avg ${extraction ? extraction.avg.toFixed(1) : 0} ms (${plural(stats.htmlParts, "HTML part")});`
      + ` paused for searches ${Math.round(pausedMs / 1000)} s.`,
    {
      reason, read, seconds: Math.round(seconds), perSecond: Number((read / seconds).toFixed(1)), readsAtATime: readsInFlight,
      outcomes: { ...stats.outcomes }, decryptingReads: stats.decryptingReads, decryptingReadMs: decrypting, plainReadMs: plain,
      sizeKB: size, extractionMs: round(extraction), htmlParts: stats.htmlParts, pausedSeconds: Math.round(pausedMs / 1000),
    });
  }

  /**
   * Reads the messages not decrypted at an earlier pass (meta record), and
   * keeps those tried less than 7 days ago: the others are read again.
   */
  async function loadUndecryptable(store, own) {
    let saved = [];
    try {
      saved = (await store.getMeta(UNDECRYPTABLE)) ?? [];
    } catch (error) {
      log.warn(`Index: text index: could not read the messages not decrypted before: ${errorText(error)}`);
    }
    if (own !== generation) return;
    undecryptableLoaded = own;
    for (const [key, time] of Array.isArray(saved) ? saved : []) {
      if (typeof key === "string" && Number.isFinite(time) && !undecryptable.has(key)) undecryptable.set(key, time);
    }
    const oldest = Date.now() - UNDECRYPTABLE_RETRY_MS;
    for (const [key, time] of undecryptable) {
      if (time <= oldest) {
        undecryptable.delete(key);
        undecryptableChanged = true;
      }
    }
  }

  /** Forgets the messages not decrypted that are no longer in any folder. */
  function forgetGone(listed) {
    for (const key of undecryptable.keys()) {
      if (listed.has(key)) continue;
      undecryptable.delete(key);
      undecryptableChanged = true;
    }
    saveUndecryptable();
  }

  /** Records whether the message could not be decrypted (true) or was read (false). */
  function rememberUndecryptable(key, failed) {
    if (failed) undecryptable.set(key, Date.now());
    else if (!undecryptable.delete(key)) return;
    undecryptableChanged = true;
    undecryptableTimer ??= setTimeout(saveUndecryptable, UNDECRYPTABLE_SAVE_MS);
  }

  /** Writes the messages not decrypted to the meta record, if they changed. */
  function saveUndecryptable() {
    clearTimeout(undecryptableTimer);
    undecryptableTimer = null;
    const store = getStore();
    if (!undecryptableChanged || !store) return undecryptableSaving;
    undecryptableChanged = false;
    const own = generation;
    const pairs = [...undecryptable];
    undecryptableSaving = undecryptableSaving.then(() => own === generation && store.setMeta(UNDECRYPTABLE, pairs)).catch((error) => {
      if (own !== generation) return;
      undecryptableChanged = true;
      log.warn(`Index: text index: could not save the messages not decrypted: ${errorText(error)}`);
    });
    return undecryptableSaving;
  }

  /**
   * A search decrypted a message that could not be decrypted before: the keys
   * are usable now (e.g. the Primary Password was entered). Every message not
   * decrypted is read again.
   */
  function retryUndecryptable() {
    const count = [...skipped.values()].filter((kind) => kind === "notDecrypted").length;
    undecryptable.clear();
    undecryptableChanged = true;
    saveUndecryptable();
    for (const [key, kind] of skipped) {
      if (kind !== "notDecrypted") continue;
      skipped.delete(key);
      status.skippedBy.notDecrypted--;
    }
    log.info(`Index: text index: a search decrypted a message that could not be decrypted before:`
      + ` the keys are usable now, ${plural(count, "message")} not decrypted will be read again.`);
    if (!started) return; // the first pass reads them
    if (pass || listing || build) rescanPending = "decryption works again";
    else runPass("decryption works again");
  }

  function skip(item, kind, reason) {
    skipped.set(item.key, kind);
    status.skippedBy[kind]++;
    if (pass && pass.samples.length < SAMPLES) {
      pass.samples.push({
        reason, subject: item.message.subject, date: item.message.date, folder: item.message.folder?.path,
      });
    }
  }

  /** Queues texts to store; they are written in batches. */
  function write(records) {
    for (const record of records) {
      writes.push(record);
      stored.add(record.key);
    }
    if (writes.length >= WRITE_BATCH) flush();
    else if (!writeTimer) writeTimer = setTimeout(flush, WRITE_EVERY_MS);
  }

  /**
   * Writes the queued texts. The writes run one after the other, and the
   * promise returned settles once every text queued so far is written: a
   * caller never mistakes a text being written for a missing one.
   */
  function flush() {
    clearTimeout(writeTimer);
    writeTimer = null;
    const store = getStore();
    if (writes.length && store) {
      const batch = writes;
      writes = [];
      const own = generation;
      writing = writing.then(() => save(store, batch, own));
    }
    return writing;
  }

  async function save(store, batch, own) {
    if (own !== generation) return; // the index was deleted meanwhile
    try {
      const { dropped } = await store.putTexts(batch);
      if (own !== generation) return;
      // Not in the list of messages (yet): the indexer announces them when it adds them.
      for (const key of dropped) {
        stored.delete(key);
        if (!skipped.has(key)) status.skippedBy.notListed++;
        skipped.set(key, "notListed");
      }
      await refreshCount();
    } catch (error) {
      for (const record of batch) stored.delete(record.key);
      log.error(`Index: could not save ${plural(batch.length, "text")}: ${errorText(error)}`);
    }
    notify();
  }

  /** Logs the end of a pass once its list is read. */
  function finishPass() {
    build = null;
    if (!pass) return;
    const finished = pass;
    const { reason, startedAt, samples, upgraded } = finished;
    const endedAt = Date.now();
    pass = null;
    clearInterval(progressTimer);
    progressTimer = null;
    const own = generation;
    Promise.all([flush(), saveUndecryptable()]).then(() => refreshCount({ exact: true })).catch(() => {}).then(() => {
      if (own !== generation) return;
      notify();
      const seconds = Number(((endedAt - startedAt) / 1000).toFixed(1));
      const by = status.skippedBy;
      if (status.done > 0 || skipped.size > 0) {
        const text = `Index: text index (${reason}): ${plural(status.done, "text")} stored in ${seconds} s`
          + `${status.done ? ` (${(status.done / Math.max(seconds, 1)).toFixed(1)} messages/s)` : ""}`
          + `${upgraded ? `, ${upgraded} of them completed without reading the message (texts of an older extractor)` : ""}`
          + `, ${plural(status.texts, "text")} in all.`
          + (skipped.size ? ` Not indexed this session: ${by.readError} could not be read, ${by.notDecrypted} could not be decrypted,`
            + ` ${by.headersOnly} have only their headers downloaded, ${by.notListed} are not in the list of messages yet;`
            + " they are searched live. The ones not decrypted are tried again 7 days after the attempt, or as soon as a search"
            + " decrypts one of them; the others at the next start." : "");
        (by.readError ? log.warn : log.info)(text, { reason, seconds, stored: status.done, upgraded, total: status.texts, skipped: { ...by }, samples });
        logProgress(finished, endedAt, true);
      }
      if (rescanPending && !pass && !listing) {
        const next = rescanPending;
        rescanPending = null;
        runPass(next);
      }
    });
  }

  watchIdle();

  return {
    start,
    updateCount,

    /**
     * The indexer starts a build from an empty index (first run, Delete
     * index): its announced messages are read as they come (added()), with
     * no wait, and the pass ends when they are all read, without listing.
     */
    firstBuild() {
      const own = generation;
      clearTimeout(retryTimer);
      streamed = own;
      started = true;
      build = { heap: createHeap(readsFirst), keys: new Set(), low: null, waiting: [], done: false };
      beginPass("first build");
      Object.assign(status, { state: "indexing", startsAt: null, error: null, done: 0 });
      notify(true);
      listFolders().then(({ low }) => low, () => new Set()).then((low) => {
        if (own !== generation || !build) return;
        build.low = low;
        for (const item of build.waiting) {
          item.low = low.has(folderKey(item.message.folder.accountId, item.message.folder.path));
          build.heap.push(item);
        }
        build.waiting = [];
        pump();
      });
    },

    /** The indexer added these copies (MessageHeaders): read their messages first. */
    added(messages) {
      for (const message of messages) {
        const key = keyOf(message);
        if (!key) continue;
        // A fresh header (e.g. the copy a move created, or a message the list
        // did not have when a search sent its text): worth another try.
        const kind = skipped.get(key);
        if (kind) {
          skipped.delete(key);
          status.skippedBy[kind]--;
        }
        if (building()) queueBuild(key, message);
        else if (started) queue.set(key, { key, message: slim(message), fromQueue: true }); // else the first pass lists it
      }
      pump();
    },

    /**
     * Texts a search read live (search page): stored like the indexer's own.
     * @param {object[]} records texts records (textRecord() in lib/reader.js)
     * @returns {number} how many were accepted
     */
    storeFromSearch(records) {
      const valid = (Array.isArray(records) ? records : []).filter((record) => typeof record?.key === "string"
        && typeof record.subject === "string" && typeof record.body === "string" && record.v === EXTRACTOR_VERSION);
      for (const record of valid) queue.delete(record.key);
      if (valid.length) write(valid);
      if (valid.some((record) => record.decrypted && undecryptable.has(record.key))) retryUndecryptable();
      return valid.length;
    },

    /** A page started (true) or ended (false) a search: no new read starts meanwhile. */
    setSearching(page, active) {
      const paused = searching.size > 0;
      if (active) searching.add(page);
      else searching.delete(page);
      if (pass && paused !== searching.size > 0) {
        if (!paused) pass.pausedAt = Date.now();
        else if (pass.pausedAt) {
          pass.pausedMs += Date.now() - pass.pausedAt;
          pass.pausedAt = null;
        }
      }
      if (active) flush();
      pump();
    },

    /** Lists again and reads what is missing (after Verify & repair). Ignored while a pass runs. */
    rescan(reason = "rescan") {
      if (!started || listing || backlog.length - next > 0 || build) return;
      runPass(reason);
    },

    /**
     * Forgets everything in progress (the index was deleted) and starts a new
     * pass once `after` settles (the indexer's new first build).
     */
    reset({ after = Promise.resolve() } = {}) {
      generation++;
      clearTimeout(startTimer);
      clearTimeout(retryTimer);
      clearTimeout(writeTimer);
      clearInterval(progressTimer);
      clearTimeout(undecryptableTimer);
      writeTimer = null;
      progressTimer = null;
      undecryptableTimer = null;
      undecryptable = new Map(); // Delete index empties the meta store too
      undecryptableChanged = false;
      rescanPending = null;
      Object.assign(status, {
        state: "waiting", texts: 0, done: 0, rate: null, startsAt: null, error: null,
        skippedBy: { readError: 0, notDecrypted: 0, headersOnly: 0, notListed: 0 },
      });
      queue.clear();
      backlog = [];
      next = 0;
      build = null;
      stored.clear();
      skipped.clear();
      writes = [];
      running = 0;
      started = false;
      listing = false;
      pass = null;
      notify(true);
      const own = generation;
      // The rebuild starts from an empty index: its messages are read as it announces them (firstBuild()).
      after.catch(() => {}).then(() => (streamed === own ? endBuild(own) : own === generation && runPass("index deleted")));
    },

    /** @returns {TextStatus} */
    status: () => ({ ...status, skippedBy: { ...status.skippedBy } }),

    /** Stops the timers (tests). */
    stop() {
      clearTimeout(startTimer);
      clearTimeout(retryTimer);
      clearTimeout(writeTimer);
      clearTimeout(statusTimer);
      clearInterval(progressTimer);
      clearTimeout(undecryptableTimer);
    },

    /** Resolves once nothing is being read or listed and every text is written (tests). */
    async settled() {
      while (listing || running > 0 || building() || (started && searching.size === 0 && pending() > 0)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await Promise.all([flush(), saveUndecryptable()]);
    },
  };
}

/**
 * Every folder of every account (saved searches, tags and unified folders
 * excluded: their messages are in real folders too), archives last, and the
 * keys of Junk and Trash and of the folders inside them.
 */
async function listFolders() {
  const folders = [];
  const low = new Set();
  const walk = (list, inJunkOrTrash) => {
    for (const folder of list ?? []) {
      if (folder.isVirtual || folder.isTag || folder.isUnified) continue;
      const junkOrTrash = inJunkOrTrash || Boolean(folder.specialUse?.some((use) => use === "junk" || use === "trash"));
      folders.push(folder);
      if (junkOrTrash) low.add(folderKey(folder.accountId, folder.path));
      walk(folder.subFolders, junkOrTrash);
    }
  };
  for (const account of await messenger.accounts.list(true)) walk(account.rootFolder?.subFolders ?? account.folders, false);
  const isArchive = (folder) => Number(folder.specialUse?.includes("archives") ?? false);
  folders.sort((a, b) => isArchive(a) - isArchive(b)); // stable
  return { folders, low };
}

/** The pages of messages of the folders (one listing for all of them). */
async function* listMessages(folders) {
  if (folders.length === 0) return;
  let page = await messenger.messages.query({
    folderId: folders.map((folder) => folder.id), includeSubFolders: false, messagesPerPage: MESSAGES_PER_PAGE,
  });
  try {
    for (;;) {
      yield page.messages;
      if (!page.id) return;
      page = await messenger.messages.continueList(page.id);
    }
  } finally {
    if (page?.id) messenger.messages.abortList(page.id).catch(() => {});
  }
}

/** Junk and Trash last, encrypted (placeholder subject) after the others, then newest first. */
function readsFirst(a, b) {
  if (a.low !== b.low) return !a.low;
  if (a.encrypted !== b.encrypted) return !a.encrypted;
  return a.time > b.time;
}

/** A binary heap: pop() gives the item that `before(a, b)` puts first. */
function createHeap(before) {
  const items = [];
  const swap = (i, j) => ([items[i], items[j]] = [items[j], items[i]]);
  return {
    get size() {
      return items.length;
    },
    push(item) {
      items.push(item);
      for (let i = items.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;
        if (!before(items[i], items[parent])) break;
        swap(i, parent);
        i = parent;
      }
    },
    pop() {
      const top = items[0];
      const last = items.pop();
      if (items.length === 0) return top;
      items[0] = last;
      for (let i = 0; ;) {
        const left = 2 * i + 1;
        let first = i;
        if (left < items.length && before(items[left], items[first])) first = left;
        if (left + 1 < items.length && before(items[left + 1], items[first])) first = left + 1;
        if (first === i) break;
        swap(i, first);
        i = first;
      }
      return top;
    },
  };
}

/** What reading a message needs, without the rest of the MessageHeader (lists can hold 100k of them). */
function slim(message) {
  const { id, subject, date, headersOnly, size, headerMessageId, folder } = message;
  return { id, subject, date, headersOnly, size, headerMessageId, folder: folder && { accountId: folder.accountId, path: folder.path } };
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

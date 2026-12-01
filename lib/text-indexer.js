// Builds the text index: the extracted subject and body of every message
// (TODO.md step 4). Owner: Person A.
//
// Runs in the persistent background page, next to lib/indexer.js (the list of
// messages), and stores into the same database (lib/index-db.js, `texts`).
// - First pass: 30 s after Thunderbird starts (and after the indexer's
//   startup check), every folder is listed and the messages without a text
//   are read, newest first, Junk and Trash last. The stored keys are the
//   checkpoint: after a restart, a new pass skips the texts already stored.
// - Differential: the messages the indexer adds (new mail, moves, startup
//   check, Verify & repair) are read before the rest. Each search also sends
//   the texts it had to read live (storeFromSearch).
// - While a search runs, no new read starts: the search reads live too.
// - Texts extracted by an older extractor (EXTRACTOR_VERSION in lib/body.js)
//   are extracted again, after the missing ones. Meanwhile the search uses them.
// Reading is the same as the live search's (lib/reader.js). A message whose
// text must not be stored (decryption failed, headers only) or that cannot be
// read is skipped until the next session, so it is never retried in a loop.
import { folderKey, keyOf } from "./index-db.js";
import { EXTRACTOR_VERSION } from "./body.js";
import { analyzeMessage, textRecord } from "./reader.js";
import { errorText } from "./log.js";

const START_DELAY_MS = 30 * 1000; // after Thunderbird starts
const RETRY_MS = 5 * 60 * 1000; // after a failed pass
// Messages read at the same time: the low end of 4-8 (TODO.md step 1.4).
// getFull() runs on Thunderbird's main thread, and this work runs while the
// user is using Thunderbird.
const READS_IN_FLIGHT = 4;
const MESSAGES_PER_PAGE = 1000; // as in lib/search.js
const WRITE_BATCH = 50; // texts per write
const WRITE_EVERY_MS = 2000; // ...or at least this often
const STATUS_INTERVAL_MS = 500; // at most this often to onStatus
const RECOUNT_DELAY_MS = 1000; // texts counted again this long after the list of messages changed
const SAMPLES = 10; // skipped messages described in the log

/**
 * @typedef {object} TextStatus
 * @property {"waiting"|"listing"|"indexing"|"paused"|"ready"|"error"} state
 * @property {number} texts    stored texts
 * @property {number} pending  messages still to read (this pass and new mail)
 * @property {number} done     texts stored by this pass
 * @property {number} skipped  messages not indexed this session (see skippedBy)
 * @property {{readError: number, notDecrypted: number, headersOnly: number, notListed: number}} skippedBy
 * @property {number|null} rate     messages/s of this pass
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
  const stored = new Set(); // keys stored since this pass listed the texts (by a read or a search)
  const skipped = new Map(); // key → reason: not indexed this session
  const searching = new Set(); // pages running a search
  let running = 0;
  let started = false; // a pass has begun: until then, new mail is left to it
  let listing = false;
  let generation = 0; // changes on reset: reads of an older generation are dropped
  let writes = [];
  let writeTimer = null;
  let startTimer = null;
  let retryTimer = null;
  let statusTimer = null;
  let recountTimer = null;
  let pass = null; // {reason, startedAt, done, samples}
  /** @type {TextStatus} */
  const status = {
    state: "waiting", texts: 0, pending: 0, done: 0, skipped: 0,
    skippedBy: { readError: 0, notDecrypted: 0, headersOnly: 0, notListed: 0 },
    rate: null, startsAt: null, error: null,
  };

  function notify(now = false) {
    status.pending = backlog.length - next + queue.size + running;
    status.skipped = skipped.size;
    status.rate = pass && status.done ? Number((status.done / Math.max((Date.now() - pass.startedAt) / 1000, 1)).toFixed(1)) : null;
    if (!listing && status.state !== "waiting" && status.state !== "error") {
      status.state = status.pending === 0 ? "ready" : searching.size ? "paused" : "indexing";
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

  async function refreshCount() {
    const store = getStore();
    if (store) status.texts = (await store.counts()).texts;
  }

  /**
   * Starts the first pass 30 s from now, and not before `after` settles
   * (the indexer's startup job: the texts of messages it does not list yet
   * would be dropped).
   * @param {{after?: Promise<unknown>}} [options]
   */
  function start({ after = Promise.resolve() } = {}) {
    status.startsAt = Date.now() + startDelay;
    notify(true);
    const delay = new Promise((resolve) => (startTimer = setTimeout(resolve, startDelay)));
    after.catch(() => {}).then(() => recount());
    Promise.all([after.catch(() => {}), delay]).then(() => runPass("startup"));
  }

  /** Counts the stored texts again soon (removing messages removes their texts). */
  function recount() {
    if (recountTimer) return;
    recountTimer = setTimeout(async () => {
      recountTimer = null;
      await refreshCount().catch(() => {});
      notify();
    }, RECOUNT_DELAY_MS);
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
      stored.clear(); // before reading the keys: a text stored from now on is in one of the two
      const [keys, stale] = await Promise.all([store.textKeys(), store.staleTextKeys(EXTRACTOR_VERSION)]);
      const staleKeys = new Set(stale);
      const current = new Set(keys.filter((key) => !staleKeys.has(key)));
      const { folders, low } = await listFolders();
      const items = [];
      const seen = new Set();
      for await (const messages of listMessages(folders)) {
        if (own !== generation) return;
        for (const message of messages) {
          const key = keyOf(message);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          if (current.has(key) || skipped.has(key)) continue;
          items.push({
            key,
            message: slim(message),
            time: new Date(message.date).getTime() || 0,
            stale: staleKeys.has(key),
            low: low.has(folderKey(message.folder.accountId, message.folder.path)),
          });
        }
      }
      if (own !== generation) return;
      // Missing texts before the ones to extract again; Junk and Trash last; newest first.
      items.sort((a, b) => a.stale - b.stale || a.low - b.low || b.time - a.time);
      backlog = items;
      next = 0;
      pass = { reason, startedAt: Date.now(), samples: [] };
      status.done = 0;
      await refreshCount();
      const restale = items.filter((item) => item.stale).length;
      log.info(`Index: text index (${reason}): ${plural(status.texts, "text")} stored, ${plural(items.length, "message")} to read`
        + (restale ? ` (${restale} of them to extract again with the new extractor)` : "") + ".",
      { reason, stored: status.texts, toRead: items.length, toExtractAgain: restale, messagesListed: seen.size });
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

  /** Starts reads until READS_IN_FLIGHT run, unless a search is running. */
  function pump() {
    while (started && !listing && searching.size === 0 && running < READS_IN_FLIGHT) {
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
    if (running === 0 && !listing && backlog.length - next + queue.size === 0) finishPass();
    notify();
  }

  /** The next message to read: new mail first, then this pass's list. */
  function take() {
    for (const [key, item] of queue) {
      queue.delete(key);
      return item;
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
    if (item.fromQueue) {
      // New mail is often a new copy of a message already stored (a move, a Gmail label).
      const [existing] = await store.getTexts([key]);
      if (existing && existing.v >= EXTRACTOR_VERSION) return;
    }
    let analysis;
    try {
      analysis = await analyzeMessage(message);
    } catch (error) {
      skip(item, "readError", errorText(error));
      return;
    }
    if (own !== generation) return;
    const record = textRecord(key, message, analysis);
    if (!record) {
      skip(item, analysis.failReason ? "notDecrypted" : "headersOnly", analysis.failReason ?? "only the headers are downloaded");
      return;
    }
    write([record]);
    status.done++;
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

  async function flush() {
    clearTimeout(writeTimer);
    writeTimer = null;
    const store = getStore();
    if (writes.length === 0 || !store) return;
    const batch = writes;
    writes = [];
    const own = generation;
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
    if (!pass) return;
    const { reason, startedAt, samples } = pass;
    pass = null;
    flush().then(() => {
      const seconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
      const by = status.skippedBy;
      if (status.done === 0 && skipped.size === 0) return;
      const text = `Index: text index (${reason}): ${plural(status.done, "text")} stored in ${seconds} s`
        + `${status.done ? ` (${(status.done / Math.max(seconds, 1)).toFixed(1)} messages/s)` : ""}, ${plural(status.texts, "text")} in all.`
        + (skipped.size ? ` Not indexed this session: ${by.readError} could not be read, ${by.notDecrypted} could not be decrypted,`
          + ` ${by.headersOnly} have only their headers downloaded, ${by.notListed} are not in the list of messages yet;`
          + " they are searched live and tried again at the next start." : "");
      (by.readError ? log.warn : log.info)(text, { reason, seconds, stored: status.done, total: status.texts, skipped: { ...by }, samples });
    });
  }

  return {
    start,
    recount,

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
        if (started) queue.set(key, { key, message: slim(message), fromQueue: true }); // else the first pass lists it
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
      return valid.length;
    },

    /** A page started (true) or ended (false) a search: no new read starts meanwhile. */
    setSearching(page, active) {
      if (active) searching.add(page);
      else searching.delete(page);
      if (active) flush();
      pump();
    },

    /** Lists again and reads what is missing (after Verify & repair). Ignored while a pass runs. */
    rescan(reason = "rescan") {
      if (!started || listing || backlog.length - next > 0) return;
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
      writeTimer = null;
      Object.assign(status, {
        state: "waiting", texts: 0, done: 0, rate: null, startsAt: null, error: null,
        skippedBy: { readError: 0, notDecrypted: 0, headersOnly: 0, notListed: 0 },
      });
      queue.clear();
      backlog = [];
      next = 0;
      stored.clear();
      skipped.clear();
      writes = [];
      running = 0;
      started = false;
      listing = false;
      pass = null;
      notify(true);
      after.catch(() => {}).then(() => runPass("index deleted"));
    },

    /** @returns {TextStatus} */
    status: () => ({ ...status, skippedBy: { ...status.skippedBy } }),

    /** Stops the timers (tests). */
    stop() {
      clearTimeout(startTimer);
      clearTimeout(retryTimer);
      clearTimeout(writeTimer);
      clearTimeout(statusTimer);
      clearTimeout(recountTimer);
    },

    /** Resolves once nothing is being read or listed and every text is written (tests). */
    async settled() {
      while (listing || running > 0 || (started && searching.size === 0 && backlog.length - next + queue.size > 0)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await flush();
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

/** What reading a message needs, without the rest of the MessageHeader (lists can hold 100k of them). */
function slim(message) {
  const { id, subject, date, headersOnly, size, headerMessageId, folder } = message;
  return { id, subject, date, headersOnly, size, headerMessageId, folder: folder && { accountId: folder.accountId, path: folder.path } };
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

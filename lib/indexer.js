// Keeps the saved index (lib/index-db.js) in step with Thunderbird. Owner: Person A.
// TODO.md step 3: the list of messages (their headers and the folders holding
// a copy). Their text is kept by lib/text-indexer.js (step 4), which this
// module tells about every copy it adds (onAdded).
//
// Runs in the persistent background page (MV2: never stopped, unlike MV3
// event pages). Updates are pulled: Thunderbird's events can lose messages
// (bug 1850289), so they are only a fast path, and each folder is checked
// against Thunderbird's own message count:
// - at startup, every folder: when its count differs from the snapshot, the
//   recent mail (a date window) is listed and the missing copies added; when
//   the counts still differ, the whole folder is listed again and compared
//   (this also finds deletions, moves and back-dated mail);
// - events are applied at once, and mark their folders "dirty";
// - dirty folders are checked 30 s after the last event and before each search;
// - Verify & repair (button, and once a week) lists every folder again.
// Changes to the database run one at a time (a queue), so a listing and an
// event never interleave.
import { copyOf, folderKey, openIndex, splitFolderKey } from "./index-db.js";
import { errorText } from "./log.js";

const DAY = 24 * 60 * 60 * 1000;
const MESSAGES_PER_PAGE = 1000; // as in lib/search.js: few 25 ms pauses, short main-thread blocks
const CATCH_UP_WINDOW_MS = 7 * DAY; // recent mail listed again when a folder changed
const FUTURE_SLACK_MS = DAY; // later dates (spam with a future Date) don't move the watermark
const EVENT_CHECK_DELAY_MS = 30 * 1000; // dirty folders are checked this long after the last event
const VERIFY_EVERY_MS = 7 * DAY;
const VERIFY_CHECK_MS = 60 * 60 * 1000; // how often to see whether the weekly check is due
const VERIFY_STARTUP_DELAY_MS = 10 * 60 * 1000; // ...first seen this long after startup
const LATE_CHECK_MS = 60 * 1000; // folders missing from the tree at startup are checked after this
const STATUS_INTERVAL_MS = 300; // at most this often to onStatus
const SAMPLES = 10; // messages described in the log per kind of difference
// A full listing that returns fewer messages than Thunderbird counts, by more
// than this (or this share of the count), is treated as a failed read.
const MAX_SHORT_LISTING = 5;
const MAX_SHORT_LISTING_SHARE = 0.02;

/**
 * @typedef {object} IndexStatus
 * @property {"starting"|"building"|"updating"|"verifying"|"ready"|"error"} state
 * @property {number} foldersDone   during building / updating / verifying
 * @property {number} foldersTotal
 * @property {number} messages      stored message records
 * @property {number} copies        stored copies (a message in 3 folders counts 3)
 * @property {number} folders       folders indexed
 * @property {number} texts         stored texts
 * @property {number|null} builtAt  when the first build finished (ms)
 * @property {number|null} lastCheck
 * @property {object|null} lastVerify result of the last Verify & repair ({time, differences, ...})
 * @property {string|null} error    the last failure, until a job succeeds
 */

/**
 * Creates the indexer of the background page. Call listen() first (events
 * fired before the listeners are registered are lost), then start().
 * @param {{log: object, onStatus?: (status: IndexStatus) => void, onAdded?: (messages: object[]) => void,
 *          onFirstBuild?: () => void, delays?: object}} options
 *   log: lib/log.js; onStatus: called (throttled) when the status changes;
 *   onAdded: called with the MessageHeaders of the copies just added to the index;
 *   onFirstBuild: called when a build starts from an empty index (first run,
 *   Delete index), before any copy is added: from then on, every message the
 *   index gets goes through onAdded;
 *   delays: shorter {eventCheck, lateCheck, verifyStartup} in ms, for tests
 */
export function createIndexer({ log, onStatus = () => {}, onAdded = () => {}, onFirstBuild = () => {}, delays = {} }) {
  const {
    eventCheck = EVENT_CHECK_DELAY_MS, lateCheck = LATE_CHECK_MS, verifyStartup = VERIFY_STARTUP_DELAY_MS,
  } = delays;
  let store = null; // IndexStore, once open
  let folders = new Map(); // folders key → MailFolder of this session
  const dirty = new Set(); // folders keys to check
  const unreadable = new Set(); // folders keys whose count Thunderbird could not give (warned once)
  let queue = Promise.resolve();
  let verifying = null;
  let checkTimer = null;
  let lateTimer = null;
  let verifyTimer = null;
  let statusTimer = null;
  /** @type {IndexStatus} */
  const status = {
    state: "starting", foldersDone: 0, foldersTotal: 0, messages: 0, copies: 0, folders: 0, texts: 0,
    builtAt: null, lastCheck: null, lastVerify: null, error: null,
  };

  /**
   * Tells onAdded about the copies just stored.
   * @param {object[]} added Copies returned by addCopies()
   * @param {Map<string, object>} headers locations key → MessageHeader
   */
  function announce(added, headers) {
    if (!added.length) return;
    try {
      onAdded(added.map((copy) => headers.get(copy.key)).filter(Boolean));
    } catch (error) {
      log.error(`Index: could not pass new messages on to the text index: ${errorText(error)}`);
    }
  }

  /**
   * Runs `job` after the jobs already queued. A failure is logged and shown in
   * the status until a later job succeeds.
   */
  function run(name, job) {
    const result = queue.then(job);
    queue = result.then(() => {
      if (status.state !== "error") return;
      Object.assign(status, { state: "ready", error: null });
      notify(true);
    }, (error) => {
      Object.assign(status, { state: "error", error: `${name}: ${errorText(error)}` });
      log.error(`Index: ${name} failed: ${errorText(error)}`);
      notify(true);
    });
    return result;
  }

  function notify(now = false) {
    if (now) {
      clearTimeout(statusTimer);
      statusTimer = null;
      onStatus({ ...status });
    } else if (!statusTimer) {
      statusTimer = setTimeout(() => {
        statusTimer = null;
        onStatus({ ...status });
      }, STATUS_INTERVAL_MS);
    }
  }

  function begin(state, total) {
    Object.assign(status, { state, foldersDone: 0, foldersTotal: total });
    notify(true);
  }

  function end() {
    Object.assign(status, { state: "ready", error: null, foldersDone: 0, foldersTotal: 0 });
    notify(true);
  }

  /**
   * Updates the counts in the status from the store's totals (no IndexedDB
   * read). With `exact`, counts every store again (linear in the number of
   * records): at startup, at the end of a build or startup check, after
   * Verify & repair.
   */
  async function refreshCounts({ exact = false } = {}) {
    Object.assign(status, (!exact && store.totals()) || await store.counts());
    notify();
  }

  // --- Startup, checks and Verify & repair ---------------------------------

  /**
   * Opens the index, then builds it (first run) or checks every folder for
   * changes. Right after Thunderbird starts, the folder tree can still be
   * incomplete (even empty): the folders found later get the same check a
   * minute later, and the weekly Verify & repair never runs during startup.
   */
  function start() {
    const checked = new Set();
    lateTimer = setTimeout(() => checkLateFolders(checked).catch(() => {}), lateCheck);
    verifyTimer = setTimeout(function due() {
      verifyIfDue();
      verifyTimer = setTimeout(due, VERIFY_CHECK_MS);
    }, verifyStartup);
    return run("startup", async () => {
      store = await openIndex();
      await build(checked);
    });
  }

  /**
   * The first build, or the startup check of every folder.
   * @param {Set<string>} [checked] receives the keys of the folders checked
   */
  async function build(checked = new Set()) {
    status.builtAt = (await store.getMeta("builtAt")) ?? null;
    status.lastVerify = (await store.getMeta("lastVerify")) ?? null;
    await refreshCounts({ exact: true });
    await refreshFolders();
    // An interrupted first build resumes: folders already listed are only checked.
    const first = !status.builtAt;
    // From an empty store (first run, Delete index), every message written is
    // known: the build keeps their keys instead of reading before each write.
    const knownMessages = first && status.messages === 0 && status.copies === 0 ? new Set() : null;
    if (knownMessages) {
      try {
        onFirstBuild();
      } catch (error) {
        log.error(`Index: could not tell the text index about the first build: ${errorText(error)}`);
      }
    }
    const list = [...folders.values()];
    list.forEach((folder) => checked.add(folderKey(folder.accountId, folder.path)));
    await checkFolders(list, { reason: first ? "first build" : "startup", state: first ? "building" : "updating", knownMessages });
    if (first) {
      status.builtAt = Date.now();
      await store.setMeta("builtAt", status.builtAt);
    }
    await refreshCounts({ exact: true });
    end();
  }

  /**
   * Delete index: empties every store (texts included) and builds the list
   * of messages again from scratch.
   * @returns {Promise<void>} when the new first build is done
   */
  function reset() {
    return run("deleting the index", async () => {
      if (!store) throw new Error("the index is not open yet");
      await store.clearAll();
      dirty.clear();
      unreadable.clear();
      Object.assign(status, { builtAt: null, lastVerify: null, lastCheck: null });
      log.info("Index: deleted. Building it again from scratch.");
      await build();
    });
  }

  /** The startup check of the folders that were not in the folder tree at startup. */
  function checkLateFolders(checked) {
    return run("checking the folders found after startup", async () => {
      if (!store) return;
      await refreshFolders();
      const late = [...folders.values()].filter((folder) => !checked.has(folderKey(folder.accountId, folder.path)));
      if (late.length) await checkFolders(late, { reason: "folders found after startup" });
    });
  }

  /**
   * Checks the folders marked dirty by events, before a search. Waits at most
   * `budgetMs`; the check goes on in the background after that.
   * @returns {Promise<{done: boolean}>} done: the index was up to date in time
   */
  function catchUp({ budgetMs = 1500 } = {}) {
    if (dirty.size === 0) return Promise.resolve({ done: true });
    const job = checkDirty("before search").then(() => ({ done: true }), () => ({ done: false }));
    // A first build or a Verify & repair can take minutes: don't hold up the search.
    if (status.state === "building" || status.state === "verifying") return Promise.resolve({ done: false });
    if (!Number.isFinite(budgetMs)) return job;
    return Promise.race([job, new Promise((resolve) => setTimeout(() => resolve({ done: false }), budgetMs))]);
  }

  /**
   * Before a search: whether the index can give the candidates of these
   * folders instead of Thunderbird's listing (TODO.md, "Smart Search: next
   * step"). Yes when the index is ready, the folders changed since the last
   * check are caught up within `budgetMs`, and every folder searched is
   * indexed with as many copies as Thunderbird counts. A folder whose count
   * differs is checked first (the check adds what is missing). A folder
   * Thunderbird cannot count (out-of-date summary) is searched through its
   * index copies: Thunderbird's own listing would return nothing for it.
   * @param {{folders: Array<{accountId: string, path: string}>, budgetMs?: number}} options the folders searched
   * @returns {Promise<{usable: boolean, reason: string, unreadable?: string[]}>}
   *   reason: why not (or what was checked); unreadable: paths of the folders Thunderbird cannot count
   */
  async function prepareSearch({ folders: searched, budgetMs = 1500 }) {
    const started = performance.now();
    if (!store || status.state !== "ready") {
      return { usable: false, reason: `the index is ${status.state}${status.error ? ` (${status.error})` : ""}` };
    }
    const keys = [...new Set(searched.map((folder) => folderKey(folder.accountId, folder.path)))];
    const unknown = keys.filter((key) => !folders.has(key));
    if (unknown.length) {
      return { usable: false, reason: `${plural(unknown.length, "folder")} not in the index yet (${pathsOf(unknown)})` };
    }
    let counts = await compareCounts(keys);
    counts.differ.forEach((key) => dirty.add(key));
    const { done } = await catchUp({ budgetMs: Math.max(0, budgetMs - (performance.now() - started)) });
    if (!done) return { usable: false, reason: `the check of the changed folders did not finish within ${budgetMs} ms` };
    if (counts.differ.length) counts = await compareCounts(keys);
    if (counts.differ.length) {
      return { usable: false, reason: `${plural(counts.differ.length, "folder")} still differ from Thunderbird (${pathsOf(counts.differ)})` };
    }
    if (counts.withoutMessageId.length) {
      return {
        usable: false,
        reason: `${plural(counts.withoutMessageId.length, "folder")} may hold messages without a Message-ID, which the index cannot hold`
          + ` (${pathsOf(counts.withoutMessageId)}; Verify & repair counts them exactly)`,
      };
    }
    const ms = Math.round(performance.now() - started);
    return {
      usable: true,
      reason: `${plural(keys.length, "folder")} up to date (checked in ${ms} ms)`,
      unreadable: counts.unreadable.map((key) => splitFolderKey(key).path),
    };
  }

  /**
   * Compares the stored copies of folders with Thunderbird's counts.
   * @param {string[]} keys folders keys, all in `folders`
   * @returns {Promise<{differ: string[], unreadable: string[], withoutMessageId: string[]}>}
   *   differ: not indexed, or a different count; unreadable: Thunderbird cannot count them;
   *   withoutMessageId: they may hold messages without a Message-ID
   */
  async function compareCounts(keys) {
    const records = new Map((await store.folders()).map((record) => [record.key, record]));
    const result = { differ: [], unreadable: [], withoutMessageId: [] };
    await Promise.all(keys.map(async (key) => {
      const record = records.get(key);
      if (!record?.complete) return result.differ.push(key);
      // Recorded by every listing since this field exists. Before, the offset
      // (copies Thunderbird counts but the index lacks) is an upper bound.
      if ((record.withoutMessageId ?? Math.max(record.offset, 0)) > 0) result.withoutMessageId.push(key);
      const live = await liveCount(folders.get(key));
      if (live === null) return result.unreadable.push(key);
      if ((await store.countFolderCopies(key)) + record.offset !== live) result.differ.push(key);
    }));
    return result;
  }

  function checkDirty(reason) {
    return run(`checking changed folders (${reason})`, async () => {
      if (!store) return;
      for (const key of dirty) if (!folders.has(key)) dirty.delete(key); // gone since
      if (dirty.size) await checkFolders([...dirty].map((key) => folders.get(key)), { reason });
    });
  }

  function scheduleCheck() {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      checkTimer = null;
      checkDirty("after changes").catch(() => {});
    }, eventCheck);
  }

  /**
   * Checks folders for changes, and lists the ones never indexed (first build).
   * @param {object[]} list MailFolders
   * @param {{reason: string, state?: string, knownMessages?: Set<string>|null}} options
   *   state: shown in the status during the check; knownMessages: see addCopies()
   */
  async function checkFolders(list, { reason, state = null, knownMessages = null }) {
    const started = performance.now();
    const records = new Map((await store.folders()).map((record) => [record.key, record]));
    if (state) begin(state, list.length);
    const counts = await Promise.all(list.map(liveCount));
    const totals = { folders: list.length, changed: 0, relisted: 0, added: 0, removed: 0, withoutMessageId: 0, errors: 0 };
    const changes = [];
    for (const [i, folder] of list.entries()) {
      const key = folderKey(folder.accountId, folder.path);
      const wasDirty = dirty.delete(key);
      try {
        const result = await checkFolder(folder, records.get(key), counts[i], wasDirty, knownMessages);
        totals.withoutMessageId += result.withoutMessageId;
        if (result.added || result.removed || result.relisted) {
          totals.changed++;
          totals.relisted += result.relisted ? 1 : 0;
          totals.added += result.added;
          totals.removed += result.removed;
          changes.push({ folder: folder.path, account: folder.accountId, ...result });
          await refreshCounts();
        }
      } catch (error) {
        totals.errors++;
        dirty.add(key); // try again next time
        log.warn(`Index: could not check the folder ${folder.path}: ${errorText(error)}`, { account: folder.accountId });
      }
      if (state) {
        status.foldersDone++;
        notify();
      }
    }
    await refreshCounts();
    status.lastCheck = Date.now();
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const quiet = (reason === "after changes" || reason === "before search") && !totals.changed && !totals.errors;
    if (!quiet) {
      const what = reason === "first build"
        ? `${plural(status.copies, "copy", "copies")} of ${plural(status.messages, "message")} listed`
        : `${totals.changed} changed (${plural(totals.added, "copy", "copies")} added, ${totals.removed} removed,`
          + ` ${plural(totals.relisted, "folder")} listed again)`;
      log.info(`Index: ${reason}: ${plural(list.length, "folder")} checked in ${seconds} s, ${what}.`,
        { reason, seconds: Number(seconds), ...totals, changes: changes.slice(0, 50) });
    }
  }

  /**
   * Brings one folder up to date.
   * @param {object} folder MailFolder
   * @param {object|undefined} record its folders record
   * @param {number|null} live Thunderbird's message count (null if unknown)
   * @param {boolean} wasDirty an event touched the folder
   * @param {Set<string>|null} knownMessages see addCopies()
   */
  async function checkFolder(folder, record, live, wasDirty, knownMessages) {
    const unchanged = { added: 0, removed: 0, relisted: false, withoutMessageId: 0 };
    if (!record?.complete) return relist(folder, { reason: "not indexed yet", knownMessages });
    if (live === null) {
      // Thunderbird cannot count the folder's messages, and then it cannot list
      // them either (an out-of-date summary): leave the folder as it is and try
      // again at the next check.
      const key = folderKey(folder.accountId, folder.path);
      dirty.add(key);
      if (!unreadable.has(key)) {
        unreadable.add(key);
        log.warn(`Index: Thunderbird could not count the messages of the folder ${folder.path}: it is checked again later`
          + " (its summary may be out of date: opening the folder in Thunderbird rebuilds it).", { account: folder.accountId });
      }
      return unchanged;
    }
    unreadable.delete(record.key);
    if (live === record.count) {
      // Same count as last time: nothing to do, unless an event touched the
      // folder and the stored copies no longer add up.
      if (!wasDirty || (await store.countFolderCopies(record.key)) + record.offset === live) return unchanged;
    }
    if (record.watermark === null) return relist(folder, { reason: "the folder was empty" });

    // List the recent mail (Thunderbird's query still scans the whole folder,
    // but converts and sends only these) and add the copies not stored yet.
    const fromDate = new Date(Math.min(record.watermark, Date.now()) - CATCH_UP_WINDOW_MS);
    const copies = [];
    const headers = new Map();
    let watermark = record.watermark;
    let withoutMessageId = 0;
    for await (const messages of listMessages(folder, { fromDate })) {
      for (const message of messages) {
        const copy = copyOf(message);
        if (!copy) {
          withoutMessageId++;
          continue;
        }
        copies.push(copy);
        headers.set(copy.key, message);
        watermark = later(watermark, copy.date);
      }
    }
    const { added } = await store.addCopies(copies);
    announce(added, headers);
    const after = await liveCount(folder);
    const stored = await store.countFolderCopies(record.key);
    if (after !== null && stored + record.offset !== after) {
      // Not only new mail: something was deleted or moved away, or arrived
      // with an older date. List the whole folder again and compare.
      const result = await relist(folder, { reason: `counts differ (Thunderbird ${after}, index ${stored + record.offset})` });
      return { ...result, added: result.added + added.length };
    }
    await store.putFolder({ ...record, count: after ?? record.count, watermark, checkedAt: Date.now() });
    return { added: added.length, removed: 0, relisted: false, withoutMessageId, addedSamples: samplesOf(added) };
  }

  /**
   * Lists a whole folder and makes the stored copies match it: adds the
   * missing ones, removes the ones Thunderbird no longer has.
   * @param {object} folder MailFolder
   * @param {{reason: string, verify?: boolean, knownMessages?: Set<string>|null}} options
   *   verify: also refresh the stored flags; knownMessages: see addCopies()
   */
  async function relist(folder, { reason, verify = false, knownMessages = null }) {
    const key = folderKey(folder.accountId, folder.path);
    const stored = await store.folderCopyKeys(key);
    const newFolder = stored.size === 0; // nothing stored: write without reading first
    const listed = new Set();
    let returned = 0; // messages Thunderbird returned, with or without a Message-ID
    let watermark = null;
    let withoutMessageId = 0;
    let added = 0;
    let refreshed = 0;
    const addedSamples = [];
    for await (const messages of listMessages(folder)) {
      returned += messages.length;
      const copies = [];
      const headers = new Map();
      for (const message of messages) {
        const copy = copyOf(message);
        if (!copy) {
          withoutMessageId++;
          continue;
        }
        // The same Message-ID and size twice in this folder: one copy (counted in the offset).
        if (listed.has(copy.key)) continue;
        copies.push(copy);
        headers.set(copy.key, message);
        listed.add(copy.key);
        watermark = later(watermark, copy.date);
      }
      // Adding is always safe; removing (below) only after a complete listing.
      const part = await store.addCopies(copies, { refresh: verify, newFolder, knownMessages });
      announce(part.added, headers);
      added += part.added.length;
      refreshed += part.refreshed;
      addedSamples.push(...samplesOf(part.added.slice(0, SAMPLES - addedSamples.length)));
    }
    // Counted after listing: mail that arrived meanwhile makes the next check list again.
    const live = await liveCount(folder);
    // When Thunderbird cannot read a folder (out-of-date summary), messages.query
    // only logs NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE and returns no messages,
    // and getFolderInfo fails. Removing copies then would empty the index of a
    // healthy folder: keep them, and try again at the next check.
    const failedRead = live === null
      ? returned === 0 && stored.size > 0
      : live > returned && (returned === 0 || live - returned > Math.max(MAX_SHORT_LISTING, live * MAX_SHORT_LISTING_SHARE));
    if (failedRead) {
      const what = live === null
        ? `no messages and could not count them, but the index has ${stored.size} copies`
        : `${returned} of its ${live} messages`;
      throw new Error(`Thunderbird listed ${what} (the folder's summary may be out of date: opening the folder in Thunderbird rebuilds it)`);
    }
    const removed = await store.removeCopies([...stored].filter((k) => !listed.has(k)), { samples: SAMPLES });
    await store.putFolder({
      key,
      accountId: folder.accountId,
      path: folder.path,
      count: live ?? listed.size,
      // Copies Thunderbird counts but the index cannot hold: no Message-ID, or the
      // same Message-ID and size twice in this folder. Checks compare stored copies + offset.
      offset: live === null ? 0 : live - listed.size,
      // Messages the index cannot hold: a search of this folder uses Thunderbird's listing (prepareSearch).
      withoutMessageId,
      watermark,
      complete: true,
      listedAt: Date.now(),
      checkedAt: Date.now(),
    });
    return {
      relisted: true, reason, listed: listed.size, added, removed: removed.copies, removedMessages: removed.messages,
      refreshed, withoutMessageId, addedSamples, removedSamples: removed.samples,
    };
  }

  /**
   * Verify & repair: lists every folder again and makes the index match it.
   * The differences found are mail the updates missed: after normal use,
   * there should be none.
   * @param {{reason?: string}} [options]
   * @returns {Promise<object>} the result, also stored as status.lastVerify
   */
  function verify({ reason = "requested" } = {}) {
    if (verifying) return verifying;
    verifying = run("Verify & repair", async () => {
      if (!store) throw new Error("the index is not open yet");
      const started = performance.now();
      await refreshFolders();
      const list = [...folders.values()];
      const records = new Map((await store.folders()).map((record) => [record.key, record]));
      begin("verifying", list.length);
      const totals = {
        folders: list.length, copies: 0, missing: 0, stale: 0, goneFolders: 0, goneFolderCopies: 0, orphans: 0,
        newFolders: 0, newFolderCopies: 0, refreshedFlags: 0, orphanTexts: 0, errors: 0,
      };
      const samples = { missing: [], stale: [] };
      const differing = [];
      for (const folder of list) {
        const key = folderKey(folder.accountId, folder.path);
        dirty.delete(key);
        try {
          const result = await relist(folder, { reason: "verify", verify: true });
          totals.copies += result.listed;
          totals.refreshedFlags += result.refreshed;
          if (!records.get(key)?.complete) {
            // Never indexed (e.g. created a moment ago): not a missed update.
            totals.newFolders++;
            totals.newFolderCopies += result.added;
          } else if (result.added || result.removed) {
            totals.missing += result.added;
            totals.stale += result.removed;
            samples.missing.push(...result.addedSamples);
            samples.stale.push(...result.removedSamples);
            differing.push({ folder: folder.path, account: folder.accountId, missing: result.added, stale: result.removed });
          }
        } catch (error) {
          totals.errors++;
          dirty.add(key);
          log.warn(`Index: Verify & repair could not list the folder ${folder.path}: ${errorText(error)}`, { account: folder.accountId });
        }
        status.foldersDone++;
        notify();
      }
      // Folders that no longer exist (deleted or renamed while Thunderbird was closed).
      const stored = new Set([...records.keys(), ...(await store.locationFolders())]);
      for (const key of stored) {
        if (folders.has(key)) continue;
        const { accountId, path } = splitFolderKey(key);
        // The folder tree can be incomplete (early after startup): ask for the folder itself.
        if (await folderExists(accountId, path)) continue;
        const removed = await store.removeFolderTree(accountId, path, { subfolders: false });
        totals.goneFolders++;
        totals.goneFolderCopies += removed.copies;
      }
      totals.orphans = await store.removeOrphanMessages();
      totals.orphanTexts = await store.removeOrphanTexts();
      const differences = totals.missing + totals.stale + totals.goneFolderCopies + totals.orphans + totals.orphanTexts;
      const seconds = Number(((performance.now() - started) / 1000).toFixed(1));
      const result = { time: Date.now(), reason, differences, seconds, ...totals };
      await store.setMeta("lastVerify", result);
      status.lastVerify = result;
      await refreshCounts({ exact: true });
      end();
      let text = differences === 0
        ? `Index: Verify & repair (${reason}): no differences in ${plural(totals.folders, "folder")}`
          + ` (${plural(totals.copies, "copy", "copies")}), ${seconds} s.`
        : `Index: Verify & repair (${reason}): ${plural(differences, "difference")} fixed.`
          + ` Copies missing from the index: ${totals.missing}. Copies Thunderbird no longer has: ${totals.stale}.`
          + ` Copies in folders that no longer exist: ${totals.goneFolderCopies} (${plural(totals.goneFolders, "folder")}).`
          + ` Messages without any copy: ${totals.orphans}. Texts without a message: ${totals.orphanTexts}. ${seconds} s.`;
      if (totals.errors) text += ` ${plural(totals.errors, "folder")} could not be listed, so not checked (see the warnings).`;
      (differences || totals.errors ? log.warn : log.info)(text, { ...result, differing: differing.slice(0, 50), samples });
      return result;
    }).finally(() => {
      verifying = null;
    });
    return verifying;
  }

  function verifyIfDue() {
    const last = Math.max(status.lastVerify?.time ?? 0, status.builtAt ?? 0);
    if (store && status.builtAt && Date.now() - last > VERIFY_EVERY_MS) verify({ reason: "weekly" }).catch(() => {});
  }

  /**
   * Reads the folder tree of every account. Saved searches, tags and unified
   * folders are skipped: their messages are in real folders too. Folders
   * never indexed are marked dirty, so that the next check lists them.
   */
  async function refreshFolders() {
    const map = new Map();
    const walk = (list) => {
      for (const folder of list ?? []) {
        if (folder.isVirtual || folder.isTag || folder.isUnified) continue;
        map.set(folderKey(folder.accountId, folder.path), folder);
        walk(folder.subFolders);
      }
    };
    for (const account of await messenger.accounts.list(true)) walk(account.rootFolder?.subFolders ?? account.folders);
    folders = map;
    const indexed = new Set((await store.folders()).filter((record) => record.complete).map((record) => record.key));
    for (const key of map.keys()) if (!indexed.has(key)) dirty.add(key);
  }

  // --- Events ----------------------------------------------------------------

  /** Registers every listener. Call it first thing in the background page. */
  function listen() {
    const on = (event, handler, ...options) => event?.addListener((...args) => {
      handler(...args).catch((error) => log.error(`Index: could not apply a change from Thunderbird: ${errorText(error)}`));
    }, ...options);
    const { messages, folders: folderEvents, accounts } = messenger;
    // true: all folders (Thunderbird 121+). Without it, Sent and Archives never fire.
    on(messages.onNewMailReceived, (folder, list) => addFromEvent("new", list, folder), true);
    on(messages.onCopied, (original, copies) => addFromEvent("copied", copies));
    on(messages.onMoved, moveFromEvent);
    on(messages.onDeleted, deleteFromEvent);
    on(messages.onUpdated, updateFromEvent);
    on(folderEvents.onCreated, folderTreeChanged);
    on(folderEvents.onCopied, folderTreeChanged);
    on(folderEvents.onRenamed, relocateFolder);
    on(folderEvents.onMoved, relocateFolder);
    on(folderEvents.onDeleted, deleteFolder);
    on(folderEvents.onFolderInfoChanged, async (folder) => {
      markDirty(folder);
      scheduleCheck();
    });
    on(accounts.onCreated, folderTreeChanged);
    on(accounts.onDeleted, deleteAccount);
  }

  function markDirty(folder) {
    if (folder?.accountId && typeof folder.path === "string") dirty.add(folderKey(folder.accountId, folder.path));
  }

  async function addFromEvent(kind, list, folder) {
    markDirty(folder);
    const messages = await collect(list);
    messages.forEach((message) => markDirty(message.folder));
    const { copies, headers } = copiesOf(messages);
    if (copies.length) {
      await run(`adding ${kind} mail`, async () => {
        if (!store) return;
        const { added } = await store.addCopies(copies);
        announce(added, headers);
        if (!added.length) return;
        await refreshCounts();
        log.info(`Index: ${plural(added.length, `${kind} copy`, `${kind} copies`)} added.`, { folders: folderPaths(added) });
      });
    }
    scheduleCheck();
  }

  async function moveFromEvent(original, moved) {
    const [from, to] = await Promise.all([collect(original), collect(moved)]);
    [...from, ...to].forEach((message) => markDirty(message.folder));
    await run("applying a move", async () => {
      if (!store) return;
      // Destination first, so that a message never loses its last copy on the way.
      const { copies, headers } = copiesOf(to);
      const { added } = await store.addCopies(copies);
      announce(added, headers);
      const removed = await store.removeCopies(from.map(copyOf).filter(Boolean).map((copy) => copy.key));
      await refreshCounts();
      log.info(`Index: ${plural(to.length, "message")} moved.`, {
        from: folderPaths(from.map(copyOf).filter(Boolean)), to: folderPaths(added), added: added.length, removed: removed.copies,
      });
    });
    scheduleCheck();
  }

  async function deleteFromEvent(list) {
    const messages = await collect(list);
    messages.forEach((message) => markDirty(message.folder));
    const copies = messages.map(copyOf).filter(Boolean);
    await run("applying a deletion", async () => {
      if (!store || !copies.length) return;
      const removed = await store.removeCopies(copies.map((copy) => copy.key));
      await refreshCounts();
      log.info(`Index: ${plural(removed.copies, "deleted copy", "deleted copies")} removed.`,
        { folders: folderPaths(copies), messagesRemoved: removed.messages });
    });
    scheduleCheck();
  }

  /** Flags only: the body never changes, so it is never read again. */
  async function updateFromEvent(message) {
    markDirty(message?.folder);
    const copy = copyOf(message);
    if (copy) {
      await run("applying a flag change", async () => {
        if (!store) return;
        const { added } = await store.addCopies([copy], { refresh: true });
        announce(added, new Map([[copy.key, message]]));
        if (added.length) {
          await refreshCounts();
          log.info("Index: a message missing from the index was added (seen through a flag change).", { folder: copy.path });
        }
      });
    }
    scheduleCheck();
  }

  async function folderTreeChanged() {
    await run("reading the folder list", async () => {
      if (store) await refreshFolders();
    });
    scheduleCheck();
  }

  async function relocateFolder(original, moved) {
    await run("applying a folder rename or move", async () => {
      if (!store) return;
      if (original.accountId === moved.accountId) {
        const result = await store.moveFolderTree(original.accountId, original.path, moved.path);
        log.info(`Index: folder ${original.path} is now ${moved.path}.`, { account: moved.accountId, ...result });
      } else {
        // Into another account: its messages get that account's keys. Drop the
        // old copies; the next check lists the folder in its new account.
        await store.removeFolderTree(original.accountId, original.path);
      }
      await refreshFolders();
    });
    markDirty(moved);
    scheduleCheck();
  }

  async function deleteFolder(folder) {
    await run("applying a folder deletion", async () => {
      if (!store) return;
      const result = await store.removeFolderTree(folder.accountId, folder.path);
      await refreshFolders();
      await refreshCounts();
      log.info(`Index: folder ${folder.path} deleted.`, { account: folder.accountId, ...result });
    });
  }

  async function deleteAccount(accountId) {
    await run("applying an account deletion", async () => {
      if (!store) return;
      await store.removeAccount(accountId);
      await refreshFolders();
      await refreshCounts();
      log.info(`Index: account ${accountId} removed from the index.`);
    });
  }

  return {
    listen,
    start,
    catchUp,
    prepareSearch,
    verify,
    reset,
    /** The IndexStore, once open (null before). */
    store: () => store,
    /** @returns {IndexStatus} */
    status: () => ({ ...status }),
    /** Resolves when the jobs queued so far are done (tests). */
    settled: () => queue.then(() => {}),
    /** Stops the timers (tests). */
    stop() {
      clearTimeout(checkTimer);
      clearTimeout(lateTimer);
      clearTimeout(statusTimer);
      clearTimeout(verifyTimer);
    },
  };
}

/**
 * Finds a stored copy in Thunderbird again, e.g. to open a result found
 * through the index: the stored key is not a message id. Scans one folder
 * only. Of several messages with this Message-ID in the folder, the one of
 * the same size (the same message key) is preferred.
 * @param {{folderId?: string, accountId: string, path: string, headerMessageId: string, size?: number|null}} location
 *   a locations record; folderId: the MailFolder id, when known
 * @returns {Promise<object|null>} the MessageHeader, or null if the copy is gone
 */
export async function findMessage({ folderId, accountId, path, headerMessageId, size = null }) {
  const page = await messenger.messages.query({ folderId: folderId ?? `${accountId}:/${path}`, headerMessageId, includeSubFolders: false });
  if (page.id) messenger.messages.abortList(page.id).catch(() => {});
  return page.messages.find((message) => size === null || (message.size ?? null) === size) ?? page.messages[0] ?? null;
}

/** Whether Thunderbird still has the folder (folders.get fails for a folder that is gone). */
function folderExists(accountId, path) {
  return messenger.folders.get(`${accountId}:/${path}`, false).then(() => true, () => false);
}

/** Thunderbird's message count of a folder, from its cached counters; null if unknown. */
function liveCount(folder) {
  return messenger.folders.getFolderInfo(folder.id).then((info) => info?.totalMessageCount ?? null, () => null);
}

/** The pages of messages of one folder (not its subfolders). */
async function* listMessages(folder, criteria = {}) {
  let page = await messenger.messages.query({
    folderId: folder.id, includeSubFolders: false, messagesPerPage: MESSAGES_PER_PAGE, ...criteria,
  });
  try {
    for (;;) {
      yield page.messages;
      if (!page.id) return;
      page = await messenger.messages.continueList(page.id);
    }
  } finally {
    // Stopped early (an error): tell Thunderbird it can stop listing.
    if (page?.id) messenger.messages.abortList(page.id).catch(() => {});
  }
}

/** The copies of MessageHeaders (those that can be keyed), and each one's header by locations key. */
function copiesOf(messages) {
  const copies = [];
  const headers = new Map();
  for (const message of messages) {
    const copy = copyOf(message);
    if (!copy) continue;
    copies.push(copy);
    headers.set(copy.key, message);
  }
  return { copies, headers };
}

/** All the messages of a MessageList from an event, including its next pages. */
async function collect(list) {
  const messages = [...(list?.messages ?? [])];
  for (let id = list?.id; id;) {
    const page = await messenger.messages.continueList(id);
    messages.push(...page.messages);
    id = page.id;
  }
  return messages;
}

/** The newest of the watermark and a date, ignoring dates in the future. */
function later(watermark, date) {
  if (!date || date > Date.now() + FUTURE_SLACK_MS) return watermark;
  return watermark === null || date > watermark ? date : watermark;
}

/** "1 folder", "3 folders"; `many` for irregular plurals. */
function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

/** The paths of folders keys, for the log (the first few). */
function pathsOf(keys) {
  const paths = keys.slice(0, 5).map((key) => splitFolderKey(key).path);
  return keys.length > 5 ? `${paths.join(", ")}, …` : paths.join(", ");
}

function folderPaths(copies) {
  return [...new Set(copies.map((copy) => copy.path))];
}

function samplesOf(copies) {
  return copies.slice(0, SAMPLES).map((copy) => ({
    folder: copy.path, date: copy.date ? new Date(copy.date).toISOString() : "", subject: copy.header.subject,
  }));
}

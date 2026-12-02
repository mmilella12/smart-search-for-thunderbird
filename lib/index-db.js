// Saved index of the messages, in IndexedDB (TODO.md steps 3-4). Owner: Person A.
//
// The database lives in the add-on's own storage inside the Thunderbird
// profile. It is wiped when the add-on is uninstalled, and never evicted
// thanks to the "unlimitedStorage" permission. lib/indexer.js (background
// page) and lib/text-indexer.js write it; the search page and its Worker
// (lib/text-search-worker.js) read it too, because they share the add-on's origin.
//
// Stores and keys. Key parts are joined with "\0", which never occurs in an
// account id, a folder path or a Message-ID:
//   messages   accountId \0 headerMessageId \0 size               one record per message
//   locations  accountId \0 folderPath \0 headerMessageId \0 size one record per copy: the same
//              message can be in several folders (Gmail labels, Sent + Inbox)
//   texts      same key as messages                              the extracted subject and body
//   folders    accountId \0 folderPath                           sync state of each folder
//   meta       name                                              e.g. "lastVerify"
// The size is part of the message key: two messages can share a Message-ID
// (resent list mail, clients reusing ids), and when their sizes differ they
// are different messages with different text. Copies of one message (Gmail
// labels) have the same size.
// MessageHeader.id and MailFolder.id are never stored: the first restarts at 1
// every session, the second changes when a folder is renamed or moved.
// Every texts record has a messages record with the same key: texts are
// stored only for known messages and removed with them.

const DB_NAME = "smart-search-index";
// 1: header index (step 3). 2: size in the message keys, texts store (step 4).
const DB_VERSION = 2;
const SEP = "\0";
const BATCH = 1000; // records per transaction in bulk writes
const TEXT_BATCH = 200; // texts per transaction: they are much bigger than the other records
// getMessages(): from this share of the stored messages on, one read of the
// whole store is faster than a read per key.
const WHOLE_STORE_SHARE = 0.25;

/** The header fields that can change after a message arrived (messages.onUpdated). */
const FLAG_FIELDS = ["read", "flagged", "junk", "tags"];

const sizePart = (size) => (Number.isFinite(size) ? String(size) : "");
export const messageKey = (accountId, headerMessageId, size) => accountId + SEP + headerMessageId + SEP + sizePart(size);
export const folderKey = (accountId, path) => accountId + SEP + path;
export const locationKey = (accountId, path, headerMessageId, size) =>
  accountId + SEP + path + SEP + headerMessageId + SEP + sizePart(size);

/**
 * The messages (and texts) key of a MessageHeader, or null when it has no
 * Message-ID or no folder. Copies of one message get the same key.
 * @param {object} message MessageHeader
 */
export function keyOf(message) {
  const accountId = message?.folder?.accountId;
  if (!message?.headerMessageId || !accountId) return null;
  return messageKey(accountId, message.headerMessageId, message.size ?? null);
}

/** The account id and path of a folder key. */
export function splitFolderKey(key) {
  const at = key.indexOf(SEP);
  return { accountId: key.slice(0, at), path: key.slice(at + 1) };
}

/**
 * @typedef {object} Copy one copy of a message, ready to store
 * @property {string} key       locations key
 * @property {string} message   messages key
 * @property {string} folder    folders key
 * @property {string} accountId
 * @property {string} path      folder path
 * @property {string} headerMessageId
 * @property {number|null} date send time in ms (Date header)
 * @property {number|null} size
 * @property {boolean} headersOnly only the headers are downloaded
 * @property {object} header    the fields of the messages record
 */

/**
 * The index record of one copy of a message, from its MessageHeader.
 * @param {object} message MessageHeader
 * @returns {Copy|null} null when the message has no Message-ID or no folder
 */
export function copyOf(message) {
  const folder = message?.folder;
  const headerMessageId = message?.headerMessageId;
  if (!headerMessageId || !folder?.accountId || typeof folder.path !== "string") return null;
  const { accountId, path } = folder;
  const date = new Date(message.date).getTime() || null;
  const size = message.size ?? null;
  return {
    key: locationKey(accountId, path, headerMessageId, size),
    message: messageKey(accountId, headerMessageId, size),
    folder: folderKey(accountId, path),
    accountId,
    path,
    headerMessageId,
    date,
    size,
    headersOnly: Boolean(message.headersOnly),
    header: {
      date,
      author: message.author ?? "",
      recipients: message.recipients ?? [],
      ccList: message.ccList ?? [],
      bccList: message.bccList ?? [],
      // Thunderbird's database subject: "..." for encrypted mail. The real one is in texts.
      subject: message.subject ?? "",
      size,
      read: Boolean(message.read),
      flagged: Boolean(message.flagged),
      junk: Boolean(message.junk),
      tags: message.tags ?? [],
    },
  };
}

/**
 * Opens (and on first use creates) the index database.
 * @returns {Promise<IndexStore>}
 */
export function openIndex() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      // From version 1 the keys change (the size is added): start again. The
      // header index is a listing, rebuilt in seconds; builtAt goes with the
      // meta store, so the indexer runs a first build.
      for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
      db.createObjectStore("messages", { keyPath: "key" });
      const locations = db.createObjectStore("locations", { keyPath: "key" });
      locations.createIndex("folder", "folder");
      locations.createIndex("message", "message");
      const texts = db.createObjectStore("texts", { keyPath: "key" });
      texts.createIndex("v", "v"); // extractor version: finds the texts to extract again
      db.createObjectStore("folders", { keyPath: "key" });
      db.createObjectStore("meta", { keyPath: "name" });
    };
    open.onsuccess = () => {
      const db = open.result;
      // A newer version of the add-on wants to upgrade the database: let it.
      db.onversionchange = () => db.close();
      resolve(new IndexStore(db));
    };
    open.onerror = () => reject(open.error);
  });
}

/**
 * All reads and writes of the index. Each method runs in its own
 * transaction(s) and only awaits IndexedDB requests inside them, so the
 * transactions never close early.
 *
 * Counts: count() in IndexedDB reads every record, so counts() (the real
 * count) is called rarely. In between, totals() gives the last real count
 * plus the changes made since by this IndexStore's writes, each computed
 * inside its own transaction and applied right after its commit. IndexedDB
 * runs overlapping transactions in the order they were created, so a real
 * count sees exactly the writes applied before it. Only the background page
 * writes the index, so only its IndexStore needs exact totals.
 */
class IndexStore {
  #db;
  #totals = null; // {messages, copies, folders, texts}, null until the first counts()

  constructor(db) {
    this.#db = db;
  }

  /**
   * The real count of each store (linear in the number of records: call it
   * rarely). Also resets totals().
   * @returns {Promise<{messages: number, copies: number, folders: number, texts: number}>}
   */
  async counts() {
    const counts = await this.#run(["messages", "locations", "folders", "texts"], "readonly", async (s) => {
      const [messages, copies, folders, texts] = await Promise.all([
        request(s.messages.count()), request(s.locations.count()), request(s.folders.count()), request(s.texts.count()),
      ]);
      return { messages, copies, folders, texts };
    });
    this.#totals = { ...counts };
    return counts;
  }

  /**
   * The counts without reading the database: the last counts() plus the
   * changes written since.
   * @returns {{messages: number, copies: number, folders: number, texts: number}|null} null before the first counts()
   */
  totals() {
    return this.#totals && { ...this.#totals };
  }

  /** Applies the changes of a write that has committed. */
  #change(delta) {
    if (!this.#totals) return;
    for (const [name, value] of Object.entries(delta)) this.#totals[name] += value;
  }

  /** @returns {Promise<object[]>} every folders record */
  folders() {
    return this.#run(["folders"], "readonly", (s) => request(s.folders.getAll()));
  }

  async putFolder(record) {
    const added = await this.#run(["folders"], "readwrite", async (s) => {
      const present = await request(s.folders.count(record.key));
      s.folders.put(record);
      return !present;
    });
    if (added) this.#change({ folders: 1 });
  }

  /** @returns {Promise<Set<string>>} the locations keys of the copies stored for a folder */
  async folderCopyKeys(key) {
    return new Set(await this.#run(["locations"], "readonly", (s) => request(s.locations.index("folder").getAllKeys(key))));
  }

  /** @returns {Promise<number>} the number of copies stored for a folder */
  countFolderCopies(key) {
    return this.#run(["locations"], "readonly", (s) => request(s.locations.index("folder").count(key)));
  }

  /**
   * The copies stored for some folders (the search's candidates).
   * @param {string[]} keys folders keys
   * @returns {Promise<object[][]>} the locations records of each folder, in the order of `keys`
   */
  folderLocations(keys) {
    return this.#run(["locations"], "readonly", (s) => Promise.all(keys.map((key) => request(s.locations.index("folder").getAll(key)))));
  }

  /**
   * The messages records of some keys.
   * @param {string[]} keys
   * @returns {Promise<Map<string, object>>} by key; keys without a record are left out
   */
  getMessages(keys) {
    const wanted = new Set(keys);
    return this.#run(["messages"], "readonly", async (s) => {
      const found = new Map();
      if (wanted.size === 0) return found;
      if (wanted.size >= (await request(s.messages.count())) * WHOLE_STORE_SHARE) {
        for (const record of await request(s.messages.getAll())) if (wanted.has(record.key)) found.set(record.key, record);
      } else {
        for (const record of await Promise.all([...wanted].map((key) => request(s.messages.get(key))))) {
          if (record) found.set(record.key, record);
        }
      }
      return found;
    });
  }

  /** @returns {Promise<string[]>} every folder key used by a stored copy (even without a folders record) */
  locationFolders() {
    return this.#run(["locations"], "readonly", (s) => new Promise((resolve, reject) => {
      const keys = [];
      const cursor = s.locations.index("folder").openKeyCursor(null, "nextunique");
      cursor.onsuccess = () => {
        if (!cursor.result) return resolve(keys);
        keys.push(cursor.result.key);
        cursor.result.continue();
      };
      cursor.onerror = () => reject(cursor.error);
    }));
  }

  /**
   * Stores copies that are not stored yet, and the message record of each new
   * message. Stored copies and messages are left as they are, except that with
   * `refresh` the flags (read, flagged, junk, tags) of stored messages are
   * updated when they differ.
   * Two shortcuts skip the reads before the writes, for the first build:
   * `newFolder` when the copies' folder has no stored copy (none of them can
   * be stored), and `knownMessages`, the keys of every messages record, kept
   * by a build that started from an empty store (it gets the keys of the new
   * records). Only valid while no one else writes copies (the indexer's queue).
   * @param {Copy[]} copies
   * @param {{refresh?: boolean, newFolder?: boolean, knownMessages?: Set<string>|null}} [options]
   * @returns {Promise<{added: Copy[], messages: number, refreshed: number}>}
   *   added: the copies that were not stored; messages: new message records;
   *   refreshed: message records whose flags were updated
   */
  async addCopies(copies, { refresh = false, newFolder = false, knownMessages = null } = {}) {
    const total = { added: [], messages: 0, refreshed: 0 };
    const unique = [...new Map(copies.map((copy) => [copy.key, copy])).values()];
    for (let start = 0; start < unique.length; start += BATCH) {
      const batch = unique.slice(start, start + BATCH);
      const part = await this.#run(["messages", "locations"], "readwrite", async (s) => {
        const [present, stored] = await Promise.all([
          newFolder ? [] : Promise.all(batch.map((copy) => request(s.locations.count(copy.key)))),
          knownMessages ? [] : Promise.all(batch.map((copy) => request(s.messages.get(copy.message)))),
        ]);
        const result = { added: [], messages: [], refreshed: 0 };
        const written = new Set(); // message keys already written in this batch
        batch.forEach((copy, i) => {
          const { header, ...location } = copy;
          if (!present[i]) {
            s.locations.put(location);
            result.added.push(copy);
          }
          if (written.has(copy.message)) return;
          const record = knownMessages ? knownMessages.has(copy.message) : stored[i];
          if (!record) {
            s.messages.put({ key: copy.message, accountId: copy.accountId, headerMessageId: copy.headerMessageId, ...header });
            result.messages.push(copy.message);
            written.add(copy.message);
          } else if (refresh && !knownMessages && flagsDiffer(record, header)) {
            s.messages.put({ ...record, ...pick(header, FLAG_FIELDS) });
            result.refreshed++;
            written.add(copy.message);
          }
        });
        return result;
      });
      // Only once committed: a failed batch adds nothing.
      for (const key of part.messages) knownMessages?.add(key);
      this.#change({ copies: part.added.length, messages: part.messages.length });
      total.added.push(...part.added);
      total.messages += part.messages.length;
      total.refreshed += part.refreshed;
    }
    return total;
  }

  /**
   * Removes copies, and each message whose last copy is removed, with its text.
   * @param {string[]} keys locations keys (unknown keys are ignored)
   * @param {{samples?: number}} [options] how many removed copies to describe
   * @returns {Promise<{copies: number, messages: number, texts: number, samples: Array<{folder: string, date: string, subject: string}>}>}
   */
  async removeCopies(keys, { samples = 0 } = {}) {
    const total = { copies: 0, messages: 0, texts: 0, samples: [] };
    for (let start = 0; start < keys.length; start += BATCH) {
      const batch = keys.slice(start, start + BATCH);
      const want = Math.max(0, samples - total.samples.length);
      const part = await this.#run(["messages", "locations", "texts"], "readwrite", async (s) => {
        const records = (await Promise.all(batch.map((key) => request(s.locations.get(key))))).filter(Boolean);
        const described = records.slice(0, want);
        const subjects = await Promise.all(described.map((record) => request(s.messages.get(record.message))));
        for (const record of records) s.locations.delete(record.key);
        // Requests run in order, so these counts already see the deletions.
        const messageKeys = [...new Set(records.map((record) => record.message))];
        const left = await Promise.all(messageKeys.map((key) => request(s.locations.index("message").count(key))));
        const orphans = messageKeys.filter((key, i) => left[i] === 0);
        const texts = await Promise.all(orphans.map((key) => request(s.texts.count(key))));
        for (const key of orphans) {
          s.messages.delete(key);
          s.texts.delete(key);
        }
        return {
          copies: records.length,
          messages: orphans.length,
          texts: texts.filter(Boolean).length,
          samples: described.map((record, i) => describe(record, subjects[i])),
        };
      });
      this.#change({ copies: -part.copies, messages: -part.messages, texts: -part.texts });
      total.copies += part.copies;
      total.messages += part.messages;
      total.texts += part.texts;
      total.samples.push(...part.samples);
    }
    return total;
  }

  /**
   * A folder was renamed or moved inside its account: rewrites the stored path
   * of the folder and of every folder inside it. The messages are not touched.
   * @returns {Promise<{folders: number, copies: number}>}
   */
  async moveFolderTree(accountId, oldPath, newPath) {
    const ranges = treeRanges(accountId, oldPath);
    const keys = (await Promise.all(ranges.locations.map((range) => this.#run(["locations"], "readonly",
      (s) => request(s.locations.getAllKeys(range)))))).flat();
    const renamed = (path) => newPath + path.slice(oldPath.length);
    let copies = 0;
    for (let start = 0; start < keys.length; start += BATCH) {
      const batch = keys.slice(start, start + BATCH);
      copies += await this.#run(["locations"], "readwrite", async (s) => {
        const records = (await Promise.all(batch.map((key) => request(s.locations.get(key))))).filter(Boolean);
        for (const record of records) {
          const path = renamed(record.path);
          s.locations.delete(record.key);
          s.locations.put({
            ...record, key: locationKey(accountId, path, record.headerMessageId, record.size), path, folder: folderKey(accountId, path),
          });
        }
        return records.length;
      });
    }
    const folders = await this.#run(["folders"], "readwrite", async (s) => {
      const records = (await Promise.all(ranges.folders.map((range) => request(s.folders.getAll(range))))).flat();
      for (const record of records) {
        const path = renamed(record.path);
        s.folders.delete(record.key);
        s.folders.put({ ...record, key: folderKey(accountId, path), path });
      }
      return records.length;
    });
    return { folders, copies };
  }

  /**
   * Removes a folder (and, with `subfolders`, every folder inside it): its
   * folders record, its copies, and the messages left without a copy.
   * @returns {Promise<{folders: number, copies: number, messages: number}>}
   */
  async removeFolderTree(accountId, path, { subfolders = true } = {}) {
    const ranges = treeRanges(accountId, path, { subfolders });
    const keys = (await Promise.all(ranges.locations.map((range) => this.#run(["locations"], "readonly",
      (s) => request(s.locations.getAllKeys(range)))))).flat();
    const removed = await this.removeCopies(keys);
    const folders = await this.#run(["folders"], "readwrite", async (s) => {
      const count = (await Promise.all(ranges.folders.map((range) => request(s.folders.count(range))))).reduce((a, b) => a + b, 0);
      for (const range of ranges.folders) s.folders.delete(range);
      return count;
    });
    this.#change({ folders: -folders });
    return { folders, copies: removed.copies, messages: removed.messages };
  }

  /** Removes everything stored for an account (rare: the totals are counted again). */
  async removeAccount(accountId) {
    const range = prefixRange(accountId + SEP);
    await this.#run(["messages", "locations", "folders", "texts"], "readwrite", (s) => {
      for (const store of Object.values(s)) store.delete(range);
    });
    if (this.#totals) await this.counts();
  }

  /** Empties every store, meta included (Delete index). */
  async clearAll() {
    await this.#run(["messages", "locations", "folders", "texts", "meta"], "readwrite", (s) => {
      for (const store of Object.values(s)) store.clear();
    });
    if (this.#totals) this.#totals = { messages: 0, copies: 0, folders: 0, texts: 0 };
  }

  /**
   * Removes the message records left without any copy. There should be none:
   * Verify & repair reports them as differences.
   * @returns {Promise<number>} the number removed
   */
  async removeOrphanMessages() {
    const keys = await this.#run(["messages"], "readonly", (s) => request(s.messages.getAllKeys()));
    let removed = 0;
    for (let start = 0; start < keys.length; start += BATCH) {
      const batch = keys.slice(start, start + BATCH);
      const part = await this.#run(["messages", "locations", "texts"], "readwrite", async (s) => {
        const left = await Promise.all(batch.map((key) => request(s.locations.index("message").count(key))));
        const orphans = batch.filter((key, i) => left[i] === 0);
        const texts = await Promise.all(orphans.map((key) => request(s.texts.count(key))));
        for (const key of orphans) {
          s.messages.delete(key);
          s.texts.delete(key);
        }
        return { messages: orphans.length, texts: texts.filter(Boolean).length };
      });
      this.#change({ messages: -part.messages, texts: -part.texts });
      removed += part.messages;
    }
    return removed;
  }

  // --- Texts (step 4) ---------------------------------------------------------

  /** @returns {Promise<string[]>} the keys of every stored text, sorted */
  textKeys() {
    return this.#run(["texts"], "readonly", (s) => request(s.texts.getAllKeys()));
  }

  /** @returns {Promise<string[]>} the keys of the texts extracted by an older extractor than `version` */
  staleTextKeys(version) {
    return this.#run(["texts"], "readonly", (s) => request(s.texts.index("v").getAllKeys(IDBKeyRange.upperBound(version, true))));
  }

  /**
   * Stores texts (replacing older ones with the same key), but only for
   * messages that are in the index: a message removed while it was being read
   * leaves no text behind. Of several records with the same key, the last one
   * is stored.
   * @param {object[]} records texts records ({key, v, subject, body, ...})
   * @returns {Promise<{stored: number, added: number, replaced: number, dropped: string[]}>}
   *   stored = added (new texts) + replaced; dropped: the keys of the texts not
   *   stored, because their message is not in the index
   */
  async putTexts(records) {
    const unique = [...new Map(records.map((record) => [record.key, record])).values()];
    const total = { stored: 0, added: 0, replaced: 0, dropped: [] };
    for (let start = 0; start < unique.length; start += TEXT_BATCH) {
      const batch = unique.slice(start, start + TEXT_BATCH);
      const part = await this.#run(["messages", "texts"], "readwrite", async (s) => {
        const [known, present] = await Promise.all([
          Promise.all(batch.map((record) => request(s.messages.count(record.key)))),
          Promise.all(batch.map((record) => request(s.texts.count(record.key)))),
        ]);
        const result = { added: 0, replaced: 0, dropped: [] };
        batch.forEach((record, i) => {
          if (!known[i]) return result.dropped.push(record.key);
          s.texts.put(record);
          if (present[i]) result.replaced++;
          else result.added++;
        });
        return result;
      });
      this.#change({ texts: part.added });
      total.added += part.added;
      total.replaced += part.replaced;
      total.stored += part.added + part.replaced;
      total.dropped.push(...part.dropped);
    }
    return total;
  }

  /**
   * The texts of the given keys, in the same order (undefined where none is stored).
   * @param {string[]} keys
   */
  async getTexts(keys) {
    const found = [];
    for (let start = 0; start < keys.length; start += TEXT_BATCH) {
      const batch = keys.slice(start, start + TEXT_BATCH);
      found.push(...await this.#run(["texts"], "readonly", (s) => Promise.all(batch.map((key) => request(s.texts.get(key))))));
    }
    return found;
  }

  /**
   * One page of texts in key order, for reading them all without holding them all.
   * @param {string|null} after the last key of the previous page (null: from the start)
   * @param {number} count
   */
  textPage(after, count) {
    const range = after === null ? null : IDBKeyRange.lowerBound(after, true);
    return this.#run(["texts"], "readonly", (s) => request(s.texts.getAll(range, count)));
  }

  /**
   * Removes the texts without a messages record. There should be none: Verify
   * & repair reports them as differences.
   * @returns {Promise<number>} the number removed
   */
  async removeOrphanTexts() {
    const keys = await this.textKeys();
    let removed = 0;
    for (let start = 0; start < keys.length; start += BATCH) {
      const batch = keys.slice(start, start + BATCH);
      const part = await this.#run(["messages", "texts"], "readwrite", async (s) => {
        const known = await Promise.all(batch.map((key) => request(s.messages.count(key))));
        const orphans = batch.filter((key, i) => !known[i]);
        for (const key of orphans) s.texts.delete(key);
        return orphans.length;
      });
      this.#change({ texts: -part });
      removed += part;
    }
    return removed;
  }

  async getMeta(name) {
    return (await this.#run(["meta"], "readonly", (s) => request(s.meta.get(name))))?.value;
  }

  setMeta(name, value) {
    return this.#run(["meta"], "readwrite", (s) => {
      s.meta.put({ name, value });
    });
  }

  /**
   * Runs `work(stores)` in one transaction and resolves with its result once
   * the transaction has committed. `work` may await IndexedDB requests only.
   */
  async #run(names, mode, work) {
    const tx = this.#db.transaction(names, mode);
    const committed = new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
    committed.catch(() => {}); // handled below; avoids an "unhandled rejection" while work() runs
    const stores = Object.fromEntries(names.map((name) => [name, tx.objectStore(name)]));
    let result;
    try {
      result = await work(stores);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Already finished.
      }
      throw error;
    }
    await committed;
    return result;
  }
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * The keys that start with `prefix`. Exact for any key: the upper bound is
 * the prefix with its last character incremented (keys compare by code unit).
 */
function prefixRange(prefix) {
  const next = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return IDBKeyRange.bound(prefix, next, false, true);
}

/**
 * Key ranges of a folder and (with `subfolders`) of every folder inside it,
 * in the locations and the folders stores. Folder paths use "/".
 */
function treeRanges(accountId, path, { subfolders = true } = {}) {
  const own = folderKey(accountId, path);
  const inside = prefixRange(`${own}/`);
  return {
    locations: [prefixRange(own + SEP), ...(subfolders ? [inside] : [])],
    folders: [IDBKeyRange.only(own), ...(subfolders ? [inside] : [])],
  };
}

function flagsDiffer(stored, header) {
  return FLAG_FIELDS.some((field) => JSON.stringify(stored[field]) !== JSON.stringify(header[field]));
}

function pick(object, fields) {
  return Object.fromEntries(fields.map((field) => [field, object[field]]));
}

function describe(location, message) {
  return {
    folder: location.path,
    date: location.date ? new Date(location.date).toISOString() : "",
    subject: message?.subject ?? "",
  };
}

// Saved index of the messages, in IndexedDB (TODO.md step 3). Owner: Person A.
//
// The database lives in the add-on's own storage inside the Thunderbird
// profile. It is wiped when the add-on is uninstalled, and never evicted
// thanks to the "unlimitedStorage" permission. lib/indexer.js (background
// page) writes it; the search page and Workers can read it too, because they
// share the add-on's origin.
//
// Stores and keys. Key parts are joined with "\0", which never occurs in an
// account id, a folder path or a Message-ID:
//   messages   accountId \0 headerMessageId               one record per message
//   locations  accountId \0 folderPath \0 headerMessageId one record per copy: the same
//              message can be in several folders (Gmail labels, Sent + Inbox)
//   folders    accountId \0 folderPath                    sync state of each folder
//   meta       name                                       e.g. "lastVerify"
// MessageHeader.id and MailFolder.id are never stored: the first restarts at 1
// every session, the second changes when a folder is renamed or moved.
// The text of the messages is not stored yet (step 4 adds a `texts` store).

const DB_NAME = "smart-search-index";
const DB_VERSION = 1;
const SEP = "\0";
const BATCH = 1000; // records per transaction in bulk writes

/** The header fields that can change after a message arrived (messages.onUpdated). */
const FLAG_FIELDS = ["read", "flagged", "junk", "tags"];

export const messageKey = (accountId, headerMessageId) => accountId + SEP + headerMessageId;
export const folderKey = (accountId, path) => accountId + SEP + path;
export const locationKey = (accountId, path, headerMessageId) => accountId + SEP + path + SEP + headerMessageId;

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
    key: locationKey(accountId, path, headerMessageId),
    message: messageKey(accountId, headerMessageId),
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
      // Thunderbird's database subject: "..." for encrypted mail. Step 4 adds the real one.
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
      db.createObjectStore("messages", { keyPath: "key" });
      const locations = db.createObjectStore("locations", { keyPath: "key" });
      locations.createIndex("folder", "folder");
      locations.createIndex("message", "message");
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
 */
class IndexStore {
  #db;

  constructor(db) {
    this.#db = db;
  }

  /** @returns {Promise<{messages: number, copies: number, folders: number}>} */
  counts() {
    return this.#run(["messages", "locations", "folders"], "readonly", async (s) => {
      const [messages, copies, folders] = await Promise.all([
        request(s.messages.count()), request(s.locations.count()), request(s.folders.count()),
      ]);
      return { messages, copies, folders };
    });
  }

  /** @returns {Promise<object[]>} every folders record */
  folders() {
    return this.#run(["folders"], "readonly", (s) => request(s.folders.getAll()));
  }

  putFolder(record) {
    return this.#run(["folders"], "readwrite", (s) => {
      s.folders.put(record);
    });
  }

  /** @returns {Promise<Set<string>>} the locations keys of the copies stored for a folder */
  async folderCopyKeys(key) {
    return new Set(await this.#run(["locations"], "readonly", (s) => request(s.locations.index("folder").getAllKeys(key))));
  }

  /** @returns {Promise<number>} the number of copies stored for a folder */
  countFolderCopies(key) {
    return this.#run(["locations"], "readonly", (s) => request(s.locations.index("folder").count(key)));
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
   * @param {Copy[]} copies
   * @param {{refresh?: boolean}} [options]
   * @returns {Promise<{added: Copy[], messages: number, refreshed: number}>}
   *   added: the copies that were not stored; messages: new message records;
   *   refreshed: message records whose flags were updated
   */
  async addCopies(copies, { refresh = false } = {}) {
    const total = { added: [], messages: 0, refreshed: 0 };
    const unique = [...new Map(copies.map((copy) => [copy.key, copy])).values()];
    for (let start = 0; start < unique.length; start += BATCH) {
      const batch = unique.slice(start, start + BATCH);
      const part = await this.#run(["messages", "locations"], "readwrite", async (s) => {
        const [present, stored] = await Promise.all([
          Promise.all(batch.map((copy) => request(s.locations.count(copy.key)))),
          Promise.all(batch.map((copy) => request(s.messages.get(copy.message)))),
        ]);
        const result = { added: [], messages: 0, refreshed: 0 };
        const written = new Set(); // message keys already written in this batch
        batch.forEach((copy, i) => {
          const { header, ...location } = copy;
          if (!present[i]) {
            s.locations.put(location);
            result.added.push(copy);
          }
          if (written.has(copy.message)) return;
          if (!stored[i]) {
            s.messages.put({ key: copy.message, accountId: copy.accountId, headerMessageId: copy.headerMessageId, ...header });
            result.messages++;
            written.add(copy.message);
          } else if (refresh && flagsDiffer(stored[i], header)) {
            s.messages.put({ ...stored[i], ...pick(header, FLAG_FIELDS) });
            result.refreshed++;
            written.add(copy.message);
          }
        });
        return result;
      });
      total.added.push(...part.added);
      total.messages += part.messages;
      total.refreshed += part.refreshed;
    }
    return total;
  }

  /**
   * Removes copies, and each message whose last copy is removed.
   * @param {string[]} keys locations keys (unknown keys are ignored)
   * @param {{samples?: number}} [options] how many removed copies to describe
   * @returns {Promise<{copies: number, messages: number, samples: Array<{folder: string, date: string, subject: string}>}>}
   */
  async removeCopies(keys, { samples = 0 } = {}) {
    const total = { copies: 0, messages: 0, samples: [] };
    for (let start = 0; start < keys.length; start += BATCH) {
      const batch = keys.slice(start, start + BATCH);
      const want = Math.max(0, samples - total.samples.length);
      const part = await this.#run(["messages", "locations"], "readwrite", async (s) => {
        const records = (await Promise.all(batch.map((key) => request(s.locations.get(key))))).filter(Boolean);
        const described = records.slice(0, want);
        const subjects = await Promise.all(described.map((record) => request(s.messages.get(record.message))));
        for (const record of records) s.locations.delete(record.key);
        // Requests run in order, so these counts already see the deletions.
        const messageKeys = [...new Set(records.map((record) => record.message))];
        const left = await Promise.all(messageKeys.map((key) => request(s.locations.index("message").count(key))));
        const orphans = messageKeys.filter((key, i) => left[i] === 0);
        for (const key of orphans) s.messages.delete(key);
        return {
          copies: records.length,
          messages: orphans.length,
          samples: described.map((record, i) => describe(record, subjects[i])),
        };
      });
      total.copies += part.copies;
      total.messages += part.messages;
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
            ...record, key: locationKey(accountId, path, record.headerMessageId), path, folder: folderKey(accountId, path),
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
    return { folders, copies: removed.copies, messages: removed.messages };
  }

  /** Removes everything stored for an account. */
  removeAccount(accountId) {
    const range = prefixRange(accountId + SEP);
    return this.#run(["messages", "locations", "folders"], "readwrite", (s) => {
      for (const store of Object.values(s)) store.delete(range);
    });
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
      removed += await this.#run(["messages", "locations"], "readwrite", async (s) => {
        const left = await Promise.all(batch.map((key) => request(s.locations.index("message").count(key))));
        const orphans = batch.filter((key, i) => left[i] === 0);
        for (const key of orphans) s.messages.delete(key);
        return orphans.length;
      });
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

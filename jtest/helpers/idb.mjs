// Direct access to the index database (fake-indexeddb), behind the back of
// lib/index-db.js: to create an old version, or to change the stored texts
// while the extension is using them.

export const DB_NAME = "smart-search-index";

/** Runs `work(objectStore)` in a transaction on the current version; resolves when it has committed. */
export function withStore(storeName, mode, work) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(storeName, mode);
      let result;
      tx.oncomplete = () => {
        db.close();
        resolve(result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
      result = work(tx.objectStore(storeName));
    };
  });
}

export const deleteText = (key) => withStore("texts", "readwrite", (texts) => texts.delete(key));
export const clearTexts = () => withStore("texts", "readwrite", (texts) => texts.clear());
export const putRecord = (storeName, record) => withStore(storeName, "readwrite", (store) => store.put(record));

/** Creates version 1 of the database (before the size was in the keys), with one message and builtAt. */
export function createVersion1() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore("messages", { keyPath: "key" }).put({ key: "a1\0old@x" });
      const locations = db.createObjectStore("locations", { keyPath: "key" });
      locations.createIndex("folder", "folder");
      locations.createIndex("message", "message");
      db.createObjectStore("folders", { keyPath: "key" });
      db.createObjectStore("meta", { keyPath: "name" }).put({ name: "builtAt", value: 123 });
    };
    open.onsuccess = () => {
      open.result.close();
      resolve();
    };
    open.onerror = () => reject(open.error);
  });
}

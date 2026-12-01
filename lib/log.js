// Activity log shared by the search engine and the log panel of the search page.
// Every entry is also written to the developer console (about:debugging → Inspect).

const MAX_ENTRIES = 20000; // keeps memory bounded on very large mailboxes
const PREFIX = "[Smart Search]";

/**
 * @typedef {object} LogEntry
 * @property {Date} time
 * @property {"info"|"warn"|"error"} level
 * @property {string} text one-line description
 * @property {object} [details] structured data, shown in the panel
 * @property {"encrypted"} [kind] "encrypted": one encrypted message checked by the search
 */

const entries = [];
const listeners = new Set();
let dropped = 0;

export const log = {
  info: (text, details) => add({ level: "info", text, details }),
  warn: (text, details) => add({ level: "warn", text, details }),
  error: (text, details) => add({ level: "error", text, details }),

  /**
   * Records one encrypted message checked by the search: a warning if it
   * could not be decrypted, or was decrypted but no text was found in it.
   */
  encrypted: (text, details) =>
    add({ level: details.decrypted && details.hasText ? "info" : "warn", kind: "encrypted", text, details }),

  /** @returns {LogEntry[]} */
  entries: () => entries,
  /** Number of old entries removed to stay under MAX_ENTRIES. */
  dropped: () => dropped,

  clear() {
    entries.length = 0;
    dropped = 0;
    listeners.forEach((fn) => fn(null));
  },

  /**
   * Calls `fn(entry)` for every new entry, and `fn(null)` when the log is cleared.
   * @returns {() => void} unsubscribe
   */
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

function add(entry) {
  entry.time = new Date();
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) {
    entries.shift();
    dropped++;
  }
  const write = entry.level === "error" ? console.error : entry.level === "warn" ? console.warn : console.log;
  write(`${PREFIX} ${entry.text}`, ...(entry.details ? [entry.details] : []));
  listeners.forEach((fn) => fn(entry));
  return entry;
}

/** A readable message from anything thrown. */
export function errorText(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

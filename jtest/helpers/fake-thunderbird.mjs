// A fake Thunderbird: the parts of the `messenger` API that lib/ uses, backed
// by plain arrays the tests change directly.
//
//   const tb = createFakeThunderbird({ accounts: [{ id: "a1", folders: [inbox, work] }] }).install();
//   tb.add({ id: 1, headerMessageId: "m1@x", folder: inbox, size: 100, date, subject, body: "text" });
//   tb.fire("messages.onNewMailReceived", inbox, { messages: [tb.header(m)] });
//
// A mail is a MessageHeader plus fields only the fake reads (never returned in a header):
//   body        the text/plain body getFull() returns
//   crypto      "ok": encrypted, decrypts; "fail": encrypted, Thunderbird cannot decrypt it
//   readError   true: getFull() throws, with and without decryption
//   full        (decrypt, mail) => tree: the getFull() result (may throw), instead of the above
// Folders are MailFolder objects ({id, accountId, path, name, specialUse, subFolders}); the
// account's folder list is used live, so tests can add folders later.

const PRIVATE_FIELDS = ["body", "crypto", "readError", "full"];

/** An event object whose listeners the tests call with tb.fire(). */
function fakeEvent(listeners, name) {
  return {
    addListener: (fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
    removeListener: (fn) => listeners.set(name, (listeners.get(name) ?? []).filter((f) => f !== fn)),
    hasListener: (fn) => (listeners.get(name) ?? []).includes(fn),
  };
}

/**
 * @param {{accounts?: Array<{id: string, name?: string, type?: string, folders: object[]}>, readDelayMs?: number}} [options]
 *   readDelayMs: how long each getFull() takes (default 1 ms, so that reads overlap)
 */
export function createFakeThunderbird({ accounts = [], readDelayMs = 1 } = {}) {
  const listeners = new Map();
  const lists = new Map();
  let listIds = 0;

  const tb = {
    accounts,
    /** Every mail, in every folder. */
    mail: [],
    /** folder id → added to Thunderbird's count (a folder Thunderbird cannot list fully). */
    countBias: new Map(),
    /** Every messages.query() call: {folderId, fromDate, toDate, headerMessageId}. */
    queries: [],
    /** Every getFull() call, in order: [id, decrypt]. */
    readLog: [],
    reads: 0,
    inFlight: 0,
    maxInFlight: 0,
    /** async (id, decrypt) => void, awaited at the start of every getFull() (delays, checks). */
    readHook: null,
    /** What idle.queryState() answers. */
    idleState: "active",
    /** Every runtime.sendMessage() message. */
    sent: [],
    /** The records of the "smartSearch.texts.store" messages (texts uploaded by the search page). */
    uploads: [],
    nextId: 1,

    /** Sets globalThis.messenger. */
    install() {
      globalThis.messenger = tb.messenger;
      return tb;
    },

    /** Adds a mail (gives it an id if it has none) and returns it. */
    add(mail) {
      if (mail.id === undefined) mail.id = tb.nextId++;
      else tb.nextId = Math.max(tb.nextId, mail.id + 1);
      tb.mail.push(mail);
      return mail;
    },

    /** The MessageHeader of a mail, as the API returns it (a copy, without the fake's fields). */
    header(mail) {
      const result = { ...mail, folder: { ...mail.folder } };
      for (const field of PRIVATE_FIELDS) delete result[field];
      return result;
    },

    /** Every folder of every account (subfolders included). */
    allFolders() {
      const found = [];
      const walk = (list) => list?.forEach((folder) => {
        found.push(folder);
        walk(folder.subFolders);
      });
      tb.accounts.forEach((account) => walk(account.folders));
      return found;
    },

    /** Calls the listeners of an event, e.g. fire("messages.onMoved", from, to). */
    fire(name, ...args) {
      return (listeners.get(name) ?? []).map((fn) => fn(...args));
    },
  };

  const event = (name) => fakeEvent(listeners, name);

  async function getFull(id, { decrypt } = {}) {
    tb.reads++;
    tb.readLog.push([id, Boolean(decrypt)]);
    tb.maxInFlight = Math.max(tb.maxInFlight, ++tb.inFlight);
    try {
      await tb.readHook?.(id, Boolean(decrypt));
      if (readDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, readDelayMs));
    } finally {
      tb.inFlight--;
    }
    const mail = tb.mail.find((m) => m.id === id);
    if (!mail || mail.readError) throw new Error(`Error reading message ${id}`);
    if (mail.full) return mail.full(Boolean(decrypt), mail);
    const text = { contentType: "text/plain", body: mail.body ?? "" };
    if (mail.crypto && !decrypt) {
      return { contentType: "message/rfc822", decryptionStatus: "skipped", parts: [{ contentType: "multipart/encrypted", parts: [] }] };
    }
    if (mail.crypto === "fail") return { contentType: "message/rfc822", decryptionStatus: "fail", parts: [] };
    return { contentType: "message/rfc822", decryptionStatus: mail.crypto ? "success" : "none", parts: [text] };
  }

  tb.messenger = {
    accounts: {
      list: async () => tb.accounts.map((account) => ({
        id: account.id, type: account.type ?? "imap", name: account.name ?? account.id, rootFolder: { subFolders: account.folders },
      })),
      onCreated: event("accounts.onCreated"),
      onDeleted: event("accounts.onDeleted"),
    },
    folders: {
      getFolderInfo: async (id) => ({
        totalMessageCount: tb.mail.filter((m) => m.folder.id === id).length + (tb.countBias.get(id) ?? 0),
      }),
      get: async (id) => {
        const folder = tb.allFolders().find((f) => f.id === id);
        if (!folder) throw new Error(`Folder not found: ${id}`);
        return folder;
      },
      onCreated: event("folders.onCreated"),
      onCopied: event("folders.onCopied"),
      onRenamed: event("folders.onRenamed"),
      onMoved: event("folders.onMoved"),
      onDeleted: event("folders.onDeleted"),
      onFolderInfoChanged: event("folders.onFolderInfoChanged"),
    },
    messages: {
      async query({ folderId, fromDate, toDate, messagesPerPage = 100, headerMessageId }) {
        tb.queries.push({ folderId, fromDate, toDate, headerMessageId });
        const ids = [folderId].flat();
        const found = tb.mail.filter((m) => ids.includes(m.folder.id)
          && (!fromDate || new Date(m.date) >= fromDate) && (!toDate || new Date(m.date) < toDate)
          && (!headerMessageId || m.headerMessageId === headerMessageId)).map(tb.header);
        const pages = [];
        for (let i = 0; i < found.length; i += messagesPerPage) pages.push(found.slice(i, i + messagesPerPage));
        if (pages.length === 0) pages.push([]);
        const id = `list${++listIds}`;
        lists.set(id, pages.slice(1));
        return { id: pages.length > 1 ? id : null, messages: pages[0] };
      },
      async continueList(id) {
        const rest = lists.get(id);
        if (!rest) throw new Error(`Unknown list ${id}`);
        const messages = rest.shift();
        return { id: rest.length ? id : null, messages };
      },
      async abortList(id) {
        lists.delete(id);
      },
      getFull,
      onNewMailReceived: event("messages.onNewMailReceived"),
      onCopied: event("messages.onCopied"),
      onMoved: event("messages.onMoved"),
      onDeleted: event("messages.onDeleted"),
      onUpdated: event("messages.onUpdated"),
    },
    // convertToPlainText is set by the tests that need it (Thunderbird 137+ only).
    messengerUtilities: {},
    idle: {
      setDetectionInterval() {},
      queryState: async () => tb.idleState,
      onStateChanged: event("idle.onStateChanged"),
    },
    runtime: {
      async sendMessage(message) {
        tb.sent.push(message);
        if (message?.type === "smartSearch.texts.store") tb.uploads.push(...message.records);
      },
    },
  };
  return tb;
}

/** A MailFolder. */
export function folder(accountId, path, extra = {}) {
  return { id: `${accountId}:${path}`, accountId, path, name: path.split("/").at(-1), subFolders: [], ...extra };
}

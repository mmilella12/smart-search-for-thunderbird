// Background page (MV2, persistent: Thunderbird never stops it).
// - Opens the search page when the toolbar button is clicked.
// - Keeps the saved index up to date: the list of messages (lib/indexer.js,
//   TODO.md step 3) and their text (lib/text-indexer.js, step 4).
import { createIndexer } from "./lib/indexer.js";
import { createTextIndexer } from "./lib/text-indexer.js";
import { log } from "./lib/log.js";

// Open search pages connect a port: they get the index status and the index
// log entries (shown in their activity log), and say when they run a search.
// The options page (Verify & repair, Delete index) connects one too, for the
// status. Ports, not runtime.sendMessage: with no page open, every
// sendMessage would log an error in the console.
const PAGE_PORTS = new Set(["smartSearch.page", "smartSearch.options"]);
const pages = new Set();
const broadcast = (message) => pages.forEach((port) => port.postMessage(message));
const status = () => ({ ...indexer.status(), text: texts.status() });
const sendStatus = () => broadcast({ type: "smartSearch.indexStatus", status: status() });

const texts = createTextIndexer({ log, store: () => indexer.store(), onStatus: sendStatus });
const indexer = createIndexer({
  log,
  onStatus: () => {
    texts.updateCount(); // removed messages take their texts with them
    sendStatus();
  },
  onAdded: (messages) => texts.added(messages),
  // An empty index (first run, Delete index): the texts are read while the list of messages is built.
  onFirstBuild: () => texts.firstBuild(),
});
// First: Thunderbird does not replay events fired before the listeners exist.
indexer.listen();

log.subscribe((entry) => {
  if (entry) broadcast({ type: "smartSearch.log", level: entry.level, text: entry.text, details: entry.details });
});

messenger.runtime.onConnect.addListener((port) => {
  if (!PAGE_PORTS.has(port.name)) return;
  pages.add(port);
  // While a page searches, the text index starts no new read: the search reads too.
  port.onMessage.addListener((message) => {
    if (message?.type === "smartSearch.searching") texts.setSearching(port, Boolean(message.active));
  });
  port.onDisconnect.addListener(() => {
    pages.delete(port);
    texts.setSearching(port, false);
  });
  port.postMessage({ type: "smartSearch.indexStatus", status: status() });
});

messenger.browserAction.onClicked.addListener(() => {
  messenger.tabs.create({ url: messenger.runtime.getURL("search/search.html") });
});

// Requests from the search page (prepare, texts) and the options page (verify, delete).
messenger.runtime.onMessage.addListener((message) => {
  switch (message?.type) {
    case "smartSearch.index.prepare":
      return indexer.prepareSearch({ folders: message.folders ?? [], budgetMs: message.budgetMs });
    case "smartSearch.index.verify":
      return indexer.verify({ reason: "requested" }).then((result) => {
        texts.rescan("after Verify & repair");
        return result;
      });
    case "smartSearch.index.delete": {
      const rebuilt = indexer.reset();
      texts.reset({ after: rebuilt });
      return rebuilt.then(() => true);
    }
    case "smartSearch.texts.store":
      return Promise.resolve(texts.storeFromSearch(message.records));
    default:
      return undefined; // not ours
  }
});

const started = indexer.start();
started.catch(() => {
  // Already logged, and shown in the index status line.
});
texts.start({ after: started });

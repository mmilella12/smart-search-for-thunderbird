// Background page (MV2, persistent: Thunderbird never stops it).
// - Opens the search page when the toolbar button is clicked.
// - Keeps the saved index of the messages up to date (lib/indexer.js, TODO.md step 3).
import { createIndexer } from "./lib/indexer.js";
import { log } from "./lib/log.js";

// Open search pages connect a port: they get the index status and the index
// log entries (shown in their activity log). Ports, not runtime.sendMessage:
// with no page open, every sendMessage would log an error in the console.
const pages = new Set();
const broadcast = (message) => pages.forEach((port) => port.postMessage(message));

const indexer = createIndexer({
  log,
  onStatus: (status) => broadcast({ type: "smartSearch.indexStatus", status }),
});
// First: Thunderbird does not replay events fired before the listeners exist.
indexer.listen();

log.subscribe((entry) => {
  if (entry) broadcast({ type: "smartSearch.log", level: entry.level, text: entry.text, details: entry.details });
});

messenger.runtime.onConnect.addListener((port) => {
  if (port.name !== "smartSearch.page") return;
  pages.add(port);
  port.onDisconnect.addListener(() => pages.delete(port));
  port.postMessage({ type: "smartSearch.indexStatus", status: indexer.status() });
});

messenger.browserAction.onClicked.addListener(() => {
  messenger.tabs.create({ url: messenger.runtime.getURL("search/search.html") });
});

// Requests from the search page.
messenger.runtime.onMessage.addListener((message) => {
  switch (message?.type) {
    case "smartSearch.index.catchUp":
      return indexer.catchUp({ budgetMs: message.budgetMs });
    case "smartSearch.index.verify":
      return indexer.verify({ reason: "requested" });
    default:
      return undefined; // not ours
  }
});

indexer.start().catch(() => {
  // Already logged, and shown in the index status line.
});

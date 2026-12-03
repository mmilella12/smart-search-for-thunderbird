// background.js: the ports of the search page and of the options page, the requests they send
// (Verify & repair, Delete index, texts to store, index prepare) and the toolbar button.
// background.js is loaded as is, plus the line the Thunderbird harness adds too
// (globalThis.__smartSearch), so that the test can stop its indexers at the end.
import "fake-indexeddb/auto";
import "../helpers/silence-console.mjs";
import { after, suite } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createFakeThunderbird, folder } from "../helpers/fake-thunderbird.mjs";
import { sequence, sleep } from "../helpers/steps.mjs";
import { REPO_ROOT } from "../helpers/repo.mjs";
import { log } from "../../lib/log.js";
import { EXTRACTOR_VERSION } from "../../lib/body.js";
import { keyOf } from "../../lib/index-db.js";

const inbox = folder("a1", "/Inbox", { name: "Inbox", specialUse: ["inbox"] });
const tb = createFakeThunderbird({ accounts: [{ id: "a1", name: "A", folders: [inbox] }] }).install();
const addMail = (i) => tb.add({
  headerMessageId: `bg${i}@x`, size: 500 + i, date: new Date(Date.UTC(2024, 0, 1) + i * 3600e3).toISOString(), folder: inbox,
  subject: `Subject ${i}`, author: "A <a@x>", recipients: ["me@x"], ccList: [], bccList: [], body: `body ${i}`,
});
for (let i = 0; i < 20; i++) addMail(i);

// What background.js uses besides the fake: ports, runtime messages, the toolbar button, tabs.
const listeners = new Map();
const event = (name) => ({ addListener: (fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]) });
const fire = (name, ...args) => (listeners.get(name) ?? []).map((fn) => fn(...args));
const tabs = [];
Object.assign(messenger.runtime, {
  onConnect: event("runtime.onConnect"),
  onMessage: event("runtime.onMessage"),
  getURL: (path) => `moz-extension://smart-search/${path}`,
});
messenger.browserAction = { onClicked: event("browserAction.onClicked") };
messenger.tabs = { create: async (options) => tabs.push(options) };
function connect(name) {
  const port = {
    name, received: [], onMessage: event(`${name}.onMessage`), onDisconnect: event(`${name}.onDisconnect`),
    postMessage: (message) => port.received.push(message),
    send: (message) => fire(`${name}.onMessage`, message),
    disconnect: () => fire(`${name}.onDisconnect`, port),
  };
  fire("runtime.onConnect", port);
  return port;
}
const request = async (message) => {
  const answers = fire("runtime.onMessage", message).filter((answer) => answer !== undefined);
  assert.ok(answers.length <= 1, "one answer at most");
  return answers.length ? await answers[0] : undefined;
};
const entries = [];
log.subscribe((entry) => entry && entries.push(entry));
async function waitFor(test, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const source = fs.readFileSync(`${REPO_ROOT}/background.js`, "utf8")
  .replaceAll('from "./lib/', `from "${new URL("lib/", `file://${REPO_ROOT}/`).href}`);
assert.ok(!source.includes('from "./'), "every import of background.js is rewritten");
await import(`data:text/javascript,${encodeURIComponent(`${source}\nglobalThis.__smartSearch = { indexer, texts };\n`)}`);
const { indexer, texts } = globalThis.__smartSearch;
after(() => {
  indexer.stop();
  texts.stop();
});
const step = sequence();

suite("background.js", () => {
  let page;
  let options;

  step("the options page and the search page get the index status as soon as they connect", async () => {
    options = connect("smartSearch.options");
    page = connect("smartSearch.page");
    for (const port of [options, page]) {
      assert.equal(port.received[0]?.type, "smartSearch.indexStatus");
      assert.ok(port.received[0].status.text, "with the text index in status.text");
    }
  });

  step("another port gets nothing", () => {
    const other = connect("someone.else");
    assert.deepEqual(other.received, []);
  });

  step("both get the status changes and the index log entries while the first build runs", async () => {
    await waitFor(() => indexer.status().state === "ready" && texts.status().state === "ready" && texts.status().texts === 20, "the first build");
    await texts.settled();
    for (const port of [options, page]) {
      assert.ok(port.received.filter((m) => m.type === "smartSearch.indexStatus").length > 1, `${port.name}: status changes`);
      assert.ok(port.received.some((m) => m.type === "smartSearch.log" && /^Index:/.test(m.text)), `${port.name}: index log entries`);
    }
  });

  step("Verify & repair (options page): answered with its result, then the text index lists again", async () => {
    entries.length = 0;
    const result = await request({ type: "smartSearch.index.verify" });
    assert.equal(result.differences, 0);
    assert.equal(result.reason, "requested");
    await waitFor(() => entries.some((e) => /^Index: text index \(after Verify & repair\)/.test(e.text)), "the new listing");
    const last = options.received.filter((m) => m.type === "smartSearch.indexStatus").at(-1).status;
    assert.equal(last.lastVerify.differences, 0, "the options page sees the last Verify & repair");
  });

  step("Delete index (options page): answered once the list is built again; the texts follow", async () => {
    const answer = await request({ type: "smartSearch.index.delete" });
    assert.equal(answer, true);
    assert.equal(indexer.status().messages, 20);
    await waitFor(() => texts.status().state === "ready" && texts.status().texts === 20, "the texts read again");
  });

  step("a search running on the search page pauses the text index; its end (or a closed page) resumes it", async () => {
    await texts.settled();
    page.send({ type: "smartSearch.searching", active: true });
    const fresh = addMail(100);
    tb.fire("messages.onNewMailReceived", inbox, { messages: [tb.header(fresh)] });
    await sleep(100);
    await indexer.settled();
    await sleep(50);
    assert.equal(tb.readLog.filter(([id]) => id === fresh.id).length, 0, "not read while the search runs");
    page.disconnect(); // the page is closed during its search
    await waitFor(() => tb.readLog.some(([id]) => id === fresh.id), "the read once the page is gone");
    await texts.settled();
  });

  step("the options page closing does not touch the text index", async () => {
    options.disconnect();
    assert.notEqual(texts.status().state, "paused");
  });

  step("texts read live by a search are stored", async () => {
    const m = addMail(200);
    tb.fire("messages.onNewMailReceived", inbox, { messages: [tb.header(m)] });
    await indexer.settled();
    const record = { key: keyOf(tb.header(m)), v: EXTRACTOR_VERSION, subject: "Subject 200", body: "live", encrypted: false, decrypted: false, attachments: 0 };
    assert.equal(await request({ type: "smartSearch.texts.store", records: [record, { key: 1 }] }), 1, "only the valid record");
  });

  step("index prepare answers whether the index can give the candidates", async () => {
    const answer = await request({ type: "smartSearch.index.prepare", folders: [{ accountId: "a1", path: "/Inbox" }], budgetMs: 1000 });
    assert.equal(typeof answer.usable, "boolean");
  });

  step("other messages are not answered (they may be for someone else)", async () => {
    assert.equal(await request({ type: "smartSearch.unknown" }), undefined);
    assert.equal(await request(null), undefined);
  });

  step("the toolbar button opens the search page", async () => {
    fire("browserAction.onClicked");
    assert.deepEqual(tabs, [{ url: "moz-extension://smart-search/search/search.html" }]);
  });
});

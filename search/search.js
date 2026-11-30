// Search page UI. Owner: Person B.
import { inspectMessage, search } from "../lib/search.js";
import { errorText, log } from "../lib/log.js";
import { initLogPanel, openLog } from "./log-panel.js";

const $ = (id) => document.getElementById(id);
const MAX_INSPECTED = 20;
let controller = null;

$("mode").addEventListener("change", syncCombine);
syncCombine();
initLogPanel({ onInspect: inspectSelected });
$("showEncrypted").addEventListener("click", () => openLog("encrypted"));
$("showProblems").addEventListener("click", () => openLog("warn"));

// Anything unexpected in this page also goes to the log panel.
window.addEventListener("error", (event) => log.error(`Unexpected error: ${event.message}`, {
  source: `${event.filename}:${event.lineno}`,
}));
window.addEventListener("unhandledrejection", (event) => log.error(`Unexpected error: ${errorText(event.reason)}`));

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  controller?.abort(); // a new search replaces the running one
  const own = (controller = new AbortController());
  log.clear(); // the log panel shows the current search

  $("results").replaceChildren();
  $("undecrypted").hidden = true;
  $("undecryptedList").replaceChildren();
  $("statusActions").hidden = true;
  $("status").textContent = "Searching…";
  $("cancel").disabled = false;
  $("progress").removeAttribute("value"); // indeterminate until the first count
  $("progress").hidden = false;

  let found = 0;
  let last = null;
  try {
    const stream = search({
      query: $("query").value,
      mode: $("mode").value,
      caseSensitive: $("caseSensitive").checked,
      combine: $("combine").value,
      filters: readFilters(),
      signal: own.signal,
      onProgress: (progress) => {
        if (own !== controller) return;
        last = progress;
        showProgress(progress, found);
      },
    });

    for await (const result of stream) {
      if (own !== controller) return;
      found++;
      $("results").append(renderResult(result));
      showProgress(result.progress, found);
    }
    if (own !== controller) return;
    $("status").textContent = summary(last, found, own.signal.aborted);
    showUndecrypted(last?.notDecrypted ?? []);
  } catch (error) {
    if (own !== controller) return;
    // Invalid regex and "no words" errors come with a readable message.
    const hint = /permission/i.test(error.message) ? " (check the extension's permissions)" : "";
    $("status").textContent = `Error: ${error.message}${hint}`;
    log.error(`Search failed: ${errorText(error)}${hint}`);
  } finally {
    if (own === controller) {
      $("cancel").disabled = true;
      $("progress").hidden = true;
    }
  }
});

$("cancel").addEventListener("click", () => controller?.abort());

/**
 * Runs the search pipeline on the messages selected in Thunderbird's message
 * list, with the words currently typed, and shows the details in the log.
 */
async function inspectSelected() {
  const options = {
    query: $("query").value,
    mode: $("mode").value,
    caseSensitive: $("caseSensitive").checked,
    combine: $("combine").value,
  };
  try {
    // This page is a tab of its own, so look at the mail tabs (active ones first).
    const mailTabs = (await messenger.mailTabs.query({})).sort((a, b) => Number(b.active) - Number(a.active));
    if (mailTabs.length === 0) {
      log.warn("Inspect: no mail tab is open in Thunderbird.");
      return;
    }
    let messages = [];
    for (const mailTab of mailTabs) {
      const list = await messenger.mailTabs.getSelectedMessages(mailTab.tabId ?? mailTab.id);
      if (list.messages.length) {
        messages = list.messages;
        break;
      }
    }
    if (messages.length === 0) {
      log.warn("Inspect: first select one or more messages in Thunderbird's message list, then click Inspect again.");
      return;
    }
    if (messages.length > MAX_INSPECTED) {
      log.info(`Inspect: ${messages.length} messages selected, inspecting the first ${MAX_INSPECTED}.`);
      messages = messages.slice(0, MAX_INSPECTED);
    }
    for (const message of messages) await inspectMessage(message, options);
  } catch (error) {
    log.error(`Inspect failed: ${errorText(error)}`);
  }
}

function syncCombine() {
  // A regex is a single pattern: there are no separate words to combine.
  $("combine").disabled = $("mode").value === "regex";
}

function readFilters() {
  const filters = {};
  const from = $("from").value.trim();
  const subject = $("subject").value.trim();
  if (from) filters.from = from;
  if (subject) filters.subject = subject;
  // <input type="date"> gives "YYYY-MM-DD"; read it as local time, whole day included.
  if ($("fromDate").value) filters.fromDate = new Date(`${$("fromDate").value}T00:00:00`);
  if ($("toDate").value) filters.toDate = new Date(`${$("toDate").value}T23:59:59.999`);
  if ($("hasAttachment").checked) filters.hasAttachment = true;
  // TODO: folderIds from a folder/account picker (messenger.accounts.list())
  return filters;
}

function showProgress(progress, found) {
  if (!progress) return;
  $("statusActions").hidden = false;
  $("showEncrypted").hidden = progress.decrypted + progress.undecryptable === 0;
  const bar = $("progress");
  if (progress.total > 0) {
    bar.max = progress.total;
    bar.value = progress.done;
  }
  const total = `${progress.total}${progress.listing ? "+" : ""}`;
  $("status").textContent = `Searching… ${progress.done} of ${total} messages checked, ${found} found.${cryptoCounts(progress)}`;
}

function cryptoCounts(progress) {
  let text = "";
  if (progress.decrypted) text += ` ${progress.decrypted} encrypted messages decrypted and searched.`;
  if (progress.undecryptable) text += ` ${progress.undecryptable} encrypted messages could not be decrypted.`;
  return text;
}

function summary(progress, found, cancelled) {
  let text = `${cancelled ? "Cancelled" : "Done"}: ${found} messages found`;
  if (!progress) return `${text}.`;
  text += ` in ${progress.done} checked.${cryptoCounts(progress)}`;
  if (progress.errors) text += ` ${progress.errors} could not be read (see the activity log, top right).`;
  return text;
}

function showUndecrypted(items) {
  if (items.length === 0) return;
  $("undecrypted").querySelector("summary").textContent =
    `${items.length} encrypted messages could not be decrypted, so their body was not searched`;
  for (const { message, reason } of items) {
    const li = document.createElement("li");
    li.tabIndex = 0;
    const meta = [message.author, formatDate(message.date), message.folder?.name].filter(Boolean).join(" · ");
    li.textContent = `${message.subject || "(no subject)"} — ${meta} — ${reason}`;
    addOpenHandlers(li, message);
    $("undecryptedList").append(li);
  }
  $("undecrypted").hidden = false;
}

function renderResult({ message, subject, snippets, encrypted, decrypted }) {
  // Always use textContent / DOM nodes, NEVER innerHTML with email text.
  const li = document.createElement("li");
  li.tabIndex = 0;

  const title = document.createElement("div");
  title.className = "subject";
  if (encrypted) {
    const lock = document.createElement("span");
    lock.className = "lock";
    lock.textContent = decrypted ? "🔒" : "⚠️";
    lock.title = decrypted ? "Encrypted message" : "Encrypted message that could not be decrypted: matched on the subject only";
    title.append(lock);
  }
  appendSegments(title, subject.length ? subject : [{ text: "(no subject)", hit: false }]);

  const meta = document.createElement("div");
  meta.className = "meta";
  meta.textContent = [message.author, formatDate(message.date), message.folder?.name].filter(Boolean).join(" · ");

  li.append(title, meta);
  for (const snippet of snippets) {
    const p = document.createElement("div");
    p.className = "snippet";
    appendSegments(p, snippet);
    li.append(p);
  }
  addOpenHandlers(li, message);
  return li;
}

function addOpenHandlers(element, message) {
  const open = () => messenger.messageDisplay.open({ messageId: message.id });
  element.addEventListener("click", open);
  element.addEventListener("keydown", (event) => {
    if (event.key === "Enter") open();
  });
}

function appendSegments(parent, segments) {
  for (const { text, hit } of segments) {
    if (hit) {
      const mark = document.createElement("mark");
      mark.textContent = text;
      parent.append(mark);
    } else {
      parent.append(text);
    }
  }
}

function formatDate(date) {
  if (!date) return "";
  return new Date(date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

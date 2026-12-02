// Search page UI. Owner: Person B.
import { inspectMessage, resolveMessage, search } from "../lib/search.js";
import { addDateRange, describeDateRange, parseQuery } from "../lib/query.js";
import { errorText, log } from "../lib/log.js";
import { initLogPanel } from "./log-panel.js";

const $ = (id) => document.getElementById(id);
const MAX_INSPECTED = 20;
const MAX_FOLDER_NAMES = 3; // in the meta line of a result; the tooltip has all of them
// localStorage: accounts excluded, Junk and Trash. The key keeps the add-on's
// old name ("Exact Search") so that saved choices survive the rename.
const SCOPE_KEY = "exactSearch.scope";
// Before each search, the background page checks the folders changed since
// the last check (TODO.md step 3) and the folders searched, to know whether
// the saved index can give the candidates. The search waits for it at most this long.
const INDEX_CATCH_UP_BUDGET_MS = 1500;
const SIZE_REFRESH_MS = 10 * 1000; // the index size shown is read at most this often
const DATE_UNITS = ["day", "month", "year"]; // the page's date fields
const SVG = "http://www.w3.org/2000/svg";
// 16 px line icons, drawn like Thunderbird's (search.css: svg.icon).
const ICONS = {
  lock: [["rect", { x: 3, y: 7, width: 10, height: 7, rx: 1.5 }], ["path", { d: "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" }]],
  warning: [["path", { d: "M8 2.5 14.5 13.5h-13z" }], ["path", { d: "M8 6.5v3M8 11.5v.01" }]],
};
let controller = null;
let indexPort = null; // to the background page (initIndex)

initLogPanel({ onInspect: inspectSelected });
initScope();
initFolders();
initDates();
initIndex();
initChips();

// Anything unexpected in this page also goes to the log panel.
window.addEventListener("error", (event) => log.error(`Unexpected error: ${event.message}`, {
  source: `${event.filename}:${event.lineno}`,
}));
window.addEventListener("unhandledrejection", (event) => log.error(`Unexpected error: ${errorText(event.reason)}`));

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const options = readOptions();
  if (options.problems.length) {
    // A filter that can't be used is not dropped silently: nothing is searched.
    showDateHint(true);
    setStatus(`Not searched: ${options.problems.join("; ")}.`);
    return;
  }
  controller?.abort(); // a new search replaces the running one
  const own = (controller = new AbortController());
  log.clear(); // the log panel shows the current search

  $("results").replaceChildren();
  $("undecrypted").hidden = true;
  $("undecryptedList").replaceChildren();
  setStatus("Searching…");
  $("cancel").disabled = false;
  $("cancel").hidden = false;
  $("progress").removeAttribute("value"); // indeterminate until the first count
  $("progress").hidden = false;

  let found = 0;
  let last = null;
  // The text index starts no new read while this runs: the search reads too.
  indexPort?.postMessage({ type: "smartSearch.searching", active: true });
  try {
    const { query, mode, combine, caseSensitive, filters } = options;
    const stream = search({
      query, mode, combine, caseSensitive,
      filters: { ...filters, encryptedOnly: filters.encryptedOnly || $("encryptedOnly").checked, ...readScope() },
      prepareIndex,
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
      insertResult(renderResult(result), result.rank);
      showProgress(result.progress, found);
    }
    if (own !== controller) return;
    setStatus(summary(last, found, own.signal.aborted));
    showUndecrypted(last?.notDecrypted ?? []);
  } catch (error) {
    if (own !== controller) return;
    // Invalid regex and "no words" errors come with a readable message.
    const hint = /permission/i.test(error.message) ? " (check the extension's permissions)" : "";
    setStatus(`Error: ${error.message}${hint}`);
    log.error(`Search failed: ${errorText(error)}${hint}`);
  } finally {
    if (own === controller) {
      $("cancel").disabled = true;
      $("cancel").hidden = true;
      $("progress").hidden = true;
      indexPort?.postMessage({ type: "smartSearch.searching", active: false });
    }
  }
});

$("cancel").addEventListener("click", () => controller?.abort());

/**
 * Runs the search pipeline on the messages selected in Thunderbird's message
 * list, with the words currently typed, and shows the details in the log.
 */
async function inspectSelected() {
  const options = readOptions();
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

/**
 * The saved index is kept by the background page (lib/indexer.js). This page
 * shows its status, offers Verify & repair, and shows the background page's
 * index log entries in the activity log.
 */
function initIndex() {
  // The background page sends the status right away, then every change.
  const port = (indexPort = messenger.runtime.connect({ name: "smartSearch.page" }));
  port.onMessage.addListener((message) => {
    if (message?.type === "smartSearch.indexStatus") showIndexStatus(message.status);
    else if (message?.type === "smartSearch.log" && ["info", "warn", "error"].includes(message.level)) {
      log[message.level](message.text, message.details);
    }
  });
  $("indexVerify").addEventListener("click", async () => {
    $("indexVerify").disabled = true;
    try {
      // The result is logged by the background page and shown in the status line.
      await messenger.runtime.sendMessage({ type: "smartSearch.index.verify" });
    } catch (error) {
      log.error(`Verify & repair failed: ${errorText(error)}`);
    } finally {
      $("indexVerify").disabled = false;
    }
  });
  $("indexDelete").addEventListener("click", async () => {
    if (!confirm("Delete the saved index (the list of messages and their text) and build it again from scratch?\n\n"
      + "Until the text is indexed again, searches read the messages live, as without an index.")) return;
    $("indexDelete").disabled = true;
    try {
      // Resolves once the list of messages is built again; the text follows in the background.
      await messenger.runtime.sendMessage({ type: "smartSearch.index.delete" });
    } catch (error) {
      log.error(`Delete index failed: ${errorText(error)}`);
    } finally {
      $("indexDelete").disabled = false;
      showIndexSize(true);
    }
  });
}

/**
 * Asks the background page whether the saved index can give the candidates
 * of these folders (lib/indexer.js, prepareSearch()): it first checks the
 * folders changed since its last check, for a moment at most. search()
 * uses Thunderbird's listing when the answer is no, or when there is none.
 * @param {object[]} folders MailFolders searched
 */
function prepareIndex(folders) {
  return messenger.runtime.sendMessage({
    type: "smartSearch.index.prepare",
    folders: folders.map(({ accountId, path }) => ({ accountId, path })),
    budgetMs: INDEX_CATCH_UP_BUDGET_MS,
  });
}

/**
 * @param {import("../lib/indexer.js").IndexStatus & {text?: import("../lib/text-indexer.js").TextStatus}} status
 *   the list of messages, with the status of the text index in `text`
 */
function showIndexStatus(status) {
  if (!status) return;
  const progress = status.foldersTotal ? ` ${count(status.foldersDone)} of ${count(status.foldersTotal)} folders` : "";
  let text;
  switch (status.state) {
    case "starting":
      text = "Index: starting…";
      break;
    case "building":
      text = `Index: first build…${progress}, ${count(status.copies)} messages listed so far.`;
      break;
    case "updating":
      text = `Index: checking for changes…${progress}.`;
      break;
    case "verifying":
      text = `Index: Verify & repair running…${progress}.`;
      break;
    default: {
      text = `Index: ${count(status.messages)} messages (${count(status.copies)} copies in ${count(status.folders)} folders).`;
      const verified = status.lastVerify;
      if (verified) {
        text += ` Last Verify & repair ${formatDate(verified.time)}: `
          + (verified.differences ? `${count(verified.differences)} differences fixed.` : "no differences.");
        if (verified.errors) text += ` ${count(verified.errors)} folders could not be read (see the activity log).`;
      }
    }
  }
  if (status.error) text += ` Error: ${status.error}.`;
  if (status.text && status.state !== "starting" && status.state !== "building") text += describeTextIndex(status.text, status.messages);
  $("indexStatus").textContent = text;
  $("indexStatus").title = text; // the status bar may cut it
  $("indexVerify").disabled = ["starting", "building", "verifying"].includes(status.state);
  $("indexDelete").disabled = status.state === "starting";
  showIndexSize();
}

/**
 * The text index part of the status line: how many messages have their text
 * saved, and how many are not indexed yet (those are read live by a search).
 * @param {import("../lib/text-indexer.js").TextStatus} text
 * @param {number} messages messages in the index
 */
function describeTextIndex(text, messages) {
  const missing = Math.max(0, messages - text.texts);
  const counts = `${count(text.texts)} indexed, ${count(missing)} not yet indexed`;
  let line;
  switch (text.state) {
    case "waiting":
      line = ` Text: ${counts} (indexing starts 30 s after Thunderbird starts).`;
      break;
    case "listing":
      line = ` Text: ${counts}, listing the messages to index…`;
      break;
    case "indexing":
      line = ` Text: ${counts} (indexing${text.rate ? `, ${text.rate} messages/s` : ""}…).`;
      break;
    case "paused":
      line = ` Text: ${counts} (paused while searching).`;
      break;
    case "error":
      line = ` Text: ${counts}. Error: ${text.error}.`;
      break;
    default:
      line = missing ? ` Text: ${counts} (searched live).` : ` Text: all ${count(text.texts)} messages indexed.`;
  }
  if (text.skipped) line += ` ${count(text.skipped)} skipped this session (unreadable, not decrypted or not downloaded: see the activity log).`;
  return line;
}

let sizeReadAt = 0;
/** Shows how much disk space the add-on's data takes (almost all of it is the index). */
async function showIndexSize(now = false) {
  if (!now && Date.now() - sizeReadAt < SIZE_REFRESH_MS) return;
  sizeReadAt = Date.now();
  try {
    const { usage } = await navigator.storage.estimate();
    $("indexSize").textContent = Number.isFinite(usage) ? `Size on disk: ${formatBytes(usage)}.` : "";
  } catch {
    $("indexSize").textContent = "";
  }
}

function formatBytes(bytes) {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString(undefined, { maximumFractionDigits: unit < 2 ? 0 : 1 })} ${units[unit]}`;
}

/** Shows, while typing, the filters understood in the search box (lib/query.js). */
function initChips() {
  const render = () => {
    const chips = parseQuery($("query").value).chips.map(({ kind, label }) => {
      const chip = document.createElement("span");
      chip.className = `chip ${kind}`;
      chip.textContent = label;
      return chip;
    });
    $("chips").replaceChildren(...chips);
  };
  $("query").addEventListener("input", render);
  render();
}

/**
 * The search box parsed (lib/query.js), with the filters chosen in the page:
 * the date range (added to after: / before:) and the folder. The page offers
 * the "word" (the default) and "substring" modes, with all words required:
 * the engine also has "regex" and combine: "any".
 */
function readOptions() {
  const { query, filters, problems } = parseQuery($("query").value);
  problems.push(...addDateRange(filters, readDateFields()));
  if ($("folder").value) {
    if (filters.inFolder) problems.push(`in:${filters.inFolder} and the Folder menu can't be used together: choose one`);
    filters.folderIds = [$("folder").value];
  }
  const mode = document.querySelector('input[name="mode"]:checked')?.value ?? "word";
  return { query, filters, problems, mode, combine: "all", caseSensitive: $("caseSensitive").checked };
}

/**
 * The From / To date fields: day, month and year, each optional and filtering
 * on its own (lib/query.js, addDateRange()). They follow the order of the
 * system's date format (15/03/2024, 03/15/2024, 2024-03-15). Focus moves on
 * once a field is full or a separator is typed, and back with Backspace in an
 * empty field. The line next to them says what will be searched.
 */
function initDates() {
  const parts = new Intl.DateTimeFormat(undefined, { day: "2-digit", month: "2-digit", year: "numeric" })
    .formatToParts(new Date(2024, 2, 15));
  const order = parts.map((part) => part.type).filter((type) => DATE_UNITS.includes(type));
  const separator = parts.find((part) => part.type === "literal")?.value.trim() || "/";
  for (const box of document.querySelectorAll(".date-fields")) {
    const inputs = Object.fromEntries([...box.querySelectorAll("input")].map((input) => [input.className, input]));
    const children = [];
    for (const unit of order.length === 3 ? order : DATE_UNITS) {
      if (children.length) {
        const sep = document.createElement("span");
        sep.className = "sep";
        sep.textContent = separator;
        sep.setAttribute("aria-hidden", "true");
        children.push(sep);
      }
      children.push(inputs[unit]);
    }
    box.replaceChildren(...children);
    const fields = [...box.querySelectorAll("input")];
    fields.forEach((input, i) => {
      input.addEventListener("input", () => {
        input.value = input.value.replace(/\D/g, "");
        if (input.value.length >= input.maxLength && input.selectionEnd === input.value.length) fields[i + 1]?.focus();
        showDateHint(false);
      });
      input.addEventListener("change", () => showDateHint(true));
      input.addEventListener("keydown", (event) => {
        if (event.key === "Backspace" && !input.value && i > 0) {
          event.preventDefault();
          fields[i - 1].focus();
        } else if (["/", ".", "-", separator].includes(event.key)) {
          event.preventDefault();
          if (input.value) fields[i + 1]?.focus();
        }
      });
    });
  }
  showDateHint(true);
}

/** What is typed in the six date fields ("" when empty). */
function readDateFields() {
  const side = (prefix) => Object.fromEntries(DATE_UNITS.map((unit) => [unit, $(`${prefix}${unit[0].toUpperCase()}${unit.slice(1)}`).value]));
  return { from: side("from"), to: side("to") };
}

/**
 * Says next to the date fields what will be searched ("1 Jan 2024 – 31 Jul
 * 2024", "every year, March – June"). Wrong values are shown in red once a
 * field is left (`problems`), not while it is being typed: "202" is on its way
 * to "2024".
 */
function showDateHint(problems) {
  const result = describeDateRange(readDateFields());
  const shown = problems && result.problems.length > 0;
  for (const input of document.querySelectorAll(".date-fields input")) {
    if (shown && result.invalid.includes(input.id)) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }
  $("dateHint").textContent = shown ? result.problems.join("; ") : result.text;
  $("dateHint").classList.toggle("problem", shown);
}

/**
 * Fills the Folder menu: every folder of every account, in folder-pane
 * order (saved searches, tags and unified folders left out, as in the
 * search). Not remembered between pages: folder ids change when a folder is
 * renamed or moved.
 */
async function initFolders() {
  const menu = $("folder");
  try {
    for (const account of await messenger.accounts.list(true)) {
      const group = document.createElement("optgroup");
      group.label = account.name;
      const walk = (list, depth) => {
        for (const folder of list ?? []) {
          if (folder.isVirtual || folder.isTag || folder.isUnified) continue;
          const option = new Option(`${"\u00a0\u00a0".repeat(depth)}${folder.name}`, folder.id);
          option.title = folder.path;
          group.append(option);
          walk(folder.subFolders, depth + 1);
        }
      };
      walk(account.rootFolder?.subFolders ?? account.folders, 0);
      if (group.children.length) menu.append(group);
    }
  } catch (error) {
    log.error(`Could not list the folders: ${errorText(error)}`);
  }
  $("clearFilters").addEventListener("click", () => {
    menu.value = "";
    for (const input of document.querySelectorAll(".date-fields input")) input.value = "";
    showDateHint();
  });
}

/**
 * Fills the Accounts dropdown (one checkbox per account) and restores the
 * choices saved by the last search page.
 */
async function initScope() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(SCOPE_KEY)) ?? {};
  } catch {
    // Unreadable: start from the defaults.
  }
  const excluded = new Set(saved.excludeAccountIds ?? []);
  $("includeJunkTrash").checked = Boolean(saved.includeJunkTrash);
  try {
    for (const account of await messenger.accounts.list(false)) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = account.id;
      box.checked = !excluded.has(account.id);
      const label = document.createElement("label");
      label.append(box, ` ${account.name}`);
      $("accountList").append(label);
    }
  } catch (error) {
    log.error(`Could not list the accounts: ${errorText(error)}`);
  }
  syncScopeSummary();
  $("scope").addEventListener("change", () => {
    localStorage.setItem(SCOPE_KEY, JSON.stringify(readScope()));
    syncScopeSummary();
  });
  // Close the dropdown on a click anywhere else.
  document.addEventListener("click", (event) => {
    if (!$("scope").contains(event.target)) $("scope").open = false;
  });
}

/** The accounts left unchecked, and whether Junk and Trash are searched. */
function readScope() {
  const boxes = [...$("accountList").querySelectorAll("input")];
  return {
    excludeAccountIds: boxes.filter((box) => !box.checked).map((box) => box.value),
    includeJunkTrash: $("includeJunkTrash").checked,
  };
}

function syncScopeSummary() {
  const boxes = [...$("accountList").querySelectorAll("input")];
  const checked = boxes.filter((box) => box.checked).length;
  const accounts = checked === boxes.length ? "All accounts" : `${checked} of ${boxes.length} accounts`;
  $("scopeSummary").textContent = `${accounts}${$("includeJunkTrash").checked ? " + Junk/Trash" : ""}`;
}

/**
 * Results arrive in the order their reads finish, not quite newest first:
 * each one goes before the results ranked after it. Usually that is the end
 * of the list, so the search starts from there.
 */
function insertResult(li, rank) {
  li.dataset.rank = rank;
  let before = $("results").lastElementChild;
  while (before && Number(before.dataset.rank) > rank) before = before.previousElementSibling;
  if (before) before.after(li);
  else $("results").prepend(li);
}

function showProgress(progress, found) {
  if (!progress) return;
  const bar = $("progress");
  if (progress.listing) {
    // Messages are read newest first, so the whole list comes first.
    if (progress.listTotal > 0) {
      bar.max = Math.max(progress.listTotal, progress.listed);
      bar.value = progress.listed;
      setStatus(`Listing messages… ${count(progress.listed)} of ${count(progress.listTotal)}.`);
    } else {
      setStatus(`Listing messages… ${count(progress.listed)} so far.`);
    }
    return;
  }
  if (progress.total > 0) {
    bar.max = progress.total;
    bar.value = progress.done;
  }
  setStatus(`Searching… ${count(progress.done)} of ${count(progress.total)} messages checked${fromIndex(progress)}, `
    + `${count(found)} found.${duplicateCount(progress)}${cryptoCounts(progress)}`);
}

function fromIndex(progress) {
  return progress.cached ? ` (${count(progress.cached)} from the text index)` : "";
}

function duplicateCount(progress) {
  return progress.duplicates ? ` ${count(progress.duplicates)} duplicate copies (same message in several folders) skipped.` : "";
}

function count(number) {
  return number.toLocaleString();
}

/** The search part of the status bar. The bar may cut a long text: the tooltip has all of it. */
function setStatus(text) {
  $("status").textContent = text;
  $("status").title = text;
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
  text += ` in ${count(progress.done)} checked${fromIndex(progress)}.${duplicateCount(progress)}${cryptoCounts(progress)}`;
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
    addOpenHandlers(li, message, [message.folder]);
    $("undecryptedList").append(li);
  }
  $("undecrypted").hidden = false;
}

/**
 * One result, as a card of Thunderbird's message list: sender and date, then
 * subject and folders, then the snippets with the words found highlighted.
 */
function renderResult({ message, folders, subject, snippets, encrypted, decrypted }) {
  // Always use textContent / DOM nodes, NEVER innerHTML with email text.
  const li = document.createElement("li");
  li.tabIndex = 0;

  const sender = element("span", "sender", displayName(message.author));
  sender.title = message.author ?? "";
  const top = element("div", "card-row");
  top.append(sender, element("span", "date", formatDate(message.date)));

  const title = element("span", "subject");
  if (encrypted) {
    const lock = element("span", decrypted ? "lock" : "lock failed");
    lock.append(icon(decrypted ? "lock" : "warning"));
    lock.title = decrypted ? "Encrypted message" : "Encrypted message that could not be decrypted: matched on the subject only";
    title.append(lock);
  }
  const segments = subject.length ? subject : [{ text: "(no subject)", hit: false }];
  appendSegments(title, segments);
  title.title = segments.map((segment) => segment.text).join("");
  const names = [...new Set((folders ?? [message.folder]).map((folder) => folder?.name).filter(Boolean))];
  const where = element("span", "folders", names.length > MAX_FOLDER_NAMES
    ? `${names.slice(0, MAX_FOLDER_NAMES).join(", ")} +${names.length - MAX_FOLDER_NAMES}`
    : names.join(", "));
  where.title = names.length > 1 ? `In ${names.length} folders: ${names.join(", ")}` : names.join(", ");
  const second = element("div", "card-row");
  second.append(title, where);

  li.append(top, second);
  for (const snippet of snippets) {
    const p = element("div", "snippet");
    appendSegments(p, snippet);
    li.append(p);
  }
  addOpenHandlers(li, message, folders);
  return li;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The name in "Mario Rossi <mario@example.com>", or the address when there is no name. */
function displayName(author) {
  if (!author) return "(no sender)";
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]*)>\s*$/.exec(author);
  return m ? m[1].trim() || m[2] : author;
}

function icon(name) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attributes] of ICONS[name]) {
    const shape = document.createElementNS(SVG, tag);
    for (const [attribute, value] of Object.entries(attributes)) shape.setAttribute(attribute, value);
    svg.append(shape);
  }
  return svg;
}

/**
 * Opens the message on click or Enter. A message found through the index has
 * no MessageHeader yet: it is looked up in Thunderbird first, in each folder
 * holding a copy. If it is gone, the result says so.
 * @param {HTMLElement} element
 * @param {object} message MessageHeader, or a light message without `id` (lib/search.js)
 * @param {object[]} folders MailFolders holding a copy
 */
function addOpenHandlers(element, message, folders) {
  let header = message.id === undefined ? null : message;
  const open = async () => {
    try {
      header ??= await resolveMessage(message, folders);
      if (header) await messenger.messageDisplay.open({ messageId: header.id });
    } catch (error) {
      log.error(`Could not open "${message.subject}": ${errorText(error)}`);
    }
    if (!header) showGone(element);
  };
  element.addEventListener("click", open);
  element.addEventListener("keydown", (event) => {
    if (event.key === "Enter") open();
  });
}

/** Marks a result whose message Thunderbird no longer has. */
function showGone(element) {
  let note = element.querySelector(".gone");
  if (!note) {
    note = document.createElement("div");
    note.className = "gone";
    element.append(note);
  }
  note.textContent = "Thunderbird no longer has this message here: it was deleted or moved since the search, or its folder"
    + " must be rebuilt (open the folder in Thunderbird). Search again to find it where it is now.";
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

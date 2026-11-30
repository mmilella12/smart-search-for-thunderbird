// Log panel of the search page (button in the top right corner). Owner: Person B.
// Shows the entries of lib/log.js: errors, warnings, and every encrypted
// message checked by the search, with what was read from it. It is the place
// to check whether encrypted messages are really decrypted and searched.
//
// Security rule as in search.js: email text only through textContent, never innerHTML.
import { log } from "../lib/log.js";

const $ = (id) => document.getElementById(id);
const MAX_RENDERED = 1500; // newest entries kept in the DOM; the filter reaches older ones

let isOpen = false;
let tab = "all"; // all | error | warn | encrypted
let encryptedFilter = "all"; // all | decrypted | notext | failed | nomatch
let textFilter = "";
let countersQueued = false;

/**
 * @param {{onInspect: () => Promise<void>}} handlers
 *   onInspect: inspects the messages selected in Thunderbird's message list.
 */
export function initLogPanel({ onInspect }) {
  $("logButton").addEventListener("click", () => setOpen(!isOpen));
  $("logClose").addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isOpen) setOpen(false);
  });

  for (const button of $("logTabs").querySelectorAll("button")) {
    button.addEventListener("click", () => setTab(button.dataset.filter));
  }
  for (const radio of document.querySelectorAll('input[name="encFilter"]')) {
    radio.addEventListener("change", () => {
      encryptedFilter = radio.value;
      render();
    });
  }
  let timer;
  $("logFilter").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      textFilter = $("logFilter").value.trim().toLocaleLowerCase();
      render();
    }, 150);
  });

  $("logInspect").addEventListener("click", async () => {
    setTab("all"); // inspected messages are shown on top of "All"
    $("logInspect").disabled = true;
    try {
      await onInspect();
    } finally {
      $("logInspect").disabled = false;
    }
  });
  $("logCopy").addEventListener("click", copyShown);
  $("logClear").addEventListener("click", () => log.clear());

  log.subscribe((entry) => {
    queueCounters();
    if (!isOpen) return;
    if (entry === null) render();
    else if (matches(entry)) prepend(entry);
  });
  updateCounters();
}

/**
 * Opens the panel on a tab, e.g. openLog("encrypted", "decrypted").
 * @param {"all"|"error"|"warn"|"encrypted"} name
 * @param {"all"|"decrypted"|"notext"|"failed"|"nomatch"} [encrypted] sub-filter of the Encrypted tab
 */
export function openLog(name, encrypted = "all") {
  encryptedFilter = encrypted;
  for (const radio of document.querySelectorAll('input[name="encFilter"]')) radio.checked = radio.value === encrypted;
  setTab(name);
  if (!isOpen) setOpen(true);
}

function setOpen(open) {
  isOpen = open;
  $("logPanel").hidden = !open;
  $("logButton").setAttribute("aria-expanded", String(open));
  document.body.classList.toggle("log-open", open);
  if (open) render();
}

function setTab(name) {
  tab = name;
  for (const button of $("logTabs").querySelectorAll("button")) {
    button.setAttribute("aria-selected", String(button.dataset.filter === name));
  }
  $("logEncryptedFilter").hidden = name !== "encrypted";
  if (!isOpen) setOpen(true);
  else render();
}

// --- filtering ---------------------------------------------------------------

function matches(entry) {
  if (tab === "error" && entry.level !== "error") return false;
  if (tab === "warn" && entry.level !== "warn") return false;
  if (tab === "encrypted") {
    if (entry.kind !== "encrypted") return false;
    const d = entry.details;
    if (encryptedFilter === "decrypted" && !d.decrypted) return false;
    if (encryptedFilter === "notext" && !(d.decrypted && !d.hasText)) return false;
    if (encryptedFilter === "failed" && d.decrypted) return false;
    if (encryptedFilter === "nomatch" && !String(d.outcome).startsWith("no match")) return false;
  }
  return !textFilter || searchableText(entry).includes(textFilter);
}

function searchableText(entry) {
  entry.searchable ??= `${entry.text} ${entry.details ? JSON.stringify(entry.details) : ""}`.toLocaleLowerCase();
  return entry.searchable;
}

// --- rendering -----------------------------------------------------------------

function render() {
  const list = $("logList");
  list.replaceChildren();
  const all = log.entries();
  let shown = 0;
  let matching = 0;
  // Newest first.
  for (let i = all.length - 1; i >= 0; i--) {
    if (!matches(all[i])) continue;
    matching++;
    if (shown < MAX_RENDERED) {
      list.append(renderEntry(all[i]));
      shown++;
    }
  }
  const notes = [];
  if (matching > shown) notes.push(`Showing the newest ${shown} of ${matching} entries: use the filter to find older ones.`);
  if (log.dropped()) notes.push(`${log.dropped()} oldest entries were removed to save memory.`);
  if (matching === 0) notes.push(all.length ? "No entries match." : "Nothing logged yet: run a search, or inspect a message.");
  $("logNote").textContent = notes.join(" ");
}

function prepend(entry) {
  const list = $("logList");
  list.prepend(renderEntry(entry));
  if (list.children.length > MAX_RENDERED) list.lastElementChild.remove();
  if (/^(Nothing logged|No entries match)/.test($("logNote").textContent)) $("logNote").textContent = "";
}

function renderEntry(entry) {
  const d = entry.details;
  const li = el("li", `entry ${entry.level}${entry.kind ? ` ${entry.kind}` : ""}`);

  const line = el("div", "line");
  line.append(el("span", "icon", icon(entry)), el("time", "", entry.time.toLocaleTimeString()), el("span", "text", entry.text));
  li.append(line);
  if (!d) return li;

  const meta = [d.author, d.date && formatDate(d.date), d.folder].filter(Boolean).join(" · ");
  if (meta) li.append(el("div", "meta", meta));

  if (d.termHits?.length) {
    const hits = el("div", "hits");
    for (const t of d.termHits) {
      const found = t.inSubject + t.inBody > 0;
      const chip = el("span", `chip ${found ? "found" : "missing"}`,
        `${t.term}: ${t.inSubject} in subject, ${t.inBody}${t.inBody >= 50 ? "+" : ""} in body`);
      hits.append(chip);
    }
    li.append(hits);
  }

  if (d.textPreview !== undefined) {
    const preview = el("div", "preview");
    preview.append(el("span", "label", "Text read: "), d.textPreview ? d.textPreview : el("em", "", "(none)"));
    li.append(preview);
  }

  // Everything else, built only when opened.
  const more = el("details");
  more.append(el("summary", "", "Details"));
  more.addEventListener("toggle", () => {
    if (!more.open || more.dataset.filled) return;
    more.dataset.filled = "1";
    const dl = el("dl");
    for (const [key, value] of Object.entries(d)) {
      if (value === undefined || ["textPreview", "mimeStructure", "termHits"].includes(key)) continue;
      dl.append(el("dt", "", key), el("dd", "", formatValue(value)));
    }
    more.append(dl);
    if (d.mimeStructure) more.append(el("div", "label", "MIME structure returned by Thunderbird:"), el("pre", "", d.mimeStructure));
  });
  li.append(more);

  if (d.messageId !== undefined) {
    const open = el("button", "open", "Open message");
    open.type = "button";
    open.addEventListener("click", () => messenger.messageDisplay.open({ messageId: d.messageId }));
    li.append(open);
  }
  return li;
}

function icon(entry) {
  if (entry.level === "error") return "⛔";
  if (entry.kind === "encrypted") {
    if (!entry.details.decrypted) return "🔒"; // still locked
    return entry.details.hasText ? "✅" : "⚠️"; // decrypted and text read / decrypted but empty
  }
  return entry.level === "warn" ? "⚠️" : "ℹ️";
}

// --- counters, badge and summary ------------------------------------------------

function queueCounters() {
  if (countersQueued) return;
  countersQueued = true;
  setTimeout(() => {
    countersQueued = false;
    updateCounters();
  }, 250);
}

function updateCounters() {
  const c = { all: 0, error: 0, warn: 0, encrypted: 0, decrypted: 0, withText: 0, chars: 0, failed: 0, matched: 0 };
  for (const entry of log.entries()) {
    c.all++;
    if (entry.level === "error") c.error++;
    if (entry.level === "warn") c.warn++;
    if (entry.kind !== "encrypted") continue;
    const d = entry.details;
    c.encrypted++;
    if (!d.decrypted) {
      c.failed++;
      continue;
    }
    c.decrypted++;
    if (d.hasText) {
      c.withText++;
      c.chars += d.bodyCharacters;
    }
    if (String(d.outcome).startsWith("MATCH")) c.matched++;
  }

  for (const button of $("logTabs").querySelectorAll("button")) {
    button.querySelector("span").textContent = c[button.dataset.filter] ? `(${c[button.dataset.filter]})` : "";
  }

  const badge = $("logBadge");
  const problems = c.error + c.warn;
  badge.hidden = problems === 0;
  badge.textContent = problems > 99 ? "99+" : String(problems);
  badge.className = c.error ? "error" : "warn";

  let summary;
  if (c.encrypted === 0) {
    summary = c.all ? "No encrypted message has been checked yet." : "";
  } else {
    const noText = c.decrypted - c.withText;
    summary = `Encrypted messages checked: ${c.encrypted}. Decrypted: ${c.decrypted}`
      + (c.decrypted ? ` (${c.withText} with text, average ${Math.round(c.chars / Math.max(c.withText, 1))} characters`
        + `${noText ? `; ${noText} with NO text` : ""}; ${c.matched} matched)` : "")
      + `. Not decrypted: ${c.failed}.`;
  }
  $("logSummary").textContent = summary;
}

// --- copy -----------------------------------------------------------------------

async function copyShown() {
  const lines = [];
  let count = 0;
  for (const entry of log.entries()) {
    if (!matches(entry)) continue;
    count++;
    lines.push(`[${entry.time.toISOString()}] ${entry.level.toUpperCase()} ${entry.text}`);
    if (entry.details) {
      // The text previews contain email content: they stay out of the copy.
      const { textPreview: _omitted, ...details } = entry.details;
      lines.push(JSON.stringify(details, null, 2).replace(/^/gm, "    "));
    }
  }
  const text = lines.join("\n");
  try {
    await navigator.clipboard.writeText(text);
    $("logNote").textContent = `Copied ${count} entries.`;
  } catch {
    // No clipboard access: save as a file instead.
    const a = el("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    a.download = "exact-search-log.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    $("logNote").textContent = "Could not copy: the log was saved as exact-search-log.txt instead.";
  }
}

// --- helpers --------------------------------------------------------------------

function el(tag, className = "", text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDate(date) {
  return new Date(date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function formatValue(value) {
  if (value instanceof Date) return formatDate(value);
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
}

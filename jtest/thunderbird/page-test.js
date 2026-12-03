// Drives the real search page (test copy only, loaded by search.html, see run.sh): chips, a blocked
// query, a search, the status line, the match mode, the folder menu and the date range, and the
// candidates from the index. Runs once the driver has imported the generated mail (phase "generated")
// and reports its counts back to the driver with a "test.pageDone" message.
// Verify & repair and Delete index are on the options page (options-test.js): here only the
// "Index settings…" link to it, clicked last (the driver checks that the options page opened).
import { log } from "../lib/log.js";
const entries = [];
log.subscribe((entry) => entry && entries.push(entry));
const out = (text) => dump(`[TEST] ${text}\n`);
let passed = 0;
let failures = 0;
let skipped = 0;
const check = (ok, text) => {
  if (ok) passed++;
  else failures++;
  out(`${ok ? "ok  " : "FAIL"} page: ${text}`);
  return ok;
};
const skip = (text) => {
  skipped++;
  out(`skip page: ${text}`);
};
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test, what, ms = 60000) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}
function type(text) {
  $("query").value = text;
  $("query").dispatchEvent(new Event("input"));
}
const chips = () => [...$("chips").children].map((c) => `${c.className}: ${c.textContent}`);
async function searchFor(text) {
  entries.length = 0;
  type(text);
  $("form").requestSubmit();
  await sleep(50);
  await until(() => /^(Done|Error|Cancelled|Not searched)/.test($("status").textContent), `the search ${text}`);
  const started = entries.find((e) => e.text === "Search started");
  const candidates = entries.find((e) => e.text.startsWith("Candidates:"));
  return {
    count: $("results").children.length, status: $("status").textContent, mode: started?.details?.mode,
    source: candidates ? (candidates.text.startsWith("Candidates: from the saved index") ? "index" : candidates.text) : "none",
  };
}
function setDates(values) {
  for (const [id, value] of Object.entries(values)) {
    $(id).value = value;
    $(id).dispatchEvent(new Event("input"));
    $(id).dispatchEvent(new Event("change"));
  }
}
const setMode = (mode) => {
  document.querySelector(`input[name="mode"][value="${mode}"]`).checked = true;
};
const brief = (r) => `${r.count} found, candidates ${r.source}, "${r.status}"`;

async function main() {
  // The index status line (it may move off this page too: then only skipped).
  if ($("indexStatus")) {
    await until(() => /Text:/.test($("indexStatus").textContent), "the index status line");
    check(/^Index: \d+ messages/.test($("indexStatus").textContent), `status line: ${$("indexStatus").textContent}`);
  } else skip("no index status line on the search page");

  type('fattura from:"Person 3" after:ieri ticket:12');
  const shown = chips();
  check(shown.length === 3 && shown[0] === "chip filter: From: Person 3" && /^chip problem: after:ieri: not a date/.test(shown[1])
    && /^chip warning: ticket:12: not a filter, searched as text/.test(shown[2]), `chips: ${JSON.stringify(shown)}`);
  $("form").requestSubmit();
  check(/^Not searched: after:ieri: not a date/.test($("status").textContent), `blocked: ${$("status").textContent}`);

  // A message imported just before the page opened: not in the text index, read live.
  const fresh = await searchFor("fattura newunique");
  check(fresh.count === 1 && fresh.source === "index" && fresh.mode === "word" && /^Done: 1 messages found/.test(fresh.status),
    `search "fattura newunique": ${brief(fresh)}, mode ${fresh.mode}`);
  const fattura = await searchFor("fattura");
  const first = $("results").firstElementChild?.querySelector(".subject")?.textContent;
  check(fattura.count === 80 && first === "Brand new", `search "fattura": ${fattura.count} found (80 expected), first ${JSON.stringify(first)}`);
  await sleep(1500);
  if ($("indexSize")) check(/Size on disk: /.test($("indexSize").textContent), `size: ${$("indexSize").textContent}`);
  else skip("no index size on the search page");

  const defaultMode = document.querySelector('input[name="mode"]:checked')?.value;
  check(defaultMode === "word", `default mode: ${defaultMode}`);
  setMode("substring");
  const sub = await searchFor("caff");
  setMode("word");
  const word = await searchFor("caff");
  check(sub.count === 43 && sub.mode === "substring" && word.count === 0 && word.mode === "word",
    `mode: substring caff ${sub.count} (43 expected), whole word caff ${word.count} (0 expected)`);

  // "Has attachment": the same as has:attachment typed; alone, every message with attachments. Each result
  // shows the names of its attachments (generated(): invoice-N.pdf).
  const box = $("hasAttachment");
  const typedFiles = await searchFor("has:attachment lorem");
  const typedOnly = await searchFor("has:attachment");
  box.checked = true;
  const boxed = await searchFor("lorem");
  const lines = [...$("results").children].map((li) => li.querySelector(".attachments")?.textContent.trim() ?? "");
  const boxOnly = await searchFor("");
  box.checked = false;
  const unboxed = await searchFor("lorem");
  const plainLines = [...$("results").children].filter((li) => !li.querySelector(".attachments")).length;
  check(typedFiles.count > 0 && boxed.count === typedFiles.count && boxOnly.count === typedOnly.count && unboxed.count > boxed.count,
    `"Has attachment": lorem ${boxed.count} (has:attachment lorem ${typedFiles.count}), alone ${boxOnly.count} (has:attachment ${typedOnly.count}), `
    + `unchecked ${unboxed.count}`);
  check(lines.length > 0 && lines.every((line) => /^invoice-\d+\.pdf$/.test(line)) && plainLines === unboxed.count - boxed.count,
    `attachment names in the results: "${lines[0]}" (${lines.filter((line) => /^invoice-\d+\.pdf$/.test(line)).length}/${lines.length}); `
    + `${plainLines} results without attachments show no names`);

  const folderOption = [...$("folder").options].find((o) => o.textContent.trim() === "Archive2");
  const typed = await searchFor("in:archive2 lorem");
  $("folder").value = folderOption?.value ?? "";
  const picked = await searchFor("lorem");
  const both = await searchFor("in:archive2 lorem");
  $("folder").value = "";
  check(Boolean(folderOption) && picked.count === 31 && typed.count === 31 && /^Not searched: in:archive2 and the Folder menu/.test(both.status),
    `folder menu: ${brief(picked)}; typed in: ${typed.count}; both: ${both.status}`);

  const range = await searchFor("after:2024-01-05 before:2024-01-08 lorem");
  setDates({ fromDay: "05", fromMonth: "01", fromYear: "2024", toDay: "07", toMonth: "01", toYear: "2024" });
  const fields = await searchFor("lorem");
  const datesOnly = await searchFor("");
  setDates({ toDay: "01" });
  const reversed = await searchFor("lorem");
  $("clearFilters").click();
  check(fields.count === 72 && range.count === 72 && datesOnly.count === 72 && /^Not searched: the From date is not before the To date/.test(reversed.status),
    `dates: fields ${fields.count}, typed ${range.count}, dates only ${datesOnly.count} (72 expected); reversed: ${reversed.status}`);
  // Partial dates: each field filters on its own, like the same range typed in the box.
  const compare = async (what, values, typedRange) => {
    $("clearFilters").click();
    setDates(values);
    const hint = $("dateHint").textContent;
    const got = await searchFor("");
    $("clearFilters").click();
    const want = await searchFor(typedRange);
    check(got.count === want.count && got.count > 0, `partial dates, ${what}: ${got.count} found, ${want.count} with "${typedRange}"; hint "${hint}"`);
  };
  await compare("month and year", { fromMonth: "01", fromYear: "2024", toMonth: "01", toYear: "2024" }, "after:2024-01 before:2024-02");
  await compare("year only", { fromYear: "2024", toYear: "2024" }, "after:2024 before:2025");
  await compare("a month of every year", { fromMonth: "12", toMonth: "12" }, "after:2023-12 before:2024-01");
  await compare("a day of every month", { fromDay: "5", toDay: "5" }, "after:2024-01-05 before:2024-01-06");
  setDates({ fromDay: "32" });
  const wrong = await searchFor("");
  const marked = $("fromDay").getAttribute("aria-invalid") === "true";
  check(/^Not searched: From: "32" is not a day/.test(wrong.status) && marked, `partial dates, wrong value: ${wrong.status} (marked invalid: ${marked})`);
  $("clearFilters").click();

  // Open a result found through the index (no MessageHeader): looked up, no error, no "gone" note.
  const labelled = await searchFor("labelled");
  entries.length = 0;
  $("results").firstElementChild?.click();
  await sleep(1500);
  const openErrors = entries.filter((e) => /Could not open/.test(e.text)).length;
  const gone = Boolean($("results").querySelector(".gone"));
  check(labelled.count === 1 && openErrors === 0 && !gone, `open a result from the index: ${labelled.count} found, ${openErrors} errors, gone note: ${gone}`);

  // The index actions are not on this page any more, only the link to the options page.
  check(Boolean($("indexSettings")) && !$("indexVerify") && !$("indexDelete"),
    `index actions: "Index settings…" ${Boolean($("indexSettings"))}, Verify & repair ${Boolean($("indexVerify"))}, Delete index ${Boolean($("indexDelete"))} (true, false, false expected)`);
  entries.length = 0;
  $("indexSettings")?.click();
  await sleep(1500);
  const settingsErrors = entries.filter((e) => /Could not open the index settings/.test(e.text)).map((e) => e.text);
  check(settingsErrors.length === 0, `"Index settings…" clicked: ${settingsErrors.length ? settingsErrors.join("; ") : "no error"}`);
}
main()
  .catch((e) => check(false, `crashed: ${e} ${e?.message ?? ""} ${e?.stack ?? ""}`))
  .finally(() => messenger.runtime.sendMessage({ type: "test.pageDone", passed, failures, skipped }));

// Drives the real options page (test copy only, loaded by options/options.html, see run.sh).
// - Opened without "#test" (by the search page's "Index settings…", in the Add-ons Manager): only
//   says so to the driver ("test.optionsOpened").
// - Opened by the driver as options.html#test (phase "options"): the status line, Verify & repair,
//   Delete index… with its confirmation (Cancel and Escape delete nothing), then Delete and
//   rebuild. Reports its counts with "test.optionsDone"; the driver checks the rebuilt index.
const out = (text) => dump(`[TEST] ${text}\n`);
let passed = 0;
let failures = 0;
const check = (ok, text) => {
  if (ok) passed++;
  else failures++;
  out(`${ok ? "ok  " : "FAIL"} options: ${text}`);
  return ok;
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
/** The index counts, from the driver (store.counts() in the background page). */
const counts = () => messenger.runtime.sendMessage({ type: "test.counts" });
const text = (id) => $(id).textContent;
const STATUS = /^Index: [\d,.\s]+ messages/;
const confirmShown = () => !$("deleteConfirm").hidden && $("indexDelete").hidden;
const confirmHidden = () => $("deleteConfirm").hidden && !$("indexDelete").hidden;
let deleted = false;

async function main() {
  await until(() => STATUS.test(text("indexStatus")) && !$("indexVerify").disabled && !$("indexDelete").disabled,
    "the status line and the buttons");
  check(true, `status line "${text("indexStatus")}", Verify & repair and Delete index… enabled`);
  check(confirmHidden(), "the confirmation of Delete index is hidden at first");
  await until(() => /^Size on disk: /.test(text("indexSize")), "the size", 15000).catch(() => {});
  check(/^Size on disk: /.test(text("indexSize")), `size: "${text("indexSize")}"`);

  // Verify & repair: both buttons wait for it.
  $("indexVerify").click();
  const disabled = $("indexVerify").disabled && $("indexDelete").disabled;
  await until(() => /^Verify & repair(:| failed)/.test(text("verifyResult")), "Verify & repair", 180000);
  check(disabled && /^Verify & repair: no differences \(/.test(text("verifyResult")),
    `Verify & repair: "${text("verifyResult")}" (buttons disabled while it ran: ${disabled})`);
  await until(() => !$("indexVerify").disabled && !$("indexDelete").disabled, "the buttons after Verify & repair", 30000);

  // Delete index… only asks; Cancel and Escape delete nothing.
  const before = await counts();
  $("indexDelete").click();
  check(confirmShown() && document.activeElement === $("deleteCancel"), "Delete index… asks for a confirmation, focus on Cancel");
  $("deleteCancel").click();
  const cancelled = confirmHidden() && document.activeElement === $("indexDelete");
  $("indexDelete").click();
  $("deleteConfirm").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const escaped = confirmHidden();
  await sleep(2000);
  const after = await counts();
  check(cancelled && escaped && JSON.stringify(after) === JSON.stringify(before) && text("deleteResult") === "",
    `Cancel (${cancelled}) and Escape (${escaped}): nothing deleted, ${JSON.stringify(after)}`);

  // Delete and rebuild: resolves once the list of messages is built again.
  $("indexDelete").click();
  $("deleteConfirmButton").click();
  check(confirmHidden() && /^Deleting/.test(text("deleteResult")), `Delete and rebuild started: "${text("deleteResult")}"`);
  await until(() => /^(Index deleted|Delete index failed)/.test(text("deleteResult")), "Delete and rebuild", 180000);
  const rebuilt = await counts();
  deleted = /^Index deleted/.test(text("deleteResult"));
  check(deleted && rebuilt.messages === before.messages && rebuilt.copies === before.copies,
    `Delete and rebuild: "${text("deleteResult")}"; ${rebuilt.messages} messages, ${rebuilt.copies} copies listed again `
    + `(${before.messages} / ${before.copies} before), ${rebuilt.texts} texts so far`);
  await until(() => STATUS.test(text("indexStatus")), "the status line after the rebuild", 60000);
  check(true, `status line after the rebuild: "${text("indexStatus")}"`);
}

if (location.hash === "#test") {
  main()
    .catch((e) => check(false, `crashed: ${e} ${e?.message ?? ""} ${e?.stack ?? ""}`))
    .finally(() => messenger.runtime.sendMessage({ type: "test.optionsDone", passed, failures, deleted }));
} else {
  messenger.tabs.query({ active: true, currentWindow: true }).catch(() => []).then(([tab]) => messenger.runtime.sendMessage({
    type: "test.optionsOpened", where: `active tab: ${tab?.url ?? tab?.type ?? "unknown"}`,
  }));
}

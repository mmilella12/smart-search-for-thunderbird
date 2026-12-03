// Add-on options (Add-ons Manager → Smart Search → Options): the status of the
// saved index, Verify & repair and Delete index. These actions are here, not
// in the search page, so that the index cannot be deleted by a click made by
// mistake; Delete index also asks for a confirmation, in the page itself
// (window.confirm() is not reliable in options shown inside the Add-ons Manager).
// The work is done by the background page (background.js).
import { count, describeIndexStatus, formatBytes } from "../search/index-status.js";
import { errorText } from "../lib/log.js";

const $ = (id) => document.getElementById(id);
let status = null; // the last status from the background page
let running = null; // "verify" or "delete" while this page waits for one

// The background page sends the status right away, then every change.
const port = messenger.runtime.connect({ name: "smartSearch.options" });
port.onMessage.addListener((message) => {
  if (message?.type === "smartSearch.indexStatus") showStatus(message.status);
});

$("indexVerify").addEventListener("click", async () => {
  setRunning("verify");
  show("verifyResult", "Verify & repair running…");
  try {
    show("verifyResult", describeVerify(await messenger.runtime.sendMessage({ type: "smartSearch.index.verify" })));
  } catch (error) {
    show("verifyResult", `Verify & repair failed: ${errorText(error)}`, true);
  } finally {
    setRunning(null);
  }
});

$("indexDelete").addEventListener("click", () => askToDelete(true));
$("deleteCancel").addEventListener("click", () => askToDelete(false));
$("deleteConfirm").addEventListener("keydown", (event) => {
  if (event.key === "Escape") askToDelete(false);
});
$("deleteConfirmButton").addEventListener("click", async () => {
  askToDelete(false);
  setRunning("delete");
  show("deleteResult", "Deleting the index and listing the messages again…");
  try {
    // Resolves once the list of messages is built again; the text follows in the background.
    await messenger.runtime.sendMessage({ type: "smartSearch.index.delete" });
    show("deleteResult", "Index deleted and the list of messages built again. Their text is indexed in the background;"
      + " meanwhile searches read the messages live.");
  } catch (error) {
    show("deleteResult", `Delete index failed: ${errorText(error)}`, true);
  } finally {
    setRunning(null);
    showSize(true);
  }
});

/** Shows (true) or hides (false) the confirmation of Delete index. */
function askToDelete(open) {
  $("deleteConfirm").hidden = !open;
  $("indexDelete").hidden = open;
  (open ? $("deleteCancel") : $("indexDelete")).focus();
}

/** @param {"verify"|"delete"|null} action */
function setRunning(action) {
  running = action;
  if (status) showStatus(status);
  else $("indexVerify").disabled = $("indexDelete").disabled = true;
}

function showStatus(next) {
  status = next;
  const { text, canVerify, canDelete } = describeIndexStatus(next);
  $("indexStatus").textContent = text;
  $("indexVerify").disabled = running !== null || !canVerify;
  $("indexDelete").disabled = running !== null || !canDelete;
  showSize();
}

/** The result of Verify & repair (lib/indexer.js, verify()). */
function describeVerify(result) {
  if (!result) return "Verify & repair finished.";
  const where = `${count(result.folders ?? 0)} folders, ${count(result.copies ?? 0)} copies, ${result.seconds} s`;
  let text = result.differences
    ? `Verify & repair: ${count(result.differences)} differences fixed (${where}). Details in the activity log of the search page.`
    : `Verify & repair: no differences (${where}).`;
  if (result.errors) text += ` ${count(result.errors)} folders could not be listed, so not checked.`;
  return text;
}

function show(id, text, error = false) {
  $(id).textContent = text;
  $(id).classList.toggle("error", error);
}

let sizeReadAt = 0;
/** How much disk space the add-on's data takes (almost all of it is the index): read at most every 10 s. */
async function showSize(now = false) {
  if (!now && Date.now() - sizeReadAt < 10 * 1000) return;
  sizeReadAt = Date.now();
  try {
    const { usage } = await navigator.storage.estimate();
    $("indexSize").textContent = Number.isFinite(usage) ? `Size on disk: ${formatBytes(usage)}.` : "";
  } catch {
    $("indexSize").textContent = "";
  }
}

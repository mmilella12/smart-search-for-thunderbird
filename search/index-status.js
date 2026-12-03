// The status of the saved index in words, for the search page (status bar)
// and the options page (Verify & repair, Delete index). No DOM here: the
// pages show the text.

/**
 * @param {import("../lib/indexer.js").IndexStatus & {text?: import("../lib/text-indexer.js").TextStatus}} status
 *   the list of messages, with the status of the text index in `text`
 * @returns {{text: string, canVerify: boolean, canDelete: boolean}} the status line, and which actions can run now
 */
export function describeIndexStatus(status) {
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
  return {
    text,
    canVerify: !["starting", "building", "verifying"].includes(status.state),
    canDelete: status.state !== "starting",
  };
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

/** A size in bytes, KB, MB… (1024 each). */
export function formatBytes(bytes) {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString(undefined, { maximumFractionDigits: unit < 2 ? 0 : 1 })} ${units[unit]}`;
}

/** A number with the locale's digit grouping. */
export function count(number) {
  return number.toLocaleString();
}

/** A date and time in the locale's medium format, or "" without a date. */
export function formatDate(date) {
  if (!date) return "";
  return new Date(date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

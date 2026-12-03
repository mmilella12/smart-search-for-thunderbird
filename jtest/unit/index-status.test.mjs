// search/index-status.js: the index status in words, shared by the search page and the options page,
// and whether Verify & repair / Delete index can run (the options page enables its buttons from it).
import { test } from "node:test";
import assert from "node:assert/strict";

const { describeIndexStatus, formatBytes, count, formatDate } = await import(new URL("../../search/index-status.js", import.meta.url));

const ready = {
  state: "ready", messages: 1234, copies: 1300, folders: 12, foldersDone: 0, foldersTotal: 0, error: null, lastVerify: null,
};
const text = (extra) => ({
  state: "ready", texts: 1234, pending: 0, done: 0, skipped: 0, rate: null, error: null,
  skippedBy: { readError: 0, notDecrypted: 0, headersOnly: 0, notListed: 0 }, ...extra,
});

test("ready: counts, and both actions allowed", () => {
  const { text: line, canVerify, canDelete } = describeIndexStatus({ ...ready, text: text() });
  assert.equal(line, `Index: ${count(1234)} messages (${count(1300)} copies in 12 folders). Text: all ${count(1234)} messages indexed.`);
  assert.equal(canVerify, true);
  assert.equal(canDelete, true);
});

test("starting: nothing can run, the text index is not described", () => {
  assert.deepEqual(describeIndexStatus({ ...ready, state: "starting", text: text() }),
    { text: "Index: starting…", canVerify: false, canDelete: false });
});

test("first build: progress, Verify not allowed, Delete allowed (it restarts the build)", () => {
  const status = describeIndexStatus({ ...ready, state: "building", foldersDone: 3, foldersTotal: 9, copies: 500, text: text({ state: "indexing" }) });
  assert.equal(status.text, "Index: first build… 3 of 9 folders, 500 messages listed so far.");
  assert.equal(status.canVerify, false);
  assert.equal(status.canDelete, true);
});

test("Verify & repair running: not allowed again", () => {
  const status = describeIndexStatus({ ...ready, state: "verifying", foldersDone: 1, foldersTotal: 4 });
  assert.equal(status.text, "Index: Verify & repair running… 1 of 4 folders.");
  assert.equal(status.canVerify, false);
  assert.equal(status.canDelete, true);
});

test("updating: allowed", () => {
  const status = describeIndexStatus({ ...ready, state: "updating", foldersDone: 2, foldersTotal: 5 });
  assert.equal(status.text, "Index: checking for changes… 2 of 5 folders.");
  assert.equal(status.canVerify, true);
});

test("last Verify & repair, with differences and unreadable folders; errors", () => {
  const time = Date.UTC(2026, 11, 3, 10, 0);
  const line = describeIndexStatus({ ...ready, error: "boom", lastVerify: { time, differences: 1500, errors: 2 } }).text;
  assert.equal(line, `Index: ${count(1234)} messages (${count(1300)} copies in 12 folders). Last Verify & repair ${formatDate(time)}: `
    + `${count(1500)} differences fixed. 2 folders could not be read (see the activity log). Error: boom.`);
  assert.match(describeIndexStatus({ ...ready, lastVerify: { time, differences: 0, errors: 0 } }).text, /: no differences\.$/);
});

test("text index states", () => {
  const line = (extra, messages = 1234) => describeIndexStatus({ ...ready, messages, text: text(extra) }).text.replace(/^.*?folders\)\. /, "");
  assert.equal(line({ state: "waiting", texts: 0 }), `Text: 0 indexed, ${count(1234)} not yet indexed (indexing starts 30 s after Thunderbird starts).`);
  assert.equal(line({ state: "listing", texts: 34 }), `Text: 34 indexed, ${count(1200)} not yet indexed, listing the messages to index…`);
  assert.equal(line({ state: "indexing", texts: 34, rate: 14.6 }), `Text: 34 indexed, ${count(1200)} not yet indexed (indexing, 14.6 messages/s…).`);
  assert.equal(line({ state: "indexing", texts: 34 }), `Text: 34 indexed, ${count(1200)} not yet indexed (indexing…).`);
  assert.equal(line({ state: "paused", texts: 34 }), `Text: 34 indexed, ${count(1200)} not yet indexed (paused while searching).`);
  assert.equal(line({ state: "error", texts: 34, error: "no store" }), `Text: 34 indexed, ${count(1200)} not yet indexed. Error: no store.`);
  assert.equal(line({ texts: 1200, skipped: 3 }), `Text: ${count(1200)} indexed, 34 not yet indexed (searched live).`
    + " 3 skipped this session (unreadable, not decrypted or not downloaded: see the activity log).");
  assert.match(line({ texts: 2000 }), /Text: all .* messages indexed\./, "more texts than messages never shows a negative count");
});

test("formatBytes: 1024 steps, decimals from MB on", () => {
  assert.equal(formatBytes(0), "0 bytes");
  assert.equal(formatBytes(1023), `${(1023).toLocaleString()} bytes`);
  assert.equal(formatBytes(1536), "2 KB");
  assert.equal(formatBytes(5.25 * 1024 * 1024), `${(5.3).toLocaleString()} MB`);
  assert.equal(formatBytes(3 * 1024 ** 4), "3 TB");
  assert.equal(formatBytes(3 * 1024 ** 5), `${(3072).toLocaleString()} TB`);
});

test("formatDate: empty without a date", () => {
  assert.equal(formatDate(null), "");
  assert.equal(formatDate(0), "");
  assert.notEqual(formatDate(Date.UTC(2024, 0, 1)), "");
});

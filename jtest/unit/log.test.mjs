// lib/log.js: the activity log shared by the search engine and the log panel.
import "../helpers/silence-console.mjs";
import { beforeEach, suite, test } from "node:test";
import assert from "node:assert/strict";
import { errorText, log } from "../../lib/log.js";

const MAX_ENTRIES = 20000; // lib/log.js

/** Runs fn with console.log/warn/error recorded. */
function recordConsole(fn) {
  const calls = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const method of Object.keys(saved)) console[method] = (...args) => calls.push([method, ...args]);
  try {
    fn();
  } finally {
    Object.assign(console, saved);
  }
  return calls;
}

suite("log", () => {
  beforeEach(() => log.clear());

  test("info, warn and error add an entry with its level, text, details and time", () => {
    const before = Date.now();
    const entry = log.warn("Something odd", { count: 2 });
    assert.equal(entry.level, "warn");
    assert.equal(entry.text, "Something odd");
    assert.deepEqual(entry.details, { count: 2 });
    assert.ok(entry.time instanceof Date && entry.time.getTime() >= before && entry.time.getTime() <= Date.now());
    log.info("fine");
    log.error("broken");
    assert.deepEqual(log.entries().map((e) => [e.level, e.text]), [["warn", "Something odd"], ["info", "fine"], ["error", "broken"]]);
    assert.equal(log.entries()[1].details, undefined);
    assert.equal(log.entries()[1].kind, undefined);
  });

  test("every entry is written to the console method of its level, with the prefix and the details", () => {
    const details = { id: 7 };
    const calls = recordConsole(() => {
      log.info("an info");
      log.warn("a warning", details);
      log.error("an error");
    });
    assert.deepEqual(calls, [
      ["log", "[Smart Search] an info"],
      ["warn", "[Smart Search] a warning", details],
      ["error", "[Smart Search] an error"],
    ]);
  });

  test("encrypted: info when decrypted with text, a warning otherwise", () => {
    const ok = log.encrypted("decrypted", { decrypted: true, hasText: true });
    const empty = log.encrypted("no text", { decrypted: true, hasText: false });
    const failed = log.encrypted("not decrypted", { decrypted: false, hasText: true });
    assert.deepEqual([ok.level, empty.level, failed.level], ["info", "warn", "warn"]);
    assert.ok([ok, empty, failed].every((e) => e.kind === "encrypted"));
    assert.deepEqual(failed.details, { decrypted: false, hasText: true });
  });

  test("subscribe: every new entry; unsubscribe stops it", () => {
    const seen = [];
    const other = [];
    const unsubscribe = log.subscribe((entry) => seen.push(entry?.text));
    const unsubscribeOther = log.subscribe((entry) => other.push(entry?.text));
    log.info("one");
    assert.equal(unsubscribe(), true);
    log.info("two");
    assert.equal(unsubscribe(), false, "a second unsubscribe does nothing");
    unsubscribeOther();
    log.info("three");
    assert.deepEqual(seen, ["one"]);
    assert.deepEqual(other, ["one", "two"]);
  });

  test("clear empties the log and notifies the listeners with null", () => {
    const seen = [];
    const unsubscribe = log.subscribe((entry) => seen.push(entry));
    log.info("x");
    const entries = log.entries();
    log.clear();
    unsubscribe();
    assert.equal(seen.length, 2);
    assert.equal(seen[1], null);
    assert.equal(log.entries().length, 0);
    assert.equal(log.entries(), entries, "entries() is the same live array");
  });

  test(`at most ${MAX_ENTRIES} entries: the oldest go, dropped() counts them, clear resets it`, () => {
    for (let i = 0; i < MAX_ENTRIES + 5; i++) log.info(`#${i}`);
    assert.equal(log.entries().length, MAX_ENTRIES);
    assert.equal(log.dropped(), 5);
    assert.equal(log.entries()[0].text, "#5");
    assert.equal(log.entries().at(-1).text, `#${MAX_ENTRIES + 4}`);
    log.clear();
    assert.equal(log.dropped(), 0);
  });
});

suite("errorText", () => {
  test("the message of an Error, its name when it has none", () => {
    assert.equal(errorText(new Error("disk full")), "disk full");
    assert.equal(errorText(new TypeError()), "TypeError");
    class QuotaError extends Error {
      name = "QuotaError";
    }
    assert.equal(errorText(new QuotaError()), "QuotaError");
    assert.equal(errorText(new DOMException("aborted", "AbortError")), "aborted");
  });

  test("anything else as a string", () => {
    assert.equal(errorText("plain text"), "plain text");
    assert.equal(errorText(42), "42");
    assert.equal(errorText(null), "null");
    assert.equal(errorText(undefined), "undefined");
    assert.equal(errorText({ message: "not an Error" }), "[object Object]");
  });
});

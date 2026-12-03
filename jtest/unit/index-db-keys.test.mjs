// lib/index-db.js: the keys and records built from a MessageHeader (no database).
import "../helpers/silence-console.mjs";
import { suite, test } from "node:test";
import assert from "node:assert/strict";
import { copyOf, folderKey, keyOf, locationKey, messageKey, splitFolderKey } from "../../lib/index-db.js";

const inbox = { accountId: "a1", path: "/Inbox" };
const work = { accountId: "a1", path: "/Work/Sub" };
const header = (extra = {}) => ({
  id: 12, headerMessageId: "m1@x", size: 1234, date: "2024-01-02T03:04:05.000Z", folder: inbox, subject: "Hello",
  author: "Ann <ann@x>", recipients: ["me@x"], ccList: ["cc@x"], bccList: [], read: true, flagged: false, junk: false, tags: ["$label1"],
  ...extra,
});

suite("key builders", () => {
  test("parts joined with \\0, the size as text", () => {
    assert.equal(messageKey("a1", "m1@x", 1234), "a1\0m1@x\x001234");
    assert.equal(folderKey("a1", "/Inbox"), "a1\0/Inbox");
    assert.equal(locationKey("a1", "/Inbox", "m1@x", 1234), "a1\0/Inbox\0m1@x\x001234");
  });

  test("a missing or invalid size is an empty part; 0 is a size", () => {
    for (const size of [null, undefined, NaN, Infinity, "1234"]) {
      assert.equal(messageKey("a1", "m1@x", size), "a1\0m1@x\0", String(size));
      assert.equal(locationKey("a1", "/Inbox", "m1@x", size), "a1\0/Inbox\0m1@x\0", String(size));
    }
    assert.equal(messageKey("a1", "m1@x", 0), "a1\0m1@x\x000");
  });

  test("splitFolderKey is the inverse of folderKey, also for nested paths", () => {
    assert.deepEqual(splitFolderKey(folderKey("a1", "/Inbox")), { accountId: "a1", path: "/Inbox" });
    assert.deepEqual(splitFolderKey(folderKey("account7", "/Work/Sub/Deep")), { accountId: "account7", path: "/Work/Sub/Deep" });
    assert.deepEqual(splitFolderKey(folderKey("a1", "")), { accountId: "a1", path: "" });
  });
});

suite("keyOf", () => {
  test("account, Message-ID and size: copies in other folders share the key", () => {
    assert.equal(keyOf(header()), "a1\0m1@x\x001234");
    assert.equal(keyOf(header({ folder: work, id: 99 })), keyOf(header()));
  });

  test("same Message-ID, different size or account: different messages", () => {
    assert.notEqual(keyOf(header({ size: 1235 })), keyOf(header()));
    assert.notEqual(keyOf(header({ folder: { accountId: "a2", path: "/Inbox" } })), keyOf(header()));
  });

  test("without a size: the key ends with an empty part", () => {
    assert.equal(keyOf(header({ size: undefined })), "a1\0m1@x\0");
    assert.equal(keyOf(header({ size: null })), "a1\0m1@x\0");
  });

  test("null without a Message-ID or a folder account", () => {
    assert.equal(keyOf(header({ headerMessageId: "" })), null);
    assert.equal(keyOf(header({ headerMessageId: undefined })), null);
    assert.equal(keyOf(header({ folder: undefined })), null);
    assert.equal(keyOf(header({ folder: { path: "/Inbox" } })), null);
    assert.equal(keyOf(null), null);
    assert.equal(keyOf(undefined), null);
  });
});

suite("copyOf", () => {
  test("the record of one copy, with the fields of the messages record", () => {
    assert.deepEqual(copyOf(header()), {
      key: "a1\0/Inbox\0m1@x\x001234",
      message: "a1\0m1@x\x001234",
      folder: "a1\0/Inbox",
      accountId: "a1",
      path: "/Inbox",
      headerMessageId: "m1@x",
      date: Date.UTC(2024, 0, 2, 3, 4, 5),
      size: 1234,
      headersOnly: false,
      header: {
        date: Date.UTC(2024, 0, 2, 3, 4, 5), author: "Ann <ann@x>", recipients: ["me@x"], ccList: ["cc@x"], bccList: [], subject: "Hello",
        size: 1234, read: true, flagged: false, junk: false, tags: ["$label1"],
      },
    });
  });

  test("its keys agree with keyOf() and the key builders", () => {
    for (const extra of [{}, { size: undefined }, { folder: work }, { size: 0 }]) {
      const message = header(extra);
      const copy = copyOf(message);
      assert.equal(copy.message, keyOf(message), JSON.stringify(extra));
      assert.equal(copy.key, locationKey(message.folder.accountId, message.folder.path, message.headerMessageId, message.size));
      assert.equal(copy.folder, folderKey(message.folder.accountId, message.folder.path));
    }
  });

  test("copies of one message: same message key, one location key per folder", () => {
    const a = copyOf(header());
    const b = copyOf(header({ folder: work }));
    assert.equal(a.message, b.message);
    assert.notEqual(a.key, b.key);
  });

  test("defaults for missing fields", () => {
    const copy = copyOf({ headerMessageId: "bare@x", folder: inbox });
    assert.equal(copy.date, null);
    assert.equal(copy.size, null);
    assert.equal(copy.message, "a1\0bare@x\0");
    assert.equal(copy.headersOnly, false);
    assert.deepEqual(copy.header, {
      date: null, author: "", recipients: [], ccList: [], bccList: [], subject: "", size: null, read: false, flagged: false, junk: false, tags: [],
    });
  });

  test("dates: a Date, a timestamp or a string; an invalid date is null", () => {
    const ms = Date.UTC(2024, 5, 1);
    assert.equal(copyOf(header({ date: new Date(ms) })).date, ms);
    assert.equal(copyOf(header({ date: ms })).date, ms);
    assert.equal(copyOf(header({ date: "not a date" })).date, null);
    assert.equal(copyOf(header({ headersOnly: 1 })).headersOnly, true);
  });

  test("null without a Message-ID, a folder account or a folder path", () => {
    assert.equal(copyOf(header({ headerMessageId: "" })), null);
    assert.equal(copyOf(header({ folder: { accountId: "a1" } })), null);
    assert.equal(copyOf(header({ folder: { accountId: "a1", path: 5 } })), null);
    assert.equal(copyOf(header({ folder: { path: "/Inbox" } })), null);
    assert.equal(copyOf(null), null);
  });
});

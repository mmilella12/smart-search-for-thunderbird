// lib/index-db.js: opening a version 1 database (before the size was in the keys).
import "fake-indexeddb/auto";
import "../helpers/silence-console.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openIndex } from "../../lib/index-db.js";
import { createVersion1 } from "../helpers/idb.mjs";

test("upgrade v1 → v2 starts again with the new stores", async () => {
  await createVersion1();
  const store = await openIndex();
  assert.deepEqual(await store.counts(), { messages: 0, copies: 0, folders: 0, texts: 0 });
  assert.equal(await store.getMeta("builtAt"), undefined);
  assert.deepEqual(await store.textKeys(), [], "the texts store exists");
});

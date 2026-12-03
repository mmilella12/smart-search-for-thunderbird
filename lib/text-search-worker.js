// Worker that searches the text index (TODO.md step 4). Owner: Person A.
// Started by search() in lib/search.js for each search. It reads the texts
// saved by lib/text-indexer.js from IndexedDB, a page at a time (never all of
// them at once: 100k emails are hundreds of MB of text), and runs the same
// matchText() as the live search, off the page's main thread.
//
// Protocol. The page posts one message:
//   {type: "search", keys, query, mode, caseSensitive, combine, filters}
// keys[rank] is the messages key of each candidate (null if it has none).
// The Worker answers with:
//   {type: "coverage", uncovered}       ranks without a stored text: the page reads them live
//   {type: "batch", hits, checked, decrypted}
//                                       ranks checked since the last batch; hits are the
//                                       matches ({rank, encrypted, decrypted, attachments, attachmentNames,
//                                       subject, snippets});
//                                       decrypted: how many checked were decrypted mail
//   {type: "done", missing}             ranks whose text was removed before it was read
//   {type: "error", message}
import { buildSubjectFilter, buildTermMatchers, matchText } from "./matchers.js";
import { openIndex } from "./index-db.js";

const PAGE = 400; // texts per page when reading them all
const BATCH = 200; // keys per batch when reading them one by one
const POST_EVERY_MS = 100; // at most this often a batch is posted
// When the candidates are at least this share of the stored texts, reading
// every text in pages is faster than fetching the candidates one by one.
const STREAM_SHARE = 0.25;

globalThis.onmessage = async ({ data }) => {
  if (data?.type !== "search") return;
  try {
    const store = await openIndex();
    await searchTexts(store, data, (message, transfer) => globalThis.postMessage(message, transfer));
  } catch (error) {
    globalThis.postMessage({ type: "error", message: error?.message || String(error) });
  }
};

/**
 * Matches the stored texts of the candidates. Exported for tests: in the
 * Worker, onmessage calls it.
 * @param {object} store IndexStore (lib/index-db.js)
 * @param {{keys: Array<string|null>, query: string, mode: string, caseSensitive: boolean,
 *          combine?: "all"|"any", filters?: object}} request
 * @param {(message: object, transfer?: Transferable[]) => void} post
 */
export async function searchTexts(store, { keys, query, mode, caseSensitive, combine = "all", filters = {} }, post) {
  const matchers = buildTermMatchers({ query, mode, caseSensitive });
  const subjectFilter = buildSubjectFilter(filters.subject, mode);
  const rankOf = new Map();
  keys.forEach((key, rank) => {
    if (key !== null && key !== undefined) rankOf.set(key, rank);
  });
  // 0: no stored text, 1: stored, not checked yet, 2: checked.
  const state = new Uint8Array(keys.length);
  const stored = await store.textKeys();
  let covered = 0;
  for (const key of stored) {
    const rank = rankOf.get(key);
    if (rank === undefined) continue;
    state[rank] = 1;
    covered++;
  }
  const uncovered = ranksIn(state, 0);
  post({ type: "coverage", uncovered }, [uncovered.buffer]);

  let hits = [];
  let checked = [];
  let decrypted = 0;
  let posted = performance.now();
  const flush = (force = false) => {
    if (!force && performance.now() - posted < POST_EVERY_MS) return;
    if (hits.length === 0 && checked.length === 0) return;
    const ranks = Int32Array.from(checked);
    post({ type: "batch", hits, checked: ranks, decrypted }, [ranks.buffer]);
    hits = [];
    checked = [];
    decrypted = 0;
    posted = performance.now();
  };
  const check = (record) => {
    const rank = record && rankOf.get(record.key);
    if (rank === undefined || state[rank] !== 1) return;
    state[rank] = 2;
    if (record.decrypted) decrypted++;
    const { match } = matchText(record, { matchers, combine, subjectFilter, filters });
    if (match) {
      hits.push({
        rank, encrypted: record.encrypted, decrypted: record.decrypted, attachments: record.attachments ?? 0,
        attachmentNames: record.attachmentNames, subject: match.subject, snippets: match.snippets,
      });
    } else {
      checked.push(rank);
    }
    flush();
  };

  if (covered >= stored.length * STREAM_SHARE) {
    // Most stored texts are candidates: read them all, in key order.
    for (let after = null; ;) {
      const page = await store.textPage(after, PAGE);
      page.forEach(check);
      if (page.length < PAGE) break;
      after = page.at(-1).key;
    }
  } else {
    // A few candidates (one account, a date range…): fetch just those.
    const wanted = [];
    state.forEach((value, rank) => {
      if (value === 1) wanted.push(keys[rank]);
    });
    wanted.sort();
    for (let start = 0; start < wanted.length; start += BATCH) {
      (await store.getTexts(wanted.slice(start, start + BATCH))).forEach(check);
    }
  }
  flush(true);
  const missing = ranksIn(state, 1);
  post({ type: "done", missing }, [missing.buffer]);
}

/** The ranks whose state is `value`, in rank order. */
function ranksIn(state, value) {
  const ranks = [];
  state.forEach((current, rank) => {
    if (current === value) ranks.push(rank);
  });
  return Int32Array.from(ranks);
}

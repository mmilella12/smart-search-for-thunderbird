// Search orchestration. Owner: Person A.
//
// Thunderbird's own search (messages.query with `body`/`subject`/`fullText`)
// reads its database, which never contains the content of encrypted
// messages. So the text search is done here: every candidate message is
// loaded with getFull(), which decrypts OpenPGP and S/MIME messages (TB 125+),
// and the subject and body are matched locally.
import { buildTermMatchers, makeSnippets, mergeRanges, toSegments } from "./matchers.js";
import { extractSubject, extractText, hasInlinePgp } from "./body.js";

const BATCH_SIZE = 8; // getFull() calls running at the same time
const MAX_SNIPPETS = 5; // per message
const MAX_MATCHES_PER_TERM = 50; // per message, enough to build the snippets

/**
 * Searches messages and yields the matching ones as they are found.
 * A message matches when the terms are found in its subject or in its body
 * (all terms, or at least one, depending on `combine`).
 * @param {{
 *   query: string,
 *   mode: "substring"|"word"|"regex",
 *   caseSensitive: boolean,
 *   combine?: "all"|"any",
 *   filters?: {from?: string, subject?: string, fromDate?: Date, toDate?: Date,
 *              hasAttachment?: boolean, folderIds?: string[]},
 *   signal?: AbortSignal,
 *   onProgress?: (progress: Progress) => void
 * }} opts
 * @yields {{message: object, encrypted: boolean,
 *           subject: Array<{text: string, hit: boolean}>,
 *           snippets: Array<Array<{text: string, hit: boolean}>>,
 *           progress: Progress}}
 *
 * @typedef {{done: number, total: number, listing: boolean, decrypted: number,
 *            undecryptable: number, inlinePgp: number, errors: number}} Progress
 * `total` grows while Thunderbird is still listing messages (`listing: true`).
 */
export async function* search({ query, mode, caseSensitive, combine = "all", filters = {}, signal, onProgress }) {
  const matchers = buildTermMatchers({ query, mode, caseSensitive });
  if (matchers.length === 0) throw new Error("Type at least one word to search for.");

  const progress = { done: 0, total: 0, listing: true, decrypted: 0, undecryptable: 0, inlinePgp: 0, errors: 0 };
  const report = () => onProgress?.({ ...progress });
  const context = { matchers, combine, filters, progress };

  let page = await messenger.messages.query(buildQueryInfo(filters));
  try {
    while (true) {
      progress.total += page.messages.length;
      const candidates = page.messages.filter((m) => matchesHeaderFilters(m, filters));
      progress.done += page.messages.length - candidates.length;
      report();

      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        if (signal?.aborted) return;
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map((message) => scanMessage(message, context)));
        progress.done += batch.length;
        report();
        for (const result of results) {
          if (result) yield { ...result, progress: { ...progress } };
        }
      }

      if (!page.id || signal?.aborted) break;
      page = await messenger.messages.continueList(page.id);
    }
  } finally {
    // Stopped early (cancel, or the caller stopped iterating): tell Thunderbird
    // it can stop collecting the rest of the list.
    if (page?.id) messenger.messages.abortList(page.id).catch(() => {});
  }
  progress.listing = false;
  report();
}

/**
 * Only the filters that are reliable for encrypted mail go to Thunderbird's
 * query: dates come from the unencrypted Date header. Subject and attachments
 * are hidden inside the encryption, so they are checked after decrypting.
 */
function buildQueryInfo(filters) {
  const queryInfo = {};
  if (filters.fromDate) queryInfo.fromDate = filters.fromDate;
  if (filters.toDate) queryInfo.toDate = filters.toDate;
  if (filters.folderIds?.length) queryInfo.folderId = filters.folderIds;
  return queryInfo;
}

/** Filters that only need the MessageHeader, checked before the costly getFull(). */
function matchesHeaderFilters(message, filters) {
  if (filters.from && !includesIgnoreCase(message.author, filters.from)) return false;
  return true;
}

async function scanMessage(message, { matchers, combine, filters, progress }) {
  let full;
  try {
    full = await messenger.messages.getFull(message.id, { decrypt: true });
  } catch (error) {
    // E.g. an IMAP message not stored offline while the server is unreachable.
    progress.errors++;
    console.warn(`Could not read message ${message.id} (${message.subject})`, error);
    return null;
  }

  if (full.decryptionStatus === "success") progress.decrypted++;
  if (full.decryptionStatus === "fail") progress.undecryptable++;

  const subject = extractSubject(full, message.subject);
  if (filters.subject && !includesIgnoreCase(subject, filters.subject)) return null;

  const body = await extractText(full);
  if (hasInlinePgp(body)) progress.inlinePgp++;

  const hits = matchers.map((matcher, index) => ({
    subject: matcher.find(subject).map((m) => ({ ...m, terms: new Set([index]) })),
    body: matcher.find(body, MAX_MATCHES_PER_TERM).map((m) => ({ ...m, terms: new Set([index]) })),
  }));
  const found = hits.map((h) => h.subject.length > 0 || h.body.length > 0);
  if (!(combine === "any" ? found.some(Boolean) : found.every(Boolean))) return null;

  // Checked last: one extra call, and only for messages that already match.
  // listAttachments() also sees the attachments of decrypted messages.
  if (filters.hasAttachment) {
    const attachments = await messenger.messages.listAttachments(message.id).catch(() => []);
    if (attachments.length === 0) return null;
  }

  return {
    message,
    encrypted: full.decryptionStatus === "success",
    subject: toSegments(subject, mergeRanges(hits.flatMap((h) => h.subject))),
    snippets: makeSnippets(body, hits.flatMap((h) => h.body), { max: MAX_SNIPPETS }),
  };
}

function includesIgnoreCase(text, part) {
  return (text ?? "").toLocaleLowerCase().includes(part.trim().toLocaleLowerCase());
}

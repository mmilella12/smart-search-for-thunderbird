// Search orchestration. Owner: Person A.
//
// Thunderbird's own search (messages.query with `body`/`subject`/`fullText`)
// reads its database, which never contains the content of encrypted
// messages. So the text search is done here: every candidate message is
// loaded with getFull(), which decrypts OpenPGP and S/MIME messages (TB 125+),
// and the subject and body are matched locally.
import { buildTermMatchers, makeSnippets, mergeRanges, toSegments } from "./matchers.js";
import {
  describeStructure, extractSubject, extractText, hasInlinePgp, isPlaceholderSubject, removePgpBlocks,
} from "./body.js";
import { errorText, log } from "./log.js";

const BATCH_SIZE = 8; // getFull() calls running at the same time
const MAX_SNIPPETS = 5; // per message
const MAX_MATCHES_PER_TERM = 50; // per message, enough to build the snippets
const LOG_PREVIEW_CHARS = 300; // text preview of each encrypted message in the log
const INSPECT_PREVIEW_CHARS = 2000; // text preview of an inspected message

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
 * @yields {{message: object, encrypted: boolean, decrypted: boolean,
 *           subject: Array<{text: string, hit: boolean}>,
 *           snippets: Array<Array<{text: string, hit: boolean}>>,
 *           progress: Progress}}
 * `encrypted`: the message is encrypted. `decrypted`: it was decrypted, so its
 * body was searched (an undecryptable message can still match on its subject).
 *
 * @typedef {{done: number, total: number, listing: boolean, decrypted: number,
 *            undecryptable: number, errors: number,
 *            notDecrypted: Array<{message: object, reason: string}>}} Progress
 * `total` grows while Thunderbird is still listing messages (`listing: true`).
 * `notDecrypted` lists the encrypted messages whose body could not be searched.
 * It is the same array in every update, filled while the search runs.
 *
 * Every encrypted message checked is recorded in the log (lib/log.js) with its
 * MIME structure, the amount of text read and a preview of it.
 */
export async function* search({ query, mode, caseSensitive, combine = "all", filters = {}, signal, onProgress }) {
  const matchers = buildTermMatchers({ query, mode, caseSensitive });
  if (matchers.length === 0) throw new Error("Type at least one word to search for.");

  const progress = {
    done: 0, total: 0, listing: true, decrypted: 0, undecryptable: 0, errors: 0, notDecrypted: [],
  };
  const report = () => onProgress?.({ ...progress });
  const context = { matchers, combine, filters, progress };
  const queryInfo = buildQueryInfo(filters);
  log.info("Search started", {
    terms: matchers.map((m) => m.term), mode, combine: mode === "regex" ? "-" : combine, caseSensitive,
    filters, sentToThunderbird: queryInfo,
  });

  let page = await messenger.messages.query(queryInfo);
  let completed = false;
  let found = 0;
  let pages = 0;
  try {
    while (true) {
      pages++;
      progress.total += page.messages.length;
      const candidates = page.messages.filter((m) => matchesHeaderFilters(m, filters));
      progress.done += page.messages.length - candidates.length;
      log.info(`Thunderbird listed page ${pages}: ${page.messages.length} messages`
        + (candidates.length < page.messages.length ? `, ${candidates.length} after the sender filter` : ""));
      report();

      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        if (signal?.aborted) return;
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map((message) => scanMessage(message, context)));
        progress.done += batch.length;
        report();
        for (const result of results) {
          if (!result) continue;
          found++;
          yield { ...result, progress: { ...progress } };
        }
      }

      if (!page.id || signal?.aborted) break;
      page = await messenger.messages.continueList(page.id);
    }
    completed = !signal?.aborted;
  } finally {
    // Stopped early (cancel, or the caller stopped iterating): tell Thunderbird
    // it can stop collecting the rest of the list.
    if (page?.id) messenger.messages.abortList(page.id).catch(() => {});
    const encrypted = progress.decrypted + progress.undecryptable;
    log.info(`Search ${completed ? "finished" : "cancelled"}: ${found} found in ${progress.done} messages checked`
      + ` (${progress.done - encrypted - progress.errors} not encrypted, ${encrypted} encrypted:`
      + ` ${progress.decrypted} decrypted, ${progress.undecryptable} not decrypted; ${progress.errors} read errors)`);
  }
  progress.listing = false;
  report();
}

/**
 * Runs the same reading, decryption and matching as search() on one message
 * and writes everything it finds to the log: decryption status, MIME
 * structure, subjects, the text read (preview) and the hits of each term.
 * For checking a message that the search should have found.
 * @param {object} message MessageHeader
 * @param {{query?: string, mode?: string, caseSensitive?: boolean, combine?: "all"|"any"}} [options]
 */
export async function inspectMessage(message, { query = "", mode = "substring", caseSensitive = false, combine = "all" } = {}) {
  let analysis;
  try {
    analysis = await analyzeMessage(message);
  } catch (error) {
    log.error(`Inspect: could not read "${message.subject}"`, { ...describe(message), error: errorText(error) });
    return;
  }
  const { full, subject, body, encrypted, decrypted, failReason } = analysis;

  let outcome = "no search words typed";
  let termHits;
  if (query.trim()) {
    try {
      const matchers = buildTermMatchers({ query, mode, caseSensitive });
      ({ outcome, termHits } = await evaluate(message, analysis, { matchers, combine, filters: {} }));
    } catch (error) {
      outcome = `invalid search: ${errorText(error)}`;
    }
  }

  const status = !encrypted ? "not encrypted" : decrypted ? "decrypted" : "NOT decrypted";
  const details = {
    ...describe(message),
    decryptionStatus: full.decryptionStatus,
    reason: failReason,
    thunderbirdError: full.thunderbirdError,
    subjectInDatabase: message.subject,
    subjectUsedForSearch: subject,
    bodyCharacters: body.length,
    outcome,
    termHits,
    mimeStructure: describeStructure(full),
    textPreview: preview(body, INSPECT_PREVIEW_CHARS),
  };
  const text = `Inspected "${subject}": ${status}, ${body.length} characters of text read, ${outcome}`;
  if (encrypted && (!decrypted || !body.trim())) log.warn(text, details);
  else log.info(text, details);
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

/**
 * getFull() with decryption. Returns the decrypted tree, or for an encrypted
 * message Thunderbird cannot decrypt, the tree without body parts and
 * decryptionStatus "fail" plus a `failReason`.
 */
async function readMessage(message) {
  try {
    const full = await messenger.messages.getFull(message.id, { decrypt: true });
    if (full.decryptionStatus === "fail") {
      // Returned (not thrown) when Thunderbird has no access to the keys, e.g.
      // its Primary Password is not unlocked, or S/MIME decryption failed.
      full.failReason = "Thunderbird could not decrypt it (keys locked or missing)";
    }
    return full;
  } catch (error) {
    // For PGP/MIME, Thunderbird throws "Error reading message" instead of
    // returning "fail", e.g. when the message is encrypted to a key it does not
    // have. Reading it without decrypting tells if it is encrypted at all.
    const original = await messenger.messages.getFull(message.id, { decrypt: false }).catch(() => null);
    if (original?.decryptionStatus !== "skipped") throw error; // not encrypted: a real read error
    return {
      ...original,
      parts: [], // still encrypted: nothing to search in there
      decryptionStatus: "fail",
      failReason: "decryption error (no matching secret key, or the key could not be unlocked)",
      thunderbirdError: errorText(error),
    };
  }
}

/**
 * Reads (and decrypts) the message and extracts what the search matches:
 * the real subject and the body text.
 */
async function analyzeMessage(message) {
  const full = await readMessage(message);
  const subject = extractSubject(full, message.subject);
  let body = await extractText(full);

  let encrypted = full.decryptionStatus === "success" || full.decryptionStatus === "fail";
  let decrypted = full.decryptionStatus === "success";
  let failReason = full.failReason;
  if (hasInlinePgp(body)) {
    // An inline PGP block still armored after decryption: Thunderbird could
    // not decrypt it. Search only the plain text around it.
    body = removePgpBlocks(body);
    if (!decrypted) {
      // (A decrypted message may just quote someone else's armored block.)
      encrypted = true;
      failReason ??= "contains an inline PGP block Thunderbird could not decrypt";
    }
  }
  if (failReason) decrypted = false;
  return { full, subject, body, encrypted, decrypted, failReason };
}

async function scanMessage(message, context) {
  const { progress } = context;
  let analysis;
  try {
    analysis = await analyzeMessage(message);
  } catch (error) {
    // E.g. an IMAP message not stored offline while the server is unreachable.
    progress.errors++;
    log.error(`Could not read message "${message.subject}"`, { ...describe(message), error: errorText(error) });
    return null;
  }
  const { full, subject, body, encrypted, decrypted, failReason } = analysis;

  if (decrypted) progress.decrypted++;
  if (failReason) {
    progress.undecryptable++;
    progress.notDecrypted.push({ message, reason: failReason });
  }

  if (!encrypted && isPlaceholderSubject(message.subject)) {
    // Thunderbird uses "..." as the subject of encrypted mail. If it did not
    // report this message as encrypted, its encryption was not recognized.
    log.warn(`Subject "${message.subject}" looks like an encrypted message, but Thunderbird did not report it as encrypted`, {
      ...describe(message), decryptionStatus: full.decryptionStatus, bodyCharacters: body.length,
      mimeStructure: describeStructure(full), textPreview: preview(body, LOG_PREVIEW_CHARS),
    });
  }
  if (message.headersOnly) {
    log.warn(`Only the headers of "${message.subject}" are downloaded: its body cannot be searched`, describe(message));
  }

  const { result, outcome, termHits } = await evaluate(message, analysis, context);

  if (encrypted) {
    let text;
    if (!decrypted) text = `Could not decrypt "${message.subject}": ${failReason}`;
    else if (!body.trim()) text = `Decrypted "${subject}" but found NO text in it: ${outcome}`;
    else text = `Decrypted "${subject}" (${body.length} characters of text): ${outcome}`;
    log.encrypted(text, {
      ...describe(message),
      decrypted,
      hasText: body.trim().length > 0,
      subjectInDatabase: message.subject,
      subjectUsedForSearch: subject,
      bodyCharacters: body.length,
      outcome,
      termHits,
      reason: failReason,
      decryptionStatus: full.decryptionStatus,
      thunderbirdError: full.thunderbirdError,
      mimeStructure: describeStructure(full),
      textPreview: preview(body, LOG_PREVIEW_CHARS),
    });
  }
  return result;
}

/**
 * Applies the subject filter, the search terms and the attachment filter.
 * `termHits` tells, for each term, how often it was found in subject and body.
 */
async function evaluate(message, { subject, body, encrypted, decrypted }, { matchers, combine, filters }) {
  if (filters.subject && !includesIgnoreCase(subject, filters.subject)) {
    return { result: null, outcome: "excluded by the subject filter" };
  }

  const hits = matchers.map((matcher, index) => ({
    subject: matcher.find(subject).map((m) => ({ ...m, terms: new Set([index]) })),
    body: matcher.find(body, MAX_MATCHES_PER_TERM).map((m) => ({ ...m, terms: new Set([index]) })),
  }));
  const termHits = matchers.map((m, i) => ({
    term: m.term, inSubject: hits[i].subject.length, inBody: hits[i].body.length,
  }));
  const found = hits.map((h) => h.subject.length > 0 || h.body.length > 0);
  if (!(combine === "any" ? found.some(Boolean) : found.every(Boolean))) {
    const missing = termHits.filter((t) => !t.inSubject && !t.inBody).map((t) => `"${t.term}"`);
    return { result: null, outcome: `no match (not found: ${missing.join(", ")})`, termHits };
  }

  // Checked last: one extra call, and only for messages that already match.
  // listAttachments() also sees the attachments of decrypted messages.
  if (filters.hasAttachment) {
    const attachments = await messenger.messages.listAttachments(message.id).catch((error) => {
      log.warn(`Could not list the attachments of "${message.subject}"`, { ...describe(message), error: errorText(error) });
      return [];
    });
    if (attachments.length === 0) return { result: null, outcome: "excluded by the attachment filter", termHits };
  }

  const where = [hits.some((h) => h.subject.length) && "subject", hits.some((h) => h.body.length) && "body"];
  return {
    outcome: `MATCH in ${where.filter(Boolean).join(" and ")}`,
    termHits,
    result: {
      message,
      encrypted,
      decrypted,
      subject: toSegments(subject, mergeRanges(hits.flatMap((h) => h.subject))),
      snippets: makeSnippets(body, hits.flatMap((h) => h.body), { max: MAX_SNIPPETS }),
    },
  };
}

/** The fields of a message shown in the log. */
function describe(message) {
  return {
    messageId: message.id,
    author: message.author,
    date: message.date,
    folder: message.folder ? `${message.folder.accountId ?? ""}${message.folder.path ?? message.folder.name ?? ""}` : undefined,
  };
}

function preview(text, length) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length)}…` : flat;
}

function includesIgnoreCase(text, part) {
  return (text ?? "").toLocaleLowerCase().includes(part.trim().toLocaleLowerCase());
}

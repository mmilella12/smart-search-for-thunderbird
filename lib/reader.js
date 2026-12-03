// Reading one message and extracting what the search matches. Owner: Person A.
// Used by the live search (lib/search.js, search page) and by the text index
// (lib/text-indexer.js, background page), so both extract exactly the same text.
import {
  EXTRACTOR_VERSION, attachmentNames, decodeRawContent, extractSubject, extractText, hasEncryptedContent, hasInlinePgp,
  isPlaceholderSubject, removePgpBlocks,
} from "./body.js";
import { errorText, log } from "./log.js";

/**
 * Whether getFull() takes the decodeContent option (not every Thunderbird
 * from 128.0.1 on has it). Cleared at the first read that Thunderbird
 * refuses for it: the plain read then decodes everything, as before.
 */
let rawPlainReads = true;

/**
 * @typedef {object} ReadStats measurements of the messages read, for the log
 * @property {number} decryptingReads reads with decrypt: true
 * @property {number[]} plainMs time of each plain read (decrypt: false)
 * @property {number[]} decryptMs time of each decrypting read
 * @property {{none: number, success: number, fail: number}} outcomes messages read: not encrypted, decrypted, not decrypted
 * @property {number[]} readMs time of reading each message (both reads)
 * @property {number[]} extractMs time of extracting the text of each message
 * @property {number[]} textChars length of the text of each message
 * @property {number[]} sizes size of each message (MessageHeader.size, bytes)
 * @property {number} htmlParts HTML parts converted to text
 */

/** @returns {ReadStats} empty measurements, for readMessage() and analyzeMessage() */
export function newReadStats() {
  return {
    decryptingReads: 0, plainMs: [], decryptMs: [], outcomes: { none: 0, success: 0, fail: 0 },
    readMs: [], extractMs: [], textChars: [], sizes: [], htmlParts: 0,
  };
}

/**
 * Average, 95th percentile (nearest rank) and maximum of a list of numbers.
 * @param {number[]} values
 * @returns {{avg: number, p95: number, max: number} | null} null if the list is empty
 */
export function summarize(values) {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const sum = sorted.reduce((total, value) => total + value, 0);
  return { avg: sum / sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted[sorted.length - 1] };
}

/**
 * Reads the message, decrypting it only if it is encrypted. Returns the
 * (decrypted) tree, or for an encrypted message Thunderbird cannot decrypt,
 * the tree with decryptionStatus "fail" plus a `failReason`.
 *
 * A plain read first: with decrypt: true Thunderbird parses the message
 * keeping the attachment data, decrypts it, writes it out again and parses
 * it again. Only encrypted messages get the decrypting read. A message whose
 * subject is a placeholder ("...", isPlaceholderSubject()) almost certainly
 * hides a protected subject, so it skips the plain read: one read of the
 * message and two parses instead of two reads and three parses.
 * @param {object} message MessageHeader
 * @param {ReadStats} [stats] receives the time and outcome of the reads
 */
export async function readMessage(message, stats) {
  const plainFirst = !isPlaceholderSubject(message.subject);
  let original = null;
  if (plainFirst) {
    // Some malformed encrypted messages only fail the plain read (e.g. S/MIME
    // without smime-type): try the decrypting read before giving up.
    original = await readPlain(message, stats).catch(() => null);
    if (original && !isEncrypted(original)) return counted(stats, original);
  }

  if (stats) stats.decryptingReads++;
  const started = performance.now();
  let full = null;
  let error = null;
  try {
    full = await messenger.messages.getFull(message.id, { decrypt: true });
  } catch (thrown) {
    error = thrown;
  }
  stats?.decryptMs.push(performance.now() - started);
  if (error) {
    // The plain read was skipped: the message may not be encrypted after all.
    if (!plainFirst) original = await readPlain(message, stats).catch(() => null);
    // Neither read worked: a real read error, e.g. an IMAP message not stored
    // offline while the server is unreachable.
    if (!original) throw error;
    if (!isEncrypted(original)) return counted(stats, original);
    // For PGP/MIME, Thunderbird throws "Error reading message" instead of
    // returning "fail", e.g. when the message is encrypted to a key it does not
    // have. The undecrypted tree is kept: only its plain text parts are
    // searched, and inline PGP blocks are removed before matching.
    return counted(stats, {
      ...original,
      decryptionStatus: "fail",
      failReason: "decryption error (no matching secret key, or the key could not be unlocked)",
      thunderbirdError: errorText(error),
    });
  }
  if (full.decryptionStatus === "fail") {
    // Returned (not thrown) when Thunderbird has no access to the keys, e.g.
    // its Primary Password is not unlocked, or decryption failed. A "fail"
    // tree has no parts; Thunderbird 140 also returns one for an inline PGP
    // block it cannot decrypt. The plain read, when there is one, keeps the
    // text around the block (searched without the block, see analyzeMessage()).
    const failReason = "Thunderbird could not decrypt it (keys locked or missing)";
    if (original) return counted(stats, { ...original, decryptionStatus: "fail", failReason });
    full.failReason = failReason;
  }
  return counted(stats, full);
}

/**
 * The read without decryption. Asks for the raw content where Thunderbird
 * offers it: Thunderbird then decodes no base64 (that of big attachments
 * costs most), and only the text parts are decoded here (decodeRawContent()).
 */
async function readPlain(message, stats) {
  const started = performance.now();
  try {
    if (rawPlainReads) {
      try {
        return decodeRawContent(await messenger.messages.getFull(message.id, { decrypt: false, decodeContent: false }));
      } catch (error) {
        if (!/decodeContent/.test(errorText(error))) throw error;
        // Reads made at the same time are all refused: said once.
        if (rawPlainReads) {
          rawPlainReads = false;
          log.info("This Thunderbird version cannot return the raw content of a message (decodeContent):"
            + " it decodes the attachments too when the text is read.", { thunderbirdError: errorText(error) });
        }
      }
    }
    return await messenger.messages.getFull(message.id, { decrypt: false });
  } finally {
    stats?.plainMs.push(performance.now() - started);
  }
}

/** A tree read without decryption that holds encrypted content. */
function isEncrypted(tree) {
  return tree.decryptionStatus === "skipped" || hasEncryptedContent(tree);
}

/** Counts the outcome of the read in `stats`, and returns the tree. */
function counted(stats, tree) {
  if (stats) stats.outcomes[tree.decryptionStatus === "success" || tree.decryptionStatus === "fail" ? tree.decryptionStatus : "none"]++;
  return tree;
}

/**
 * @typedef {object} Analysis what was read from one message
 * @property {object} full the (decrypted) MIME tree from getFull()
 * @property {string} subject the real subject (protected subject of encrypted mail)
 * @property {string} body the body text
 * @property {boolean} encrypted
 * @property {boolean} decrypted
 * @property {number} attachments how many attachments (attachmentNames.length)
 * @property {string[]} attachmentNames their names, see attachmentNames() in lib/body.js
 * @property {string} [failReason] why an encrypted message could not be decrypted
 */

/**
 * Reads (and decrypts) the message and extracts what the search matches:
 * the real subject, the body text and the names of the attachments.
 * @param {object} message MessageHeader
 * @param {ReadStats} [stats] receives the time of the reads and of the text
 *   extraction, the size of the message and the length of its text
 * @returns {Promise<Analysis>}
 */
export async function analyzeMessage(message, stats) {
  const readStarted = performance.now();
  const full = await readMessage(message, stats);
  const extractStarted = performance.now();
  const subject = extractSubject(full, message.subject);
  let body = await extractText(full, stats);
  const names = attachmentNames(full);
  const extracted = performance.now();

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
  if (stats) {
    stats.readMs.push(extractStarted - readStarted);
    stats.extractMs.push(extracted - extractStarted);
    stats.textChars.push(subject.length + body.length);
    if (Number.isFinite(message.size)) stats.sizes.push(message.size);
  }
  return { full, subject, body, encrypted, decrypted, attachments: names.length, attachmentNames: names, failReason };
}

/**
 * The texts record to store for a message just analyzed, or null when its
 * text must not be kept: an encrypted message that could not be decrypted
 * (its keys may be unlocked later), or one whose body is not downloaded.
 * Decrypted text is stored like plain text (TODO.md step 4).
 * @param {string|null} key messages key (keyOf() in lib/index-db.js)
 * @param {object} message MessageHeader
 * @param {Analysis} analysis
 */
export function textRecord(key, message, { subject, body, encrypted, decrypted, attachments, attachmentNames, failReason }) {
  if (!key || failReason || message.headersOnly) return null;
  return { key, v: EXTRACTOR_VERSION, subject, body, encrypted, decrypted, attachments, attachmentNames, indexedAt: Date.now() };
}

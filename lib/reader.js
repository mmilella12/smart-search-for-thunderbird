// Reading one message and extracting what the search matches. Owner: Person A.
// Used by the live search (lib/search.js, search page) and by the text index
// (lib/text-indexer.js, background page), so both extract exactly the same text.
import {
  EXTRACTOR_VERSION, countAttachments, extractSubject, extractText, hasEncryptedContent, hasInlinePgp, removePgpBlocks,
} from "./body.js";
import { errorText } from "./log.js";

/**
 * Reads the message, decrypting it only if it is encrypted. Returns the
 * (decrypted) tree, or for an encrypted message Thunderbird cannot decrypt,
 * the tree with decryptionStatus "fail" plus a `failReason`.
 * @param {object} message MessageHeader
 * @param {{decryptingReads: number}} [stats] counts the second reads
 */
export async function readMessage(message, stats) {
  // A plain read first: with decrypt: true Thunderbird also decodes every
  // attachment in memory, which is slow on big ones. Only encrypted messages
  // (about 1-2% of mail) get a second, decrypting read.
  let original = null;
  try {
    original = await messenger.messages.getFull(message.id, { decrypt: false });
    if (original.decryptionStatus !== "skipped" && !hasEncryptedContent(original)) return original;
  } catch {
    // Some malformed encrypted messages only fail the plain read (e.g. S/MIME
    // without smime-type): try the decrypting read before giving up.
  }

  if (stats) stats.decryptingReads++;
  try {
    const full = await messenger.messages.getFull(message.id, { decrypt: true });
    if (full.decryptionStatus === "fail") {
      // Returned (not thrown) when Thunderbird has no access to the keys, e.g.
      // its Primary Password is not unlocked, or decryption failed.
      full.failReason = "Thunderbird could not decrypt it (keys locked or missing)";
    }
    return full;
  } catch (error) {
    // Neither read worked: a real read error, e.g. an IMAP message not stored
    // offline while the server is unreachable.
    if (!original) throw error;
    // For PGP/MIME, Thunderbird throws "Error reading message" instead of
    // returning "fail", e.g. when the message is encrypted to a key it does not
    // have. The undecrypted tree is kept: only its plain text parts are
    // searched, and inline PGP blocks are removed before matching.
    return {
      ...original,
      decryptionStatus: "fail",
      failReason: "decryption error (no matching secret key, or the key could not be unlocked)",
      thunderbirdError: errorText(error),
    };
  }
}

/**
 * @typedef {object} Analysis what was read from one message
 * @property {object} full the (decrypted) MIME tree from getFull()
 * @property {string} subject the real subject (protected subject of encrypted mail)
 * @property {string} body the body text
 * @property {boolean} encrypted
 * @property {boolean} decrypted
 * @property {number} attachments see countAttachments() in lib/body.js
 * @property {string} [failReason] why an encrypted message could not be decrypted
 */

/**
 * Reads (and decrypts) the message and extracts what the search matches:
 * the real subject, the body text and the number of attachments.
 * @param {object} message MessageHeader
 * @param {{decryptingReads: number, readMs: number[], extractMs: number[], textChars: number[]}} [stats]
 *   receives the time of the reads and of the text extraction, and the length of the text
 * @returns {Promise<Analysis>}
 */
export async function analyzeMessage(message, stats) {
  const readStarted = performance.now();
  const full = await readMessage(message, stats);
  const extractStarted = performance.now();
  const subject = extractSubject(full, message.subject);
  let body = await extractText(full);
  const attachments = countAttachments(full);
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
  }
  return { full, subject, body, encrypted, decrypted, attachments, failReason };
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
export function textRecord(key, message, { subject, body, encrypted, decrypted, attachments, failReason }) {
  if (!key || failReason || message.headersOnly) return null;
  return { key, v: EXTRACTOR_VERSION, subject, body, encrypted, decrypted, attachments, indexedAt: Date.now() };
}

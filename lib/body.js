// Message text extraction. Owner: Person A.
//
// Everything here works on the MessagePart tree returned by
// messenger.messages.getFull(id, {decrypt: true}). For an OpenPGP or S/MIME
// message that Thunderbird could decrypt, that tree is the *decrypted*
// content, so encrypted mail is handled exactly like plain mail.

import { log } from "./log.js";

// Outer subjects that encrypting clients put in place of the real one.
// Thunderbird uses "...", others use "[...]", "Encrypted Message" or "p≡p".
const PLACEHOLDER = /^\s*(\.\.\.|…|\[\.\.\.\]|encrypted message|p≡p|pEp)\s*$/i;
const isPlaceholderOrEmpty = (subject) => !subject?.trim() || PLACEHOLDER.test(subject);

/** True if the subject is one that encrypting clients use to hide the real one. */
export function isPlaceholderSubject(subject) {
  return PLACEHOLDER.test(subject ?? "");
}

/**
 * Returns the readable body text of the message (all inline text parts).
 * In multipart/alternative it prefers text/plain and falls back to text/html
 * converted to text. Attachments are skipped.
 * @param {object} fullMessage root MessagePart (with nested .parts)
 * @returns {Promise<string>}
 */
export async function extractText(fullMessage) {
  const parts = [];
  collectTextParts(fullMessage, parts);
  const texts = await Promise.all(parts.map((p) => (p.html ? htmlToText(p.content) : p.content)));
  return texts.filter((t) => t.trim()).join("\n\n");
}

/**
 * Returns the real subject of the message.
 * Encrypted messages usually carry a placeholder subject ("...") outside and
 * the real one in "protected headers" inside the encrypted part, so the
 * subject is looked for there first.
 * @param {object} fullMessage root MessagePart from getFull()
 * @param {string} headerSubject message.subject from the MessageHeader
 * @returns {string}
 */
export function extractSubject(fullMessage, headerSubject = "") {
  const nested = [];
  collectNestedSubjects(fullMessage, 0, nested);
  nested.sort((a, b) => b.depth - a.depth); // protected headers are the innermost ones
  const candidates = [...nested.map((n) => n.subject), firstHeader(fullMessage, "subject"), headerSubject];
  return candidates.find((s) => !isPlaceholderOrEmpty(s)) ?? headerSubject ?? "";
}

const PGP_BLOCK = /-----BEGIN PGP MESSAGE-----[\s\S]*?(?:-----END PGP MESSAGE-----|$)/g;

/**
 * Detects an inline PGP block (armored ciphertext in the text). getFull()
 * decrypts inline PGP too, so a block still present after decryption is one
 * Thunderbird could not decrypt.
 * @param {string} text
 */
export function hasInlinePgp(text) {
  return text.includes("-----BEGIN PGP MESSAGE-----");
}

const ENCRYPTED_TYPES = new Set(["multipart/encrypted", "application/pkcs7-mime", "application/x-pkcs7-mime"]);

/**
 * True if a message read without decryption has an encrypted part or an
 * inline PGP block. Thunderbird reports most of these itself (decryptionStatus
 * "skipped"); this also catches layouts its detection misses in some 128.x
 * versions (e.g. a PGP/MIME payload marked as attachment, x-pkcs7-mime).
 * @param {object} part root MessagePart from getFull(id, {decrypt: false})
 */
export function hasEncryptedContent(part) {
  if (ENCRYPTED_TYPES.has(mimeType(part))) return true;
  if (typeof part.body === "string" && hasInlinePgp(part.body)) return true;
  return (part.parts ?? []).some(hasEncryptedContent);
}

/**
 * Removes the inline PGP blocks, keeping the plain text around them, so the
 * search does not match random letters of the ciphertext.
 * @param {string} text
 */
export function removePgpBlocks(text) {
  return text.replace(PGP_BLOCK, " ");
}

/**
 * A readable outline of the MIME tree returned by getFull(), one line per
 * part, for the log. Shows which parts carry text (and how much), which are
 * attachments, and which parts the search reads.
 *   message/rfc822 · decryption: success
 *     multipart/mixed
 *       text/plain · 1234 chars of text · searched
 * @param {object} fullMessage root MessagePart from getFull()
 * @returns {string}
 */
export function describeStructure(fullMessage) {
  const searched = [];
  collectTextParts(fullMessage, searched);
  const searchedParts = new Set(searched.map((p) => p.part));
  const lines = [];
  const walk = (part, depth) => {
    const info = [part.contentType || "(no content type)"];
    if (depth === 0 && part.decryptionStatus) info.push(`decryption: ${part.decryptionStatus}`);
    if (typeof part.body === "string") info.push(`${part.body.length} chars of text`);
    if (part.name !== undefined) info.push(`attachment "${part.name}"`);
    const ct = firstHeader(part, "content-type") ?? "";
    if (/protected-headers/i.test(ct)) info.push("protected headers");
    const subject = depth > 0 && firstHeader(part, "subject");
    if (subject) info.push(`subject: "${subject}"`);
    if (searchedParts.has(part)) info.push("searched");
    lines.push("  ".repeat(depth) + info.join(" · "));
    for (const child of part.parts ?? []) walk(child, depth + 1);
  };
  walk(fullMessage, 0);
  if (!fullMessage.parts?.length) lines.push("  (no parts: Thunderbird returned no content)");
  return lines.join("\n");
}

function collectNestedSubjects(part, depth, out) {
  for (const child of part.parts ?? []) {
    // An attached or forwarded email has its own subject, which is not ours.
    if (mimeType(child) === "message/rfc822") continue;
    const subject = firstHeader(child, "subject");
    if (subject) out.push({ subject, depth: depth + 1 });
    collectNestedSubjects(child, depth + 1, out);
  }
}

function collectTextParts(part, out) {
  if (isAttachment(part)) return;
  const type = mimeType(part);
  if (type === "text/plain" || type === "text/html") {
    if (typeof part.body === "string") out.push({ html: type === "text/html", content: part.body, part });
    return;
  }
  const children = part.parts ?? [];
  if (type === "multipart/alternative") {
    // Several versions of the same content: use only one of them.
    const versions = children
      .map((child) => {
        const found = [];
        collectTextParts(child, found);
        return found;
      })
      .filter((found) => found.some((p) => p.content.trim()));
    const chosen = versions.find((found) => found.every((p) => !p.html)) ?? versions.at(-1);
    if (chosen) out.push(...chosen);
    return;
  }
  for (const child of children) collectTextParts(child, out);
}

function isAttachment(part) {
  return /^\s*attachment/i.test(firstHeader(part, "content-disposition") ?? "");
}

function mimeType(part) {
  return (part.contentType ?? "").split(";")[0].trim().toLowerCase();
}

function firstHeader(part, name) {
  return part.headers?.[name]?.[0];
}

async function htmlToText(html) {
  // Thunderbird's own converter (TB 137+) handles every HTML quirk.
  if (globalThis.messenger?.messengerUtilities?.convertToPlainText) {
    try {
      return await messenger.messengerUtilities.convertToPlainText(html);
    } catch (error) {
      log.warn("Thunderbird could not convert an HTML part to text, using the built-in fallback", { error: String(error) });
    }
  }
  return htmlToTextFallback(html);
}

function htmlToTextFallback(html) {
  // DOMParser documents are inert: no scripts run and nothing is loaded.
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, template, head").forEach((n) => n.remove());
  // Keep words from adjacent blocks apart ("<p>foo</p><p>bar</p>" is not "foobar").
  doc.querySelectorAll("br, p, div, li, tr, td, th, h1, h2, h3, h4, h5, h6, blockquote, pre, table")
    .forEach((n) => n.after("\n"));
  return doc.body?.textContent ?? "";
}

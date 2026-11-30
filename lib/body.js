// Message text extraction. Owner: Person A.
//
// Everything here works on the MessagePart tree returned by
// messenger.messages.getFull(id, {decrypt: true}). For an OpenPGP or S/MIME
// message that Thunderbird could decrypt, that tree is the *decrypted*
// content, so encrypted mail is handled exactly like plain mail.

// Outer subjects that encrypting clients put in place of the real one.
// Thunderbird uses "...", others use "[...]" or "Encrypted Message".
const PLACEHOLDER_SUBJECT = /^\s*(\.\.\.|…|\[\.\.\.\]|encrypted message)?\s*$/i;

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
  return candidates.find((s) => s && !PLACEHOLDER_SUBJECT.test(s)) ?? headerSubject ?? "";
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

/**
 * Removes the inline PGP blocks, keeping the plain text around them, so the
 * search does not match random letters of the ciphertext.
 * @param {string} text
 */
export function removePgpBlocks(text) {
  return text.replace(PGP_BLOCK, " ");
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
    if (typeof part.body === "string") out.push({ html: type === "text/html", content: part.body });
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
      console.warn("convertToPlainText failed, using the fallback", error);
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

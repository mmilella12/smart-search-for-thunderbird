// Message text extraction. Owner: Person A.
//
// Everything here works on the MessagePart tree returned by
// messenger.messages.getFull(id, {decrypt: true}). For an OpenPGP or S/MIME
// message that Thunderbird could decrypt, that tree is the *decrypted*
// content, so encrypted mail is handled exactly like plain mail.

import { log } from "./log.js";

/**
 * Version of the text extraction (extractText, extractSubject,
 * attachmentNames). The text index stores it with every text: raise it when
 * a change here changes what is extracted, and the background page extracts
 * the stored texts again (lib/text-indexer.js), except those that
 * upgradeTextRecord() can complete without reading the message.
 * 2: the names of the attachments (attachmentNames) are stored too.
 * 3: images shown in the HTML text, OpenPGP keys and vCards are no longer
 *    attachments (as Thunderbird's paperclip, see attachmentNames).
 * 4: calendar invitations (invite.ics) are no longer attachments.
 */
export const EXTRACTOR_VERSION = 4;

/**
 * How a stored text of version v becomes one of version v + 1 without
 * reading the message again, when it can (null: the message must be read).
 * A version that changes the text itself has no entry here.
 */
const UPGRADES = {
  // 2 added attachmentNames, nothing else: a text without attachments has no names to find.
  1: (record) => (record.attachments === 0 ? { ...record, attachmentNames: [] } : null),
  // 3 and 4 only stopped counting some attachments: a text without attachments stays the same.
  2: (record) => (record.attachments === 0 ? record : null),
  3: (record) => (record.attachments === 0 ? record : null),
};

/**
 * Completes a texts record extracted by an older version, if that does not
 * need the message (UPGRADES).
 * @param {object} record texts record ({key, v, subject, body, ...})
 * @returns {object|null} the record at EXTRACTOR_VERSION, or null if the message must be read again
 */
export function upgradeTextRecord(record) {
  if (!Number.isInteger(record?.v) || record.v > EXTRACTOR_VERSION) return null;
  let upgraded = record;
  for (let v = record.v; v < EXTRACTOR_VERSION; v++) {
    const next = UPGRADES[v]?.(upgraded);
    if (!next) return null;
    upgraded = { ...next, v: v + 1 };
  }
  return upgraded;
}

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
 * @param {{htmlParts: number}} [stats] counts the HTML parts converted to text
 * @returns {Promise<string>}
 */
export async function extractText(fullMessage, stats) {
  const parts = [];
  collectTextParts(fullMessage, parts);
  if (stats) stats.htmlParts += parts.filter((p) => p.html).length;
  const texts = await Promise.all(parts.map((p) => (p.html ? htmlToText(p.content) : p.content)));
  return texts.filter((t) => t.trim()).join("\n\n");
}

/**
 * Turns a tree read with getFull(id, {decodeContent: false}) into the tree
 * getFull() returns by default, decoding only what the search reads: the
 * text parts that are not attachments get their `body`, and every `rawBody`
 * is dropped. Thunderbird then no longer decodes the base64 of attachments
 * only to drop it (lib/reader.js). Decodes exactly as Thunderbird does
 * (jsmime): base64 or quoted-printable, then the charset of the part with
 * TextDecoder; without a charset (or with one TextDecoder does not know) the
 * bytes are kept as they are, one character each.
 * @param {object} fullMessage root MessagePart, changed in place
 * @returns {object} the same MessagePart
 */
export function decodeRawContent(fullMessage) {
  const walk = (part) => {
    if (typeof part.rawBody === "string") {
      // Thunderbird gives `body` only to non-empty text parts that are not
      // attachments (only attachments have a `name`).
      if (part.rawBody && part.name === undefined && mediaType(part) === "text") part.body = decodeBody(part);
      delete part.rawBody;
    }
    for (const child of part.parts ?? []) walk(child);
  };
  walk(fullMessage);
  return fullMessage;
}

/** The text of a part read raw: transfer encoding first, then the charset. */
function decodeBody(part) {
  const encoding = (firstHeader(part, "content-transfer-encoding") ?? "").trim().toLowerCase();
  let bytes = part.rawBody; // a binary string: one character per byte
  if (encoding === "base64") bytes = decodeBase64(bytes);
  else if (encoding === "quoted-printable") bytes = decodeQuotedPrintable(bytes);
  const charset = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(firstHeader(part, "content-type") ?? "");
  const label = charset?.[1] ?? charset?.[2] ?? "";
  if (!label) return bytes;
  let decoder;
  try {
    decoder = new TextDecoder(label);
  } catch {
    return bytes; // a charset TextDecoder does not know
  }
  const array = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) array[i] = bytes.charCodeAt(i);
  return decoder.decode(array);
}

/**
 * As jsmime's decode_base64: other characters and stray "=" are ignored. Throws
 * on invalid padding ("A==="), where Thunderbird's own read throws too.
 */
function decodeBase64(text) {
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, "").replace(/=+([A-Za-z0-9+/])/g, "$1");
  return atob(clean.slice(0, clean.length - (clean.length % 4)).replace(/(====)+$/g, ""));
}

/** As jsmime's decode_qp: =XX becomes the byte, "=" before a line break joins the lines. */
function decodeQuotedPrintable(text) {
  return text.replace(/=([0-9A-F][0-9A-F]|[ \t]*(\r\n|[\r\n]|$))/gi,
    (match, code) => (code.trim().length === 0 ? "" : String.fromCharCode(parseInt(code, 16))));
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

// Leaf parts that are not attachments: signatures, the PGP/MIME version part
// and S/MIME ciphertext; and the files that Thunderbird does not count for the
// paperclip of the message list, OpenPGP keys and vCards (msgHdrView.js,
// markHasAttachments() in onEndMsgDownload()).
const NOT_ATTACHMENTS = new Set([
  "application/pgp-signature", "application/pkcs7-signature", "application/x-pkcs7-signature",
  "application/pgp-encrypted", "application/pkcs7-mime", "application/x-pkcs7-mime",
  "application/pgp-keys", "text/vcard", "text/x-vcard",
]);

// Calendar invitations (invite.ics): Thunderbird shows them as an invitation,
// not as a file. Its paperclip does count them; the search does not.
const CALENDAR_TYPES = new Set(["text/calendar", "application/ics"]);
const isCalendar = (part) => CALENDAR_TYPES.has(mimeType(part)) || /\.ics\s*$/i.test(part.name ?? "");

/**
 * The names of the attachments in the MIME tree from getFull(), as
 * Thunderbird's paperclip in the message list counts them: files (parts with
 * a file name or "Content-Disposition: attachment") and attached emails. Not
 * attachments: the text parts read as the body, the images the HTML shows in
 * the text (embeddedParts()), signatures, OpenPGP keys, vCards, and the
 * ciphertext of a message that was not decrypted; nor, unlike Thunderbird's
 * paperclip, calendar invitations (invite.ics). For a decrypted message,
 * the tree is the decrypted content, so its attachments are listed too. The
 * name is the one Thunderbird decoded (part.name); without one, "Attached
 * email" or "Unnamed attachment".
 * Thunderbird's own `name` is not enough: getFull() gives one to signatures,
 * ciphertext and images in the text too, and not the same in 128 and 140.
 * @param {object} fullMessage root MessagePart from getFull()
 * @returns {string[]} in the order of the message
 */
export function attachmentNames(fullMessage) {
  const body = [];
  collectTextParts(fullMessage, body);
  const bodyParts = new Set(body.map((p) => p.part));
  const embedded = new Set();
  const names = [];
  const nameOf = (part, fallback) => (typeof part.name === "string" && part.name.trim()) || fallback;
  const walk = (part, depth) => {
    const type = mimeType(part);
    if (type === "multipart/encrypted") return; // not decrypted: its content is unknown
    const children = part.parts ?? [];
    if (depth > 0 && type === "message/rfc822" && (part.name || isAttachment(part))) {
      names.push(nameOf(part, "Attached email")); // one attachment, whatever is inside it
      return;
    }
    if (children.length) {
      if (type === "multipart/related") for (const child of embeddedParts(part)) embedded.add(child);
      for (const child of children) walk(child, depth + 1);
      return;
    }
    if (depth === 0 || bodyParts.has(part) || embedded.has(part) || NOT_ATTACHMENTS.has(type) || isCalendar(part)) return;
    if (part.name || isAttachment(part)) names.push(nameOf(part, "Unnamed attachment"));
  };
  walk(fullMessage, 0);
  return names;
}

/**
 * The parts of a multipart/related that its HTML shows through a cid: URL:
 * images in the text, the logo of a signature. Thunderbird does not list them
 * as attachments (mimemrel.cpp: dontShowAsAttachment), except text files with
 * a name. Images that the HTML does not show are attachments.
 * @param {object} related a multipart/related MessagePart
 * @returns {object[]} its child parts that are shown
 */
function embeddedParts(related) {
  const shown = new Set();
  const scan = (part) => {
    if (mimeType(part) === "text/html" && typeof part.body === "string") {
      for (const [, url] of part.body.matchAll(/\bcid:([^"'\s>)]+)/gi)) shown.add(contentId(url));
    }
    for (const child of part.parts ?? []) scan(child);
  };
  scan(related);
  return (related.parts ?? []).filter((child) => {
    const id = contentId(firstHeader(child, "content-id") ?? "");
    return id !== "" && shown.has(id) && !(child.name && mediaType(child) === "text");
  });
}

/** A Content-ID or the id of a cid: URL (RFC 2392: URL-encoded, without <>), to compare them. */
function contentId(value) {
  let id = value.trim();
  try {
    id = decodeURIComponent(id);
  } catch {
    // not URL-encoded: compare it as it is
  }
  return id.replace(/^<|>$/g, "").trim().toLowerCase();
}

/**
 * The number of attachments (attachmentNames()).
 * @param {object} fullMessage root MessagePart from getFull()
 * @returns {number}
 */
export function countAttachments(fullMessage) {
  return attachmentNames(fullMessage).length;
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

/** "text" for text/plain; Thunderbird takes a part without a type as text/plain. */
function mediaType(part) {
  return (mimeType(part) || "text/plain").split("/")[0];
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

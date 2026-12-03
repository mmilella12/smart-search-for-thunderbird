// decodeRawContent() (lib/body.js): a tree read with getFull(id, {decodeContent: false})
// becomes the tree Thunderbird returns by default, decoding only the text parts
// exactly as Thunderbird's jsmime does (tasks/indexing-real-profile-plan.md, point 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import "../helpers/silence-console.mjs";

const { decodeRawContent, extractText, countAttachments, hasEncryptedContent } = await import(new URL("../../lib/body.js", import.meta.url));

/** A binary string (one character per byte) of the UTF-8 bytes of `text`, as Thunderbird's rawBody. */
const utf8Bytes = (text) => String.fromCharCode(...new TextEncoder().encode(text));
const base64 = (text) => Buffer.from(text, "utf8").toString("base64");
const part = (contentType, headers, rawBody, extra = {}) => ({
  contentType: contentType.split(";")[0], headers: { "content-type": [contentType], ...headers }, rawBody, ...extra,
});
const root = (...parts) => ({ contentType: "message/rfc822", decryptionStatus: "none", headers: {}, parts });

test("base64 text part in UTF-8", () => {
  const tree = decodeRawContent(root(part("text/plain; charset=utf-8", { "content-transfer-encoding": ["base64"] },
    `${base64("Il caffè è pronto, la riunione è alle 10:30.").replace(/(.{20})/g, "$1\r\n")}\r\n`)));
  assert.equal(tree.parts[0].body, "Il caffè è pronto, la riunione è alle 10:30.");
  assert.equal("rawBody" in tree.parts[0], false);
});

test("quoted-printable: =XX bytes, soft line breaks, lowercase hex, UTF-8", () => {
  const raw = "Caff=C3=A8 =c3=a8 pronto, una riga lunga che conti=\r\nnua qui.\r\nfine=20riga  =\r\n\r\nultima";
  const tree = decodeRawContent(root(part('text/plain; charset="UTF-8"', { "content-transfer-encoding": ["quoted-printable"] }, raw)));
  assert.equal(tree.parts[0].body, "Caffè è pronto, una riga lunga che continua qui.\r\nfine riga  \r\nultima");
});

test("8bit text in ISO-8859-1 and windows-1252 (TextDecoder labels)", () => {
  const latin1 = "Perch\xe9 il caff\xe8 costa 2\x80"; // \x80 is € in windows-1252, which ISO-8859-1 maps to
  const tree = decodeRawContent(root(
    part("text/plain; charset=iso-8859-1", { "content-transfer-encoding": ["8bit"] }, latin1),
    part("text/plain; charset=windows-1252", {}, latin1),
  ));
  assert.equal(tree.parts[0].body, "Perché il caffè costa 2€");
  assert.equal(tree.parts[1].body, "Perché il caffè costa 2€");
});

test("no charset, or one TextDecoder does not know: the bytes stay as they are (as jsmime)", () => {
  const raw = utf8Bytes("caffè");
  const tree = decodeRawContent(root(part("text/plain", {}, raw), part("text/plain; charset=x-no-such-charset", {}, raw)));
  assert.equal(tree.parts[0].body, raw);
  assert.equal(tree.parts[1].body, raw);
  assert.notEqual(raw, "caffè");
});

test("a part without a content type is text/plain", () => {
  const tree = decodeRawContent(root({ contentType: "", headers: {}, rawBody: "plain words" }));
  assert.equal(tree.parts[0].body, "plain words");
});

test("transfer encoding and charset written in odd ways", () => {
  const tree = decodeRawContent(root(part('text/html; format=flowed; CHARSET = "utf-8" ; delsp=yes',
    { "content-transfer-encoding": ["  BASE64 "] }, base64("<p>più</p>"))));
  assert.equal(tree.parts[0].body, "<p>più</p>");
});

test("base64 as jsmime: other characters and stray '=' ignored, extra characters at the end dropped", () => {
  const encoded = base64("abcdefghi"); // YWJjZGVmZ2hp
  const messy = `${encoded.slice(0, 4)}=\r\n${encoded.slice(4, 8)} * ${encoded.slice(8)}Q`; // "=" inside, junk, one extra char
  const tree = decodeRawContent(root(part("text/plain; charset=utf-8", { "content-transfer-encoding": ["base64"] }, messy)));
  assert.equal(tree.parts[0].body, "abcdefghi");
});

test("base64 with invalid padding throws, as Thunderbird's own read does", () => {
  assert.throws(() => decodeRawContent(root(part("text/plain", { "content-transfer-encoding": ["base64"] }, "A==="))));
});

test("attachments, non-text parts and empty parts get no body; every rawBody is dropped", () => {
  const tree = decodeRawContent(root({
    contentType: "multipart/mixed", headers: { "content-type": ['multipart/mixed; boundary="b"'] }, rawBody: "",
    parts: [
      part("text/plain; charset=utf-8", {}, "the body"),
      part("text/plain; charset=utf-8", { "content-disposition": ["attachment; filename=notes.txt"] }, "", { name: "notes.txt" }),
      part("text/plain; charset=utf-8", {}, "short data kept for the encryption check", { name: "named.txt" }),
      part("application/pdf", { "content-transfer-encoding": ["base64"] }, "", { name: "invoice.pdf" }),
      part("image/png", { "content-transfer-encoding": ["base64"] }, "iVBORw0KGgo="),
      part("text/plain; charset=utf-8", {}, ""),
    ],
  }));
  const container = tree.parts[0];
  const [body, attached, named, pdf, image, empty] = container.parts;
  assert.equal(body.body, "the body");
  for (const p of [container, body, attached, named, pdf, image, empty]) assert.equal("rawBody" in p, false);
  for (const p of [container, attached, named, pdf, image, empty]) assert.equal("body" in p, false);
});

test("the decoded tree reads like Thunderbird's default one: text, attachments, inline PGP", async () => {
  const pgp = "-----BEGIN PGP MESSAGE-----\r\n\r\nhQEMA1234\r\n-----END PGP MESSAGE-----\r\n";
  const raw = root({
    contentType: "multipart/mixed", headers: { "content-type": ['multipart/mixed; boundary="b"'] }, rawBody: "",
    parts: [
      {
        contentType: "multipart/alternative", headers: { "content-type": ['multipart/alternative; boundary="c"'] }, rawBody: "",
        parts: [
          part("text/plain; charset=utf-8", { "content-transfer-encoding": ["quoted-printable"] }, "la fattura =C3=A8 allegata"),
          part("text/html; charset=utf-8", {}, "<p>la fattura è allegata</p>"),
        ],
      },
      part("application/pdf", { "content-disposition": ['attachment; filename="f.pdf"'] }, "", { name: "f.pdf" }),
    ],
  });
  const decoded = decodeRawContent(raw);
  assert.equal(await extractText(decoded), "la fattura è allegata");
  assert.equal(countAttachments(decoded), 1);
  assert.equal(hasEncryptedContent(decoded), false);
  // An inline PGP block inside a base64 text part: Thunderbird cannot see it in the raw tree, the decoded tree shows it.
  const hidden = root(part("text/plain; charset=utf-8", { "content-transfer-encoding": ["base64"] }, base64(pgp)));
  assert.equal(hasEncryptedContent(hidden), false);
  assert.equal(hasEncryptedContent(decodeRawContent(hidden)), true);
});

test("a tree that has no rawBody (option not applied) is left as it is", () => {
  const tree = root(part("text/plain", {}, undefined, { body: "already decoded" }));
  delete tree.parts[0].rawBody;
  assert.equal(decodeRawContent(tree).parts[0].body, "already decoded");
});

test("the HTML parts converted are counted in stats", async () => {
  const tree = root(
    { contentType: "text/html", headers: {}, body: "<p>one</p>" },
    { contentType: "text/plain", headers: {}, body: "two" },
  );
  globalThis.messenger = { messengerUtilities: { convertToPlainText: async (html) => html.replace(/<[^>]+>/g, "") } };
  const stats = { htmlParts: 0 };
  assert.equal(await extractText(tree, stats), "one\n\ntwo");
  assert.equal(stats.htmlParts, 1);
  delete globalThis.messenger;
});

// lib/body.js: text, subject and attachments of the MIME tree from getFull().
import "../helpers/silence-console.mjs";
import { afterEach, beforeEach, suite, test } from "node:test";
import assert from "node:assert/strict";
import {
  EXTRACTOR_VERSION, attachmentNames, countAttachments, describeStructure, extractSubject, extractText, hasEncryptedContent, hasInlinePgp,
  isPlaceholderSubject, removePgpBlocks, upgradeTextRecord,
} from "../../lib/body.js";
import { log } from "../../lib/log.js";
import { createFakeThunderbird } from "../helpers/fake-thunderbird.mjs";
import {
  PGP_BLOCK, alternative, attachment, html, message, mixed, multipart, part, pgpEncrypted, protectedHeaders, text,
} from "../helpers/mime.mjs";

/** An image of a multipart/related, as clients send it for the HTML: inline, with a Content-ID. */
const inlineImagePart = (name, id) => part("image/png", {
  name, headers: { "content-id": id.startsWith("<") ? id : `<${id}>`, "content-disposition": `inline; filename="${name}"` },
});

suite("extractText", () => {
  let converted;
  beforeEach(() => {
    converted = [];
    const tb = createFakeThunderbird().install();
    tb.messenger.messengerUtilities.convertToPlainText = async (source) => {
      converted.push(source);
      return source.replace(/<[^>]*>/g, "");
    };
  });
  afterEach(() => {
    delete globalThis.messenger;
    delete globalThis.DOMParser;
  });

  test("the inline text parts, joined by a blank line; empty ones are left out", async () => {
    assert.equal(await extractText(message([text("Hello")])), "Hello");
    assert.equal(await extractText(message([mixed(text("first"), text("  \n "), text("second"), part("image/png", { name: "a.png" }))])),
      "first\n\nsecond");
    assert.equal(await extractText(message([])), "");
    assert.equal(await extractText(message([part("text/plain")])), "", "a text part without a body");
    assert.equal(await extractText(message([part("TEXT/Plain; charset=utf-8", { body: "typed" })])), "typed", "content type parameters and case");
  });

  test("multipart/alternative: the plain version when it has text", async () => {
    assert.equal(await extractText(message([alternative(text("plain words"), html("<p>html words</p>"))])), "plain words");
    assert.deepEqual(converted, [], "the HTML version is not even converted");
  });

  test("multipart/alternative: the HTML version when the plain one is empty or missing", async () => {
    assert.equal(await extractText(message([alternative(text("  \n"), html("<p>rich</p>"))])), "rich");
    assert.equal(await extractText(message([alternative(html("<b>only html</b>"))])), "only html");
    assert.deepEqual(converted, ["<p>rich</p>", "<b>only html</b>"]);
  });

  test("multipart/alternative: of several HTML versions, the last (richest) one", async () => {
    const related = multipart("related", [html("<b>with images</b>"), part("image/png", { name: "logo.png" })]);
    assert.equal(await extractText(message([alternative(html("<b>simple</b>"), related)])), "with images");
  });

  test("text attached as a file is not searched, inline text is", async () => {
    const tree = message([mixed(
      text("the body"),
      attachment("text/plain", "notes.txt", { body: "secret notes" }),
      text("inline part", { headers: { "content-disposition": "inline" } }),
      multipart("mixed", [text("inside an attached part")], { headers: { "content-disposition": "  Attachment" } }),
    )]);
    assert.equal(await extractText(tree), "the body\n\ninline part");
  });

  test("HTML outside multipart/alternative goes through Thunderbird's converter", async () => {
    assert.equal(await extractText(message([mixed(text("plain"), html("<i>html</i>"))])), "plain\n\nhtml");
    assert.deepEqual(converted, ["<i>html</i>"]);
  });

  test("the converter fails: a warning, then the built-in fallback (DOMParser)", async () => {
    globalThis.messenger.messengerUtilities.convertToPlainText = async () => {
      throw new Error("conversion exploded");
    };
    const parsed = [];
    globalThis.DOMParser = class {
      parseFromString(source, type) {
        parsed.push([source, type]);
        return { querySelectorAll: () => [], body: { textContent: `fallback of ${source}` } };
      }
    };
    const before = log.entries().length;
    assert.equal(await extractText(message([html("<p>x</p>")])), "fallback of <p>x</p>");
    assert.deepEqual(parsed, [["<p>x</p>", "text/html"]]);
    const added = log.entries().slice(before);
    assert.equal(added.length, 1);
    assert.equal(added[0].level, "warn");
    assert.match(added[0].details.error, /conversion exploded/);
  });

  test("without Thunderbird's converter (before 137): the fallback, no warning", async () => {
    delete globalThis.messenger;
    globalThis.DOMParser = class {
      parseFromString(source) {
        return { querySelectorAll: () => [], body: { textContent: source.toUpperCase() } };
      }
    };
    const before = log.entries().length;
    assert.equal(await extractText(message([html("abc")])), "ABC");
    assert.equal(log.entries().length, before);
  });
});

suite("extractSubject", () => {
  test("the header subject when there is nothing better", () => {
    assert.equal(extractSubject(message([text("x")]), "Hello"), "Hello");
    assert.equal(extractSubject(message([text("x")], { subject: "From the tree" }), "Hello"), "From the tree");
    assert.equal(extractSubject(message([text("x")])), "");
  });

  test("protected headers: the real subject of an encrypted message", () => {
    const tree = message([protectedHeaders("The real subject", [text("secret")])], { subject: "...", decryptionStatus: "success" });
    assert.equal(extractSubject(tree, "..."), "The real subject");
  });

  test("the innermost subject wins; a placeholder inside is skipped", () => {
    const deep = message([multipart("mixed", [multipart("mixed", [protectedHeaders("Innermost", [text("x")])])], {
      headers: { subject: "Outer wrapper" },
    })]);
    assert.equal(extractSubject(deep, "..."), "Innermost");
    const placeholderInside = message([multipart("mixed", [protectedHeaders("...", [text("x")])], { headers: { subject: "Middle" } })]);
    assert.equal(extractSubject(placeholderInside, "..."), "Middle");
  });

  test("the subject of a forwarded or attached email is not ours", () => {
    const forwarded = part("message/rfc822", { headers: { subject: "Forwarded subject" }, parts: [text("old mail")] });
    const tree = message([mixed(text("see below"), forwarded)], { subject: "..." });
    assert.equal(extractSubject(tree, "..."), "...", "only placeholders: the header subject as it is");
    const nested = part("message/rfc822", { parts: [protectedHeaders("Inside the forward", [text("x")])] });
    assert.equal(extractSubject(message([mixed(text("fwd"), nested)]), "Mine"), "Mine");
  });

  test("placeholders of encrypting clients are skipped", () => {
    for (const placeholder of ["...", "…", "[...]", "Encrypted Message", "encrypted message", "p≡p", "pEp", "  ...  ", ""]) {
      const tree = message([protectedHeaders(placeholder, [text("x")])], { subject: placeholder });
      assert.equal(extractSubject(tree, "Header subject"), "Header subject", JSON.stringify(placeholder));
    }
    assert.equal(extractSubject(message([text("x")], { subject: "..." }), "Encrypted Message"), "Encrypted Message",
      "all placeholders: the header subject");
  });

  test("isPlaceholderSubject", () => {
    for (const subject of ["...", " … ", "[...]", "Encrypted Message", "ENCRYPTED MESSAGE", "p≡p", "pEp", "PEP"]) {
      assert.ok(isPlaceholderSubject(subject), subject);
    }
    for (const subject of ["", null, undefined, "Re: ...", "....", "Encrypted Message!", "Hello"]) {
      assert.ok(!isPlaceholderSubject(subject), String(subject));
    }
  });
});

suite("countAttachments", () => {
  test("files, not body parts or signatures; attached emails count once (ported)", () => {
    const plain = message([text("hi")]);
    assert.equal(countAttachments(plain), 0);
    const mixedTree = message([mixed(
      alternative(text("a"), html("<p>a</p>")),
      attachment("application/pdf", "invoice.pdf"),
      attachment("text/plain", "notes.txt", { body: "n" }),
      part("application/pkcs7-signature", { name: "smime.p7s" }),
    )]);
    assert.equal(countAttachments(mixedTree), 2);
    assert.equal(countAttachments(message([pgpEncrypted()])), 0);
    const forwarded = message([mixed(
      text("see below"),
      part("message/rfc822", { name: "fwd.eml", headers: { "content-disposition": "attachment" }, parts: [text("x"), part("image/png", { name: "a.png" })] }),
    )]);
    assert.equal(countAttachments(forwarded), 1);
    const inlineImage = message([multipart("related", [html('<img src="cid:logo@x">'), inlineImagePart("logo.png", "logo@x")])]);
    assert.equal(countAttachments(inlineImage), 0, "an image the HTML shows in the text");
  });

  test("signatures are not attachments, even with a file name", () => {
    for (const type of ["application/pgp-signature", "application/pkcs7-signature", "application/x-pkcs7-signature"]) {
      const signed = message([multipart("signed", [text("signed text"), attachment(type, "signature.asc")])]);
      assert.equal(countAttachments(signed), 0, type);
    }
  });

  test("the PGP/MIME version part and S/MIME ciphertext are not attachments", () => {
    assert.equal(countAttachments(message([mixed(text("x"), attachment("application/pgp-encrypted", "version.asc"))])), 0);
    assert.equal(countAttachments(message([attachment("application/pkcs7-mime", "smime.p7m")])), 0);
    assert.equal(countAttachments(message([attachment("application/x-pkcs7-mime; smime-type=enveloped-data", "smime.p7m")])), 0);
  });

  test("an encrypted part that was not decrypted: its content is unknown", () => {
    const encrypted = multipart("encrypted", [attachment("application/pdf", "a.pdf"), attachment("image/png", "b.png")]);
    assert.equal(countAttachments(message([mixed(encrypted, attachment("application/zip", "outside.zip"))])), 1);
  });

  test("a decrypted message: the attachments inside are counted", () => {
    const decrypted = message([protectedHeaders("Real", [text("x"), attachment("application/pdf", "a.pdf"), attachment("image/png", "b.png")])],
      { decryptionStatus: "success" });
    assert.equal(countAttachments(decrypted), 2);
  });

  test("attached emails: with a name or disposition, one attachment; otherwise their parts", () => {
    const named = part("message/rfc822", { name: "old.eml", parts: [attachment("application/pdf", "a.pdf"), attachment("application/pdf", "b.pdf")] });
    assert.equal(countAttachments(message([mixed(text("x"), named)])), 1);
    const disposition = part("message/rfc822", { headers: { "content-disposition": "attachment" }, parts: [text("y")] });
    assert.equal(countAttachments(message([mixed(text("x"), disposition)])), 1);
    const unnamed = part("message/rfc822", { parts: [text("y"), attachment("application/pdf", "a.pdf"), attachment("image/png", "b.png")] });
    assert.equal(countAttachments(message([mixed(text("x"), unnamed)])), 2);
  });

  test("images the HTML of a multipart/related shows (cid:) are not attachments, as in Thunderbird", () => {
    const outlook = message([multipart("related", [
      alternative(text("Regards"), html('<p>Regards</p><img width=80 src="cid:image001.png@01DA0000.11112222">')),
      inlineImagePart("image001.png", "image001.png@01DA0000.11112222"),
    ])]);
    assert.deepEqual(attachmentNames(outlook), [], "the logo of an Outlook signature");
    const withFile = message([mixed(
      multipart("related", [html("<img src='cid:logo@x'>"), inlineImagePart("logo.png", "logo@x")]),
      attachment("application/pdf", "invoice.pdf"),
    )]);
    assert.deepEqual(attachmentNames(withFile), ["invoice.pdf"], "the real file still counts");
  });

  test("cid: URLs: URL-encoded, without <>, in any case", () => {
    const tree = message([multipart("related", [
      html('<img src="cid:Image%20One@X"><img src=cid:two@x>'),
      inlineImagePart("one.png", "<image one@x>"),
      inlineImagePart("two.png", "<TWO@X>"),
    ])]);
    assert.deepEqual(attachmentNames(tree), []);
  });

  test("still attachments: images the HTML does not show, outside multipart/related, or named text files", () => {
    const notShown = message([multipart("related", [html('<img src="cid:a@x">'), inlineImagePart("a.png", "a@x"), inlineImagePart("b.png", "b@x")])]);
    assert.deepEqual(attachmentNames(notShown), ["b.png"], "b.png is not in the HTML");
    const inMixed = message([mixed(html('<img src="cid:a@x">'), inlineImagePart("a.png", "a@x"))]);
    assert.deepEqual(attachmentNames(inMixed), ["a.png"], "Thunderbird hides only the parts of a multipart/related");
    // With a Content-ID, Thunderbird (128 and 140) gives a text part a name and no body.
    const textFile = part("text/plain", { name: "notes.txt", headers: { "content-id": "<notes@x>", "content-disposition": "inline" } });
    assert.deepEqual(attachmentNames(message([multipart("related", [html('<a href="cid:notes@x">notes</a>'), textFile])])), ["notes.txt"]);
    const noHtml = message([multipart("related", [text("cid:a@x"), inlineImagePart("a.png", "a@x")])]);
    assert.deepEqual(attachmentNames(noHtml), ["a.png"], "only an HTML part shows images");
  });

  test("OpenPGP keys and vCards are not attachments, as for Thunderbird's paperclip", () => {
    for (const type of ["application/pgp-keys", "text/vcard", "text/x-vcard"]) {
      assert.equal(countAttachments(message([mixed(text("x"), attachment(type, "file.asc"))])), 0, type);
    }
    const tree = message([mixed(text("x"), attachment("application/pgp-keys", "OpenPGP_0x0123456789ABCDEF.asc"), attachment("application/pdf", "a.pdf"))]);
    assert.deepEqual(attachmentNames(tree), ["a.pdf"]);
  });

  test("calendar invitations (invite.ics) are not attachments, unlike for Thunderbird's paperclip", () => {
    const calendar = (extra = {}) => part("text/calendar", { body: "BEGIN:VCALENDAR", ...extra, headers: { "content-type": "text/calendar; method=REQUEST", ...extra.headers } });
    const google = message([mixed(alternative(text("Invitation"), html("<p>Invitation</p>"), calendar()), attachment("application/ics", "invite.ics"))]);
    assert.deepEqual(attachmentNames(google), [], "Google Calendar, Thunderbird: text/calendar in the alternative + invite.ics");
    const outlook = message([alternative(text("Meeting"), html("<p>Meeting</p>"), calendar({ name: "meeting.ics" }))]);
    assert.deepEqual(attachmentNames(outlook), [], "Outlook: a named text/calendar");
    assert.deepEqual(attachmentNames(message([mixed(text("x"), attachment("text/calendar", "Event.ICS"))])), []);
    assert.deepEqual(attachmentNames(message([mixed(text("x"), attachment("application/octet-stream", "invite.ics"))])), [], "a generic type, named .ics");
    const withAgenda = message([mixed(text("x"), attachment("application/ics", "invite.ics"), attachment("application/pdf", "agenda.pdf"))]);
    assert.deepEqual(attachmentNames(withAgenda), ["agenda.pdf"]);
  });

  test("an encrypted message whose only file is the sender's public key has no attachments", () => {
    const key = attachment("application/pgp-keys", "OpenPGP_0x0123456789ABCDEF.asc");
    const onlyKey = message([protectedHeaders("Real", [alternative(text("x"), html("<p>x</p>")), key])], { decryptionStatus: "success" });
    assert.equal(countAttachments(onlyKey), 0);
    const signed = message([protectedHeaders("Real", [multipart("signed", [mixed(text("x"), key), attachment("application/pgp-signature", "OpenPGP_signature.asc")])])],
      { decryptionStatus: "success" });
    assert.equal(countAttachments(signed), 0, "signed and encrypted, with the key");
    const keyAndFile = message([protectedHeaders("Real", [text("x"), key, attachment("application/pdf", "a.pdf")])], { decryptionStatus: "success" });
    assert.deepEqual(attachmentNames(keyAndFile), ["a.pdf"]);
  });

  test("leaves that are neither named nor attached do not count; the root never counts", () => {
    assert.equal(countAttachments(message([mixed(text("x"), part("image/png"), part("application/octet-stream"))])), 0);
    assert.equal(countAttachments(part("application/pdf", { name: "root.pdf" })), 0);
    assert.equal(countAttachments(message([text("readme", { name: "readme.txt" })])), 0, "a named text part read as the body");
  });
});

suite("attachmentNames", () => {
  test("the names Thunderbird gives, in the order of the message, for the parts countAttachments() counts", () => {
    const mixedTree = message([mixed(
      alternative(text("a"), html("<p>a</p>")),
      attachment("application/pdf", "invoice.pdf"),
      part("application/pkcs7-signature", { name: "smime.p7s" }),
      attachment("text/plain", "notes.txt", { body: "n" }),
    )]);
    assert.deepEqual(attachmentNames(mixedTree), ["invoice.pdf", "notes.txt"]);
    const forwarded = message([mixed(
      text("see below"),
      part("message/rfc822", { name: "fwd.eml", headers: { "content-disposition": "attachment" }, parts: [text("x"), part("image/png", { name: "a.png" })] }),
    )]);
    assert.deepEqual(attachmentNames(forwarded), ["fwd.eml"], "an attached email is one attachment, not its parts");
    assert.deepEqual(attachmentNames(message([multipart("related", [html("<img>"), part("image/png", { name: "logo.png" })])])), ["logo.png"],
      "an image the HTML does not show");
    assert.deepEqual(attachmentNames(message([multipart("related", [html("<img src='cid:l@x'>"), inlineImagePart("logo.png", "l@x")])])), [],
      "an image the HTML shows");
    assert.deepEqual(attachmentNames(message([text("hi")])), []);
  });

  test("without a name: \"Attached email\" or \"Unnamed attachment\"", () => {
    const email = part("message/rfc822", { headers: { "content-disposition": "attachment" }, parts: [text("y")] });
    const file = part("application/octet-stream", { headers: { "content-disposition": "attachment" } });
    const blank = attachment("application/pdf", "  ");
    assert.deepEqual(attachmentNames(message([mixed(text("x"), email, file, blank)])), ["Attached email", "Unnamed attachment", "Unnamed attachment"]);
  });

  test("encrypted mail: the attachments inside once decrypted; nothing from ciphertext not decrypted", () => {
    const decrypted = message([protectedHeaders("Real", [text("x"), attachment("application/pdf", "a.pdf"), attachment("image/png", "b.png")])],
      { decryptionStatus: "success" });
    assert.deepEqual(attachmentNames(decrypted), ["a.pdf", "b.png"]);
    const encrypted = multipart("encrypted", [attachment("application/pdf", "a.pdf")]);
    assert.deepEqual(attachmentNames(message([mixed(encrypted, attachment("application/zip", "outside.zip"))])), ["outside.zip"]);
    assert.deepEqual(attachmentNames(message([attachment("application/pkcs7-mime", "smime.p7m")])), []);
  });

  test("countAttachments() is the number of names", () => {
    const trees = [
      message([mixed(text("x"), attachment("application/pdf", "a.pdf"), part("message/rfc822", { parts: [text("y"), attachment("image/png", "b.png")] }))]),
      message([multipart("signed", [text("s"), attachment("application/pgp-signature", "signature.asc")])]),
      message([mixed(text("x"), part("image/png"), part("application/octet-stream", { headers: { "content-disposition": "attachment" } }))]),
    ];
    for (const tree of trees) assert.equal(countAttachments(tree), attachmentNames(tree).length);
  });
});

suite("upgradeTextRecord", () => {
  const v1 = { key: "a1\0m@x\x00100", v: 1, subject: "S", body: "B", encrypted: false, decrypted: false, indexedAt: 5 };
  test("version 1 without attachments: completed with no names, the text kept", () => {
    assert.equal(EXTRACTOR_VERSION, 4, "a new version needs its own upgrade (or none) and these tests updated");
    assert.deepEqual(upgradeTextRecord({ ...v1, attachments: 0 }), { ...v1, attachments: 0, attachmentNames: [], v: 4 });
  });

  test("version 1 with attachments, or without their number: the message must be read again", () => {
    assert.equal(upgradeTextRecord({ ...v1, attachments: 2 }), null);
    assert.equal(upgradeTextRecord(v1), null);
  });

  test("versions 2 and 3: kept without attachments; with attachments the message is read again (some may no longer count)", () => {
    for (const v of [2, 3]) {
      const old = { ...v1, v, attachments: 0, attachmentNames: [] };
      assert.deepEqual(upgradeTextRecord(old), { ...old, v: 4 }, `version ${v}`);
      assert.equal(upgradeTextRecord({ ...old, attachments: 1, attachmentNames: ["invite.ics"] }), null, `version ${v}`);
    }
  });

  test("a current record is returned as it is; an unknown version or no record: null", () => {
    const current = { ...v1, v: EXTRACTOR_VERSION, attachments: 1, attachmentNames: ["a.pdf"] };
    assert.deepEqual(upgradeTextRecord(current), current);
    assert.equal(upgradeTextRecord({ ...current, v: EXTRACTOR_VERSION + 1 }), null);
    assert.equal(upgradeTextRecord({ ...v1, v: undefined, attachments: 0 }), null);
    assert.equal(upgradeTextRecord(null), null);
  });
});

suite("encryption helpers", () => {
  test("hasEncryptedContent: PGP/MIME, S/MIME, inline PGP, at any depth", () => {
    assert.ok(hasEncryptedContent(message([pgpEncrypted()])));
    assert.ok(hasEncryptedContent(message([mixed(text("x"), attachment("application/octet-stream", "y"), pgpEncrypted())])));
    assert.ok(hasEncryptedContent(part("application/pkcs7-mime; smime-type=enveloped-data", { name: "smime.p7m" })));
    assert.ok(hasEncryptedContent(message([part("Application/X-PKCS7-MIME")])));
    assert.ok(hasEncryptedContent(message([mixed(text(`hi\n${PGP_BLOCK}\nbye`))])));
    assert.ok(hasEncryptedContent(message([html(`<pre>${PGP_BLOCK}</pre>`)])));
  });

  test("hasEncryptedContent: false for plain and signed mail", () => {
    assert.ok(!hasEncryptedContent(message([mixed(text("x"), attachment("application/pdf", "a.pdf"))])));
    assert.ok(!hasEncryptedContent(message([multipart("signed", [text("x"), part("application/pgp-signature")])])));
    assert.ok(!hasEncryptedContent(message([text("-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----")])));
    assert.ok(!hasEncryptedContent(message([])));
  });

  test("hasInlinePgp", () => {
    assert.ok(hasInlinePgp(`before ${PGP_BLOCK} after`));
    assert.ok(hasInlinePgp("-----BEGIN PGP MESSAGE-----"));
    assert.ok(!hasInlinePgp("BEGIN PGP MESSAGE"));
    assert.ok(!hasInlinePgp(""));
  });

  test("removePgpBlocks keeps the text around every block", () => {
    assert.equal(removePgpBlocks(`before ${PGP_BLOCK} after`), "before   after");
    assert.equal(removePgpBlocks(`a ${PGP_BLOCK} b ${PGP_BLOCK} c`), "a   b   c", "each block on its own, the text between kept");
    assert.equal(removePgpBlocks("no block here"), "no block here");
  });

  test("removePgpBlocks: an unterminated block runs to the end of the text", () => {
    assert.equal(removePgpBlocks("keep this -----BEGIN PGP MESSAGE-----\nhQEMA1x2\nmore ciphertext"), "keep this  ");
    assert.equal(removePgpBlocks(`x ${PGP_BLOCK} y -----BEGIN PGP MESSAGE-----\ncut`), "x   y  ");
  });
});

suite("describeStructure", () => {
  test("one line per part: type, decryption, text length, attachments, what is searched", () => {
    const tree = message([mixed(text("hello"), attachment("application/pdf", "a.pdf"))], { decryptionStatus: "success" });
    assert.equal(describeStructure(tree), [
      "message/rfc822 · decryption: success",
      "  multipart/mixed",
      "    text/plain · 5 chars of text · searched",
      '    application/pdf · attachment "a.pdf"',
    ].join("\n"));
  });

  test("protected headers and nested subjects are shown, the root subject is not", () => {
    const tree = message([protectedHeaders("Real subject", [alternative(text("plain"), html("<p>html</p>"))])], { subject: "..." });
    assert.equal(describeStructure(tree), [
      "message/rfc822",
      '  multipart/mixed · protected headers · subject: "Real subject"',
      "    multipart/alternative",
      "      text/plain · 5 chars of text · searched",
      "      text/html · 11 chars of text",
    ].join("\n"));
  });

  test("a tree without parts says so; a part without a content type too", () => {
    const empty = describeStructure({ contentType: "message/rfc822", decryptionStatus: "fail", parts: [] }).split("\n");
    assert.equal(empty[0], "message/rfc822 · decryption: fail");
    assert.equal(empty.length, 2);
    assert.match(empty[1], /^ {2}\(no parts/);
    assert.equal(describeStructure(message([{ name: "" }])).split("\n")[1], '  (no content type) · attachment ""');
  });
});

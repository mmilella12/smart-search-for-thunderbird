// Small builders for the MessagePart trees that messenger.messages.getFull()
// returns: {contentType, headers: {name: [values]}, body, name, parts, decryptionStatus}.
// Header names are lower case and every header is a list, as in Thunderbird.

/** Converts {Subject: "x"} to getFull's form {subject: ["x"]}. */
export function headers(fields) {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name.toLowerCase(), [value].flat()]));
}

/** Any part. `extra.headers` may be given in the short form ({subject: "x"}). */
export function part(contentType, extra = {}) {
  const result = { contentType, ...extra };
  if (extra.headers) result.headers = headers(extra.headers);
  return result;
}

export const text = (body, extra = {}) => part("text/plain", { body, ...extra });
export const html = (body, extra = {}) => part("text/html", { body, ...extra });
export const multipart = (subtype, parts, extra = {}) => part(`multipart/${subtype}`, { parts, ...extra });
export const alternative = (...parts) => multipart("alternative", parts);
export const mixed = (...parts) => multipart("mixed", parts);

/** A file sent as an attachment ("Content-Disposition: attachment"). */
export function attachment(contentType, name, extra = {}) {
  return part(contentType, {
    name, ...extra, headers: { "content-disposition": `attachment; filename="${name}"`, ...extra.headers },
  });
}

/**
 * The root of a message: message/rfc822 with its headers.
 * @param {object[]} parts
 * @param {{subject?: string, decryptionStatus?: string, headers?: object}} [options]
 */
export function message(parts, { subject, decryptionStatus, headers: extraHeaders = {} } = {}) {
  const root = part("message/rfc822", {
    parts, headers: { ...(subject === undefined ? {} : { subject }), ...extraHeaders },
  });
  if (decryptionStatus) root.decryptionStatus = decryptionStatus;
  return root;
}

/** The PGP/MIME layout of a message read without decryption. */
export function pgpEncrypted() {
  return multipart("encrypted", [
    part("application/pgp-encrypted", { name: "" }),
    part("application/octet-stream", { name: "encrypted.asc", headers: { "content-disposition": "inline; filename=encrypted.asc" } }),
  ], { headers: { "content-type": 'multipart/encrypted; protocol="application/pgp-encrypted"' } });
}

/** The part that carries the protected headers (real subject) of a decrypted message. */
export function protectedHeaders(subject, parts) {
  return multipart("mixed", parts, {
    headers: { "content-type": 'multipart/mixed; protected-headers="v1"', subject },
  });
}

/** An armored inline PGP block. */
export const PGP_BLOCK = "-----BEGIN PGP MESSAGE-----\n\nhQEMA1x2y3z4ciphertextQQ\n=abcd\n-----END PGP MESSAGE-----";

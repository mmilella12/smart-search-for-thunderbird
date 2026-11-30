// Message body text extraction. Owner: Person A.

/**
 * Returns the message text from the result of messenger.messages.getFull().
 * @param {object} fullMessage root MessagePart (with nested .parts)
 * @returns {string}
 */
export function extractText(fullMessage) {
  // TODO: walk fullMessage.parts recursively
  // TODO: prefer "text/plain"; if missing, use "text/html" with tags stripped
  return "";
}

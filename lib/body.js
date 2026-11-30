// Estrazione del testo dal corpo. Responsabile: Persona A.

/**
 * Restituisce il testo del messaggio a partire dal risultato di messenger.messages.getFull().
 * @param {object} fullMessage MessagePart radice (con .parts annidate)
 * @returns {string}
 */
export function extractText(fullMessage) {
  // TODO: visitare ricorsivamente fullMessage.parts
  // TODO: preferire "text/plain"; se manca, usare "text/html" togliendo i tag
  return "";
}

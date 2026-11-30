// Motore di matching. Responsabile: Persona A.

/**
 * Costruisce un matcher per la query.
 * @param {{query: string, mode: "substring"|"word"|"regex", caseSensitive: boolean}} opts
 * @returns {{find: (text: string) => Array<{start: number, end: number}>}}
 * Deve lanciare un Error con messaggio leggibile se la regex non è valida.
 */
export function buildMatcher({ query, mode, caseSensitive }) {
  // TODO: sottostringa esatta (con o senza maiuscole/minuscole)
  // TODO: parola intera (confini Unicode, non solo \b)
  // TODO: regex (gestire errori di sintassi)
  return {
    find(text) {
      // TODO: restituire tutti i match come [{start, end}]
      return [];
    },
  };
}

/**
 * Ritaglia il testo attorno a un match.
 * @param {string} text
 * @param {{start: number, end: number}} match
 * @param {number} radius caratteri di contesto prima e dopo
 * @returns {{before: string, hit: string, after: string}}
 */
export function makeSnippet(text, match, radius = 60) {
  // TODO: calcolare before/hit/after e normalizzare gli a-capo
  return { before: "", hit: "", after: "" };
}

// Matching engine. Owner: Person A.

/**
 * Builds a matcher for the query.
 * @param {{query: string, mode: "substring"|"word"|"regex", caseSensitive: boolean}} opts
 * @returns {{find: (text: string) => Array<{start: number, end: number}>}}
 * Must throw an Error with a readable message if the regex is invalid.
 */
export function buildMatcher({ query, mode, caseSensitive }) {
  // TODO: exact substring (case-sensitive or not)
  // TODO: whole word (Unicode word boundaries, not just \b)
  // TODO: regex (handle syntax errors)
  return {
    find(text) {
      // TODO: return all matches as [{start, end}]
      return [];
    },
  };
}

/**
 * Cuts the text around a match.
 * @param {string} text
 * @param {{start: number, end: number}} match
 * @param {number} radius characters of context before and after
 * @returns {{before: string, hit: string, after: string}}
 */
export function makeSnippet(text, match, radius = 60) {
  // TODO: compute before/hit/after and normalize line breaks
  return { before: "", hit: "", after: "" };
}

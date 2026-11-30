// Matching engine. Owner: Person A.

// A "word character" for whole-word matching: any Unicode letter, combining
// mark, digit or underscore. Plain \b only knows ASCII, so it would treat
// "è" as a boundary and match "caff" inside "caffè".
const WORD_CHAR = String.raw`[\p{L}\p{M}\p{N}_]`;
const QUOTES = `"“”`;

/**
 * Splits the query into search terms: words separated by spaces, while text in
 * double quotes is kept together as one exact phrase.
 *   parseTerms('invoice "march 2024" acme') -> ["invoice", "march 2024", "acme"]
 * @param {string} query
 * @returns {string[]}
 */
export function parseTerms(query) {
  const terms = [];
  const pattern = new RegExp(`[${QUOTES}]([^${QUOTES}]*)[${QUOTES}]|(\\S+)`, "g");
  for (const m of query.matchAll(pattern)) {
    const term = (m[1] ?? m[2].replace(new RegExp(`^[${QUOTES}]+|[${QUOTES}]+$`, "g"), "")).trim();
    if (term && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

/**
 * Builds one matcher per search term. In "regex" mode the whole query is a
 * single pattern; otherwise each word or "quoted phrase" gets its own matcher.
 * @param {{query: string, mode: "substring"|"word"|"regex", caseSensitive: boolean}} opts
 * @returns {Array<{term: string, find: (text: string, limit?: number) => Array<{start: number, end: number}>}>}
 */
export function buildTermMatchers({ query, mode, caseSensitive }) {
  const terms = mode === "regex" ? [query].filter((q) => q.trim()) : parseTerms(query);
  return terms.map((term) => ({ term, ...buildMatcher({ query: term, mode, caseSensitive }) }));
}

/**
 * Builds a matcher for the query.
 * @param {{query: string, mode: "substring"|"word"|"regex", caseSensitive: boolean}} opts
 * @returns {{find: (text: string, limit?: number) => Array<{start: number, end: number}>}}
 * Throws an Error with a readable message if the regex is invalid.
 */
export function buildMatcher({ query, mode, caseSensitive }) {
  const regex = mode === "regex" ? compileUserRegex(query, caseSensitive) : compileLiteral(query, mode, caseSensitive);
  return {
    find(text, limit = Infinity) {
      const matches = [];
      if (!text) return matches;
      for (const m of text.matchAll(regex)) {
        if (m[0].length === 0) continue; // e.g. /a*/ matches the empty string everywhere
        matches.push({ start: m.index, end: m.index + m[0].length });
        if (matches.length >= limit) break;
      }
      return matches;
    },
  };
}

function compileLiteral(query, mode, caseSensitive) {
  // A space in the query matches any run of whitespace in the text, so a
  // phrase is still found when the email wraps it onto the next line.
  let source = query.trim().split(/\s+/).map(escapeRegExp).join(String.raw`\s+`);
  if (mode === "word") source = `(?<!${WORD_CHAR})(?:${source})(?!${WORD_CHAR})`;
  return new RegExp(source, caseSensitive ? "gu" : "giu");
}

function compileUserRegex(query, caseSensitive) {
  const flags = caseSensitive ? "g" : "gi";
  try {
    // Unicode mode first (\p{L}, correct handling of emoji and accents)...
    return new RegExp(query, flags + "u");
  } catch {
    // ...but it rejects some patterns that are fine in legacy mode, e.g. "\-".
    try {
      return new RegExp(query, flags);
    } catch (error) {
      throw new Error(`Invalid regular expression: ${error.message}`);
    }
  }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Sorts ranges and merges the ones that overlap or touch.
 * Extra properties are dropped, except `terms` (a Set), which is merged.
 * @param {Array<{start: number, end: number, terms?: Set<number>}>} ranges
 */
export function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const r of sorted) {
    const last = merged.at(-1);
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
      r.terms?.forEach((t) => last.terms.add(t));
    } else {
      merged.push({ start: r.start, end: r.end, terms: new Set(r.terms) });
    }
  }
  return merged;
}

/**
 * Splits text[from, to) into plain and highlighted segments.
 * @param {string} text
 * @param {Array<{start: number, end: number}>} ranges sorted, non-overlapping, inside [from, to)
 * @returns {Array<{text: string, hit: boolean}>}
 */
export function toSegments(text, ranges, from = 0, to = text.length) {
  const segments = [];
  let pos = from;
  for (const r of ranges) {
    if (r.start > pos) segments.push({ text: text.slice(pos, r.start), hit: false });
    segments.push({ text: text.slice(r.start, r.end), hit: true });
    pos = r.end;
  }
  if (to > pos) segments.push({ text: text.slice(pos, to), hit: false });
  return segments;
}

/**
 * Cuts snippets of context around the matches. Matches close to each other
 * share one snippet. When there are more snippets than `max`, it first keeps
 * one snippet per search term, so every word the user typed is visible.
 * @param {string} text
 * @param {Array<{start: number, end: number, terms?: Set<number>}>} matches
 * @param {{radius?: number, max?: number}} options radius: characters of context before and after
 * @returns {Array<Array<{text: string, hit: boolean}>>} one array of segments per snippet
 */
export function makeSnippets(text, matches, { radius = 60, max = 5 } = {}) {
  const ranges = mergeRanges(matches);

  // Group matches that fit in the same window of context.
  const groups = [];
  for (const r of ranges) {
    const group = groups.at(-1);
    if (group && r.start - group.at(-1).end <= 2 * radius && r.end - group[0].start <= 6 * radius) {
      group.push(r);
    } else {
      groups.push([r]);
    }
  }

  // Pick groups: first one per not-yet-shown term, then fill up in text order.
  const chosen = new Set();
  const shown = new Set();
  for (const group of groups) {
    if (chosen.size >= max) break;
    const terms = group.flatMap((r) => [...r.terms]);
    if (terms.some((t) => !shown.has(t))) {
      chosen.add(group);
      terms.forEach((t) => shown.add(t));
    }
  }
  for (const group of groups) {
    if (chosen.size >= max) break;
    chosen.add(group);
  }

  return groups.filter((g) => chosen.has(g)).map((group) => {
    let from = Math.max(0, group[0].start - radius);
    let to = Math.min(text.length, group.at(-1).end + radius);
    if (isLowSurrogate(text, from)) from++; // don't cut an emoji in half
    if (isLowSurrogate(text, to)) to--;
    const segments = toSegments(text, group, from, to).map((s) => ({ ...s, text: s.text.replace(/\s+/g, " ") }));
    segments[0].text = (from > 0 ? "…" : "") + segments[0].text.trimStart();
    segments.at(-1).text = segments.at(-1).text.trimEnd() + (to < text.length ? "…" : "");
    return segments;
  });
}

function isLowSurrogate(text, index) {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

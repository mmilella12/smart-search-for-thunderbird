// Matching engine. Owner: Person A.
// No DOM and no messenger.* here: it also runs in the Worker that searches the
// text index (lib/text-search-worker.js).

// A "word character" for whole-word matching: any Unicode letter, combining
// mark, digit or underscore. Plain \b only knows ASCII, so it would treat
// "è" as a boundary and match "caff" inside "caffè".
const WORD_CHAR = String.raw`[\p{L}\p{M}\p{N}_]`;
const QUOTES = `"“”`;
const MAX_SNIPPETS = 5; // per message
const MAX_MATCHES_PER_TERM = 50; // per message, enough to build the snippets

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
  // Whole words with lookarounds. Measured in Thunderbird 140 on 25M characters,
  // this is faster than searching the literal and checking the boundaries of
  // each hit (16-24 ms vs 26-161 ms): see TODO.md, step 4.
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

/**
 * Matches the text of one message: the encrypted-only filter, the subject
 * filter, the search terms, then the attachment filter. Pure and
 * synchronous: the live search and the Worker that searches the text index
 * run exactly this, so both find the same messages.
 * With no terms (a query made of filters only), every message passes the
 * term check.
 * @param {{subject?: string, body?: string, encrypted?: boolean, attachments?: number}} text
 * @param {{matchers: object[], combine?: "all"|"any", subjectFilter?: ((subject: string) => boolean)|null,
 *          filters?: {encryptedOnly?: boolean, hasAttachment?: boolean}}} options
 *   subjectFilter: the subject: filter, from buildSubjectFilter()
 * @returns {{outcome: string,
 *            termHits?: Array<{term: string, inSubject: number, inBody: number}>,
 *            match?: {subject: Array<{text: string, hit: boolean}>, snippets: Array<Array<{text: string, hit: boolean}>>}}}
 *   match: set when the message matches. termHits: for each term, how often it
 *   was found in subject and body.
 */
export function matchText(
  { subject = "", body = "", encrypted = false, attachments = 0 }, { matchers, combine = "all", subjectFilter = null, filters = {} },
) {
  if (filters.encryptedOnly && !encrypted) return { outcome: "excluded by the encrypted-only filter" };
  if (subjectFilter && !subjectFilter(subject)) return { outcome: "excluded by the subject filter" };

  const hits = matchers.map((matcher, index) => ({
    subject: matcher.find(subject).map((m) => ({ ...m, terms: new Set([index]) })),
    body: matcher.find(body, MAX_MATCHES_PER_TERM).map((m) => ({ ...m, terms: new Set([index]) })),
  }));
  const termHits = matchers.map((m, i) => ({
    term: m.term, inSubject: hits[i].subject.length, inBody: hits[i].body.length,
  }));
  const found = hits.map((h) => h.subject.length > 0 || h.body.length > 0);
  if (found.length && !(combine === "any" ? found.some(Boolean) : found.every(Boolean))) {
    const missing = termHits.filter((t) => !t.inSubject && !t.inBody).map((t) => `"${t.term}"`);
    return { outcome: `no match (not found: ${missing.join(", ")})`, termHits };
  }
  // Checked last, as it was when it cost an extra call to Thunderbird.
  if (filters.hasAttachment && !attachments) return { outcome: "excluded by the attachment filter", termHits };

  const where = [hits.some((h) => h.subject.length) && "subject", hits.some((h) => h.body.length) && "body"].filter(Boolean);
  return {
    outcome: where.length ? `MATCH in ${where.join(" and ")}` : "MATCH (filters only)",
    termHits,
    match: {
      subject: toSegments(subject, mergeRanges(hits.flatMap((h) => h.subject))),
      snippets: makeSnippets(body, hits.flatMap((h) => h.body), { max: MAX_SNIPPETS }),
    },
  };
}

/**
 * The test of the subject: filter, always case-insensitive. In "word" mode it
 * matches whole words, like the search terms (subject:NSS does not find
 * "OpenSSL"); otherwise it is a substring test. Built once per search: the
 * live search and the Worker both use it.
 * @param {string|undefined} value the filter value ("" or undefined: no filter)
 * @param {"substring"|"word"|"regex"} mode the search mode
 * @returns {((subject: string) => boolean)|null} null when there is no filter
 */
export function buildSubjectFilter(value, mode) {
  if (!value?.trim()) return null;
  if (mode !== "word") return (subject) => includesIgnoreCase(subject, value);
  const matcher = buildMatcher({ query: value, mode: "word", caseSensitive: false });
  return (subject) => matcher.find(subject, 1).length > 0;
}

/** Case-insensitive "contains", ignoring spaces around `part`. */
export function includesIgnoreCase(text, part) {
  return (text ?? "").toLocaleLowerCase().includes(part.trim().toLocaleLowerCase());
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

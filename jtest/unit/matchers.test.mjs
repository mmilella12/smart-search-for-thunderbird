// lib/matchers.js: whole-word matching (fuzz against the old lookbehind regex,
// speed sanity bound), substring and regex modes, matchText, the match mode
// option of the page, and the helpers (terms, ranges, segments, snippets).
import "../helpers/silence-console.mjs";
import { suite, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildMatcher, buildSubjectFilter, buildTermMatchers, includesIgnoreCase, makeSnippets, matchText, mergeRanges, parseTerms, toSegments,
} from "../../lib/matchers.js";

// --- Whole-word matcher: same hits as the old lookbehind regex ---------------------
const WORD = String.raw`[\p{L}\p{M}\p{N}_]`;
const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function oldWordFind(query, caseSensitive, text, limit = Infinity) {
  const source = query.trim().split(/\s+/).map(escape).join(String.raw`\s+`);
  const regex = new RegExp(`(?<!${WORD})(?:${source})(?!${WORD})`, caseSensitive ? "gu" : "giu");
  const matches = [];
  for (const m of text.matchAll(regex)) {
    if (m[0].length === 0) continue;
    matches.push({ start: m.index, end: m.index + m[0].length });
    if (matches.length >= limit) break;
  }
  return matches;
}
// Letters, accents, digits, underscore, spaces, punctuation, astral characters,
// a combining mark, ß, a title-case letter and lone surrogates.
const ALPHABET = ["a", "b", "A", "B", "à", "È", "1", "_", " ", " ", "\n", "-", ".", "'", "𝐀", "😀", "́", "ß", "ǅ", "\uD800", "\uDC00"];
function randomGenerator(seed) {
  return (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
}

suite("whole-word matcher", () => {
  test("fuzz: same hits as the old lookbehind regex (20000 random cases)", () => {
    const random = randomGenerator(12345);
    const randomText = (length) => Array.from({ length }, () => ALPHABET[random(ALPHABET.length)]).join("");
    for (let i = 0; i < 20000; i++) {
      const text = randomText(random(60));
      let term;
      if (random(2) && text.length > 2) {
        const from = random(text.length - 1);
        term = text.slice(from, from + 1 + random(6));
      } else term = randomText(1 + random(4));
      if (!term.trim()) continue;
      const caseSensitive = Boolean(random(2));
      const limit = random(3) ? Infinity : 1 + random(3);
      const expected = oldWordFind(term, caseSensitive, text, limit);
      const actual = buildMatcher({ query: term, mode: "word", caseSensitive }).find(text, limit);
      assert.deepEqual(actual, expected, JSON.stringify({ term, text, caseSensitive, limit }));
    }
  });

  test("examples: accents, underscore, phrases over line breaks", () => {
    assert.equal(buildMatcher({ query: "caff", mode: "word", caseSensitive: false }).find("un caffè").length, 0);
    assert.equal(buildMatcher({ query: "caffè", mode: "word", caseSensitive: false }).find("Un CAFFÈ, grazie").length, 1);
    assert.deepEqual(buildMatcher({ query: "ab", mode: "word", caseSensitive: true }).find("aab ab_ ab"), [{ start: 8, end: 10 }]);
    assert.deepEqual(buildMatcher({ query: "march 2024", mode: "word", caseSensitive: false }).find("in March\n  2024."), [{ start: 3, end: 15 }]);
  });

  test("speed: 3M characters stay far below a generous bound, same hits as the old regex", () => {
    const random = randomGenerator(54321);
    const words = ["the", "there", "other", "theme", "lathe", "invoice", "caffè", "année", "x"];
    const text = Array.from({ length: 600000 }, () => words[random(words.length)]).join(" ");
    const t0 = performance.now();
    const expected = oldWordFind("the", false, text);
    const t1 = performance.now();
    const actual = buildMatcher({ query: "the", mode: "word", caseSensitive: false }).find(text);
    const t2 = performance.now();
    assert.deepEqual(actual, expected);
    assert.ok(expected.length > 50000);
    // A sanity bound only (normally ~20-30 ms): catches a quadratic regression, not a slow CI machine.
    const bound = Math.max(10000, 50 * (t1 - t0));
    assert.ok(t2 - t1 < bound, `whole word on ${text.length} chars took ${(t2 - t1).toFixed(0)} ms (bound ${bound.toFixed(0)} ms)`);
  });
});

suite("substring and regex modes", () => {
  test("substring finds every occurrence, case-insensitive", () => {
    assert.deepEqual(buildMatcher({ query: "ab", mode: "substring", caseSensitive: false }).find("xABy ab"), [{ start: 1, end: 3 }, { start: 5, end: 7 }]);
    assert.deepEqual(buildMatcher({ query: "ab", mode: "substring", caseSensitive: true }).find("xABy ab"), [{ start: 5, end: 7 }]);
  });

  test("regex: empty matches are skipped", () => {
    assert.deepEqual(buildMatcher({ query: "a*", mode: "regex", caseSensitive: false }).find("baa"), [{ start: 1, end: 3 }]);
    assert.deepEqual(buildMatcher({ query: "x*", mode: "regex", caseSensitive: false }).find("abc"), []);
  });

  test("regex: Unicode mode first, legacy mode for patterns Unicode mode rejects", () => {
    assert.deepEqual(buildMatcher({ query: String.raw`\p{L}+`, mode: "regex", caseSensitive: false }).find("12é3"), [{ start: 2, end: 3 }]);
    assert.deepEqual(buildMatcher({ query: String.raw`a\-b`, mode: "regex", caseSensitive: false }).find("xA-b"), [{ start: 1, end: 4 }]);
    assert.deepEqual(buildMatcher({ query: "A", mode: "regex", caseSensitive: true }).find("aA"), [{ start: 1, end: 2 }]);
  });

  test("regex: an invalid pattern throws a readable error", () => {
    assert.throws(() => buildMatcher({ query: "(", mode: "regex", caseSensitive: false }), /^Error: Invalid regular expression/);
  });

  test("limit, special characters and empty text", () => {
    const m = buildMatcher({ query: "a", mode: "substring", caseSensitive: false });
    assert.equal(m.find("aaaa", 2).length, 2);
    assert.deepEqual(m.find(""), []);
    assert.deepEqual(m.find(undefined), []);
    assert.deepEqual(buildMatcher({ query: "a.b(c)", mode: "substring", caseSensitive: false }).find("axb(c) a.b(c)"), [{ start: 7, end: 13 }]);
  });

  test("buildTermMatchers: one matcher per term; the whole query in regex mode", () => {
    assert.deepEqual(buildTermMatchers({ query: 'a "b c" a', mode: "substring", caseSensitive: false }).map((m) => m.term), ["a", "b c"]);
    assert.deepEqual(buildTermMatchers({ query: "a b", mode: "regex", caseSensitive: false }).map((m) => m.term), ["a b"]);
    assert.deepEqual(buildTermMatchers({ query: "   ", mode: "regex", caseSensitive: false }), []);
    assert.deepEqual(buildTermMatchers({ query: "", mode: "word", caseSensitive: false }), []);
  });
});

// --- matchText ------------------------------------------------------------------------
suite("matchText", () => {
  const matchers = buildTermMatchers({ query: 'invoice "march 2024"', mode: "substring", caseSensitive: false });
  const text = { subject: "Invoice", body: "due in march\n2024, thanks", encrypted: false, attachments: 0 };

  test("match in subject and body, filters, missing terms", () => {
    const r = matchText(text, { matchers, combine: "all", filters: {} });
    assert.equal(r.outcome, "MATCH in subject and body");
    assert.deepEqual(r.match.subject, [{ text: "Invoice", hit: true }]);
    assert.equal(r.match.snippets.length, 1);
    assert.match(matchText(text, { matchers, filters: { hasAttachment: true } }).outcome, /attachment filter/);
    assert.match(matchText(text, { matchers, filters: { encryptedOnly: true } }).outcome, /encrypted-only/);
    assert.match(matchText(text, { matchers, subjectFilter: buildSubjectFilter("receipt", "substring") }).outcome, /subject filter/);
    assert.match(matchText({ ...text, body: "" }, { matchers, filters: {} }).outcome, /not found: "march 2024"/);
  });

  test("no terms: filters only", () => {
    const none = matchText({ ...text, attachments: 2 }, { matchers: [], combine: "any", filters: { hasAttachment: true } });
    assert.equal(none.outcome, "MATCH (filters only)");
    assert.deepEqual(none.match.subject, [{ text: "Invoice", hit: false }]);
    assert.deepEqual(none.match.snippets, []);
    assert.equal(matchText(text, { matchers: [], filters: { encryptedOnly: true } }).match, undefined);
    const empty = matchText({}, { matchers: [] });
    assert.equal(empty.outcome, "MATCH (filters only)");
    assert.deepEqual(empty.match, { subject: [], snippets: [] });
  });

  test("combine: all needs every term, any one of them", () => {
    const two = buildTermMatchers({ query: "invoice receipt", mode: "substring", caseSensitive: false });
    assert.equal(matchText(text, { matchers: two, combine: "all" }).match, undefined);
    assert.match(matchText(text, { matchers: two, combine: "all" }).outcome, /not found: "receipt"\)$/);
    const any = matchText(text, { matchers: two, combine: "any" });
    assert.equal(any.outcome, "MATCH in subject");
    assert.deepEqual(any.termHits, [{ term: "invoice", inSubject: 1, inBody: 0 }, { term: "receipt", inSubject: 0, inBody: 0 }]);
  });

  test("order of the checks: encrypted-only, subject filter, terms, attachments", () => {
    const filters = { encryptedOnly: true, hasAttachment: true };
    const subjectFilter = buildSubjectFilter("nope", "substring");
    assert.match(matchText(text, { matchers, subjectFilter, filters }).outcome, /encrypted-only/);
    assert.match(matchText({ ...text, encrypted: true }, { matchers, subjectFilter, filters }).outcome, /subject filter/);
    const missing = buildTermMatchers({ query: "absent", mode: "substring", caseSensitive: false });
    assert.match(matchText({ ...text, encrypted: true }, { matchers: missing, filters }).outcome, /^no match/);
    assert.match(matchText({ ...text, encrypted: true }, { matchers, filters }).outcome, /attachment filter/);
    assert.ok(matchText({ ...text, encrypted: true, attachments: 1 }, { matchers, filters }).match);
  });

  test("body hits are capped per term, subject hits are not; at most 5 snippets", () => {
    const x = buildTermMatchers({ query: "x", mode: "substring", caseSensitive: false });
    const body = Array.from({ length: 120 }, () => "x").join(" ".repeat(200));
    const r = matchText({ subject: "x x x", body }, { matchers: x });
    assert.deepEqual(r.termHits, [{ term: "x", inSubject: 3, inBody: 50 }]);
    assert.equal(r.match.snippets.length, 5);
    assert.equal(r.match.subject.filter((s) => s.hit).length, 3);
  });
});

// --- Match mode: Substring / Whole words (page option) ------------------------------------
suite("match mode option", () => {
  const finds = (query, text, mode, caseSensitive = false) => buildTermMatchers({ query, mode, caseSensitive })
    .every((m) => m.find(text).length > 0);

  test("whole words: NSS", () => {
    for (const text of ["nss", "NSS.", "(NSS)", "NSS-3.90", "uses nss for TLS"]) assert.ok(finds("NSS", text, "word"), text);
    for (const text of ["OpenSSL", "libnss3", "NSS_Init", "nss3.dll"]) assert.ok(!finds("NSS", text, "word"), text);
    assert.ok(finds("NSS", "OpenSSL", "substring"));
    assert.ok(finds("NSS", "libnss3", "substring"));
    assert.ok(!finds("NSS", "nss", "word", true), "case-sensitive + word: NSS does not find nss");
    assert.ok(finds("NSS", "NSS.", "word", true));
    // Phrases follow the mode too.
    assert.ok(!finds('"march 2024"', "march 20245", "word"));
    assert.ok(finds('"march 2024"', "march 20245", "substring"));
  });

  test("subject: follows the mode", () => {
    const text = { subject: "OpenSSL update", body: "x" };
    const run = (mode) => matchText(text, { matchers: [], subjectFilter: buildSubjectFilter("NSS", mode) });
    assert.ok(run("substring").match, "substring: subject:NSS matches OpenSSL");
    assert.equal(run("word").match, undefined, "word: subject:NSS does not match OpenSSL");
    assert.ok(matchText({ subject: "About NSS." }, { matchers: [], subjectFilter: buildSubjectFilter("nss", "word") }).match);
    assert.ok(matchText({ subject: "Weekly  Report" }, { matchers: [], subjectFilter: buildSubjectFilter("weekly report", "word") }).match);
    assert.equal(buildSubjectFilter("", "word"), null);
    assert.equal(buildSubjectFilter(undefined, "substring"), null);
  });
});

// --- Helpers ----------------------------------------------------------------------------
suite("parseTerms", () => {
  test("words and quoted phrases, each term once", () => {
    assert.deepEqual(parseTerms('invoice "march 2024" acme'), ["invoice", "march 2024", "acme"]);
    assert.deepEqual(parseTerms("a a b A"), ["a", "b", "A"]);
    assert.deepEqual(parseTerms('“curly quotes” x'), ["curly quotes", "x"]);
    assert.deepEqual(parseTerms('"a"b'), ["a", "b"]);
  });

  test("spaces, empty phrases and stray quotes", () => {
    assert.deepEqual(parseTerms(""), []);
    assert.deepEqual(parseTerms("   "), []);
    assert.deepEqual(parseTerms('"" x'), ["x"]);
    assert.deepEqual(parseTerms('"  spaced  phrase  "'), ["spaced  phrase"]);
    assert.deepEqual(parseTerms('alpha "beta gamma'), ["alpha", "beta", "gamma"], "an unterminated quote is dropped");
    assert.deepEqual(parseTerms('delta"x'), ['delta"x'], "a quote inside a word stays");
  });
});

suite("ranges, segments and snippets", () => {
  test("mergeRanges sorts, merges overlapping and touching ranges and their terms", () => {
    const input = [
      { start: 5, end: 7, terms: new Set([1]) }, { start: 0, end: 2, terms: new Set([0]) }, { start: 2, end: 3, terms: new Set([2]) },
      { start: 6, end: 10 }, { start: 20, end: 21, extra: "dropped" }, { start: 20, end: 20 },
    ];
    const copy = structuredClone(input);
    assert.deepEqual(mergeRanges(input), [
      { start: 0, end: 3, terms: new Set([0, 2]) }, { start: 5, end: 10, terms: new Set([1]) }, { start: 20, end: 21, terms: new Set() },
    ]);
    assert.deepEqual(input, copy, "the input is not changed");
    assert.deepEqual(mergeRanges([{ start: 0, end: 10 }, { start: 2, end: 3 }]), [{ start: 0, end: 10, terms: new Set() }]);
    assert.deepEqual(mergeRanges([]), []);
  });

  test("toSegments splits text into plain and highlighted parts", () => {
    assert.deepEqual(toSegments("abcdef", [{ start: 1, end: 2 }, { start: 3, end: 5 }]), [
      { text: "a", hit: false }, { text: "b", hit: true }, { text: "c", hit: false }, { text: "de", hit: true }, { text: "f", hit: false },
    ]);
    assert.deepEqual(toSegments("abcdef", [{ start: 2, end: 3 }], 1, 4), [
      { text: "b", hit: false }, { text: "c", hit: true }, { text: "d", hit: false },
    ]);
    assert.deepEqual(toSegments("abc", [{ start: 0, end: 3 }]), [{ text: "abc", hit: true }]);
    assert.deepEqual(toSegments("abc", []), [{ text: "abc", hit: false }]);
    assert.deepEqual(toSegments("", []), []);
  });

  const at = (text, word, term = 0) => {
    const start = text.indexOf(word);
    return { start, end: start + word.length, terms: new Set([term]) };
  };

  test("makeSnippets: context around the match, ellipses where cut, whitespace collapsed", () => {
    assert.deepEqual(makeSnippets("hello world", [at("hello world", "world")]), [[{ text: "hello ", hit: false }, { text: "world", hit: true }]]);
    const long = `${"a".repeat(100)} needle ${"b".repeat(100)}`;
    assert.deepEqual(makeSnippets(long, [at(long, "needle")], { radius: 10 }), [[
      { text: "…aaaaaaaaa ", hit: false }, { text: "needle", hit: true }, { text: " bbbbbbbbb…", hit: false },
    ]]);
    const spaced = "  x\n\n  needle\t\ty  ";
    assert.deepEqual(makeSnippets(spaced, [at(spaced, "needle")]), [[
      { text: "x ", hit: false }, { text: "needle", hit: true }, { text: " y", hit: false },
    ]]);
    assert.deepEqual(makeSnippets("abc", []), []);
  });

  test("makeSnippets: close matches share a snippet, far ones do not", () => {
    const text = `one ${"-".repeat(50)} two ${"-".repeat(300)} three`;
    const snippets = makeSnippets(text, [at(text, "one"), at(text, "two"), at(text, "three")], { radius: 30 });
    assert.equal(snippets.length, 2);
    assert.deepEqual(snippets[0].filter((s) => s.hit).map((s) => s.text), ["one", "two"]);
    assert.deepEqual(snippets[1].filter((s) => s.hit).map((s) => s.text), ["three"]);
  });

  test("makeSnippets: over the maximum, every term gets a snippet first", () => {
    const filler = "-".repeat(100);
    const text = `${Array.from({ length: 6 }, (_, i) => `alpha${i}`).join(filler)}${filler}omega`;
    const matches = [...Array.from({ length: 6 }, (_, i) => at(text, `alpha${i}`, 0)), at(text, "omega", 1)];
    const snippets = makeSnippets(text, matches, { radius: 10, max: 3 });
    assert.deepEqual(snippets.map((s) => s.find((x) => x.hit).text), ["alpha0", "alpha1", "omega"]);
  });

  test("makeSnippets: an emoji is never cut in half", () => {
    const before = "😀abcneedle";
    const [first] = makeSnippets(before, [at(before, "needle")], { radius: 4 });
    assert.equal(first[0].text, "…abc");
    const after = "needleabc😀";
    const [last] = makeSnippets(after, [at(after, "needle")], { radius: 4 });
    assert.equal(last.at(-1).text, "abc…");
  });
});

suite("subject filter helpers", () => {
  test("includesIgnoreCase: case-insensitive, ignores spaces around the part", () => {
    assert.ok(includesIgnoreCase("Hello World", "  world "));
    assert.ok(includesIgnoreCase("ÀBC", "àb"));
    assert.ok(includesIgnoreCase("abc", ""));
    assert.ok(!includesIgnoreCase(null, "x"));
    assert.ok(!includesIgnoreCase("abc", "abd"));
  });

  test("buildSubjectFilter: substring outside word mode (regex mode too), always case-insensitive", () => {
    assert.ok(buildSubjectFilter("  Report ", "substring")("weekly REPORT"));
    assert.ok(!buildSubjectFilter("a.c", "regex")("abc"), "regex mode: a literal substring test");
    assert.ok(buildSubjectFilter("a.c", "regex")("x A.C y"));
    assert.ok(buildSubjectFilter("café", "word")("Un CAFÉ."));
    assert.ok(!buildSubjectFilter("caf", "word")("café"));
    assert.equal(buildSubjectFilter("   ", "substring"), null);
  });
});

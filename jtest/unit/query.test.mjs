// lib/query.js: the search box parser and the page's date fields.
import "../helpers/silence-console.mjs";
import { suite, test } from "node:test";
import assert from "node:assert/strict";
import { OPERATORS, addDateRange, describeDateRange, parseQuery } from "../../lib/query.js";
import { buildTermMatchers } from "../../lib/matchers.js";

const NOW = new Date(2024, 5, 15, 12, 0, 0); // 15 June 2024, local
const parse = (text, now = NOW) => parseQuery(text, { now });
const d = (day = "", month = "", year = "") => ({ day, month, year });
const at = (...args) => new Date(...args).getTime();

suite("parseQuery (ported)", () => {
  test("words, phrases and filters", () => {
    const r = parse('invoice "march 2024" from:acme TO:"Mario Rossi" cc:bob bcc:eve subject:"weekly report" has:attachment is:encrypted in:"Sent Mail"');
    assert.equal(r.query, 'invoice "march 2024"');
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.filters, {
      from: "acme", to: "Mario Rossi", cc: "bob", bcc: "eve", subject: "weekly report", hasAttachment: true, encryptedOnly: true, inFolder: "Sent Mail",
    });
    assert.deepEqual(r.chips.map((c) => c.label), [
      "From: acme", "To: Mario Rossi", "Cc: bob", "Bcc: eve", "Subject: weekly report", "Has attachment", "Encrypted", "In folder: Sent Mail",
    ]);
    assert.ok(r.chips.every((c) => c.kind === "filter"));
  });

  test("dates", () => {
    let r = parse("after:2024-03-01 before:2024/04/02");
    assert.deepEqual(r.problems, []);
    assert.equal(r.query, "");
    assert.equal(r.filters.fromDate.getTime(), at(2024, 2, 1));
    assert.equal(r.filters.toDate.getTime(), at(2024, 3, 2));
    r = parse("after:2023 before:2024-02");
    assert.equal(r.filters.fromDate.getTime(), at(2023, 0, 1));
    assert.equal(r.filters.toDate.getTime(), at(2024, 1, 1));
    r = parse("newer_than:7d");
    assert.equal(r.filters.fromDate.getTime(), at(2024, 5, 8, 12));
    assert.equal(r.chips[0].label, "Newer than: 7 days");
    assert.equal(parse("newer_than:1m").filters.fromDate.getTime(), at(2024, 4, 15, 12));
    assert.equal(parse("newer_than:2y").filters.fromDate.getTime(), at(2022, 5, 15, 12));
    assert.equal(parse("newer_than:3h").filters.fromDate.getTime(), at(2024, 5, 15, 9));
    assert.equal(parse("newer_than:1w").chips[0].label, "Newer than: 1 week");
    // The later start wins.
    assert.equal(parse("after:2024-06-10 newer_than:30d").filters.fromDate.getTime(), at(2024, 5, 10));
    assert.equal(parse("after:2020-01-01 newer_than:30d").filters.fromDate.getTime(), at(2024, 4, 16, 12));
  });

  test("problems block the search", () => {
    for (const text of ["after:ieri", "after:2024-02-30", "before:2024-13", "newer_than:7", "newer_than:x3d", "has:pdf", "is:unread", "from:", 'from:""',
      "from:a from:b", "after:2024-05-01 before:2024-04-01"]) {
      const r = parse(`invoice ${text}`);
      assert.ok(r.problems.length > 0, text);
      assert.ok(r.chips.some((c) => c.kind === "problem"), text);
    }
    assert.match(parse("after:ieri").problems[0], /not a date/);
  });

  test("not filters, searched as text", () => {
    let r = parse("ticket:1234 Re: https://example.com/a 10:30");
    assert.equal(r.query, "ticket:1234 Re: https://example.com/a 10:30");
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.chips.map((c) => [c.kind, c.label]), [["warning", "ticket:1234: not a filter, searched as text"]]);
    r = parse('"from:acme" invoice');
    assert.equal(r.query, '"from:acme" invoice');
    assert.deepEqual(r.filters, {});
    assert.equal(parse('“curly quotes” x').query, '“curly quotes” x');
    // Same terms as before the parser existed.
    const terms = (q) => buildTermMatchers({ query: q, mode: "substring", caseSensitive: false }).map((m) => m.term);
    const raw = 'alpha   "beta  gamma"  delta"x';
    assert.deepEqual(terms(parse(raw).query), terms(raw));
  });
});

suite("parseQuery: edge cases", () => {
  test("empty input", () => {
    for (const text of ["", "   ", null, undefined]) {
      assert.deepEqual(parseQuery(text, { now: NOW }), { query: "", filters: {}, chips: [], problems: [] }, String(text));
    }
  });

  test("quoting: curly quotes, unterminated quotes, spaces inside quotes", () => {
    assert.equal(parse("from:“Mario Rossi”").filters.from, "Mario Rossi");
    assert.equal(parse('from:"Mario Rossi').filters.from, "Mario Rossi", "an unterminated quoted value runs to the end");
    assert.equal(parse('subject:"  spaced  out  "').filters.subject, "spaced  out");
    assert.equal(parse('"abc def').query, '"abc def', "an unterminated phrase stays one term");
    const r = parse('from:"a b" "c d" e');
    assert.equal(r.filters.from, "a b");
    assert.equal(r.query, '"c d" e');
  });

  test("operator names are case-insensitive, values keep their case", () => {
    const r = parse("FROM:Acme HAS:Attachments Is:ENCRYPTED In:Inbox");
    assert.deepEqual(r.filters, { from: "Acme", hasAttachment: true, encryptedOnly: true, inFolder: "Inbox" });
    assert.deepEqual(r.problems, []);
  });

  test("unknown operators: words to find; a warning only when they have a value", () => {
    let r = parse('foo:bar foo: Re: http://x.org mailto:me@x foo:"a b"');
    assert.equal(r.query, 'foo:bar foo: Re: http://x.org mailto:me@x foo:"a b"');
    assert.deepEqual(r.filters, {});
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.chips.map((c) => c.label), [
      "foo:bar: not a filter, searched as text", "mailto:me@x: not a filter, searched as text", 'foo:"a b": not a filter, searched as text',
    ]);
    // Not a name followed by a colon: a plain word, no warning.
    r = parse("ticket2:x 10:30");
    assert.equal(r.query, "ticket2:x 10:30");
    assert.deepEqual(r.chips, []);
  });

  test("problems: every one is listed and shown as a chip, the valid filters still apply", () => {
    const r = parse("x from:a from:b in: is:unread has:pdf after:2024-02-30 newer_than:1.5d");
    assert.equal(r.problems.length, 6);
    assert.deepEqual(r.chips.filter((c) => c.kind === "problem").map((c) => c.label), r.problems);
    assert.match(r.problems[0], /^from:b: from: can be used only once \(already from:a\)$/);
    assert.match(r.problems[1], /needs a value/);
    assert.match(r.problems[2], /only is:encrypted/);
    assert.match(r.problems[3], /only has:attachment/);
    assert.match(r.problems[4], /not a date/);
    assert.match(r.problems[5], /number and a unit/);
    assert.deepEqual(r.filters, { from: "a" });
    assert.equal(r.query, "x");
  });

  test("each operator once, the dates too", () => {
    for (const text of ["in:a in:b", "after:2024 after:2023", "before:2024 before:2023", "newer_than:1d newer_than:2d",
      "has:attachment has:attachment", "is:encrypted is:encrypted", "subject:a subject:b"]) {
      assert.equal(parse(text).problems.length, 1, text);
    }
  });

  test("dates: the start must be before the end", () => {
    assert.equal(parse("after:2024-01-01 before:2024-01-01").problems.length, 1, "equal: nothing can match");
    assert.deepEqual(parse("after:2024-01-01 before:2024-01-02").problems, []);
    assert.equal(parse("newer_than:1d before:2024-06-01").problems.length, 1, "newer_than: counts as the start");
    assert.equal(parse("after:2024-02-29").filters.fromDate.getTime(), at(2024, 1, 29), "29 February of a leap year");
    assert.equal(parse("after:2023-02-29").problems.length, 1);
    assert.equal(parse("after:2024-3-5").filters.fromDate.getTime(), at(2024, 2, 5), "one-digit month and day");
    for (const text of ["after:24-03-01", "after:2024-03-01T10:00", "after:01/03/2024", "after:2024-00", "after:2024-01-00"]) {
      assert.equal(parse(text).problems.length, 1, text);
    }
  });

  test("relative dates: units, labels and the injected now", () => {
    assert.equal(parse("newer_than:0d").filters.fromDate.getTime(), NOW.getTime());
    assert.equal(parse("newer_than:1h").chips[0].label, "Newer than: 1 hour");
    assert.equal(parse("newer_than:2W").chips[0].label, "Newer than: 2 weeks");
    assert.equal(parse("newer_than:2W").filters.fromDate.getTime(), at(2024, 5, 1, 12));
    assert.equal(parse("newer_than:1y").chips[0].label, "Newer than: 1 year");
    assert.equal(parse("newer_than:3m").chips[0].label, "Newer than: 3 months");
    const now = new Date(2025, 0, 10, 8, 30);
    assert.equal(parse("newer_than:10d", now).filters.fromDate.getTime(), at(2024, 11, 31, 8, 30), "over the new year");
    assert.equal(NOW.getTime(), at(2024, 5, 15, 12), "now is not changed");
  });

  test("relative dates: the real time when no now is given", () => {
    const expected = new Date();
    expected.setDate(expected.getDate() - 1);
    const { fromDate } = parseQuery("newer_than:1d").filters;
    assert.ok(Math.abs(fromDate.getTime() - expected.getTime()) < 5000);
  });

  test("newer_than: months and years at the end of a month do not roll over", () => {
    // Before the fix, 31 March - 1 month gave 2 March: mail of 29 Feb - 1 Mar was left out.
    const endOfMarch = new Date(2024, 2, 31, 12);
    assert.equal(parse("newer_than:1m", endOfMarch).filters.fromDate.getTime(), at(2024, 1, 29, 12));
    assert.equal(parse("newer_than:13m", endOfMarch).filters.fromDate.getTime(), at(2023, 1, 28, 12));
    assert.equal(parse("newer_than:1m", new Date(2024, 4, 31, 8)).filters.fromDate.getTime(), at(2024, 3, 30, 8));
    assert.equal(parse("newer_than:1m", new Date(2024, 0, 31, 8)).filters.fromDate.getTime(), at(2023, 11, 31, 8), "across the year");
    assert.equal(parse("newer_than:2m", new Date(2024, 2, 15, 9)).filters.fromDate.getTime(), at(2024, 0, 15, 9), "same day when it exists");
    assert.equal(parse("newer_than:1y", new Date(2024, 1, 29, 12)).filters.fromDate.getTime(), at(2023, 1, 28, 12), "29 February - 1 year");
    assert.equal(parse("newer_than:4y", new Date(2024, 1, 29, 12)).filters.fromDate.getTime(), at(2020, 1, 29, 12));
  });

  test("OPERATORS lists every operator for the help text", () => {
    assert.deepEqual(OPERATORS, ["from:", "to:", "cc:", "bcc:", "subject:", "after:", "before:", "newer_than:", "has:attachment", "is:encrypted", "in:"]);
  });
});

suite("page date range (ported)", () => {
  test("full dates, both days included, narrower range wins", () => {
    let filters = {};
    assert.deepEqual(addDateRange(filters, { from: d("1", "3", "2024"), to: d("31", "03", "2024") }), []);
    assert.equal(filters.fromDate.getTime(), at(2024, 2, 1));
    assert.equal(filters.toDate.getTime(), at(2024, 3, 1), "To day included: toDate is the next midnight");
    assert.equal(filters.dateParts, undefined);
    filters = parse("x after:2024-03-10 before:2024-03-20").filters;
    assert.deepEqual(addDateRange(filters, { from: d("1", "3", "2024"), to: d("31", "3", "2024") }), []);
    assert.equal(filters.fromDate.getTime(), at(2024, 2, 10));
    assert.equal(filters.toDate.getTime(), at(2024, 2, 20));
    filters = parse("x after:2024-03-01").filters;
    addDateRange(filters, { from: d("15", "3", "2024"), to: d() });
    assert.equal(filters.fromDate.getTime(), at(2024, 2, 15));
    assert.equal(filters.toDate, undefined);
    filters = {};
    assert.deepEqual(addDateRange(filters, { from: d(), to: d() }), []);
    assert.deepEqual(filters, {});
    assert.deepEqual(addDateRange({}, {}), [], "no fields at all");
    assert.match(addDateRange({}, { from: d("31", "3", "2024"), to: d("1", "3", "2024") })[0], /not before/);
    assert.deepEqual(addDateRange({}, { from: d("1", "3", "2024"), to: d("1", "3", "2024") }), [], "one day");
    assert.match(addDateRange(parse("before:2024-01-01").filters, { from: d("1", "2", "2024") })[0], /not before/);
  });

  test("partial dates with the year are real dates", () => {
    // No day, From 01/2024, To 07/2024.
    let filters = {};
    assert.deepEqual(addDateRange(filters, { from: d("", "01", "2024"), to: d("", "07", "2024") }), []);
    assert.equal(filters.fromDate.getTime(), at(2024, 0, 1));
    assert.equal(filters.toDate.getTime(), at(2024, 7, 1), "until 31 July included");
    filters = {};
    addDateRange(filters, { from: d("", "", "2023"), to: d("", "", "2024") });
    assert.equal(filters.fromDate.getTime(), at(2023, 0, 1));
    assert.equal(filters.toDate.getTime(), at(2025, 0, 1));
    filters = {};
    addDateRange(filters, { from: d("", "", "2024") });
    assert.equal(filters.fromDate.getTime(), at(2024, 0, 1));
    assert.equal(filters.toDate, undefined, "only From: no end");
    filters = {};
    addDateRange(filters, { to: d("", "12", "2024") });
    assert.equal(filters.toDate.getTime(), at(2025, 0, 1), "December: until the year end");
    // Year and day without the month: the year as a limit, the day of every month.
    filters = {};
    addDateRange(filters, { from: d("15", "", "2024"), to: d("15", "", "2024") });
    assert.equal(filters.fromDate.getTime(), at(2024, 0, 1));
    assert.equal(filters.toDate.getTime(), at(2025, 0, 1));
    assert.deepEqual(filters.dateParts, [{ unit: "day", from: 15, to: 15 }]);
  });

  test("without the year, the parts repeat", () => {
    let filters = {};
    addDateRange(filters, { from: d("", "3"), to: d("", "6") });
    assert.equal(filters.fromDate, undefined);
    assert.equal(filters.toDate, undefined);
    assert.deepEqual(filters.dateParts, [{ unit: "monthDay", from: 301, to: 631 }]);
    filters = {};
    addDateRange(filters, { from: d("10", "3") });
    assert.deepEqual(filters.dateParts, [{ unit: "monthDay", from: 310, to: null }]);
    filters = {};
    addDateRange(filters, { from: d("10"), to: d("20") });
    assert.deepEqual(filters.dateParts, [{ unit: "day", from: 10, to: 20 }]);
    filters = {};
    addDateRange(filters, { from: d("", "11"), to: d("", "2") });
    assert.deepEqual(filters.dateParts, [{ unit: "monthDay", from: 1101, to: 231 }], "over the new year: kept as is");
    filters = {};
    addDateRange(filters, { from: d("", "", "2024"), to: d("", "6") });
    assert.equal(filters.fromDate.getTime(), at(2024, 0, 1));
    assert.deepEqual(filters.dateParts, [{ unit: "monthDay", from: null, to: 631 }], "a year on one side, a month on the other");
    assert.deepEqual(addDateRange({}, { from: d("29", "2") }), [], "29 February exists in leap years");
  });

  test("wrong values block the search", () => {
    for (const [range, re] of [
      [{ from: d("32") }, /day/], [{ from: d("", "13") }, /month/], [{ to: d("", "", "24") }, /year/],
      [{ from: d("x") }, /day/], [{ to: d("31", "4", "2024") }, /not a date/], [{ to: d("30", "2") }, /not a date/],
      [{ from: d("29", "2", "2023") }, /not a date/], [{ from: d("", "", "2025"), to: d("", "", "2024") }, /not before/],
    ]) {
      const filters = {};
      const problems = addDateRange(filters, range);
      assert.ok(problems.length > 0, JSON.stringify(range));
      assert.match(problems[0], re, JSON.stringify(range));
      assert.deepEqual(filters, {}, "nothing applied when a field is wrong");
    }
  });

  test("the description says what is searched", () => {
    const text = (range) => describeDateRange(range, { locale: "en-GB" });
    assert.equal(text({}).text, "");
    assert.equal(text({ from: d("", "01", "2024"), to: d("", "07", "2024") }).text, "1 Jan 2024 – 31 Jul 2024");
    assert.equal(text({ from: d("", "", "2024") }).text, "from 1 Jan 2024");
    assert.equal(text({ to: d("", "", "2024") }).text, "until 31 Dec 2024");
    assert.equal(text({ from: d("", "3"), to: d("", "6") }).text, "every year, March – June");
    assert.equal(text({ from: d("", "3"), to: d("", "3") }).text, "every year, March");
    assert.equal(text({ from: d("", "11"), to: d("", "2") }).text, "every year, November – February (over the new year)");
    assert.equal(text({ from: d("15", "3") }).text, "every year, from 15 March");
    assert.equal(text({ from: d("15") }).text, "from day 15 of every month");
    assert.equal(text({ from: d("15"), to: d("15") }).text, "day 15 of every month");
    assert.equal(text({ from: d("25"), to: d("5") }).text, "days 25–5 of every month (over the month end)");
    assert.equal(text({ from: d("15", "", "2024"), to: d("15", "", "2024") }).text, "1 Jan 2024 – 31 Dec 2024; day 15 of every month");
    const wrong = text({ from: d("32", "13"), to: d("", "", "99") });
    assert.equal(wrong.text, "");
    assert.equal(wrong.problems.length, 3);
    assert.deepEqual(wrong.invalid, ["fromDay", "fromMonth", "toYear"]);
  });
});

suite("page date range: edge cases", () => {
  test("describeDateRange: one side only, no range at all, a single day", () => {
    const text = (range) => describeDateRange(range, { locale: "en-GB" }).text;
    assert.deepEqual(describeDateRange(undefined), { text: "", problems: [], invalid: [] });
    assert.equal(text({ to: d("", "6") }), "every year, until June");
    assert.equal(text({ to: d("10") }), "until day 10 of every month");
    assert.equal(text({ to: d("5", "6") }), "every year, until 5 June");
    assert.equal(text({ from: d("1", "3", "2024"), to: d("1", "3", "2024") }), "1 Mar 2024 – 1 Mar 2024");
  });

  test("describeDateRange: invalid field ids", () => {
    assert.deepEqual(describeDateRange({ from: d("", "", "2025"), to: d("", "", "2024") }).invalid, ["fromYear", "toYear"]);
    assert.deepEqual(describeDateRange({ to: d("31", "4") }).invalid, ["toDay"]);
    assert.deepEqual(describeDateRange({ from: d("1", "1", "0999") }).invalid, ["fromYear"]);
  });

  test("addDateRange: fields are trimmed, numbers are accepted, leading zeros are fine", () => {
    const filters = {};
    assert.deepEqual(addDateRange(filters, { from: { day: " 01 ", month: 3, year: "2024 " } }), []);
    assert.equal(filters.fromDate.getTime(), at(2024, 2, 1));
    assert.match(addDateRange({}, { from: d("1.5") })[0], /not a day/);
    assert.match(addDateRange({}, { from: d("", "", "20245") })[0], /not a year/);
  });

  test("addDateRange: repeating parts add up with those already in the filters", () => {
    const filters = { dateParts: [{ unit: "day", from: 1, to: 2 }] };
    addDateRange(filters, { from: d("", "3") });
    assert.deepEqual(filters.dateParts, [{ unit: "day", from: 1, to: 2 }, { unit: "monthDay", from: 301, to: null }]);
  });

  test("addDateRange: repeating parts alone never conflict with the box's dates", () => {
    const filters = parse("after:2024-05-01 before:2024-04-01").filters;
    assert.deepEqual(addDateRange(filters, { from: d("10") }), [], "the box's own problem is reported by parseQuery");
  });
});

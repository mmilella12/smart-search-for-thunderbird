// Query syntax (TODO.md step 5). Owner: Person B.
// Turns what the user types into the {query, filters} that search() takes:
//   invoice "march 2024" from:acme after:2024-01-01 has:attachment
//   → query: 'invoice "march 2024"', filters: {from: "acme", fromDate, hasAttachment: true}
// Every filter understood comes back as a chip, so the page can show what the
// search will do. A filter with a value it cannot use (after:yesterday) is a
// problem: the page refuses to search rather than search without it. A word
// that only looks like a filter (foo:bar) is searched as text, with a warning.

const QUOTES = `"“”`;
// name:"quoted value" | name:value | "quoted phrase" | word
const TOKEN = new RegExp(
  `([A-Za-z_]+):(?:[${QUOTES}]([^${QUOTES}]*)[${QUOTES}]?|([^\\s${QUOTES}]*))`
  + `|[${QUOTES}][^${QUOTES}]*[${QUOTES}]?`
  + "|\\S+",
  "g",
);
const TEXT_FILTERS = {
  from: "From",
  to: "To", // any recipient: To, Cc or Bcc
  cc: "Cc",
  bcc: "Bcc",
  subject: "Subject",
};
const UNITS = { h: "hour", d: "day", w: "week", m: "month", y: "year" };
const DATE_HELP = "a date like 2024-03-01, 2024-03 or 2024";

/** The operators, for the page's help text. */
export const OPERATORS = [
  ...Object.keys(TEXT_FILTERS).map((name) => `${name}:`),
  "after:", "before:", "newer_than:", "has:attachment", "is:encrypted", "in:",
];

/**
 * @typedef {{kind: "filter"|"warning"|"problem", label: string}} Chip
 * filter: a filter understood; warning: something searched differently than
 * it may look; problem: something that prevents the search.
 */

/**
 * Parses the search box.
 * @param {string} text
 * @param {{now?: Date}} [options] now: the reference for newer_than:
 * @returns {{query: string, filters: object, chips: Chip[], problems: string[]}}
 *   query: the words and "phrases" to find (for buildTermMatchers()).
 *   filters: from, to, cc, bcc, subject, fromDate, toDate, hasAttachment,
 *   encryptedOnly, inFolder; only those given.
 *   problems: the reasons not to search, empty if the query is usable.
 */
export function parseQuery(text, { now = new Date() } = {}) {
  const terms = [];
  const filters = {};
  const chips = [];
  const problems = [];
  const seen = {}; // operator → its first token
  let newerThan = null;
  const problem = (message) => {
    problems.push(message);
    chips.push({ kind: "problem", label: message });
  };
  // Each operator once: two from: could mean "either" or "both".
  const once = (name, raw) => {
    if (!(name in seen)) {
      seen[name] = raw;
      return true;
    }
    problem(`${raw}: ${name}: can be used only once (already ${seen[name]})`);
    return false;
  };

  for (const m of (text ?? "").matchAll(TOKEN)) {
    const [raw, rawName, quoted, plain] = m;
    if (rawName === undefined) {
      terms.push(raw);
      continue;
    }
    const name = rawName.toLowerCase();
    const value = (quoted ?? plain ?? "").trim();
    if (!isOperator(name)) {
      // Not ours: "Re:", "ticket:1234", "https://…" are words to find.
      terms.push(raw);
      if (value && !value.startsWith("//")) {
        chips.push({ kind: "warning", label: `${raw}: not a filter, searched as text` });
      }
      continue;
    }
    if (!value) {
      problem(`${raw} needs a value`);
      continue;
    }
    if (name in TEXT_FILTERS) {
      if (once(name, raw)) {
        filters[name] = value;
        chips.push({ kind: "filter", label: `${TEXT_FILTERS[name]}: ${value}` });
      }
    } else if (name === "after" || name === "before") {
      const date = parseDay(value);
      if (!date) problem(`${raw}: not a date (use ${DATE_HELP})`);
      else if (once(name, raw)) {
        if (name === "after") filters.fromDate = date;
        else filters.toDate = date;
        chips.push({ kind: "filter", label: name === "after" ? `After: ${value} (included)` : `Before: ${value} (excluded)` });
      }
    } else if (name === "newer_than") {
      const since = parseAge(value, now);
      if (!since) problem(`${raw}: use a number and a unit, e.g. 7d, 2w, 3m, 1y (h: hours, d: days, w: weeks, m: months, y: years)`);
      else if (once(name, raw)) {
        newerThan = since;
        chips.push({ kind: "filter", label: `Newer than: ${since.label}` });
      }
    } else if (name === "has") {
      if (!/^attachments?$/i.test(value)) problem(`${raw}: only has:attachment is supported`);
      else if (once(name, raw)) {
        filters.hasAttachment = true;
        chips.push({ kind: "filter", label: "Has attachment" });
      }
    } else if (name === "is") {
      if (value.toLowerCase() !== "encrypted") problem(`${raw}: only is:encrypted is supported`);
      else if (once(name, raw)) {
        filters.encryptedOnly = true;
        chips.push({ kind: "filter", label: "Encrypted" });
      }
    } else if (name === "in") {
      if (once(name, raw)) {
        filters.inFolder = value;
        chips.push({ kind: "filter", label: `In folder: ${value}` });
      }
    }
  }

  // after: and newer_than: both set the start: the later one wins.
  if (newerThan && (!filters.fromDate || newerThan.date > filters.fromDate)) filters.fromDate = newerThan.date;
  if (filters.fromDate && filters.toDate && filters.fromDate >= filters.toDate) {
    problem("The start date (after: / newer_than:) is not before the end date (before:): nothing can match");
  }
  return { query: terms.join(" "), filters, chips, problems };
}

/**
 * Adds the date range chosen in the page's From / To fields to the filters
 * parsed from the search box. Both days are included: To 2024-03-31 keeps
 * the whole of that day. With after:, before: or newer_than: in the box too,
 * both apply, so the narrower range is searched.
 * @param {object} filters from parseQuery(), changed in place
 * @param {{from?: string, to?: string}} range the fields' values ("2024-03-01", or "" when empty)
 * @returns {string[]} problems: the reasons not to search, empty if the range is usable
 */
export function addDateRange(filters, { from = "", to = "" }) {
  const problems = [];
  const start = from ? parseDay(from) : null;
  const end = to ? parseDay(to) : null;
  if (from && !start) problems.push(`the From date "${from}" is not a date`);
  if (to && !end) problems.push(`the To date "${to}" is not a date`);
  if (start && (!filters.fromDate || start > filters.fromDate)) filters.fromDate = start;
  if (end) {
    end.setDate(end.getDate() + 1); // toDate is excluded: the day after
    if (!filters.toDate || end < filters.toDate) filters.toDate = end;
  }
  if ((start || end) && filters.fromDate && filters.toDate && filters.fromDate >= filters.toDate) {
    problems.push("the start date is not before the end date: nothing can match");
  }
  return problems;
}

function isOperator(name) {
  return name in TEXT_FILTERS || ["after", "before", "newer_than", "has", "is", "in"].includes(name);
}

/**
 * The start (local midnight) of a day, month or year: 2024-03-01, 2024/3/1,
 * 2024-03, 2024. Null if it is not a real date.
 */
function parseDay(value) {
  const m = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?$/.exec(value);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2] ?? 1), Number(m[3] ?? 1)];
  const date = new Date(year, month - 1, day);
  // Rejects 2024-02-30, 2024-13…: the Date would roll over.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

/** `now` minus an age like 7d, 12h, 2w, 3m, 1y. */
function parseAge(value, now) {
  const m = /^(\d+)\s*([hdwmy])$/i.exec(value);
  if (!m) return null;
  const count = Number(m[1]);
  const unit = m[2].toLowerCase();
  const date = new Date(now);
  if (unit === "h") date.setHours(date.getHours() - count);
  else if (unit === "d") date.setDate(date.getDate() - count);
  else if (unit === "w") date.setDate(date.getDate() - 7 * count);
  else if (unit === "m") date.setMonth(date.getMonth() - count);
  else date.setFullYear(date.getFullYear() - count);
  return { date, label: `${count} ${UNITS[unit]}${count === 1 ? "" : "s"}` };
}

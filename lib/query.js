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
 *   encryptedOnly, inFolder; only those given. (The page's date fields add
 *   fromDate, toDate and dateParts: addDateRange().)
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
 * @typedef {{day?: string, month?: string, year?: string}} DateFields
 *   what is typed in the day, month and year fields of one side (From or To); "" when empty
 * @typedef {{unit: "monthDay"|"day", from: number|null, to: number|null}} DatePart
 *   a limit that repeats: "monthDay" compares month × 100 + day every year,
 *   "day" the day of the month every month. Both ends are included; when
 *   `from` is after `to`, the range goes over the new year (or the month end).
 */

/**
 * Adds the dates chosen in the page's From / To fields to the filters parsed
 * from the search box. Every field is optional and filters on its own:
 * - with the year: a real date. A missing month or day is the start of the
 *   period for From (2024 → from 1 Jan 2024) and its end for To (07/2024 →
 *   until 31 Jul 2024 included);
 * - the month (and day) without the year: that part of every year;
 * - the day alone: that day of every month;
 * - the year and the day without the month: the year as a limit, and the day
 *   of every month.
 * The two sides both apply. With after:, before: or newer_than: in the box
 * too, the narrower range is searched.
 * @param {object} filters from parseQuery(), changed in place: fromDate, toDate, dateParts
 * @param {{from?: DateFields, to?: DateFields}} range
 * @returns {string[]} problems: the reasons not to search, empty if the dates are usable
 */
export function addDateRange(filters, range) {
  const { fromDate, toDate, dateParts, problems } = readDateRange(range);
  if (problems.length) return problems;
  if (fromDate && (!filters.fromDate || fromDate > filters.fromDate)) filters.fromDate = fromDate;
  if (toDate && (!filters.toDate || toDate < filters.toDate)) filters.toDate = toDate;
  if (dateParts.length) filters.dateParts = [...(filters.dateParts ?? []), ...dateParts];
  if ((fromDate || toDate) && filters.fromDate && filters.toDate && filters.fromDate >= filters.toDate) {
    problems.push("the start date is not before the end date: nothing can match");
  }
  return problems;
}

/**
 * What the page's From / To fields will search, in words, for the line next
 * to them: "1 Jan 2024 – 31 Jul 2024", "every year, March – June".
 * @param {{from?: DateFields, to?: DateFields}} range
 * @param {{locale?: string}} [options] for the month names and dates (default: the system's)
 * @returns {{text: string, problems: string[], invalid: string[]}} text: "" when no field is filled;
 *   invalid: the ids of the fields with a wrong value (fromDay, toYear…)
 */
export function describeDateRange(range, { locale } = {}) {
  const { fromDate, toDate, dateParts, problems, invalid, sides } = readDateRange(range);
  if (problems.length) return { text: "", problems, invalid };
  const date = (d) => d.toLocaleDateString(locale, { dateStyle: "medium" });
  const texts = [];
  if (fromDate || toDate) {
    const last = toDate && new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate() - 1); // toDate is excluded
    texts.push(fromDate && last ? `${date(fromDate)} – ${date(last)}` : fromDate ? `from ${date(fromDate)}` : `until ${date(last)}`);
  }
  for (const part of dateParts) {
    const wraps = part.from !== null && part.to !== null && part.from > part.to;
    if (part.unit === "monthDay") {
      const name = (side) => new Date(2024, side.month - 1, side.day ?? 1)
        .toLocaleDateString(locale, side.day === null ? { month: "long" } : { month: "long", day: "numeric" });
      const [a, b] = [part.from !== null && name(sides.from), part.to !== null && name(sides.to)];
      texts.push(a && b ? (a === b ? `every year, ${a}` : `every year, ${a} – ${b}${wraps ? " (over the new year)" : ""}`)
        : a ? `every year, from ${a}` : `every year, until ${b}`);
    } else {
      const [a, b] = [part.from, part.to];
      texts.push(a !== null && b !== null
        ? (a === b ? `day ${a} of every month` : `days ${a}–${b} of every month${wraps ? " (over the month end)" : ""}`)
        : a !== null ? `from day ${a} of every month` : `until day ${b} of every month`);
    }
  }
  return { text: texts.join("; "), problems: [], invalid: [] };
}

const DATE_UNITS = ["day", "month", "year"];

/** Reads both sides of the page's date fields (see addDateRange()). */
function readDateRange({ from = {}, to = {} } = {}) {
  const problems = [];
  const invalid = [];
  const sides = { from: readDateSide(from, "From", "from", problems, invalid), to: readDateSide(to, "To", "to", problems, invalid) };
  const result = { fromDate: null, toDate: null, dateParts: [], problems, invalid, sides };
  if (problems.length) return result;
  const start = dateLimits(sides.from, false);
  const end = dateLimits(sides.to, true);
  result.fromDate = start.date;
  result.toDate = end.date;
  if (start.monthDay !== null || end.monthDay !== null) result.dateParts.push({ unit: "monthDay", from: start.monthDay, to: end.monthDay });
  if (start.day !== null || end.day !== null) result.dateParts.push({ unit: "day", from: start.day, to: end.day });
  if (result.fromDate && result.toDate && result.fromDate >= result.toDate) {
    problems.push("the From date is not before the To date: nothing can match");
    invalid.push("fromYear", "toYear");
  }
  return result;
}

/** The day, month and year typed on one side, as numbers (null when empty). Wrong values become problems. */
function readDateSide(fields, label, id, problems, invalid) {
  const side = {};
  for (const unit of DATE_UNITS) {
    const text = String(fields[unit] ?? "").trim();
    side[unit] = null;
    if (!text) continue;
    const number = /^\d+$/.test(text) ? Number(text) : NaN;
    const ok = unit === "day" ? number >= 1 && number <= 31
      : unit === "month" ? number >= 1 && number <= 12
        : text.length === 4 && number >= 1000;
    if (ok) {
      side[unit] = number;
    } else {
      problems.push(`${label}: "${text}" is not a ${{ day: "day (1–31)", month: "month (1–12)", year: "year (4 digits)" }[unit]}`);
      invalid.push(`${id}${unit[0].toUpperCase()}${unit.slice(1)}`);
    }
  }
  // A day that its month doesn't have: 31/04, 30/02, 29/02/2023 (29/02 alone is fine: leap years have it).
  if (side.day !== null && side.month !== null) {
    const year = side.year ?? 2024;
    if (new Date(year, side.month - 1, side.day).getMonth() !== side.month - 1) {
      problems.push(`${label}: ${[side.day, side.month, side.year].filter((n) => n !== null).join("/")} is not a date`);
      invalid.push(`${id}Day`);
    }
  }
  return side;
}

/**
 * The limits one side sets: a real date (start included for From, end
 * excluded for To), a month and day of every year, or a day of every month.
 */
function dateLimits({ day, month, year }, end) {
  const limits = { date: null, monthDay: null, day: null };
  if (year !== null && month !== null) {
    if (!end) limits.date = new Date(year, month - 1, day ?? 1);
    else limits.date = day !== null ? new Date(year, month - 1, day + 1) : new Date(year, month, 1);
  } else if (year !== null) {
    limits.date = end ? new Date(year + 1, 0, 1) : new Date(year, 0, 1);
    limits.day = day;
  } else if (month !== null) {
    limits.monthDay = month * 100 + (day ?? (end ? 31 : 1));
  } else {
    limits.day = day;
  }
  return limits;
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
  else {
    // Months and years: the same day of the month, or the last one of a shorter month
    // (31 March - 1 month = 29 February; setMonth() alone would roll over to 2 March).
    const day = date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() - (unit === "m" ? count : 12 * count));
    date.setDate(Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()));
  }
  return { date, label: `${count} ${UNITS[unit]}${count === 1 ? "" : "s"}` };
}

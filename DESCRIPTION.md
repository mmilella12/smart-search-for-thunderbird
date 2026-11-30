# Exact Search: skeleton description

A minimal skeleton of a Thunderbird extension that searches text directly inside email bodies. The places still to be written are marked `// TODO:` in the code (`<!-- TODO -->` in HTML, `/* TODO */` in CSS).

## Current state
- **Already works:** the toolbar button opens the search page. The form submits, the Cancel button turns on and off, and the status message updates.
- **Not working yet:** the search finds nothing, because `search()` is empty and yields no results.

## Layout
```
Hack-week/
├── manifest.json        extension configuration
├── background.js        opens the search page
├── search/              user interface        (Person B)
│   ├── search.html
│   ├── search.css
│   └── search.js
└── lib/                 search engine         (Person A)
    ├── matchers.js
    ├── body.js
    └── search.js
```

## File by file

### `manifest.json`
Tells Thunderbird what the extension is.
- `permissions`: `messagesRead` to read messages, `accountsRead` to read accounts and folders.
- `browser_action`: the toolbar button.
- `background`: the always-running script (`background.js`).
- `strict_min_version: 115.0`: minimum Thunderbird version. **To check** with `thunderbird --version`. On Thunderbird 128 or later you can switch to `manifest_version: 3` and rename `browser_action` to `action`, in both `manifest.json` and `background.js`.
- `id`: the extension's identifier. Replace it with your own before publishing.

### `background.js` (complete)
When the button is clicked, opens `search/search.html` in a new tab. Nothing to do here.

### `search/search.html` (Person B)
The search page. It contains:
- the text field `#query`;
- the mode selector `#mode` (substring, whole word, regex);
- the `#caseSensitive` checkbox;
- the filters: `#from`, `#subject`, `#fromDate`, `#toDate`, `#hasAttachment`;
- the Search and `#cancel` buttons;
- the status paragraph `#status` and the results list `#results`.

**TODO:** add the "fuzzy" option (phase 2) and the folder/account picker.

### `search/search.css` (Person B)
Minimal styling: the results list and a yellow `<mark>` to highlight matched text.
**TODO:** form layout, colors, dark theme.

### `search/search.js` (Person B)
Connects the form to the search engine.
- **Done:** on submit, calls `search()` and appends each result to the list as it arrives. Handles the Cancel button with an `AbortController`. Clicking a result opens the message with `messenger.messageDisplay.open()`.
- **TODO in `readFilters()`:** read the filter fields and return `{from, subject, fromDate, toDate, hasAttachment, folderIds}`.
- **TODO in `renderResult()`:** show sender, date, and snippets with `<mark>` around the matched text.
- **TODO:** progress bar using `result.progress`.
- **TODO:** different error messages for invalid regex, missing permissions, and other errors.
- **Security rule:** always use `textContent` or `createElement`, **never** `innerHTML` with text coming from emails.

### `lib/matchers.js` (Person A)
Decides whether and where a text matches the query.
- `buildMatcher({query, mode, caseSensitive})` returns an object with `find(text)`, which returns the list of matches `[{start, end}]`.
  - **TODO:** exact substring, whole word (with Unicode boundaries, so "car" does not match "cart" and accented letters work), regex.
  - If the regex is invalid, it must throw an `Error` with a readable message.
- `makeSnippet(text, match, radius)` returns `{before, hit, after}`, the text around the match.
  - **TODO:** compute the three pieces and replace line breaks with spaces.

### `lib/body.js` (Person A)
- `extractText(fullMessage)` takes the result of `messenger.messages.getFull()` and returns the body text.
  - **TODO:** walk all nested `parts`, prefer `text/plain`, and if it is missing use `text/html` with tags stripped.

### `lib/search.js` (Person A)
- `search({query, mode, caseSensitive, filters, signal})` is an async generator: it yields results one at a time so the UI can show them right away.
- Each result has the shape `{message, snippets: [{before, hit, after}], progress: {done, total}}`.
- **TODO (steps in the code):**
  1. `messenger.messages.query()` with the lightweight filters;
  2. go through the pages with `continueList()`;
  3. `getFull()` in batches of 5-10 messages, then `extractText()`;
  4. `matcher.find()` and `makeSnippet()` for each match, with a cap on snippets per message;
  5. stop if `signal.aborted`;
  6. `yield` the result.

## Contract between Person A and Person B
The two halves talk only through `search()`. Until Person A is done, Person B can temporarily replace `search()` with a fake version that yields fixed data:
```js
export async function* search() {
  yield {
    message: { id: 1, subject: "Test", author: "a@b.com", date: new Date() },
    snippets: [{ before: "text before ", hit: "word", after: " text after" }],
    progress: { done: 1, total: 1 },
  };
}
```

## How to try the extension
1. In Thunderbird, open `about:debugging` (or **Tools → Developer Tools → Debug Add-ons**).
2. Click **Load Temporary Add-on…** and pick `manifest.json`.
3. The "Exact Search" button appears in the toolbar. Clicking it opens the search page.
4. After each code change, press **Reload** on the same page.
5. To see errors, use **Inspect** on the debugging page.

## Next phases (after the MVP)
- **Phase 2:** fuzzy search and relevance ranking.
- **Phase 3:** Gmail-like syntax (`from:`, `subject:`, `has:attachment`, `after:`, `"exact phrase"`), with a parser that produces the same `{query, mode, filters}` object.
- **Phase 4:** local index (IndexedDB, or SQLite/FTS5 via Native Messaging with a Python backend) for faster searches.

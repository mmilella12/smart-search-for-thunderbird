# Exact Search: skeleton description

A minimal skeleton of a Thunderbird extension that searches text directly inside email bodies. The places still to be written are marked `// TODO:` in the code (`<!-- TODO -->` in HTML, `/* TODO */` in CSS).

## Current state
- **Works:** one or more words (or `"exact phrases"` in quotes) are searched in the **subject and body** of every message, including **encrypted (OpenPGP / S/MIME) messages**. By default all words must appear, each in the subject or the body; "Any word" accepts messages with at least one. Results show subject, sender, date, folder and highlighted snippets, with a progress bar and Cancel.
- **Not done yet:** folder/account picker (all folders are searched), fuzzy search.

## Encrypted email
Thunderbird's built-in search (`messages.query()` with `body`, `subject` or `fullText`) reads its database, which never contains the content of encrypted messages. So the extension does not use it for text: it loads every candidate message with `messages.getFull(id, {decrypt: true})` (Thunderbird 125+), which returns the **decrypted** MIME tree, and matches the text itself.
- **Subject:** encrypting clients hide the real subject. Thunderbird sends `...` as the visible subject and puts the real one in "protected headers" inside the encrypted part. `extractSubject()` takes the subject from there, so encrypted subjects are searched and shown correctly.
- **Filters:** for the same reason, the Subject and Has-attachments filters are checked after decryption (attachments via `messages.listAttachments()`, which sees inside encrypted messages). Only the dates are passed to `messages.query()`, because the Date header is never encrypted.
- **What Thunderbird decrypts:** PGP/MIME, inline PGP (`-----BEGIN PGP MESSAGE-----` in the text) and S/MIME. It uses only keys and certificates that are in Thunderbird itself (OpenPGP Key Manager, Certificate Manager). Keys that exist only in GnuPG (`~/.gnupg`) are not used. Decryption for extensions never asks the user anything (`MimeTreeDecrypter({disablePrompts: true})` in Thunderbird's `ExtensionMessages.sys.mjs`).
- **When decryption fails** the body cannot be searched. The subject still is, so a message whose subject is not protected can still match (shown with ⚠️). Thunderbird reports failures in two ways, and `readMessage()` in `lib/search.js` handles both:
  - `decryptionStatus: "fail"` with no body parts. This happens when Thunderbird has no access to its keys, e.g. a **Primary Password** is set and not yet entered (`Services.logins.isLoggedIn` is false; opening any encrypted message in Thunderbird unlocks it). It also happens when S/MIME decryption fails.
  - **An exception** (`Error reading message N`), for PGP/MIME messages encrypted to a key Thunderbird does not have. The message is then read again with `{decrypt: false}`: `decryptionStatus: "skipped"` means it is encrypted, so it counts as not decrypted rather than as a read error.
  - An inline PGP block still present after decryption could not be decrypted. It is removed before matching, so random letters of the ciphertext do not match.
- After the search, the page lists every encrypted message that could not be decrypted, with the reason. Click one to open it in Thunderbird and see the error there.

### Checking that encrypted mail is really read: the activity log
The round button in the top right corner of the search page opens the **activity log**. Its badge counts the errors (red) and warnings (orange) of the current search. The log is cleared when a new search starts. Every entry is also written to the developer console (`about:debugging` → Inspect).
- **Tabs:** All, Errors, Warnings, **Encrypted**. The Encrypted tab has one entry per encrypted message checked: ✅ decrypted and text read, ⚠️ decrypted but **no text** found, 🔒 not decrypted. It has sub-filters (decrypted, decrypted with no text, not decrypted, no match), plus a free-text filter over everything.
- **Each encrypted entry shows:**
  - the subject in Thunderbird's database (`...`) and the decrypted subject used for the search;
  - how many characters of text were read, with a preview of them;
  - for each search word, how many hits in subject and body, and the outcome (`MATCH in body`, `no match (not found: "x")`, excluded by a filter);
  - under *Details*: the decryption status, Thunderbird's error, and the **MIME structure** returned by `getFull()`, with the parts that were searched marked.
- **Inspect selected message:** select one or more messages in Thunderbird's message list, then click it. The same reading, decryption and matching as the search runs on them, with the words currently typed. Use it on a message the search should have found.
- **Copy** copies the entries shown, without the text previews, which contain email content. If clipboard access is refused, it saves `exact-search-log.txt` instead.
- Warnings also report a message whose subject is `...` but which Thunderbird did not see as encrypted, and messages whose body is not downloaded (headers only).
- **Speed:** with no index, every message is read (and decrypted) at search time. Large mailboxes take a while. The date filters and, later, the folder picker reduce the work.

## Layout
```
Hack-week/
├── manifest.json        extension configuration
├── background.js        opens the search page
├── updates.json         created by CI: tells Thunderbird the latest version
├── scripts/
│   ├── build.py         builds the .xpi and updates.json into dist/
│   └── bump_version.py  writes a new, higher version into manifest.json
├── .github/workflows/
│   └── release.yml      manual release (Actions → Release → Run workflow)
├── search/              user interface        (Person B)
│   ├── search.html
│   ├── search.css
│   ├── search.js
│   └── log-panel.js     activity log panel (button in the top right corner)
└── lib/                 search engine         (Person A)
    ├── matchers.js
    ├── body.js
    ├── search.js
    └── log.js           activity log shared by the engine and the panel
```

## File by file

### `manifest.json`
Tells Thunderbird what the extension is.
- `permissions`: `messagesRead` to read messages, `accountsRead` to read accounts and folders.
- `browser_action`: the toolbar button.
- `background`: the always-running script (`background.js`).
- `strict_min_version: 128.0`: minimum Thunderbird version. Decrypting in `messages.getFull()` needs Thunderbird 125+, and 128 is the matching ESR. To switch to `manifest_version: 3`, rename `browser_action` to `action`, in both `manifest.json` and `background.js`.
- `id`: the extension's identifier. **Never change it** after the first install: Thunderbird matches updates by this ID.
- `update_url`: where Thunderbird checks for new versions (`updates.json` on the `main` branch). See [Automatic updates](#automatic-updates).

### `background.js` (complete)
When the button is clicked, opens `search/search.html` in a new tab. Nothing to do here.

### `search/search.html` (Person B)
The search page. It contains:
- the text field `#query` (words, `"exact phrases"` in quotes);
- the `#combine` selector (all words / any word, disabled in regex mode);
- the mode selector `#mode` (substring, whole word, regex);
- the `#caseSensitive` checkbox;
- the filters: `#from`, `#subject`, `#fromDate`, `#toDate`, `#hasAttachment`;
- the Search and `#cancel` buttons;
- the `#progress` bar, the status paragraph `#status` and the results list `#results`.

**TODO:** add the "fuzzy" option (phase 2) and the folder/account picker.

### `search/search.css` (Person B)
Form layout, results list, `<mark>` highlight, and a dark theme through `prefers-color-scheme`.

### `search/search.js` (Person B)
Connects the form to the search engine.
- On submit, calls `search()` and appends each result to the list as it arrives. A new search or the Cancel button stops the running one (`AbortController`).
- `readFilters()` reads the filter fields. Dates are whole days in local time.
- `renderResult()` shows the subject (🔒 for decrypted messages) and sender, date and folder, plus the snippets with `<mark>` around the matched text. Clicking a result (or pressing Enter) opens the message with `messenger.messageDisplay.open()`.
- Progress bar and status line from `onProgress`, with live counts of encrypted messages decrypted / not decrypted. At the end, `#undecrypted` lists the encrypted messages that could not be decrypted (clickable), with the reason and what to check.
- "Show the encrypted messages checked" / "Show errors and warnings" open the activity log on that tab.
- `inspectSelected()` gets the messages selected in Thunderbird's mail tab (`mailTabs.getSelectedMessages()`) and passes them to `inspectMessage()`.
- **TODO:** folder picker → `filters.folderIds`.
- **Security rule:** always use `textContent` or `createElement`, **never** `innerHTML` with text coming from emails.

### `search/log-panel.js` (Person B)
The activity log panel (see [the activity log](#checking-that-encrypted-mail-is-really-read-the-activity-log)). `initLogPanel({onInspect})` connects it; `openLog(tab, encryptedFilter)` opens it on a tab. It renders the newest 1500 matching entries; the filter reaches older ones.

### `lib/matchers.js` (Person A)
Decides whether and where a text matches the query.
- `parseTerms(query)` splits the query into words, keeping `"quoted phrases"` together.
- `buildTermMatchers({query, mode, caseSensitive})` returns one matcher per term (one single matcher for the whole query in regex mode).
- `buildMatcher({query, mode, caseSensitive})` returns an object with `find(text, limit)`, which returns the matches `[{start, end}]`.
  - Substring and whole word treat the query literally. A space matches any whitespace, so a phrase wrapped onto the next line is still found. Whole word uses Unicode boundaries: "car" does not match "cart", and accented letters count as letters.
  - An invalid regex throws an `Error` with a readable message.
- `makeSnippets(text, matches, {radius, max})` returns the snippets: matches that are close together share one snippet, and each search term gets at least one snippet when possible. Each snippet is a list of segments `[{text, hit}]`, with line breaks replaced by spaces.

### `lib/body.js` (Person A)
- `extractText(fullMessage)` takes the result of `messenger.messages.getFull()` and returns the body text. It walks all nested `parts` and skips attachments. In `multipart/alternative` it prefers `text/plain` and otherwise converts `text/html` to text (`messengerUtilities.convertToPlainText()` when available, otherwise a `DOMParser` fallback).
- `extractSubject(fullMessage, headerSubject)` returns the real subject, including the protected subject of encrypted messages (see [Encrypted email](#encrypted-email)).
- `describeStructure(fullMessage)` returns a readable outline of the MIME tree for the log, marking the parts the search reads.

### `lib/log.js` (Person A)
- `log.info/warn/error(text, details)` add an entry. `log.encrypted(text, details)` adds the entry of one encrypted message checked; it is a warning when the message was not decrypted or has no text.
- `log.entries()`, `log.clear()`, `log.subscribe(fn)` (called with each new entry, or `null` on clear). At most 20000 entries are kept.

### `lib/search.js` (Person A)
- `search({query, mode, caseSensitive, combine, filters, signal, onProgress})` is an async generator: it yields matching messages one at a time so the UI can show them right away.
  1. `messages.query()` with the date filters, then the pages with `continueList()` (`abortList()` if stopped early);
  2. the sender filter on the message header;
  3. `getFull(id, {decrypt: true})` in batches of 8 messages (see [Encrypted email](#encrypted-email) for failures), then `extractSubject()` and `extractText()`;
  4. each term is matched in the subject and in the body; the subject filter and has-attachment filter are checked;
  5. stops at the next batch if `signal` is aborted;
  6. logs the start, each page listed, each encrypted message (with what was read), errors, and a summary at the end.
- `inspectMessage(message, {query, mode, caseSensitive, combine})` runs steps 3–4 on one message, ignoring the filters, and logs everything, with a longer text preview.

## Contract between Person A and Person B
The two halves talk only through `search()`. Each result has this shape (fake version for testing the UI alone):
```js
export async function* search({ onProgress }) {
  const progress = { done: 1, total: 1, listing: false, decrypted: 1, undecryptable: 0, errors: 0, notDecrypted: [] };
  onProgress?.(progress);
  yield {
    message: { id: 1, subject: "...", author: "a@b.com", date: new Date() }, // MessageHeader
    encrypted: true, // the message is encrypted
    decrypted: true, // ...and was decrypted, so its body was searched
    subject: [{ text: "Real ", hit: false }, { text: "subject", hit: true }], // the decrypted subject
    snippets: [[{ text: "…text before ", hit: false }, { text: "word", hit: true }, { text: " text after…", hit: false }]],
    progress,
  };
}
```
`onProgress` is called after every batch, including when nothing matched. `total` grows while Thunderbird is still listing messages (`listing: true`). `notDecrypted` is `[{message, reason}]` for the encrypted messages whose body could not be searched. It is the same array in every update.

## How to try the extension
1. In Thunderbird, open `about:debugging` (or **Tools → Developer Tools → Debug Add-ons**).
2. Click **Load Temporary Add-on…** and pick `manifest.json`.
3. The "Exact Search" button appears in the toolbar. Clicking it opens the search page.
4. After each code change, press **Reload** on the same page.
5. To see errors, use **Inspect** on the debugging page.

## Automatic updates
The extension updates itself. You install it once, and Thunderbird then installs every new version on its own.

### How it works
1. `manifest.json` contains `update_url`, which points to `updates.json` on the `main` branch.
2. Thunderbird reads `updates.json` periodically (about once a day). If it lists a higher version, Thunderbird downloads the `.xpi` from `update_link` and installs it.
3. The `.xpi` files live in the repository's GitHub Releases.

### Publishing a new version
The release is **manual**: pushing to `main` never publishes anything.
1. Push your changes to `main` as usual.
2. On GitHub: **Actions** → **Release** → **Run workflow**.
3. Type the new version (e.g. `0.2.0`) and press **Run workflow**.

Do not edit `version` in `manifest.json` by hand: the workflow does it. The `release.yml` workflow:
1. runs `scripts/bump_version.py` and **stops with an error** if the version is not valid, not higher than the one in `manifest.json`, or already released;
2. writes the new version to `manifest.json` and commits it to `main` ("Release v<version>");
3. runs `scripts/build.py` to build `exact-search-<version>.xpi` and `updates.json`;
4. creates the GitHub Release `v<version>` with the `.xpi` attached;
5. commits the new `updates.json` to `main`. This happens last, so Thunderbird never sees a version whose `.xpi` is not online yet.

Valid versions are 1 to 4 numbers separated by dots, without leading zeros (`0.2.0`, `1.0`, `1.2.3.4`). The current version is `0.1.0`, so the first release must be higher (e.g. `0.1.1` or `0.2.0`).

### First install (once per computer)
1. Download the `.xpi` from the repository's **Releases** page.
2. In Thunderbird: **Add-ons and Themes** → gear icon → **Install Add-on From File…** → pick the `.xpi`.
3. From now on, updates are automatic. To check right away instead of waiting: **Add-ons and Themes** → gear icon → **Check for Updates**.

### Things to know
- Updates only reach installs made from the `.xpi`. An add-on loaded as **temporary** from `about:debugging` never updates. That mode is for development only.
- Thunderbird does not require add-ons to be signed, so the `.xpi` is installed as it is.
- If a new version asks for new permissions, Thunderbird asks the user to approve them before updating.
- The repository must stay **public**, otherwise Thunderbird cannot download `updates.json` and the `.xpi`.
- To build locally: `python3 scripts/build.py --repo mmilella12/thunderbird-smart-search` (output in `dist/`, ignored by git).

## Next phases (after the MVP)
- **Phase 2:** fuzzy search and relevance ranking.
- **Phase 3:** Gmail-like syntax (`from:`, `subject:`, `has:attachment`, `after:`, `"exact phrase"`), with a parser that produces the same `{query, mode, filters}` object.
- **Phase 4:** local index (IndexedDB, or SQLite/FTS5 via Native Messaging with a Python backend) for faster searches.

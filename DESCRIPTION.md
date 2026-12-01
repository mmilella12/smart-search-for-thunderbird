# Smart Search: skeleton description

A minimal skeleton of a Thunderbird extension that searches text directly inside email bodies. The places still to be written are marked `// TODO:` in the code (`<!-- TODO -->` in HTML, `/* TODO */` in CSS).

## Current state
- **Works:** one or more words (or `"exact phrases"` in quotes) are searched in the **subject and body** of every message, including **encrypted (OpenPGP / S/MIME) messages**. All words must appear, each in the subject or the body. Messages are searched **newest first**, so results come in reverse chronological order. "Encrypted only" restricts the search to encrypted messages. Junk and Trash are skipped unless asked, accounts can be excluded (Accounts menu), and a message stored in several folders (Gmail labels) is read once and shown once, with all its folders. Results show subject, sender, date, folders and highlighted snippets, with a progress bar (exact total from the folder counts) and Cancel.
- **Saved index (first half, [TODO.md](TODO.md) step 3):** the background page keeps a saved list of every message (its headers and the folders holding a copy) that updates itself. The search does not use it yet: step 4 adds the text. See [The saved index](#the-saved-index).
- **Not done yet:** picking single folders, fuzzy search.

## Encrypted email
Thunderbird's built-in search for add-ons (`messages.query()` with `body` or `fullText`) has no index either: for every candidate message it downloads and parses the whole message and decrypts it, with the same no-prompt decryptor as `getFull()` (checked in the source of Thunderbird 128 ESR and of the current version). So reading every message is the cost of any body search, not something this extension adds. It gives what `messages.query()` lacks: exact modes (substring, whole word, regex), highlighted snippets, results newest first (`messages.query()` lists folder by folder), and the real subject of encrypted mail (`messages.query()` matches `subject` against its database, where an encrypted message's subject is `...` until it has been opened in Thunderbird). Later it will also allow an index (see [TODO.md](TODO.md)).

So the extension loads every candidate message with `messages.getFull()` and matches the text itself. The first read is `{decrypt: false}`, which skips decoding the attachments. Only if the message is encrypted (`decryptionStatus: "skipped"`, or an encrypted MIME part / PGP block that Thunderbird's own check missed) is it read again with `{decrypt: true}` (Thunderbird 125+), which returns the **decrypted** MIME tree. Both reads load the whole raw message, so the saving is the decoded attachments only; the summary in the log gives the time of the search and the number of second reads, for comparing.
- **Subject:** encrypting clients hide the real subject. Thunderbird sends `...` as the visible subject and puts the real one in "protected headers" inside the encrypted part. `extractSubject()` takes the subject from there, so encrypted subjects are searched and shown correctly.
- **Filters:** for the same reason, the Subject and Has-attachments filters are checked after decryption (attachments via `messages.listAttachments()`, which sees inside encrypted messages). Only the dates are passed to `messages.query()`, because the Date header is never encrypted.
- **What Thunderbird decrypts:** PGP/MIME, inline PGP (`-----BEGIN PGP MESSAGE-----` in the text) and S/MIME. It uses only keys and certificates that are in Thunderbird itself (OpenPGP Key Manager, Certificate Manager). Keys that exist only in GnuPG (`~/.gnupg`) are not used. Decryption for extensions never asks the user anything (`MimeTreeDecrypter({disablePrompts: true})` in Thunderbird's `ExtensionMessages.sys.mjs`).
- **When decryption fails** the body cannot be searched. The subject still is, so a message whose subject is not protected can still match (shown with ⚠️). Thunderbird reports failures in two ways, and `readMessage()` in `lib/search.js` handles both:
  - `decryptionStatus: "fail"` with no body parts. This happens when Thunderbird has no access to its keys, e.g. a **Primary Password** is set and not yet entered (`Services.logins.isLoggedIn` is false; opening any encrypted message in Thunderbird unlocks it). It also happens when S/MIME decryption fails.
  - **An exception** (`Error reading message N`), for PGP/MIME messages encrypted to a key Thunderbird does not have. The plain read already showed the message is encrypted, so it counts as not decrypted rather than as a read error. (If the plain read fails, e.g. S/MIME without `smime-type`, the decrypting read is tried anyway; only when both fail is it a read error.)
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
- **Copy** copies the entries shown, without the text previews, which contain email content. If clipboard access is refused, it saves `smart-search-log.txt` instead.
- Warnings also report a message whose subject is `...` but which Thunderbird did not see as encrypted, and messages whose body is not downloaded (headers only).
- **Speed:** with no index, every message is read (and decrypted) at search time. Large mailboxes take a while. What reduces the work: duplicate copies (Gmail labels) are read once, Junk and Trash are skipped, accounts can be excluded, encrypted messages are the only ones read twice, and 16 reads run at the same time so a slow one (IMAP download, big decryption) does not hold up the others. "Encrypted only" does not make it faster: Thunderbird's database does not record which messages are encrypted, so every message is still read and the others are discarded afterwards.

### Timing in the log
Every search ends with a **Timing** entry, for comparing searches, mailboxes and settings (the numbers are in its *Details*, ready to copy):
- **listing**: seconds until the list of messages to read is complete (folders, Thunderbird's pages, sorting), and the number of pages. Pages hold up to 1000 messages (`messagesPerPage`): Thunderbird pauses 25 ms after each page, and its default of 100 messages per page made that 25 s per 100k messages;
- **reading**: seconds spent reading and matching, and **messages/s**, with the number of reads in flight;
- **per message**: average and 95th percentile of the `getFull()` time (both reads for encrypted mail), of the text extraction (HTML to text included), and of the length of the extracted text (subject + body). With several reads in flight, one read's time includes waiting for the others: compare messages/s, not read times.

The add-on page runs in its own process, but Thunderbird downloads, parses and decrypts the messages for `getFull()` on its main thread, the one that also draws its window. So many reads in flight can make Thunderbird stutter without making the search faster.

## The saved index
The background page (persistent MV2: Thunderbird never stops it) keeps a saved list of every message in IndexedDB, inside the Thunderbird profile. It is wiped when the add-on is uninstalled, and never evicted (`unlimitedStorage`). For now it holds headers only: date, sender, recipients, subject, size, flags, and every folder that holds a copy. The text comes in step 4.
- **Keys.** A message is `accountId \0 headerMessageId`; each copy is `accountId \0 folderPath \0 headerMessageId` (Gmail labels and Sent + Inbox make several copies of one message). `MessageHeader.id` and `MailFolder.id` are never stored: the first restarts at 1 every session, the second changes when a folder is renamed or moved. A message without a Message-ID can't be keyed and is skipped (Thunderbird normally gives such messages an `md5:` id).
- **First build.** At the first start, every folder is listed (pages of 1000) and saved. Saved searches, tags and unified folders are skipped; Junk, Trash and Gmail's All Mail are included. An interrupted build resumes: folders already listed are only checked.
- **Staying up to date.** Thunderbird's events can lose messages (bug 1850289), so they are only a fast path and every folder is checked against Thunderbird's own message count (`folders.getFolderInfo()`):
  - at startup, every folder. If its count differs from the one saved, the mail of the last 7 days (before the newest saved date) is listed and the missing copies added. If the counts still differ, the whole folder is listed again and compared: that also finds deletions, moves and mail with an older date;
  - events (new, moved, copied, deleted mail; flag changes; folders created, renamed, moved, deleted; accounts) are applied at once and mark their folder "dirty". Flag changes only update the flags;
  - dirty folders get the same check 30 s after the last event, and before each search (the search waits for it at most 1.5 s);
  - one minute after startup, folders that were not in Thunderbird's folder tree yet get the startup check too.
- **Verify & repair** (button under the search form, and once a week, never during startup) lists every folder again and makes the index match it. What it fixes is mail the updates missed, so after normal use it should find no differences; it reports the ones it finds in the activity log, with a few examples. It also removes folders that no longer exist (renamed or deleted while Thunderbird was closed), after asking Thunderbird whether each one is really gone.
- **When Thunderbird can't read a folder** (its summary file is out of date), `messages.query()` does not fail: it logs `NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE` and returns no messages, and `getFolderInfo()` fails. The index then leaves that folder as it is, warns once in the log, and tries again at the next check. A listing that returns clearly fewer messages than Thunderbird counts is treated the same way, so a folder that is momentarily unreadable never empties the index. Opening the folder in Thunderbird rebuilds its summary. (Today's live search silently skips such folders too.)
- **The log.** Index entries start with "Index:". They go to the background page's console (`about:debugging` → Inspect on the add-on) and to the activity log of any open search page.

## Layout
```
Hack-week/
├── manifest.json        extension configuration
├── background.html      the background page (loads background.js as a module)
├── background.js        opens the search page; runs the saved index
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
    ├── index-db.js      the saved index in IndexedDB (stores, keys, reads and writes)
    ├── indexer.js       keeps the saved index up to date (background page)
    └── log.js           activity log shared by the engine and the panel
```

## File by file

### `manifest.json`
Tells Thunderbird what the extension is.
- `permissions`: `messagesRead` to read messages, `accountsRead` to read accounts and folders, `unlimitedStorage` so that the saved index is never evicted (a permission with no install prompt, as far as we know: check it on the next update).
- `browser_action`: the toolbar button.
- `background`: the always-running page `background.html` (`persistent: true`), which loads `background.js` as an ES module so it can import `lib/indexer.js`.
- `strict_min_version: 128.0.1`: minimum Thunderbird version. Decrypting in `messages.getFull()` needs Thunderbird 125+, and 128 is the matching ESR; `messages.query()` accepts a list of folders from 128.0.1. To switch to `manifest_version: 3`, rename `browser_action` to `action`, in both `manifest.json` and `background.js`.
- `id`: the extension's identifier. **Never change it** after the first install: Thunderbird matches updates by this ID.
- `update_url`: where Thunderbird checks for new versions (`updates.json` on the `main` branch). See [Automatic updates](#automatic-updates).

### `background.html` and `background.js`
- When the button is clicked, opens `search/search.html` in a new tab.
- Creates the indexer (`lib/indexer.js`), registers its event listeners **first** (Thunderbird does not replay events fired before the listeners exist), then starts it.
- Open search pages connect a port named `smartSearch.page`; through it they get the index status (`smartSearch.indexStatus`) and the index log entries (`smartSearch.log`). Ports rather than `runtime.sendMessage()`, which logs an error in the console whenever no page is open.
- Answers two requests from the search page (`runtime.sendMessage`): `smartSearch.index.catchUp` (check the dirty folders, waiting at most `budgetMs`) and `smartSearch.index.verify` (Verify & repair, answered with its result).

### `search/search.html` (Person B)
The search page. It contains:
- the text field `#query` (words, `"exact phrases"` in quotes; all of them must appear, matched as exact substrings);
- the `#caseSensitive` checkbox;
- the `#encryptedOnly` checkbox (search only encrypted messages);
- the `#scope` dropdown ("Accounts ▾", a `<details>`): one checkbox per account in `#accountList` and `#includeJunkTrash`;
- the Search and `#cancel` buttons;
- the index line `#index`: the status of the saved index (`#indexStatus`) and the `#indexVerify` button (Verify & repair);
- the `#progress` bar, the status paragraph `#status` and the results list `#results`.

The engine also supports whole-word and regex modes, "any word", and sender / subject / date / attachment filters; the page does not show them.

**TODO:** add the "fuzzy" option (phase 2) and picking single folders.

### `search/search.css` (Person B)
Form layout, results list, `<mark>` highlight, and a dark theme through `prefers-color-scheme`.

### `search/search.js` (Person B)
Connects the form to the search engine.
- On submit, calls `search()` and adds each result as it arrives. Results arrive in the order their reads finish, so `insertResult()` puts each one at its `rank`: the list stays newest first. A new search or the Cancel button stops the running one (`AbortController`).
- `readOptions()` reads the query and the case-sensitive checkbox (mode `substring`, combine `all`); the encrypted-only checkbox becomes `filters.encryptedOnly`.
- `initScope()` fills the Accounts dropdown from `accounts.list()` and restores the choices from `localStorage` (no extra permission); `readScope()` gives `filters.excludeAccountIds` and `filters.includeJunkTrash`.
- `renderResult()` shows the subject (🔒 for decrypted messages) and sender, date and folders (the first 3, all of them in the tooltip), plus the snippets with `<mark>` around the matched text. Clicking a result (or pressing Enter) opens the message with `messenger.messageDisplay.open()`.
- Progress bar and status line from `onProgress` ("Listing messages… N of M" while Thunderbird lists them, then "Searching…" with the duplicate copies skipped), with live counts of encrypted messages decrypted / not decrypted. At the end, `#undecrypted` lists the encrypted messages that could not be decrypted (clickable), with the reason and what to check.
- `inspectSelected()` gets the messages selected in Thunderbird's mail tab (`mailTabs.getSelectedMessages()`) and passes them to `inspectMessage()`.
- `initIndex()` connects to the background page: `showIndexStatus()` keeps the index line up to date (first build progress, counts, last Verify & repair), index log entries are added to the activity log, and the Verify & repair button asks the background page to run it. Before each search, `catchUpIndex()` lets the background page check the dirty folders (at most `INDEX_CATCH_UP_BUDGET_MS`, 1.5 s).
- **TODO:** single folder picker → `filters.folderIds`.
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

### `lib/index-db.js` (Person A)
The saved index in IndexedDB (database `smart-search-index`, see [The saved index](#the-saved-index)). Stores: `messages` (key `accountId \0 headerMessageId`), `locations` (one record per copy, key `accountId \0 folderPath \0 headerMessageId`, indexes `folder` and `message`), `folders` (per folder: Thunderbird's count at the last check, `offset`, date `watermark`, `complete`) and `meta` (`builtAt`, `lastVerify`).
- `copyOf(messageHeader)` turns a MessageHeader into the record of one copy (or `null` without a Message-ID or folder).
- `openIndex()` opens the database and returns the store, whose methods each run in their own transactions: `counts()`, `folders()`, `putFolder()`, `folderCopyKeys()`, `countFolderCopies()`, `locationFolders()`, `addCopies(copies, {refresh})` (only the copies not stored yet; with `refresh`, also updates changed flags), `removeCopies(keys)` (and each message whose last copy goes), `moveFolderTree()` (a folder renamed or moved, with its subfolders), `removeFolderTree()`, `removeAccount()`, `removeOrphanMessages()`, `getMeta()` / `setMeta()`.
- `offset` is the number of messages Thunderbird counts in a folder but the index can't hold as separate copies: messages without a Message-ID, or the same Message-ID twice in one folder. A folder is up to date when its stored copies plus `offset` equal Thunderbird's count.

### `lib/indexer.js` (Person A)
Keeps the saved index up to date (see [The saved index](#the-saved-index)). `createIndexer({log, onStatus})` returns `listen()` (call first), `start()`, `catchUp({budgetMs})`, `verify()` and `status()`. Every change to the database runs in one queue, so a listing and an event never interleave. `findMessage(location)` finds a saved copy in Thunderbird again in a later session (`messages.query({folderId: accountId + ":/" + path, headerMessageId})`, one folder only), for opening the results of step 4.

### `lib/log.js` (Person A)
- `log.info/warn/error(text, details)` add an entry. `log.encrypted(text, details)` adds the entry of one encrypted message checked; it is a warning when the message was not decrypted or has no text.
- `log.entries()`, `log.clear()`, `log.subscribe(fn)` (called with each new entry, or `null` on clear). At most 20000 entries are kept.

### `lib/search.js` (Person A)
- `search({query, mode, caseSensitive, combine, filters, signal, onProgress})` is an async generator: it yields matching messages one at a time so the UI can show them right away.
  1. `listFolders()`: the folders of every account not excluded (`accounts.list()`), without saved searches and, unless `includeJunkTrash`, without Junk and Trash and the folders inside them; archive folders (Gmail's "All Mail") last;
  2. `messages.query()` with that folder list, the date filters and pages of 1000 messages (`messagesPerPage`), then the pages with `continueList()` (`abortList()` if stopped early). Meanwhile `countMessages()` sums `folders.getFolderInfo().totalMessageCount` (cached counters) so the progress bar knows the total;
  3. the sender filter on the message header, and duplicates: copies with the same `headerMessageId` in the same account are read once, and the result lists all their folders;
  4. the whole list is sorted **newest first** (Thunderbird lists folder by folder and has no sort option, so no message is read before the list is complete);
  5. `readPool()` keeps 16 reads running: `getFull(id, {decrypt: false})`, then `{decrypt: true}` only for encrypted messages (see [Encrypted email](#encrypted-email)), then `extractSubject()` and `extractText()`. Results are yielded as reads finish, with their `rank` in the newest-first list;
  6. the encrypted-only filter is checked (only possible after reading), then each term is matched in the subject and in the body; the subject filter and has-attachment filter are checked;
  7. no new read starts once `signal` is aborted;
  8. logs the start (with the folders searched), each page listed, each encrypted message (with what was read), errors, and two entries at the end: a summary (time, duplicates, second reads) and the [timing](#timing-in-the-log) of each phase.
- `inspectMessage(message, {query, mode, caseSensitive, combine})` runs steps 5–6 on one message, ignoring the filters, and logs everything, with a longer text preview.

## Contract between Person A and Person B
The two halves talk only through `search()`. Each result has this shape (fake version for testing the UI alone):
```js
export async function* search({ onProgress }) {
  const progress = { listing: false, listed: 1, listTotal: 1, done: 1, total: 1, duplicates: 0,
                     decrypted: 1, undecryptable: 0, errors: 0, notDecrypted: [] };
  onProgress?.(progress);
  yield {
    message: { id: 1, subject: "...", author: "a@b.com", date: new Date() }, // MessageHeader
    folders: [{ name: "Inbox" }, { name: "All Mail" }], // every folder holding a copy (MailFolder)
    rank: 0, // position in the newest-first list (results arrive roughly in that order)
    encrypted: true, // the message is encrypted
    decrypted: true, // ...and was decrypted, so its body was searched
    subject: [{ text: "Real ", hit: false }, { text: "subject", hit: true }], // the decrypted subject
    snippets: [[{ text: "…text before ", hit: false }, { text: "word", hit: true }, { text: " text after…", hit: false }]],
    progress,
  };
}
```
`onProgress` is called after every message read, including when nothing matched. While Thunderbird lists (`listing: true`), `listed` grows toward `listTotal` (the folder counts, 0 until known). Then `done` grows toward `total`, the messages to read; `duplicates` copies are skipped. `notDecrypted` is `[{message, reason}]` for the encrypted messages whose body could not be searched. It is the same array in every update.

## How to try the extension
1. In Thunderbird, open `about:debugging` (or **Tools → Developer Tools → Debug Add-ons**).
2. Click **Load Temporary Add-on…** and pick `manifest.json`.
3. The "Smart Search" button appears in the toolbar. Clicking it opens the search page.
4. After each code change, press **Reload** on the same page.
5. To see errors, use **Inspect** on the debugging page. The index works in the background page, so its entries are in that console (and in the activity log of an open search page). The saved index is under Inspect → Storage → IndexedDB → `smart-search-index`.
6. A temporary add-on is removed when Thunderbird closes. To test what the index does across restarts (the startup check), install the `.xpi` instead.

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
3. runs `scripts/build.py` to build `smart-search-<version>.xpi` and `updates.json`;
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

## Next phases
See the roadmap in [TODO.md](TODO.md).

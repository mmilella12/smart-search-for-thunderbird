# Smart Search: skeleton description

A minimal skeleton of a Thunderbird extension that searches text directly inside email bodies. The places still to be written are marked `// TODO:` in the code (`<!-- TODO -->` in HTML, `/* TODO */` in CSS).

## Current state
- **Works:** one or more words (or `"exact phrases"` in quotes) are searched in the **subject and body** of every message, including **encrypted (OpenPGP / S/MIME) messages**. All words must appear, each in the subject or the body. Messages are searched **newest first**, so results come in reverse chronological order. "Encrypted only" restricts the search to encrypted messages, "Has attachment" to messages with attachments (the same as typing `has:attachment`; with no words, it lists every message with attachments). Junk and Trash are skipped unless asked, accounts can be excluded (Accounts menu), and a message stored in several folders (Gmail labels) is read once and shown once, with all its folders. Results show subject, sender, date, folders, the names of the attachments and highlighted snippets, with a progress bar (exact total from the folder counts) and Cancel.
- **Saved index ([TODO.md](TODO.md) steps 3–4):** the background page keeps a saved list of every message (its headers and the folders holding a copy) that updates itself, and the extracted **subject and body** of each message. The search matches the saved text in a Worker and reads live only the messages not indexed yet, so a search no longer reads every message. See [The saved index](#the-saved-index) and [The text index](#the-text-index).
- **Query syntax ([TODO.md](TODO.md) step 5):** `from:` `to:` `cc:` `bcc:` `subject:` `after:` `before:` `newer_than:` `has:attachment` `is:encrypted` `in:`, shown as chips under the search box. See [Query syntax](#query-syntax).
- **Not done yet:** picking single folders from a list, fuzzy search.

## Encrypted email
Thunderbird's built-in search for add-ons (`messages.query()` with `body` or `fullText`) has no index either: for every candidate message it downloads and parses the whole message and decrypts it, with the same no-prompt decryptor as `getFull()` (checked in the source of Thunderbird 128 ESR and of the current version). So reading every message is the cost of any body search, not something this extension adds. It gives what `messages.query()` lacks: exact modes (substring, whole word, regex), highlighted snippets, results newest first (`messages.query()` lists folder by folder), and the real subject of encrypted mail (`messages.query()` matches `subject` against its database, where an encrypted message's subject is `...` until it has been opened in Thunderbird). Later it will also allow an index (see [TODO.md](TODO.md)).

So the extension loads every candidate message with `messages.getFull()` and matches the text itself. The first read is `{decrypt: false, decodeContent: false}`: Thunderbird leaves out the attachment data and decodes nothing, and `decodeRawContent()` (`lib/body.js`) decodes only the text parts, exactly as Thunderbird would (base64 / quoted-printable, then the charset). On a Thunderbird whose `getFull()` does not know `decodeContent`, the first refused read turns it off and the plain read decodes as before. Only if the message is encrypted (`decryptionStatus: "skipped"`, or an encrypted MIME part / PGP block that Thunderbird's own check missed) is it read again with `{decrypt: true}` (Thunderbird 125+), which returns the **decrypted** MIME tree: Thunderbird then parses the message keeping the attachments, decrypts it, writes it out again and parses it again. A message whose subject is a placeholder (`...`, `[...]`, `Encrypted Message`, `p≡p`: a protected subject) is almost certainly encrypted, so it goes straight to the decrypting read: one read and two parses instead of two reads and three. The summary in the log gives the time of the search and the number of decrypting reads, for comparing.
- **Subject:** encrypting clients hide the real subject. Thunderbird sends `...` as the visible subject and puts the real one in "protected headers" inside the encrypted part. `extractSubject()` takes the subject from there, so encrypted subjects are searched and shown correctly.
- **Filters:** for the same reason, the Subject and Has-attachments filters are checked after decryption. Attachments are listed on the decrypted MIME tree (`attachmentNames()` in `lib/body.js`), and their number and names are saved with the text. They are counted as Thunderbird's paperclip in the message list counts them, not as `getFull()` marks them (that marks signatures, ciphertext and images in the text too, and differently in 128 and 140): images the HTML shows in the text (`cid:` in a `multipart/related`), signatures, OpenPGP keys and vCards are not attachments (Thunderbird's `msgHdrView.js` and libmime's `mimemrel.cpp`). Unlike Thunderbird's paperclip, calendar invitations are not attachments either (`text/calendar`, `application/ics`, or a file named `.ics`: the `invite.ics` of Google Calendar and Thunderbird). Neither are the parts of the encryption: an encrypted message whose only file is the sender's public key ("Attach My Public Key") has no attachments, and a message that could not be decrypted has none either, since its content is unknown. Only the dates are passed to `messages.query()`, because the Date header is never encrypted.
- **What Thunderbird decrypts:** PGP/MIME, inline PGP (`-----BEGIN PGP MESSAGE-----` in the text) and S/MIME. It uses only keys and certificates that are in Thunderbird itself (OpenPGP Key Manager, Certificate Manager). Keys that exist only in GnuPG (`~/.gnupg`) are not used. Decryption for extensions never asks the user anything (`MimeTreeDecrypter({disablePrompts: true})` in Thunderbird's `ExtensionMessages.sys.mjs`).
- **When decryption fails** the body cannot be searched. The subject still is, so a message whose subject is not protected can still match (shown with ⚠️). Thunderbird reports failures in two ways, and `readMessage()` in `lib/reader.js` handles both:
  - `decryptionStatus: "fail"` with no body parts. This happens when Thunderbird has no access to its keys, e.g. a **Primary Password** is set and not yet entered (`Services.logins.isLoggedIn` is false; opening any encrypted message in Thunderbird unlocks it). It also happens when S/MIME decryption fails.
  - **An exception** (`Error reading message N`), for PGP/MIME messages encrypted to a key Thunderbird does not have. The plain read (done after it, for a placeholder subject) shows the message is encrypted, so it counts as not decrypted rather than as a read error. (If the plain read fails, e.g. S/MIME without `smime-type`, the decrypting read is tried anyway; only when both fail is it a read error.)
  - An inline PGP block still present after decryption could not be decrypted. It is removed before matching, so random letters of the ciphertext do not match.
- After the search, the page lists every encrypted message that could not be decrypted, with the reason. Click one to open it in Thunderbird and see the error there.

### Checking that encrypted mail is really read: the activity log
The **Log** button at the right of the search page's toolbar opens the **activity log**. Its badge counts the errors (red) and warnings (orange) of the current search. The log is cleared when a new search starts. Every entry is also written to the developer console (`about:debugging` → Inspect).
- **Tabs:** All, Errors, Warnings, **Encrypted**. The Encrypted tab has one entry per encrypted message checked: ✅ decrypted and text read, ⚠️ decrypted but **no text** found, 🔒 not decrypted. It has sub-filters (decrypted, decrypted with no text, not decrypted, no match), plus a free-text filter over everything.
- **Each encrypted entry shows:**
  - the subject in Thunderbird's database (`...`) and the decrypted subject used for the search;
  - how many characters of text were read, with a preview of them;
  - for each search word, how many hits in subject and body, and the outcome (`MATCH in body`, `no match (not found: "x")`, excluded by a filter);
  - under *Details*: the decryption status, Thunderbird's error, and the **MIME structure** returned by `getFull()`, with the parts that were searched marked.
- **Inspect selected message:** select one or more messages in Thunderbird's message list, then click it. The same reading, decryption and matching as the search runs on them, with the words currently typed. Use it on a message the search should have found.
- **Copy** copies the entries shown, without the text previews, which contain email content. If clipboard access is refused, it saves `smart-search-log.txt` instead.
- Warnings also report a message whose subject is `...` but which Thunderbird did not see as encrypted, and messages whose body is not downloaded (headers only).
- **Speed:** messages whose text is in the [text index](#the-text-index) are not read at all: a Worker matches their saved text. Only the others are read (and decrypted) at search time: mail not indexed yet, and mail whose text is never saved (not decryptable, or headers only). The log has one "Encrypted" entry per encrypted message **read live**. Messages answered from the index were decrypted when they were indexed (the background page's log has the summary). What else reduces the work: duplicate copies (Gmail labels) are read once, Junk and Trash are skipped, accounts can be excluded, encrypted messages are the only ones read twice, and 16 reads run at the same time so a slow one (IMAP download, big decryption) does not hold up the others.

### Timing in the log
Every search ends with a **Timing** entry, for comparing searches, mailboxes and settings (the numbers are in its *Details*, ready to copy):
- **listing**: seconds until the list of messages to read is complete (folders, Thunderbird's pages, sorting), and the number of pages. Pages hold up to 1000 messages (`messagesPerPage`): Thunderbird pauses 25 ms after each page, and its default of 100 messages per page made that 25 s per 100k messages;
- **checking**: seconds spent checking the messages and **messages/s**; how many came from the text index and how long the Worker took; how many were read live, with the number of reads in flight;
- **per message read live**: average and 95th percentile of the `getFull()` time (both reads for encrypted mail), of the text extraction (HTML to text included), and of the length of the extracted text (subject + body). With several reads in flight, one read's time includes waiting for the others: compare messages/s, not read times.

The add-on page runs in its own process, but Thunderbird downloads, parses and decrypts the messages for `getFull()` on its main thread, the one that also draws its window. So many reads in flight can make Thunderbird stutter without making the search faster.

## The saved index
The background page (persistent MV2: Thunderbird never stops it) keeps a saved list of every message in IndexedDB, inside the Thunderbird profile. It is wiped when the add-on is uninstalled, and never evicted (`unlimitedStorage`). It holds the headers (date, sender, recipients, subject, size, flags) and every folder that holds a copy. The text of each message is in the same database, see [The text index](#the-text-index).
- **Keys.** A message is `accountId \0 headerMessageId \0 size`; each copy is `accountId \0 folderPath \0 headerMessageId \0 size` (Gmail labels and Sent + Inbox make several copies of one message, with the same size). The size keeps apart two messages that share a Message-ID (resent list mail, clients reusing ids). `MessageHeader.id` and `MailFolder.id` are never stored: the first restarts at 1 every session, the second changes when a folder is renamed or moved. A message without a Message-ID can't be keyed and is skipped (Thunderbird normally gives such messages an `md5:` id). Version 1 of the database had no size in the keys: the upgrade drops it and the list is built again.
- **First build.** At the first start, every folder is listed (pages of 1000) and saved. Saved searches, tags and unified folders are skipped; Junk, Trash and Gmail's All Mail are included. An interrupted build resumes: folders already listed are only checked.
- **Staying up to date.** Thunderbird's events can lose messages (bug 1850289), so they are only a fast path and every folder is checked against Thunderbird's own message count (`folders.getFolderInfo()`):
  - at startup, every folder. If its count differs from the one saved, the mail of the last 7 days (before the newest saved date) is listed and the missing copies added. If the counts still differ, the whole folder is listed again and compared: that also finds deletions, moves and mail with an older date;
  - events (new, moved, copied, deleted mail; flag changes; folders created, renamed, moved, deleted; accounts) are applied at once and mark their folder "dirty". Flag changes only update the flags;
  - dirty folders get the same check 30 s after the last event, and before each search (the search waits for it at most 1.5 s);
  - one minute after startup, folders that were not in Thunderbird's folder tree yet get the startup check too.
- **Verify & repair** (in the add-on's options, and once a week, never during startup) lists every folder again and makes the index match it. What it fixes is mail the updates missed, so after normal use it should find no differences; it reports the ones it finds in the activity log, with a few examples. It also removes folders that no longer exist (renamed or deleted while Thunderbird was closed), after asking Thunderbird whether each one is really gone.
- **When Thunderbird can't read a folder** (its summary file is out of date), `messages.query()` does not fail: it logs `NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE` and returns no messages, and `getFolderInfo()` fails. The index then leaves that folder as it is, warns once in the log, and tries again at the next check. A listing that returns clearly fewer messages than Thunderbird counts is treated the same way, so a folder that is momentarily unreadable never empties the index. Opening the folder in Thunderbird rebuilds its summary. (Today's live search silently skips such folders too.)
- **The log.** Index entries start with "Index:". They go to the background page's console (`about:debugging` → Inspect on the add-on) and to the activity log of any open search page.
- **Delete index** (in the add-on's options, with a confirmation in the page) empties the whole database, texts included, and builds it again from scratch.
- **Where the two actions are:** Add-ons Manager → Smart Search → Options (`options/options.html`), also opened by **Index settings…** in the search page's status bar. They are not next to the search, so that a click made by mistake cannot delete the index. The options page shows the same status line as the search page.

## The text index
The extracted subject and body of each message (the same text the live search reads, from `lib/reader.js`), saved in the `texts` store with the same key as the message. Each text also records whether the message was encrypted and decrypted, the number and names of its attachments, and the extractor version.
- **Encrypted mail** that Thunderbird decrypts is saved like plain mail: the decrypted text is on disk, in the profile, until **Delete index** or uninstall (decided in [TODO.md](TODO.md), step 4). Never saved: mail that could not be decrypted (the keys may be unlocked later, e.g. after the Primary Password is entered) and mail with only its headers downloaded. Both are read live at every search, as before.
- **First build** (an empty index: first run, or Delete index): the texts are read **while the list of messages is built**, from the headers the list announces as it adds them (`onFirstBuild()` → `texts.firstBuild()`): no wait, and no second listing of every folder. The announced messages wait in a priority queue: Junk and Trash last, encrypted messages (placeholder subject) after the other ones, then newest first, so the order is newest first among the messages listed so far. Each message is read once, even when it is in several folders.
- **Pass at startup** (an index already built): 30 s after Thunderbird starts (and after the startup check of the list), every folder is listed, and the messages without a text are read, newest first, encrypted messages (placeholder subject) after the other ones, Junk and Trash last. Encrypted messages take the longest to read: this way almost all the plain mail is indexed much sooner (the total time is the same, and messages not indexed yet are searched live). It also resumes an interrupted first build: the texts already saved are skipped.
- **Reads at a time:** 4 while you use Thunderbird, 8 when it is idle or the screen is locked (no input for 60 s, `idle` permission, which asks for nothing at install or update). `getFull()` parses on Thunderbird's main thread, so more reads would gain little and make the window stutter.
- **Differential updates:**
  - every copy the list adds (new mail, moves, the startup check, Verify & repair) is read before the rest, unless its message already has a text (a move, a Gmail label);
  - when you search, the dirty folders are checked first (as for the list), and the texts the search had to read live are sent to the background page and saved, so the next search finds them in the index;
  - while a search runs, the text index starts no new read.
- **New extractor:** `EXTRACTOR_VERSION` in `lib/body.js` is saved with every text. When a change to the extraction raises it, the old texts are extracted again in the background, after the missing ones. Until then the search uses them. An old text that `upgradeTextRecord()` can complete is not read again: version 2 added the names of the attachments, so a version 1 text without attachments only gets an empty list, and only the messages with attachments are read again (until then their results show "N attachments" without the names). Versions 3 and 4 stopped counting images in the text, OpenPGP keys and vCards (3) and calendar invitations (4): an older text without attachments is kept as it is, one with attachments is read again. The log line at the end of the pass says how many were completed without a read.
- **Failures:** a message that cannot be read or has only its headers is skipped until the next start (never retried in a loop). A message that cannot be decrypted is remembered across restarts (`meta` record `undecryptable`, with the time of the attempt) and tried again after 7 days, or at once when a search decrypts one of them (the keys were unlocked, e.g. the Primary Password was entered): without this, every start read each of them twice and failed again. All of them are still searched live. The log gets one summary per pass, with examples.
- **Speed in the log:** every minute during a pass, and at its end, one line such as `Index: text index (startup): 6000 read in 410 s (14.6/s, 8 at a time); encrypted 35 % (decrypting read avg 180 / p95 600 ms, 120 not decrypted); plain read avg 40 / p95 120 ms; size avg 90 / p95 400 KB; extraction avg 2.1 ms (900 HTML parts); paused for searches 12 s.` It tells where the time goes on a real profile.
- **The search:** Thunderbird still lists the candidates (so mail missing from the saved list is never missed). Then a Worker (`lib/text-search-worker.js`) does three things:
  1. finds which candidates have a saved text, and the others are read live right away;
  2. reads the saved texts a page at a time (or only the candidates', when they are few), never all of them at once;
  3. runs the same `matchText()` as the live path, so both find the same messages. If the Worker fails, everything it has not checked is read live.
- **Status line:** "Text: N indexed, M not yet indexed", with the state (indexing, paused while searching, searched live), the messages skipped this session and the size on disk. Verify & repair also removes texts left without a message.

## Query syntax
The search box takes words, `"exact phrases"` and filters (`lib/query.js`). Each filter understood appears as a chip under the box while you type.

| Filter | Meaning |
|---|---|
| `from:acme` | the sender contains "acme" |
| `to:bob` | any recipient (To, Cc or Bcc) contains "bob" |
| `cc:bob`, `bcc:bob` | the Cc / Bcc contain "bob" |
| `subject:report` | the (decrypted) subject contains "report" |
| `after:2024-03-01` | from that day on (`2024-03` and `2024` work too) |
| `before:2024-04-01` | before that day (the day itself is excluded) |
| `newer_than:7d` | the last 7 days (`h` hours, `d` days, `w` weeks, `m` months, `y` years) |
| `has:attachment` | with at least one attachment (as the "Has attachment" checkbox), as Thunderbird's paperclip counts them, without calendar invitations |
| `is:encrypted` | only encrypted mail (as the "Encrypted only" checkbox) |
| `in:Inbox` | only folders with that name, path end (`in:Work/2024`) or special use (`in:sent` whatever its local name); Junk and Trash included when they match |

- Values with spaces go in quotes: `from:"Mario Rossi"`, `in:"Sent Mail"`. To search for text that looks like a filter, quote it: `"from:acme"`.
- A query can be filters only: `is:encrypted from:bob` lists every encrypted message from bob.
- A filter with a value it cannot use (`after:yesterday`, `has:pdf`, the same filter twice, a start after the end) is shown in red and nothing is searched. An unknown `word:value` (`ticket:1234`) is searched as text, with an orange chip that says so.

## Layout
```
Hack-week/
├── manifest.json        extension configuration
├── background.html      the background page (loads background.js as a module)
├── background.js        opens the search page; runs the saved index (list + text)
├── updates.json         created by CI: tells Thunderbird the latest version
├── scripts/
│   ├── build.py         builds the .xpi and updates.json into dist/
│   └── bump_version.py  writes a new, higher version into manifest.json
├── .github/workflows/
│   ├── release.yml      manual release (Actions → Release → Run workflow)
│   └── tests.yml        the tests of jtest/ on every push to main and every pull request
├── search/              user interface        (Person B)
│   ├── search.html
│   ├── search.css
│   ├── theme.css        Thunderbird's design tokens and controls (search and options pages)
│   ├── search.js
│   ├── index-status.js  the index status in words (search and options pages)
│   └── log-panel.js     activity log panel (Log button in the toolbar)
├── icons/               the add-on's icon: smart-search.svg (toolbar, source of the PNGs) and PNGs of 32-128 px
├── options/             the add-on's options: index status, Verify & repair, Delete index
│   ├── options.html
│   ├── options.css
│   └── options.js
├── jtest/               tests (not in the .xpi): unit, integration, real Thunderbird
└── lib/                 search engine         (Person A, query.js: Person B)
    ├── matchers.js      matching, snippets, matchText() (also runs in the Worker)
    ├── body.js          text, subject and attachments from the MIME tree
    ├── reader.js        reads one message (getFull, decryption) and extracts its text
    ├── search.js        search(): candidates (saved index or listing), text index (Worker) + live reads
    ├── text-search-worker.js  Worker: matches the saved texts
    ├── query.js         the query syntax (from: to: after: …)
    ├── index-db.js      the saved index in IndexedDB (stores, keys, reads and writes)
    ├── indexer.js       keeps the list of messages up to date (background page)
    ├── text-indexer.js  keeps the text index up to date (background page)
    └── log.js           activity log shared by the engine and the panel
```

## File by file

### `manifest.json`
Tells Thunderbird what the extension is.
- `author`: the authors, shown in the extension's details in the Add-ons Manager.
- `permissions`: `messagesRead` to read messages, `accountsRead` to read accounts and folders, `unlimitedStorage` so that the saved index is never evicted (a permission with no install prompt, as far as we know: check it on the next update).
- `browser_action`: the toolbar button, with the icon `icons/smart-search.svg`.
- `icons`: the add-on's icon in the Add-ons Manager and on addons.thunderbird.net: PNGs of 32 to 128 px (each one exactly the size of its key, which addons.thunderbird.net checks), made from `icons/smart-search.svg`. After changing the SVG, make them again with `for s in 32 48 64 96 128; do magick -background none -density 384 icons/smart-search.svg -resize ${s}x${s} -depth 8 -strip icons/smart-search-$s.png; done` (ImageMagick with librsvg).
- `options_ui`: the options page (`options/options.html`), shown in the Add-ons Manager.
- `background`: the always-running page `background.html` (`persistent: true`), which loads `background.js` as an ES module so it can import `lib/indexer.js`.
- `strict_min_version: 128.2.0`: minimum Thunderbird version. Decrypting in `messages.getFull()` needs Thunderbird 125+, and 128 is the matching ESR; `messages.query()` accepts a list of folders from 128.0.1. addons.thunderbird.net accepts only the versions on its [list](https://addons.thunderbird.net/thunderbird/pages/appversions/): `X.0` and a few point releases. For 128 there are `128.0` and `128.2.0`, not `128.0.1`, so the minimum is 128.2.0. To switch to `manifest_version: 3`, rename `browser_action` to `action`, in both `manifest.json` and `background.js`.
- `id`: the extension's identifier, `smart-search-for-thunderbird@extensions`. **Never change it** again: Thunderbird matches updates by this ID, and addons.thunderbird.net ties the listing to it. It was changed once, after version 1.1.2, from `thunderbird-smart-search@extensions`, because Mozilla's trademark rules do not allow names that start with "Thunderbird" ("… for Thunderbird" is fine). Installs of 1.1.2 or earlier are a different add-on for Thunderbird and do not update: uninstall them and install the new version (the index is built again).
- `update_url`: where Thunderbird checks for new versions (`updates.json` on the `main` branch). See [Automatic updates](#automatic-updates). Only in the GitHub package: addons.thunderbird.net refuses it, so its package is built without it.

### `background.html` and `background.js`
- When the button is clicked, opens `search/search.html` in a new tab.
- Creates the indexer (`lib/indexer.js`) and the text indexer (`lib/text-indexer.js`), registers the indexer's event listeners **first** (Thunderbird does not replay events fired before the listeners exist), then starts both. The indexer passes every copy it adds to the text indexer (`onAdded`).
- Open search pages connect a port named `smartSearch.page`, the options page one named `smartSearch.options`. Through it they get the index status (`smartSearch.indexStatus`: the list, with the text index in `status.text`) and the index log entries (`smartSearch.log`), and they say when a search starts and ends (`smartSearch.searching`: the text index pauses). Ports rather than `runtime.sendMessage()`, which logs an error in the console whenever no page is open.
- Answers four requests from the search page and the options page (`runtime.sendMessage`):
  - `smartSearch.index.prepare`: before a search, whether the saved index can give the candidates of the folders searched (`prepareSearch()`, waiting at most `budgetMs` for the dirty folders);
  - `smartSearch.index.verify`: Verify & repair (options page), answered with its result; the text index then lists again;
  - `smartSearch.index.delete`: Delete index (options page);
  - `smartSearch.texts.store`: texts a search read live, to save.

### `search/search.html` (Person B)
The search page, laid out like Thunderbird's own window. The form has `autocomplete="off"` (as does `#logFilter`): Thunderbird's native list of earlier entries shows a broken icon on macOS. It contains:
- the **toolbar**: the search field `#query` (words, `"exact phrases"` in quotes, and [filters](#query-syntax); all the words must appear), the Search button, `#cancel` (shown only while a search runs) and, on the right, the Log button `#logButton`;
- the **filter bar** `#pageFilters` (like Thunderbird's Quick Filter bar):
  - the `#caseSensitive`, `#encryptedOnly` and `#hasAttachment` toggles (checkboxes drawn as buttons);
  - the Match switch (`name="mode"` radio buttons): **Whole words** (the default: `NSS` finds "nss" and "NSS." but not "OpenSSL") or **Substring** (`NSS` also finds "OpenSSL" and "libnss3"). `subject:` follows the same mode; `from:` `to:` `cc:` `bcc:` are always substrings;
  - the `#folder` menu (one folder only, not its subfolders; the accounts chosen and Junk/Trash then don't apply) and the `#scope` dropdown (a `<details>`: one checkbox per account in `#accountList`, and `#includeJunkTrash`);
  - the From and To dates: day, month and year fields (`#fromDay` `#fromMonth` `#fromYear`, `#toDay` `#toMonth` `#toYear`), all optional, in the order of the system's date format. Each field filters on its own: with the year it is a real date (2024 alone = from 1 Jan 2024, or until 31 Dec 2024 for To; both days included); a month without the year is that month of every year; a day alone is that day of every month. `#dateHint` says what will be searched ("1 Jan 2024 – 31 Jul 2024", "every year, March – June") or, once a field is left, which value is wrong; then `#clearFilters`;
  - the chips row `#chips` under it;
- the thin `#progress` bar;
- the results `#results`, as cards like the message list's cards view: sender and date, subject (with a lock icon for encrypted mail) and folders, the attachments (paperclip and names), then the snippets. `#undecrypted` lists the encrypted messages that could not be decrypted;
- the **status bar**: the search status `#status`, and the index status (`#indexStatus`, the size on disk `#indexSize`, and `#indexSettings`, which opens the options page with Verify & repair and Delete index). Long texts are cut; the tooltip has all of it.

The engine also supports a regex mode and "any word"; the page does not show them. The other filters are typed in the search box.

**TODO:** add the "fuzzy" option (phase 2).

### `search/search.css` and `search/theme.css` (Person B)
`theme.css` holds what the search page and the options page share (design tokens, buttons, menus); `search.css` imports it. Thunderbird's look: the colors, sizes and states are Thunderbird 140's design tokens (`--layout-background-*`, `--layout-color-*`, `--layout-border-*`, 3 px radius, the system accent `AccentColor`), with `light-dark()` for the dark theme and the system colors in high-contrast mode. System font (`font: message-box`); icons are inline 16 px SVGs, not emoji.

### `search/search.js` (Person B)
Connects the form to the search engine.
- On submit, calls `search()` and adds each result as it arrives. Results arrive in the order their reads finish, so `insertResult()` puts each one at its `rank`: the list stays newest first. A new search or the Cancel button stops the running one (`AbortController`).
- `readOptions()` parses the search box with `parseQuery()` (`lib/query.js`) and reads the case-sensitive checkbox and the Match mode (`word` or `substring`; combine `all`). It adds the six date fields with `addDateRange()`: real dates go to `fromDate` / `toDate` (with `after:` / `before:` too, the narrower range applies), parts without the year to `filters.dateParts` and the folder menu as `filters.folderIds` (with `in:` too, it is a problem). The encrypted-only checkbox is combined with `is:encrypted`. If there are problems, nothing is searched and the status line says why. `initChips()` shows the chips while typing.
- `initFolders()` fills the folder menu from `accounts.list(true)` (one group per account, folder-pane order, no saved searches).
- `initScope()` fills the Accounts dropdown from `accounts.list()` and restores the choices from `localStorage` (no extra permission); `readScope()` gives `filters.excludeAccountIds` and `filters.includeJunkTrash`.
- `renderResult()` shows the subject (🔒 for decrypted messages) and sender, date and folders (the first 3, all of them in the tooltip), the names of the attachments (`attachmentsLine()`: the first 3 and "+N", all of them in the tooltip; only their number for a text indexed by an older version; nothing without attachments), plus the snippets with `<mark>` around the matched text. Clicking a result (or pressing Enter) opens the message with `messenger.messageDisplay.open()`. A result found through the saved index has no MessageHeader: `resolveMessage()` looks it up first, in each folder holding a copy; if it is gone, the result says so.
- Progress bar and status line from `onProgress` ("Listing messages… N of M" while Thunderbird lists them, then "Searching… N of M messages checked (K from the text index)" with the duplicate copies skipped), with live counts of encrypted messages decrypted / not decrypted. At the end, `#undecrypted` lists the encrypted messages that could not be decrypted (clickable), with the reason and what to check.
- `inspectSelected()` gets the messages selected in Thunderbird's mail tab (`mailTabs.getSelectedMessages()`) and passes them to `inspectMessage()`.
- `initIndex()` connects to the background page: `showIndexStatus()` keeps the index line up to date (first build progress, counts, last Verify & repair, text index, size on disk; the words come from `describeIndexStatus()` in `search/index-status.js`), index log entries are added to the activity log, and **Index settings…** opens the options page (`runtime.openOptionsPage()`). Each search gets `prepareIndex()`, which asks the background page (`smartSearch.index.prepare`) whether the saved index can give the candidates; the background page first checks the dirty folders (at most `INDEX_CATCH_UP_BUDGET_MS`, 1.5 s). The port also tells the background page when a search starts and ends.
- **Security rule:** always use `textContent` or `createElement`, **never** `innerHTML` with text coming from emails.

### `search/index-status.js` (Person B)
`describeIndexStatus(status)` turns the status sent by the background page into the status line, and says whether Verify & repair and Delete index can run now; `formatBytes()`, `count()`, `formatDate()`. No DOM: used by both pages, and tested in Node.

### `options/options.html`, `options.css`, `options.js`
The add-on's options page (Add-ons Manager → Smart Search → Options): the index status line and size on disk (port `smartSearch.options`), **Verify & repair** with its result, and **Delete index…**, which first shows a confirmation in the page ("Delete and rebuild" / "Cancel"; `window.confirm()` is not reliable in options shown inside the Add-ons Manager). The buttons are disabled while the index starts or builds, and while one of the two actions runs.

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
- `matchText({subject, body, encrypted, attachments}, {matchers, combine, filters})` decides whether one message matches: the encrypted-only and subject filters, the terms, then has-attachment. It returns the subject segments and snippets of a match. It is pure and synchronous, so the live search and the Worker run exactly the same code. With no terms, every message that passes the filters matches.
- No DOM and no `messenger.*`: the module also runs in the Worker.

### `lib/body.js` (Person A)
- `decodeRawContent(fullMessage)` turns a tree read with `getFull(id, {decodeContent: false})` into the tree `getFull()` returns by default: the text parts that are not attachments get their `body` (base64 or quoted-printable decoded as jsmime does, then the charset with `TextDecoder`; without a charset the bytes stay as they are, as in Thunderbird), and every `rawBody` is dropped.
- `extractText(fullMessage, stats)` takes the result of `messenger.messages.getFull()` and returns the body text (`stats.htmlParts` counts the HTML parts converted). It walks all nested `parts` and skips attachments. In `multipart/alternative` it prefers `text/plain` and otherwise converts `text/html` to text (`messengerUtilities.convertToPlainText()` when available, otherwise a `DOMParser` fallback).
- `extractSubject(fullMessage, headerSubject)` returns the real subject, including the protected subject of encrypted messages (see [Encrypted email](#encrypted-email)).
- `describeStructure(fullMessage)` returns a readable outline of the MIME tree for the log, marking the parts the search reads.
- `attachmentNames(fullMessage)` lists the files and attached emails as Thunderbird's paperclip counts them, not the body parts, the images the HTML shows in the text (`embeddedParts()`: the parts of a `multipart/related` that a `cid:` URL of its HTML points to, except named text files), signatures, OpenPGP keys, vCards, calendar invitations (`invite.ics`: unlike Thunderbird's paperclip), or the ciphertext of a message that was not decrypted: the name Thunderbird decoded (`part.name`, also RFC 2231 and RFC 2047 names), or "Attached email" / "Unnamed attachment" without one. `countAttachments(fullMessage)` is their number.
- `EXTRACTOR_VERSION` (2): raise it when a change here changes what is extracted; the text index then extracts the saved texts again. `upgradeTextRecord(record)` completes an old text without reading the message when the change allows it (a table, one step per version; none for a change to the text itself).

### `lib/reader.js` (Person A)
- `readMessage(message, stats)` reads a message with `getFull()`: a raw plain read first, decrypting only when it is encrypted, and straight to the decrypting read for a placeholder subject (see [Encrypted email](#encrypted-email)); `analyzeMessage(message, stats)` adds the real subject, the body text and the number and names of the attachments. Used by the live search and by the text index, so both extract the same text.
- `newReadStats()` creates the measurements both fill: time of each plain and decrypting read, outcome (`none` / `success` / `fail`), time of reading and extracting each message, text length, message size (`MessageHeader.size`), HTML parts. `summarize(values)` gives average, p95 and maximum.
- `textRecord(key, message, analysis)` is the `texts` record to save, or `null` when the text must not be saved (decryption failed, headers only).

### `lib/index-db.js` (Person A)
The saved index in IndexedDB (database `smart-search-index`, version 2, see [The saved index](#the-saved-index)). Stores:
- `messages` (key `accountId \0 headerMessageId \0 size`);
- `locations` (one record per copy, key `accountId \0 folderPath \0 headerMessageId \0 size`, indexes `folder` and `message`);
- `texts` (same key as `messages`, index `v` = extractor version);
- `folders` (per folder: Thunderbird's count at the last check, `offset`, date `watermark`, `complete`);
- `meta` (`builtAt`, `lastVerify`, `undecryptable`: the messages not decrypted, with the time of the attempt).

A text exists only for a message in `messages`: texts are stored only for known messages, and removed with them.
- `keyOf(messageHeader)` is the message key of a MessageHeader (or `null`). `copyOf(messageHeader)` turns a MessageHeader into the record of one copy (or `null` without a Message-ID or folder).
- `openIndex()` opens the database and returns the store (from the background page, the search page or the Worker). Its methods each run in their own transactions:
  - `counts()`: the real count of messages, copies, folders and texts (`count()` reads every record, so it is called rarely: at startup, at the end of a build, of a text pass and of Verify & repair); `totals()`: the same numbers from memory, the last real count plus the changes each write made since (computed inside its own transaction), so the status line stays exact without counting;
  - `folders()`, `putFolder()`, `folderCopyKeys()`, `countFolderCopies()`, `locationFolders()`;
  - `addCopies(copies, {refresh, newFolder, knownMessages})`: only the copies not stored yet; with `refresh`, also updates changed flags. For the first build, `newFolder` (the folder has no stored copy) and `knownMessages` (the keys of the messages records, kept by a build from an empty store) skip the reads before the writes;
  - `removeCopies(keys)`: also each message whose last copy goes, with its text (it returns how many texts went);
  - `moveFolderTree()` (a folder renamed or moved, with its subfolders), `removeFolderTree()`, `removeAccount()`, `removeOrphanMessages()`;
  - texts: `textKeys()`, `staleTextKeys(version)`, `putTexts(records)` (returns how many texts are new and how many replaced, and the keys dropped because their message is unknown), `getTexts(keys)`, `textPage(afterKey, count)`, `removeOrphanTexts()`;
  - `clearAll()`, `getMeta()` / `setMeta()`.
- `offset` is the number of messages Thunderbird counts in a folder but the index can't hold as separate copies: messages without a Message-ID, or the same Message-ID and size twice in one folder. A folder is up to date when its stored copies plus `offset` equal Thunderbird's count.

### `lib/indexer.js` (Person A)
Keeps the list of messages up to date (see [The saved index](#the-saved-index)). `createIndexer({log, onStatus, onAdded, onFirstBuild})` returns these methods (`onFirstBuild()` is called when a build starts from an empty index, before anything is added):
- `listen()` (call it first), `start()`, `catchUp({budgetMs})`;
- `prepareSearch({folders, budgetMs})`: before a search, `{usable, reason, unreadable}`. Usable when the state is `ready`, `catchUp()` finishes within the budget, and every folder searched is indexed with stored copies + `offset` equal to Thunderbird's count (a folder that differs is marked dirty and caught up first) and holds no message without a Message-ID (`withoutMessageId` in its folders record; older records use `offset > 0` until the next listing). A folder Thunderbird can't count is used as stored (`unreadable`);
- `verify()`, which also removes orphan texts;
- `reset()` (Delete index: empties every store and builds again), `store()` and `status()`.

`onAdded(messageHeaders)` receives the copies just added, for the text index. Every change to the database runs in one queue, so a listing and an event never interleave. `findMessage(location)` finds a saved copy in Thunderbird again (`messages.query({folderId, headerMessageId})`, one folder only; the copy of the same size is preferred). `resolveMessage()` in `lib/search.js` uses it for the candidates and results that come from the saved index.

### `lib/text-indexer.js` (Person A)
Keeps the text index up to date (see [The text index](#the-text-index)). `createTextIndexer({log, store, onStatus})` returns these methods:
- `start({after})`: the pass at startup, 30 s from now, not before `after` (skipped when a first build was read as it was listed);
- `firstBuild()`: the indexer starts a build from an empty index: the headers it announces are read as they come, and the pass ends when they are all read, without listing;
- `added(messageHeaders)`: new copies, read first (during a first build: queued newest first);
- `storeFromSearch(records)`: texts a search read live;
- `setSearching(page, active)`: pauses while a search runs;
- `rescan()`, `reset({after})` (Delete index), `updateCount()` (the number of texts, from the store's totals) and `status()`.

It reads with `analyzeMessage()` (4 at a time, 8 while Thunderbird is idle: `idle.onStateChanged`) and writes in batches of 200 with `putTexts()`, one write after the other. Each pass measures its reads (`newReadStats()`) and logs its speed every minute and at its end. The messages not decrypted are kept in the `undecryptable` meta record (written at most every 10 s): a pass leaves out those tried less than 7 days ago, and `storeFromSearch()` reads them all again when a search uploads the decrypted text of one of them.

### `lib/text-search-worker.js` (Person A)
The Worker started by `search()` for each search. It gets the candidates' keys in rank order and the search options. It answers in four messages:
- `coverage`: the ranks without a saved text, which the page reads live;
- `batch`: ranks checked and hits, at most every 100 ms;
- `done`: ranks whose text disappeared meanwhile;
- `error`.

It reads the texts in pages of 400 (`textPage`), or by key (`getTexts`) when the candidates are fewer than 25 % of the saved texts, and runs `matchText()`. `searchTexts(store, request, post)` is the same code without the Worker, for tests.

### `lib/query.js` (Person B)
`parseQuery(text, {now})` returns `{query, filters, chips, problems}`: the words and phrases to find, the filters for `search()`, one chip per filter understood (plus warnings and problems), and the reasons not to search. See [Query syntax](#query-syntax).

`addDateRange(filters, {from, to})` adds the page's date fields (`{day, month, year}` per side, any of them empty) to those filters and returns the problems (a wrong value, a day its month doesn't have, From after To); `describeDateRange()` says in words what they will search, for the line next to them.

### `lib/log.js` (Person A)
- `log.info/warn/error(text, details)` add an entry. `log.encrypted(text, details)` adds the entry of one encrypted message checked; it is a warning when the message was not decrypted or has no text.
- `log.entries()`, `log.clear()`, `log.subscribe(fn)` (called with each new entry, or `null` on clear). At most 20000 entries are kept.

### `lib/search.js` (Person A)
- `search({query, mode, caseSensitive, combine, filters, prepareIndex, signal, onProgress})` is an async generator: it yields matching messages one at a time so the UI can show them right away.
  1. `listFolders()`: the folders of every account not excluded (`accounts.list()`), without saved searches and, unless `includeJunkTrash`, without Junk and Trash and the folders inside them; with `inFolder`, only the folders it names; with `folderIds`, exactly those (`folders.get()`); archive folders (Gmail's "All Mail") last;
  2. the candidates. **From the saved index** (`listCandidatesFromIndex()`) when `prepareIndex(folders)` answers `usable`: the copies of those folders (`folderLocations()`), filtered by date, then their messages records (`getMessages()`). Each candidate gets a light `message` (the header fields, the MailFolder of its first copy, no `id`). The candidates without a saved text must be read live, so they need a MessageHeader: `planLookups()` plans one query per folder over their dates, split into several ranges where the copies in a gap would cost more to return than another query (one old undecryptable message and today's new mail make two small queries, not one over the whole folder), and `lookUpCandidates()` runs them; a candidate not found keeps its light message and is looked up again when it is read. Thunderbird's query checks every message of a folder whatever the criteria, so a lookup per message would cost a folder scan each (29 ms in a folder of 4000, measured). The index knows how many copies each range holds, so the cost is estimated in advance (`QUERY_MS`, `SCAN_MS_PER_MESSAGE`, `LIST_MS_PER_MESSAGE`, measured in Thunderbird 140); when it exceeds the listing's (e.g. while the text index is still building), or the index can't be read, it falls back. **Otherwise from Thunderbird's listing**: `messages.query()` with that folder list, the date filters (a second wider) and pages of 1000 messages (`messagesPerPage`), then the pages with `continueList()` (`abortList()` if stopped early). Meanwhile `countMessages()` sums `folders.getFolderInfo().totalMessageCount` (cached counters) so the progress bar knows the total. The log says which path was taken and why;
  3. the date (`fromDate` included, `toDate` excluded, and `dateParts`: a month and day of every year or a day of every month, in local time), sender and recipient filters on the header fields (`from`, `to` = To/Cc/Bcc, `cc`, `bcc`), the same for both paths, and duplicates: copies with the same key (account, Message-ID, size) are checked once, and the result lists all their folders;
  4. the whole list is sorted **newest first** (Thunderbird lists folder by folder and has no sort option, so no message is read before the list is complete);
  5. `checkCandidates()` starts the Worker (`searchIndex()`) on the candidates. The ones without a saved text (and, if the Worker fails, every one it has not checked) go to `createReadPool()`, which keeps 16 reads running: a candidate from the saved index is first looked up with `resolveMessage()` (gone: counted as an error and logged), then read with `analyzeMessage()` (`lib/reader.js`: `getFull(id, {decrypt: false})`, then `{decrypt: true}` only for encrypted messages). The texts read live are sent to the background page (`createTextUpload()`). Results are yielded as they are checked, with their `rank` in the newest-first list;
  6. `matchText()`: the encrypted-only filter (only possible after reading), each term in the subject and in the body, the subject filter (`buildSubjectFilter()`: whole words in `word` mode, a substring otherwise) and the has-attachment filter;
  7. no new read starts once `signal` is aborted, and the Worker is stopped;
  8. logs the start (with the folders searched), each page listed, how many messages are in the text index, each encrypted message read live (with what was read), errors, and two entries at the end: a summary (time, from the index / read live, duplicates, second reads) and the [timing](#timing-in-the-log) of each phase.
- A query without terms is allowed when some filter is given; with neither, `search()` throws "Type at least one word".
- `inspectMessage(message, {query, mode, caseSensitive, combine})` runs steps 5–6 on one message, always reading it live, ignoring the filters, and logs everything, with a longer text preview.

## Contract between Person A and Person B
The two halves talk only through `search()`. Each result has this shape (fake version for testing the UI alone):
```js
export async function* search({ onProgress }) {
  const progress = { listing: false, listed: 1, listTotal: 1, done: 1, total: 1, cached: 0, duplicates: 0,
                     decrypted: 1, undecryptable: 0, errors: 0, notDecrypted: [] };
  onProgress?.(progress);
  yield {
    message: { id: 1, subject: "...", author: "a@b.com", date: new Date() }, // MessageHeader, or without `id` when found through the saved index (resolveMessage())
    folders: [{ name: "Inbox" }, { name: "All Mail" }], // every folder holding a copy (MailFolder)
    rank: 0, // position in the newest-first list (results arrive roughly in that order)
    encrypted: true, // the message is encrypted
    decrypted: true, // ...and was decrypted, so its body was searched
    attachments: 1, // how many attachments
    attachmentNames: ["fattura.pdf"], // their names (missing for a text indexed by version 1 that has attachments)
    subject: [{ text: "Real ", hit: false }, { text: "subject", hit: true }], // the decrypted subject
    snippets: [[{ text: "…text before ", hit: false }, { text: "word", hit: true }, { text: " text after…", hit: false }]],
    progress,
  };
}
```
`onProgress` is called after every message read live and after every batch checked in the text index, including when nothing matched. While Thunderbird lists (`listing: true`), `listed` grows toward `listTotal` (the folder counts, 0 until known). Then `done` grows toward `total`, the messages to check; `cached` of them come from the text index; `duplicates` copies are skipped. `notDecrypted` is `[{message, reason}]` for the encrypted messages whose body could not be searched. It is the same array in every update.

## Tests
In `jtest/` (not packaged in the .xpi); `jtest/README.md` says how to run them.
- `npm test` (in `jtest/`, Node 22+): unit tests of the pure modules and integration tests of the index, the text indexer and the search, with a fake Thunderbird API and `fake-indexeddb`.
- `jtest/thunderbird/run.sh`: the extension in real headless Thunderbird, with a throwaway profile. It makes a test copy of the extension with a driver (`driver.js`) in the background page, `page-test.js` in the search page and `options-test.js` in the options page. It takes about 75 s. The driver runs these phases:
  - `generated`: about 300 generated messages, searched live, from the text index and with candidates from the index, all with the same results. It also covers delete and move, import without events, and the real search page. The first text pass is checked read by read: one raw plain read per plain message, the decrypting read first for a `...` subject. The pass also leaves the undecryptable message in the meta record and logs its speed line.
  - `corpus`: the MIME fixtures in `jtest/thunderbird/corpus/`, checked against `expected.json`, live and from the text index.
  - `crypto`: S/MIME and OpenPGP keys and messages that `run.sh` generates; nothing private is committed. They are decrypted for real: PGP/MIME, inline PGP, and S/MIME. The S/MIME protected subject is skipped: Thunderbird's `getFull()` keeps only the `Content-*` headers of the decrypted part, so the real subject is not there.
  - `raw`: every message of the profile, read raw (`decodeContent: false`) and decoded by `decodeRawContent()`, compared with Thunderbird's own decoding (trees and extracted text). Thunderbird 128 has no `decodeContent`: there the check is that the reader fell back and said so once.
  - `options`: the options page. Verify & repair; Delete index… with Cancel and Escape, which must delete nothing; then Delete and rebuild, which must give the same index and the same undecryptable messages again.
- `.github/workflows/tests.yml` runs both on every push to `main` and every pull request: Node on the current LTS, and Thunderbird 128 ESR (the oldest supported) and the current ESR, from Mozilla's tarballs.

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
3. runs `scripts/build.py` to build `smart-search-<version>.xpi`, `smart-search-<version>-atn.xpi` and `updates.json`;
4. creates the GitHub Release `v<version>` with both `.xpi` files attached;
5. commits the new `updates.json` to `main`. This happens last, so Thunderbird never sees a version whose `.xpi` is not online yet.

Valid versions are 1 to 4 numbers separated by dots, without leading zeros (`0.2.0`, `1.0`, `1.2.3.4`). The current version is `0.1.0`, so the first release must be higher (e.g. `0.1.1` or `0.2.0`).

### addons.thunderbird.net
Each release also has `smart-search-<version>-atn.xpi`: the same files, with the manifest without `update_url`, which addons.thunderbird.net refuses (it updates the add-ons it hosts itself). Upload it by hand on the add-on's page on addons.thunderbird.net. No source code is needed for the review: there is no build step, the `.xpi` is a zip of the files in the repository. Installs from addons.thunderbird.net update from there, installs from GitHub from `updates.json`: the two channels are independent.

### First install (once per computer)
1. Download `smart-search-<version>.xpi` (not the `-atn` one) from the repository's **Releases** page.
2. In Thunderbird: **Add-ons and Themes** → gear icon → **Install Add-on From File…** → pick the `.xpi`.
3. From now on, updates are automatic. To check right away instead of waiting: **Add-ons and Themes** → gear icon → **Check for Updates**.

### Things to know
- Updates only reach installs made from the `.xpi`. An add-on loaded as **temporary** from `about:debugging` never updates. That mode is for development only.
- Thunderbird does not require add-ons to be signed, so the `.xpi` is installed as it is.
- If a new version asks for new permissions, Thunderbird asks the user to approve them before updating.
- The repository must stay **public**, otherwise Thunderbird cannot download `updates.json` and the `.xpi`.
- To build locally: `python3 scripts/build.py --repo mmilella12/smart-search-for-thunderbird` (output in `dist/`, ignored by git).

## Next phases
See the roadmap in [TODO.md](TODO.md).

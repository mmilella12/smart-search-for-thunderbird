# Smart Search: roadmap

Restructured from the old `todo` notes (original text: `git show 8e66b71:todo`).

| Mark | Meaning |
|---|---|
| ✅ | Makes sense, planned |
| 🟡 | Makes sense, but later, or only if measurements call for it |
| ❌ | Don't do it (reason given) |
| ✔️ | Already done: the old note was out of date |
| 🔍 | Check this fact before relying on it |

## Implementation order at a glance

| # | Step | Effort | Depends on | Outcome |
|---|---|---|---|---|
| 1 | Quick wins | ½–1 d | none | Rename, faster listing, timing in the log |
| 2 | Measure | ½–1 d | 1 | Numbers that justify the index (or don't) |
| 3 | Header index ("save the listing") | ~2 d | 2 | A saved list of all mail that keeps itself up to date |
| 4 | Text cache | 3–4 d | 3 | 100k mails searched in < 2 s |
| 5 | Query syntax + recipients | ~2 d | none (parallel to 3–4) | `from:` `to:` `after:` … shown as chips |
| 6 | Polish (optional) | — | 4 | Relevance sort, extra modes |
| 7 | Semantic search | spike 1–2 d, build 5–8 d | 4 | "Similar meaning" mode, only if the spike says go |

Steps 3–4 are engine work (Person A). Step 5 is parser/UI work (Person B) and can start right away.

---

## Already done (out of date in the old notes)

- ✔️ **Duplicate copies are read once** (Gmail labels). `listCandidates()` keys on `accountId + headerMessageId` since v0.5.0. So the old advice "start with ideas 1–3, duplicate-skipping removes about a third of the work" is done.
- ✔️ **Results come newest first.** Candidates are sorted by date and placed by `rank`. "Our results arrive in folder order" is no longer true.
- ✔️ **The log shows the total search time** in the end-of-search summary. Timing per phase was added in step 1.3.

---

## Step 1: Quick wins (½–1 day)

### 1.1 ✅ Rename to "Smart Search" (the repository's name)
- `manifest.json`: `name`, `browser_action.default_title`, and `description` (it starts with "Exact search…").
- `search/search.html`: `<title>` and `<h1>`.
- `lib/log.js`: `PREFIX = "[Exact Search]"`.
- `search/log-panel.js`: `exact-search-log.txt` (2 places).
- `scripts/build.py`: `PACKAGE_NAME = "exact-search"` → `"smart-search"`. Safe: the release workflow regenerates `updates.json` with the new `.xpi` name.
- `DESCRIPTION.md`, `README.md`.
- ⚠️ **Don't change** the gecko `id` (`thunderbird-smart-search@extensions`): Thunderbird matches updates on it, and it already says "smart-search".
- **Done.** Kept on purpose: `updates.json` still links `exact-search-0.5.0.xpi` (the asset already published for v0.5.0; the next release rewrites it), and the `localStorage` key `exactSearch.scope` in `search/search.js` (renaming it would lose the saved account choices).

### 1.2 ✅🔍 Faster listing: `messagesPerPage`
Add it to `buildQueryInfo()`. Pages hold 100 messages by default, and there may be a fixed wait after each page (claimed: ≈ 25 s wasted per 100k headers). It's one line, and step 1.3 measures the gain.
- **Done: `messagesPerPage: 1000`.** Checked in the source (`ExtensionMessages.sys.mjs`, ESR 128 and comm-central):
  - The claim is true: `addPage()` ends with `setTimeout(resolve, 25)`, and the default page size is the pref `extensions.webextensions.messagesPerPage` = 100. That's 1000 pages × 25 ms = 25 s per 100k headers. At 1000 per page it's 2.5 s.
  - `messagesPerPage` and `autoPaginationTimeout` are in the 128 ESR schema (not 115), with no maximum.
  - Thunderbird scans eagerly in the background, without waiting for `continueList()`. Between two pages the scan is synchronous on its main thread, so very big pages (5000+) would freeze it for longer: hence 1000, not more.
  - ESR 128/140 also close a page after `autoPaginationTimeout` (1 s by default), so the progress bar keeps moving. comm-central does it with a timer that can't fire during a synchronous scan, so there the pages are cut at 1000 messages (unverified in practice).

### 1.3 ✅ Timing in the activity log
Add these to the end-of-search summary: listing time, reading time, messages/s, average and p95 `getFull()` time, and average and p95 extracted text size. This *is* the "Phase 0" measuring tool, and it stays useful afterwards.
- **Done.** A "Timing" entry follows the end-of-search summary. Its *Details* hold the numbers, ready for the table in step 2: listing seconds and pages, reading seconds, messages/s, reads in flight, plus average / p95 / max of the `getFull()` time, of the text extraction time (HTML → text) and of the text length (subject + body).
- Dropped: a "UI stutter" probe (timer lag measured on the search page). Thunderbird runs add-on pages in a separate process (`extensions.webextensions.remote = true` in `all-thunderbird.js`), so it wouldn't see the main thread, which is where `getFull()` does its work.

### 1.4 ✅ Try 4 / 8 / 16 reads in flight
`READS_IN_FLIGHT` is 16 today. `getFull()` parses MIME on Thunderbird's main thread, so more reads at once can make the UI stutter without being any faster. Pick the value from step 1.3's numbers.
- **Prepared, still to run in Thunderbird.** Confirmed in the source: `getFull()` streams the message, then parses it with the synchronous `MimeParser.parseSync` on the main process's main thread, the one that also draws the UI. It stays at 16 until we have numbers. The "Timing" entry records the value used. How to compare:
  1. Run one full search to warm the caches (IMAP downloads, disk). Its numbers don't count.
  2. For each of 16, 8 and 4: set `READS_IN_FLIGHT` in `lib/search.js`, press **Reload** in `about:debugging`, run the same search twice, and copy the "Timing" entry. While it runs, scroll the message list and switch folders to feel for stutter.
  3. Pick the smallest value whose messages/s is within ~10 % of the best. Then update the value here, in step 4 ("4–8 reads in flight") and in DESCRIPTION.md ("16 reads run at the same time").

  | Mailbox | Reads in flight | Messages | Reading s | msgs/s | getFull avg / p95 ms | Stutter? |
  |---|---|---|---|---|---|---|
  | | 16 | | | | | |
  | | 8 | | | | | |
  | | 4 | | | | | |

### 1.5 ✅🔍 Fix DESCRIPTION.md about `messages.query({body/fullText})`
DESCRIPTION.md says Thunderbird's built-in search "reads its database". It probably re-reads every message instead (maybe decrypting them too). If that's confirmed, correct the text. Our reasons for doing our own matching are then exact modes (substring, whole word, regex), snippets, newest-first results and, later, the index. "It can't see encrypted mail" would no longer be one of them. Also replace the "Next phases" section with a link to this file.
- **Done, confirmed** in the source (ESR 128 and comm-central):
  - For `body`/`fullText`, each candidate is processed with `msgHdrProcessor.getDecryptedTree()`: the whole message is streamed, parsed with `parseSync`, and decrypted with `MimeTreeDecrypter({disablePrompts: true})`. That's the same work as our `getFull()`.
  - `subject` (and the first check of `fullText`) is a case-sensitive `includes` on the database subject. For encrypted mail that is "..." until the message is opened in Thunderbird. That adds one reason of ours: the protected subject.
  - DESCRIPTION.md (section "Encrypted email") and the header comment of `lib/search.js` are corrected. "Next phases" now links here.

---

## Step 2: Measure (½–1 day)

Run on real mailboxes (one Gmail, one plain IMAP, one with encrypted mail) and write the numbers here:

| Mailbox | Messages | Listing s | Reading s | msgs/s | Text avg / p95 | Encrypted |
|---|---|---|---|---|---|---|
| | | | | | | |

Plus one synthetic test inside Thunderbird: write 100k fake records to IndexedDB, then measure a full streaming read and the RAM it uses.

**Exit criterion:** if a full search over the real mailboxes takes more than ~10 s, build steps 3–4 (expected).

---

## Step 3: Header index, "save the listing" (~2 days)

The first half of the index: store the *list* of messages, not their text yet. The hardest part is keeping the index in sync without missing mail, so get that right on cheap data before adding bodies.

### Where it runs
- ✅ The MV2 **persistent background page** does the indexing. Stay on MV2: MV3 stops the page and its Workers after 30 s idle.
- ✅ `messenger.*` doesn't exist in Workers. Read messages in the page; matching (and later embedding) runs in Workers.

### Storage (IndexedDB, shared by the background page, the search tab and Workers)
- ✅🔍 Add the `"unlimitedStorage"` permission: the data is never evicted, and it's wiped on uninstall. Don't use `storage.local`. Check whether it shows a permission prompt: if it does, existing users approve it once when they update.
  - **Added.** Still to check on the first update from the `.xpi`: whether Thunderbird asks to approve it.
- Stores (**done**: `lib/index-db.js`, database `smart-search-index`, plus a `meta` store for `builtAt` and `lastVerify`):

| Store | Key | Value |
|---|---|---|
| `messages` | `accountId \0 headerMessageId` | date, from, to/cc/bcc, real subject, size, flags, encrypted, textHash, extractorVersion |
| `locations` | `accountId \0 folderPath \0 headerMessageId` | one record per copy (Gmail labels, Sent + Inbox), with size + date |
| `folders` | `accountId \0 folderPath` | message count snapshot, date watermark |
| `texts` | same as `messages` | added in step 4 |

- ✅ **Never store `MessageHeader.id`**: it restarts at 1 every session. Keying on it hid 75–100 % of the newest mail in another add-on (OmniSearch). **Don't store `MailFolder.id` either**: it changes when a folder is renamed or moved.

### Keeping it up to date
Updates are pull-based. Events are only hints, because they can lose mail (bug 1850289).
1. At startup, **register every listener first**, because events fired earlier are lost. Then catch up: compare `folders.getFolderInfo().totalMessageCount` with the stored snapshot, query with `fromDate = watermark − 7 days`, and add only the keys not stored yet.
2. `messages.onNewMailReceived(listener, true)`: the `true` covers all folders. Without it, Sent and Archives never fire.
3. `onMoved` / `onCopied` update `locations`. `onDeleted` drops the copy, and the message once no copy is left. `onUpdated` changes flags only and never re-reads the body.
4. `folders.onRenamed` / `onMoved` rewrite the stored paths.
5. Every event also marks its folder **dirty**. Before each search, catch up the dirty folders (time-boxed to 1–2 s).
6. ✅ **Verify & repair** (button + weekly): list everything again and diff it against `locations`. This is the only way to catch deletes and moves made while Thunderbird was closed, and back-dated mail: the stored date is the send date, and Thunderbird exposes no received date or IMAP UID.

**Done** (`lib/indexer.js`, `background.js`; how it works: [DESCRIPTION.md, "The saved index"](DESCRIPTION.md#the-saved-index)). Beyond the plan:
- Point 1 goes one step further: if the counts still differ after the 7-day window, the whole folder is listed again and compared. So deletions and back-dated mail are fixed at startup too, not only by Verify & repair. What only Verify & repair finds: folders renamed or deleted while Thunderbird was closed, and the rare case where a missed arrival and a missed deletion leave the count unchanged.
- Dirty folders are also checked 30 s after the last event, not only before a search.
- Each folder stores an `offset`: messages Thunderbird counts but the index can't hold as separate copies (no Message-ID, or the same one twice in one folder). Without it, those folders would be listed again at every check.
- The search page shows the index status under the form, with the Verify & repair button; index log entries appear in its activity log.

Found while testing in Thunderbird 161 (headless, throwaway profile):
- 🔍→✔️ **An unreadable folder looks empty.** For a folder whose summary is out of date, `messages.query()` only logs `NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE` and returns **no messages**, and `getFolderInfo()` throws. Re-listing such a folder would have emptied its part of the index. Now a listing is trusted only if it returns about as many messages as Thunderbird counts; otherwise the folder is left as it is, a warning is logged once, and it's retried at the next check. Today's live search has the same blind spot (it silently skips those folders).
- ✔️ **The folder tree can be empty when the background page starts.** Folders found later get the startup check one minute after startup. Verify & repair asks `folders.get()` before removing a folder that is missing from the tree, and the weekly run never starts during the first 10 minutes.
- ✔️ **`messages.import()` fires no `onNewMailReceived`.** The count check caught the imported mail anyway. Events really are just hints.

Tested: a fake Thunderbird with an in-memory IndexedDB, in 66 checks. They cover the first build (1500+ messages, several pages), every event, missed events, changes while closed (new, deleted, back-dated mail), a quiet restart (no listing at all), an unreadable folder, an empty folder tree, folders renamed or deleted, Gmail label copies and duplicate Message-IDs. The test harness is not in the repository. In real Thunderbird 161, real events (import, move, delete, flag change, copy), then a restart: "startup: 6 folders checked, 0 changed". Not tested yet: IMAP, Gmail, a large real profile, the search page itself.

### Opening a result in a later session
The stored key is not a message id. Resolve it on click with `messages.query({folderId: accountId + ":/" + path, headerMessageId})`, which scans one folder only.
- **Done:** `findMessage(location)` in `lib/indexer.js`, ready for step 4 (nothing opens saved results yet).

### Done when
After a day of normal use (new mail, moves, deletes, a restart), Verify & repair finds **zero** differences.
- **To run:** install the `.xpi` (a temporary add-on disappears at restart), use Thunderbird normally for a day including a restart, then press **Verify & repair** under the search form. The activity log says "no differences", or lists what was missing with examples. Note the result here:

  | Date | Mailbox | Folders | Copies | Differences | Notes |
  |---|---|---|---|---|---|
  | | | | | | |

---

## Step 4: Text cache (3–4 days)

Store the extracted subject and body of each message and search that copy. It stays exact by construction: `lib/matchers.js` runs unchanged, and it has no DOM dependency, so it works in a Worker.

**Done** (`lib/text-indexer.js`, `lib/text-search-worker.js`, `lib/reader.js`, the `texts` store in `lib/index-db.js`; how it works: [DESCRIPTION.md, "The text index"](DESCRIPTION.md#the-text-index)).

### Encrypted mail
- ~~(a) Plain mail on disk, encrypted mail in memory only~~. Replaced by the next point.
- ✔️ **Encrypted text is saved to disk like plain text**, as OmniSearch does (decided on 2026-12-01). Anyone who can read the Thunderbird profile can read the decrypted text of indexed mail. In return it is decrypted once, not once per session. **Delete index** removes it, and so does uninstalling the add-on.
- Never stored: mail that could not be decrypted (the keys may be unlocked later, e.g. the Primary Password), and mail with only its headers downloaded. These are read live at every search, as before.

### Initial build (resumable)
- ✔️ Newest first, Junk and Trash last. The stored keys are the checkpoint: after a restart, keys already in `texts` are skipped.
- ✔️ Same reading as the live search: `readMessage()` / `analyzeMessage()` moved to `lib/reader.js`, used by both.
- ✔️ **4 reads in flight, 8 while Thunderbird is idle** (`READS_ACTIVE` / `READS_IDLE` in `lib/text-indexer.js`, `idle` API: no input for 60 s, or the screen locked). The benchmark (`bench/INDEX-BUILD-PERFORMANCE.md` in the test harness) found only +15–35 % from 4 to 16 reads, because `getFull()` parses on the main thread. The `idle` permission has no permission message in Thunderbird 140, so it asks nothing at update. The stutter at 8 is still to check in the UI (step 1.4). Subject and body are both stored.
- ✔️ **First build: read while the list is built.** With an empty index (first run, Delete index), the header index announces every copy it adds (`onFirstBuild()`, then `onAdded`), and the text index reads them right away from a priority queue (Junk and Trash last, then newest first among those listed so far), with no wait and no second listing.
- ✔️ **Otherwise starts 30 s after Thunderbird starts**, and after the header index's startup check (otherwise the texts of messages it doesn't list yet would be dropped); it lists every folder to find the missing texts.
- ✔️ **Differential update:** every copy the header index adds (new mail, moves, the startup check, dirty folders, Verify & repair) is announced (`onAdded`) and read before the backlog. **When a search is requested:** the header catch-up runs (as in step 3), and the texts the search reads live are sent to the background page and stored. The next search finds them in the index.
- ✔️ While a search runs, the builder starts no new read: the search reads live too.
- ✔️ `extractorVersion` = `EXTRACTOR_VERSION` in `lib/body.js`, stored as `v` on every text (indexed). Texts from an older extractor are extracted again in the background, after the missing ones. Meanwhile the search uses the old text.
- ✔️ A message that can't be read, can't be decrypted or has only its headers downloaded is skipped until the next session (never retried in a loop). It is searched live, and the log gets one summary with examples.

### Search
- ✔️ **Hybrid:** the listing is still Thunderbird's (real MessageHeaders, so no risk of missing mail if the saved list were behind). A Worker then matches the candidates whose text is stored, and the others are read live with `getFull()`, as before. The `search()` contract with the UI is unchanged; `progress` only gains `cached`.
- ✔️ The Worker reads `texts` in pages (`getAll`, 400 per page) when the candidates are ≥ 25 % of the stored texts, otherwise it fetches the candidates' keys in batches. It never holds all the text. It runs the same `matchText()` as the live path (now pure, in `lib/matchers.js`; `has:attachment` uses an attachment count stored with the text, from `countAttachments()` in `lib/body.js`).
- ✔️ **Fallback:** if the Worker fails, every candidate it hasn't checked is read live. If a text is removed while the search runs, that message is read live.
- ❌ **Faster whole-word search: measured, not faster.** In Thunderbird 140 (SpiderMonkey) on 25 M characters, the lookbehind regex we already have takes 23 / 22 / 16 / 5 / 24 / 12 ms. A literal search with a boundary check at each hit takes 33 / 31 / 26 / 6 / 161 / 22 ms, for "fattura", "ut", "caffè", "invoice", "e" and case-sensitive "Fattura". Node (V8) gives the same picture. The 239 ms vs 3.1 s figure doesn't hold for this engine, so the regex stays.

### Message-ID collisions
- ✔️ The size is part of every key: messages are `accountId \0 headerMessageId \0 size`, copies are `accountId \0 folderPath \0 headerMessageId \0 size`. Two messages that share a Message-ID but differ in size are separate entries, with separate texts. The live search's duplicate-skipping uses the same key. Copies of one message (Gmail labels) have the same size, so they are still read once.
- Database version 2: the old (version 1) stores are dropped at the upgrade and the header index is rebuilt (a listing, seconds).

### UI
- ✔️ The status line shows "Text: N indexed, M not yet indexed" (indexing / paused while searching / searched live), the messages skipped this session, and the size on disk (`navigator.storage.estimate()`).
- ✔️ **Delete index** (with confirmation): empties every store and builds the index again from scratch. **Verify & repair** also removes texts without a message and counts them as differences.

### Tested
- Node with fake-indexeddb and a fake Thunderbird (19 checks): the v1 → v2 upgrade, collisions, the first pass (newest first, Trash last, failures skipped once), the differential update, a text not stored because its message isn't listed yet (then retried), stale texts extracted again, the pause, texts sent by a search, texts removed with their message, Verify & repair, hybrid results identical to a live-only search, Worker failure, a text removed during the search, upload, cancel, Delete index.
- **Real Thunderbird 140 ESR**, headless, throwaway profile, 305 imported messages (34 checks): 14 searches give identical results from the index and live. Also covered: same Message-ID with different sizes, a message in two folders, an undecryptable PGP message (never stored, always live), delete + move (the text goes with a deleted message and stays with a moved one), Delete index + rebuild, and Verify & repair with 0 differences.
- **Speed** (Thunderbird 140, headless, Local Folders, generated plain-text mail of ~4 KB):

  | Mailbox | Messages | Live search | From the index | Text pass |
  |---|---|---|---|---|
  | Local Folders, generated | 4000 (16 M chars) | 3.9–4.5 s (listing 0.5 s + reading 3.4–4 s) | 0.65–0.83 s (listing 0.4 s + Worker 0.3 s) | 4000 texts in 5.7 s |

  Where the Worker's time goes, for 4000 texts / 17.7 M characters: reading IndexedDB takes ~200 ms whatever the page size (100–4000), starting the Worker ~80 ms, and matching a rare word ~25 ms. Matching a word found in *every* message takes ~440 ms, because it builds the snippets of 4000 results. So reading runs at ~90 M characters/s: at the 250 M characters per 100k mails estimated above, that is **~3 s, not < 2 s**, plus Thunderbird's listing. Local Folders are the fast case for live reading. IMAP downloads and decryption make the live search much slower, and don't affect the index. Not tested yet: IMAP, Gmail, a large real profile.
- ✔️ **Index build speed** (analysis: `bench/INDEX-BUILD-PERFORMANCE.md` in the test harness). Counting every record after each batch of 50 texts made the build quadratic: ~2.4 h estimated for 400k mails of ~8000 characters. Now the counts come from in-memory totals kept by `IndexStore` (a real count only at startup, at the end of a build, of a text pass and of Verify & repair), texts are written 200 at a time, the first build writes without reading first, the texts of a first build are read while the list is built (no second listing), and 8 reads run while Thunderbird is idle. Measured at 16k: 35.9 s → 29–30 s, time per mail flat from 1k to 16k, the text phase as long as reading alone. **Estimate at 400k: ~11–13 min.** What is left is `getFull()` on Thunderbird's main thread, and the header listing, during which reading crawls.
  - 🟡 If 100k mailboxes need < 2 s: list the candidates from the saved index instead of Thunderbird (saves the listing), and store the texts in bigger records, or compressed. Measure first.
  - ✔️ **Candidates from the saved index** (the first half of the line above). Before each search the background page says whether the index can be used for the folders searched (`prepareSearch()`). It can when the index is ready, the dirty folders are caught up within 1.5 s, and every folder has as many copies as Thunderbird counts (a folder that differs is caught up first, so mail imported without an event is found). Then no message is listed by Thunderbird: the candidates come from `locations` + `messages`, with light messages (no `id`), resolved when read live or opened. Otherwise Thunderbird's listing is used, as before, and the log says why. Both paths give identical results: checked with every filter in both match modes in Node, and with 19 queries in Thunderbird 140.
    - 🔍→✔️ **A lookup by Message-ID scans the whole folder.** `messages.query({folderId, headerMessageId})` takes ~4 ms + ~6 µs per message of the folder: 5.9 ms in folders of ~250 messages, 30 ms in a folder of 4000. Looking up 200 messages one by one there takes 6 s, against 0.4 s for the whole listing. So the candidates without a stored text are looked up with **one query per folder over their date range**, split where a gap holds too many copies. The index knows every date, so the cost is estimated in advance, and the listing is used when it is cheaper (e.g. while the text index is building). Measured: 50 new messages in a folder of 4000, found with 1 query in 35–38 ms (32 ms estimated).
    - Speed, 4000 messages (Local Folders, all texts stored): 380–440 ms from the index vs 550–670 ms with Thunderbird's listing. With 50 new messages not text-indexed yet: 445–465 ms vs 595–615 ms.
    - A folder Thunderbird can't count (out-of-date summary) is searched through its index copies; opening one of its messages fails until Thunderbird rebuilds it, and the result says so. A folder that may hold messages without a Message-ID (which the index can't hold) is searched through the listing: every listing now records `withoutMessageId`; older folder records use `offset > 0` until their next listing.

---

## Step 5: Query syntax + recipients (~2 days, parallel to steps 3–4)

This doesn't depend on the index and can start now (Person B).
- ✔️ A parser (`lib/query.js`, `parseQuery()`) that produces the `{query, filters}` the engine takes:
  - `from:` `to:` `cc:` `bcc:` `subject:`;
  - `after:` (day included) and `before:` (day excluded), with dates `2024-03-01`, `2024/3/1`, `2024-03` or `2024`;
  - `newer_than:` with `h` `d` `w` `m` `y`;
  - `has:attachment` `is:encrypted` `in:folder`, and `"exact phrase"`.
  
  Values with spaces go in quotes (`from:"Mario Rossi"`). A query can be filters only (`is:encrypted from:bob`). To search for something that looks like a filter, put it in quotes (`"from:acme"`).
- ✔️ Each filter understood is shown as a **chip** under the search box, while typing:
  - A known filter with an unusable value (`after:ieri`, `has:pdf`, `from:` with nothing, the same filter twice, a start date after the end date) is a red chip, and the search doesn't run.
  - An unknown `word:value` (`ticket:1234`) is searched as text, with an orange chip that says so. `Re:` and URLs are searched as text silently.
- ✔️ **Recipients:** `to:` matches any recipient (To, Cc or Bcc, like Gmail), `cc:` only Cc, `bcc:` only Bcc. All three are checked in `matchesHeaderFilters()` from the MessageHeader, so no extra read is needed.
- ✔️ `in:` matches a folder's name (any letter case), the end of its path (`in:Work/2024`), or its special use whatever its name in the user's language (`in:inbox`, `in:sent`, `in:trash`). Junk and Trash are searched when they match, even without "Include Junk and Trash". Only the matching folders are searched, not their subfolders. If no folder matches, the search says so.
- The "Encrypted only" checkbox stays; it combines with `is:encrypted` (either one is enough).

---

## Step 6: Polish (optional, after step 4)

- 🟡 **Sort by relevance** as an option: a match in the subject or sender ranks higher, and newer mail is favoured. The default stays "newest first", which is predictable.
- 🟡 **Ignore quoted replies** as an option. It reduces duplicate hits, but a word that appears only in the quote is missed, so it's never the default.
- 🟡 **Fuzzy / typo-tolerant mode** as a separate, explicit mode, never mixed into exact.
- ✔️ **Substring / Whole words in the page**, Whole words by default. `subject:` follows the mode (`buildSubjectFilter()`); `from:` `to:` `cc:` `bcc:` stay substrings.
- ✔️ **Folder menu and date range in the page**: one folder (`filters.folderIds`), From / To with both days included (combined with `after:` / `before:`: the narrower range applies).
- 🟡 **FTS5 trigram prefilter** (sqlite-wasm, ~0.37× the text size), only if mailboxes of 150k+ messages are too slow. The matchers still confirm each hit.

---

## Step 7: Semantic search ("Similar meaning"), only after a spike

**Reality check for us:** on Linux (and Intel Macs), WebGPU is off in every Thunderbird release build. So embedding runs on **one CPU thread** (add-on pages have no SharedArrayBuffer): about 0.75–2.4 s per email, i.e. **21–67 hours for 100k emails**. Our own machines run Linux, so the slow path is our main path. Searching is fast (embedding the query takes ~0.1–0.2 s, scoring 100k vectors ~10 ms). Building the index is the problem.

Why bother at all: on long Italian documents, keyword search (BM25) beats GTE alone (70.9 vs 66.7), but across languages GTE wins (69.0 vs 31.5). Hence both, fused.

### 7.1 Spike (1–2 days): go / no-go
1. **First, 1 hour:** does `browser.trial.ml` (Firefox's built-in ML engine) work in Thunderbird? 🔍 If it does, it runs on several threads and could replace the whole custom runtime.
2. transformers.js + onnxruntime-web in a module Worker, in TB 153 ESR and 161. Does `gte-multilingual-base` (q8) load? What are the real output names? Measure emails/s at 128/256/512 tokens, RAM, and cosine ≥ 0.99 against Python.
3. The same with the lighter `granite-embedding-107m-multilingual` (~10× less compute).
4. A 50-query quality test on our own mail: exact vs semantic vs both, 768 vs 256 dims, gte vs granite.

**Go** if some model reaches about 1 email/s or more on the CPU with acceptable quality. Otherwise it's a no-go, or semantic search covers only the last N months.

### 7.2 Build (5–8 days, if go)
- **Model:** downloaded on first use after the user agrees, straight from Hugging Face (pinned revision + sha256), and kept in the Cache API. Never inside the `.xpi`: ATN allows at most 100 MiB per file, and every update would re-download it.
- **Runtime:** transformers.js + onnxruntime-web bundled in the `.xpi`, in a module Worker owned by the background page. Override the defaults that load from a CDN (blocked): `wasmPaths = runtime.getURL("vendor/ort/")`, `proxy = false`, `useWasmCache = false`. Use `pooling: "cls"`, `normalize: true` and no prefix (the onnx-community README is wrong for this model). Truncate texts to 128–256 tokens yourself: nothing does it automatically.
- **What to embed:** one vector per message, from the subject and a cleaned body (quotes and signatures removed, no URLs or base64). The exact index keeps the full text.
- **Storage:** Matryoshka 256 dims stored as int8 (25.6 MB per 100k), in ArrayBuffer shards of 2048 vectors with the same key. Brute-force dot products, with the filters applied as a mask first. No ANN library.
- **Encrypted mail:** decide again whether its vectors go to disk like its text (step 4 stores the decrypted text on disk). Embeddings can be turned back into text, so they are as sensitive as the text.
- **`meta.embedSpec`** = model + revision + file + dims + quantization + token limit + variant. When it changes, re-embed in the background. `textHash` skips mail that hasn't changed.
- **Indexing:** newest first, only while idle, resumable, with a "semantic: N of M" status. Terminate the Worker afterwards: WebAssembly memory never shrinks, and the model takes ≈ 0.7–1 GB. Sort batches by length, because padding costs time.
- **Modes:** Exact (default) · Similar meaning (labelled "may not contain your words") · Both = Reciprocal Rank Fusion, `score = Σ 1/(60 + rank)`.

### 7.3 WebGPU: minimal and defensive (Windows, Apple Silicon, TB 153+)
1. Call `navigator.gpu?.requestAdapter()`. No adapter, or no `shader-f16` → use the CPU (wasm, q8).
2. Self-test before indexing: embed 5–10 fixed Italian and English sentences and compare them with reference vectors shipped in the `.xpi` (~30 KB). Any cosine < 0.99 → use the CPU and write it in the log. (Firefox bug 2076523: onnxruntime-web gives wrong results on WebGPU with Direct3D 12.)
3. Repeat the self-test after every Thunderbird update.
4. No manifest or CSP change, and don't raise `strict_min_version`: other systems simply use the CPU.
5. ❌ Don't tell users to set `dom.webgpu.enabled` on Linux: it's unsupported, and the self-test catches wrong results, not crashes. Linux gets WebGPU for free once Firefox enables it.
6. 🟡 An optional Python "turbo backend" via native messaging. Never required, and it doesn't work with Flatpak/Snap Thunderbird.

---


8.

Lagga quando apriamo una tab mentre cerca, fai in modo tale che si fixa



9.


Migliorare Listening, non su tutte ma da data attuale fino a che hai una mail


10.


Vedi altre cose


## Decisions to take (with recommendation)

| Question | Recommendation | Why |
|---|---|---|
| IMAP mail not stored offline: download it while indexing? | **Yes, index it**, throttled, newest first. On a read error, mark it "not indexed, retry later" | The live search already downloads it. An index that skipped it would find *less* than today |
| Gmail "All Mail": index it? | **Yes** | Archived Gmail mail exists *only* there, and copies are deduplicated by key anyway |
| Encrypted text on disk? | ✔️ **Yes**, decided on 2026-12-01 (was: No, option a) | Decrypted once instead of every session, as OmniSearch does. The decrypted text is readable in the profile until **Delete index** or uninstall |
| Minimum Thunderbird version | **Keep 128.0.1** | The text index needs nothing newer; semantic features check for support at runtime |
| Semantic scope | **Last 2 years** by default, if step 7 goes ahead | Caps the 21–67 h CPU cost |

## Don't do

- ❌ **Typo tolerance in the default mode:** it breaks "exact, predictable". At most a separate fuzzy mode (step 6).
- ❌ **A body cap** (OmniSearch indexes only the first 4,000 characters): words further down long emails would never be found.
- ❌ **Dropping quoted replies by default:** a word that appears only in the quote would be missed. An option at most.
- ❌ **MiniSearch / FlexSearch / Orama:** they can't find substrings, lose some whole-word hits, and take ~1.6 GB of RAM at 100k mails.
- ❌ **MV3:** it stops the background page and Workers after 30 s idle.
- ❌ **Putting the model inside the `.xpi`.**

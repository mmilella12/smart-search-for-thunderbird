# Steps 4 + 5 (TODO.md)

Plan: `~/.claude/plans/polymorphic-doodling-backus.md`. Encrypted text: saved to disk like plain text (user's choice).

## Step 4: text cache
- [x] 4.1 `lib/index-db.js` v2: `texts` store, keys with size suffix, text methods, texts removed with their messages
- [x] 4.2 `lib/reader.js`: readMessage/analyzeMessage moved from search.js, `attachments`, `textRecord()`; `EXTRACTOR_VERSION`, `countAttachments()` in body.js
- [x] 4.3 `lib/matchers.js`: pure `matchText()`, zero terms + filters = match all
- [ ] ~~fast whole-word matching~~: measured in TB 140, slower than the lookbehind regex → not done (numbers in TODO.md)
- [x] 4.4 `lib/text-indexer.js`: build 30 s after startup, newest first, resumable, 4 reads, `onAdded` differential, pause while searching, stale re-extraction
- [x] 4.5 `lib/text-search-worker.js` + `lib/search.js`: hybrid search (Worker over the cache + live for the rest), Worker failure fallback, `cached` progress
- [x] 4.6 UI: status line (not yet indexed, size), Delete index; Verify & repair removes orphan texts

## Step 5: query syntax + recipients
- [x] 5.1 `lib/query.js` parser
- [x] 5.2 engine: to/cc/bcc, `in:`, filter-only queries
- [x] 5.3 UI chips

## Docs + verification
- [x] TODO.md, DESCRIPTION.md
- [x] Node harness (outside the repo, `~/Hack-week-tests`): 10 pure checks + 19 integration checks
- [x] Thunderbird 140 headless: 35 checks incl. the real search page; speed run on 4000 messages

## Review
- Bug found by the tests and fixed: a search cancelled before `checkCandidates()` registered its abort listener waited forever (the old `readPool` exited by itself).
- Edge case fixed in review: texts sent by a search in the first 30 s for messages the list did not have yet were never indexed that session (`added()` ignored them before the first pass).
- Roadmap claim not confirmed: "literal + boundary check" whole-word search is slower than the lookbehind regex in SpiderMonkey and V8 → kept the regex, recorded the numbers.
- Speed (Local Folders, 4000 × 4 KB): live 3.9–4.5 s → index 0.65–0.83 s. The Worker reads ~90 M chars/s, so 100k mails ≈ 3 s + listing, not < 2 s (noted in TODO.md with the next options).
- Not tested: IMAP, Gmail, a large real profile, real encrypted mail that decrypts (only an undecryptable PGP message), the permission prompt on update.

# Next step (Todo.new.md): candidates from the index, match mode, folder and date filters

## Match mode (Substring / Whole words)
- [x] `search.html`: "Match" radio group next to Case-sensitive; **Whole words is the default** (user's note in Todo.new.md, overriding "Substring by default")
- [x] `readOptions()` sends the checked mode; the log panel's Inspect follows
- [x] `subject:` follows the mode: `buildSubjectFilter()` in `lib/matchers.js`, used by the live search and the Worker (`matchText({subjectFilter})`)

## Folder and date filters in the page
- [x] `#folder` menu → `filters.folderIds` (one folder, no subfolders); with `in:` too → problem, not searched
- [x] `#fromDate` / `#toDate` (both days included) → `addDateRange()` in `lib/query.js`; with after:/before: the narrower range applies
- [x] query box no longer `required` (a search can be filters only)

## Candidates from the index
- [x] `indexer.prepareSearch({folders, budgetMs})`: ready + catch-up in time + counts match (differing folders caught up first); unreadable folder → index copies; folders that may hold messages without Message-ID → listing (`withoutMessageId` now stored by every relist)
- [x] `listCandidatesFromIndex()`: same output as `listCandidates()`; `folderLocations()` + `getMessages()` in IndexStore; light `message` without `id`
- [x] fallback to the listing (logged with the reason): not ready, catch-up timeout, counts still differ, > `MAX_INDEX_LOOKUPS` candidates without text, index unreadable
- [x] live reads: `scanMessage()` looks the candidate up first (`resolveMessage()` → `findMessage()`, size-aware); gone → error + log
- [x] Open: `addOpenHandlers()` resolves on click; gone → note in the result
- [x] dates applied exactly in JS on both paths (Thunderbird gets a 1 s wider window), so both paths agree at the boundaries
- [x] docs: DESCRIPTION.md

## Verification
- [x] test-pure: 13 checks (3 new: word/substring NSS cases, subject: in both modes, page date range)
- [x] test-node: 25 checks (6 new: count check finds unannounced mail, index = listing for every filter × both modes, Gmail labels, light message + open after restart/deletion, deleted before live read, every fallback)
- [x] Thunderbird 140 headless: 66 checks, all passed. Index path = live on all 19 queries; the page uses the index; mode/folder/dates in the page; open after deletion
- [x] Speed (4000 messages): 380–440 ms from the index vs 550–670 ms with the listing; 50 new not-text-indexed messages: 1 lookup query, 35–38 ms

## Review
- Measurement changed the design: a lookup by Message-ID scans the whole folder (30 ms in a folder of 4000), so the planned "≤ 200 one-by-one lookups" would have been up to 15× slower than the listing. Replaced by one query per folder over the date range (split at expensive gaps) and a cost estimate from measured constants that picks the cheaper path.
- Dates are now checked exactly in JS on both paths (Thunderbird gets a 1 s wider window), so both paths agree at the boundaries whatever Thunderbird's own `toDate` semantics.
- Not tested: IMAP, Gmail, a large real profile; the cost constants were measured on Local Folders only (IMAP folders with offline storage should be similar, as the query reads the local database).

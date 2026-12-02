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

# Index build speed (bench/INDEX-BUILD-PERFORMANCE.md): 400k mails from ~2.4 h to < 1/3

Working tree: on top of the uncommitted "candidates from the index" work. Nothing committed.
Tests run with `flatpak-spawn --host` (in this session `node` / `thunderbird` are not on the sandbox PATH).

## Baseline (working tree before these changes)
`DRIVER=build-driver.js REPO=/home/mmilella/Hack-week sh bench/run-bench.sh` (raw: `~/Hack-week-tests/bench/results-baseline.txt`, log in `bench/work-baseline/`). "Delete index" at each size, Local Folders, ~8000 characters per mail.

| Mails | Header index | Listing for texts | Texts read + written | Total | ms per mail | `db.counts` in the text phase: calls / total |
|---|---|---|---|---|---|---|
| 1,000 | 0.51 s | 0.10 s | 2.20 s | 2.81 s | 2.81 | 22 / 0.10 s |
| 2,000 | 0.59 s | 0.23 s | 3.42 s | 4.24 s | 2.12 | 42 / 0.36 s |
| 4,000 | 1.05 s | 0.40 s | 6.44 s | 7.89 s | 1.97 | 82 / 1.29 s |
| 8,000 | 1.90 s | 0.80 s | 13.97 s | 16.67 s | 2.08 | 162 / 4.82 s |
| 16,000 | 4.40 s | 1.63 s | 29.83 s | 35.87 s | 2.24 | 322 / **26.07 s** |

Same picture as the analysis on HEAD (35.9 s at 16k there too): `db.counts` is called every 50 texts and its time grows with the square of the mails.

## Plan (confirmed 2026-12-02: no wait during a first build / after Delete index, 30 s at a normal startup)

### 1. No full counts during the build (95 % of the time)
- [x] Counters in memory **in `IndexStore`** (one place for every writer; the indexer and the text indexer read the same numbers):
  - `counts()` stays the real count (`count()` of the 4 stores) and also resets the in-memory totals;
  - new `totals()`: the in-memory `{messages, copies, folders, texts}`, synchronous (null until the first real count);
  - each write updates them with deltas computed **inside its own transaction**: `addCopies` (new copies, new messages: already computed), `removeCopies` (also the texts removed: one `texts.count(key)` per orphan message before deleting it, returned as `texts`), `putTexts` (one `texts.count(key)` per record: returns `added` and `replaced`; duplicate keys in a batch are merged first, or a key written twice would count twice), `putFolder` (one `count(key)`: new folder or not), `removeFolderTree` (its copies + folders removed), `removeOrphanMessages` / `removeOrphanTexts`, `clearAll` (zeros). `removeAccount` (rare) does a real count. `moveFolderTree` changes nothing.
  - IndexedDB runs overlapping transactions in creation order, and each delta is applied right after its own commit, so a real count can't be counted twice or missed.
- [x] `indexer.refreshCounts()` reads `totals()` (no IndexedDB). Real count only: at open (start of build), end of the first build / startup check, end of Verify & repair, after Delete index (its build), after removing an account.
- [x] Text indexer: `refreshCount()` after each write reads `totals()`; real count at the end of each pass. `recount()` (called by background.js at every indexer status change) becomes a read of `totals()`.
- [x] The status line stays exact: the tests compare `totals()` with a real count after every kind of operation.

### 2. Text write batches from 50 to 200
- [x] `WRITE_BATCH = 200` (same as `TEXT_BATCH` in index-db.js); the 2 s timer stays.

### 3. First build without reading before writing
- [x] `relist()` of a folder with no stored copy (`stored.size === 0`: never indexed, or empty): `addCopies(copies, {newFolder: true})` skips `locations.count`. The same key twice in one listing (same Message-ID and size twice in a folder) is dropped with the `listed` set before writing, so the counters stay exact.
- [x] Build from an **empty** store (first build whose initial real count says 0 messages, or after Delete index): a `Set` of the message keys written by this build, passed as `knownMessages` → no `messages.get`. A Gmail label copy finds its key in the Set: no second messages record (copies +1, messages +0). The Set is dropped at the end of the build (400k keys ≈ 50–70 MB, transient).
- [x] Safe because every header write runs in the indexer's queue: events wait for the build. A first build interrupted by a restart resumes with a non-empty store → the normal path, with the checks.

### 4. Read the texts while the header index is built, without a second listing
- [x] New indexer option `onFirstBuild()`, called when a build starts from an empty store (same condition as 3), before anything is announced. background.js wires it to `texts.firstBuild()`.
- [x] `texts.firstBuild()`: the pass starts at once. `added()` puts the announced headers in a **priority queue** (binary heap: Junk/Trash last, then newest first). Each key goes in once (Gmail labels read once). Reads start right away.
- [x] When the build ends (the `after` promise of `start()` / `reset()`), the queue drains and the pass ends: the listing in `runPass()` is skipped for this pass. Mail added afterwards (events, folders found late) goes to the existing `queue`, as today.
- [x] Normal startup with an existing index: unchanged (30 s, then the listing that finds missing and stale texts).
- Order: newest first **among the headers announced so far**. The first folder's newest are read while later folders are still being listed; a global order would mean waiting for the whole build, which is what this removes. Junk/Trash stay last.
- Confirmed: no wait during a first build or after Delete index; 30 s at a normal startup.

### 5. Adaptive reads in flight (last)
- [x] Checked: the `idle` permission shows **no prompt** at update. In Thunderbird 140, a prompt appears only for permissions in `PERMISSIONS_WITH_MESSAGE` (toolkit `ExtensionPermissionMessages.sys.mjs`, extended by Thunderbird in `ExtensionsUI.sys.mjs`); `idle` is in neither and has no description string, like `unlimitedStorage` which the add-on already has. API present: `idle.queryState`, `idle.setDetectionInterval` (min 15 s), `idle.onStateChanged`.
- [x] `"idle"` in the manifest; 8 reads when idle or locked (no input for 60 s), 4 when active; the limit is read by `pump()`. Without the API (tests), 4.
- [x] UI jank can't be measured here: how to check it is in the review below.

### Tests (Node with fake-indexeddb, `~/Hack-week-tests`)
- [x] Exact counters: after the first build, new mail, move, deletion, Delete index, Verify & repair: `totals()` and the status = a real count.
- [x] Parallel first build: every message read once (getFull per id) and a single listing of the messages (count `messages.query` calls: one per folder by the header build, none by the text index).
- [x] First build with the same mail in several folders: one messages record, N copies, read once, exact counters.
- [x] Existing check "text pass: newest first, Trash last" adapted to the first-build order (newest first per announced batch, Trash last); new check that a normal startup still lists.
- [x] After each point: test-pure, test-node, tb/run-tb.sh.
- [x] Benchmark at the end. build-driver.js measures the header phase, then the text phase: with point 4 they overlap, so it also needs "total" and the reading-only time to compare with (I'll add them without changing the existing numbers).

### Acceptance
- db.counts called a few times per pass, not in proportion to the mails;
- time per mail doesn't grow from 1k to 16k;
- at 16k the text phase lasts as long as reading alone.

### Docs
- [x] DESCRIPTION.md and TODO.md where they cite reads in flight, batch size, order of the phases.

## Review

### Before / after (benchmark `build-driver.js`, "Delete index" at each size, Local Folders, ~8000 characters per mail)
Raw output in `~/Hack-week-tests/bench/`: `results-baseline.txt`, `results-after.txt` (as shipped: 4 reads, 8 when idle; headless Thunderbird turned idle after ~60 s, so from 4k on), `results-after-4reads.txt` (same code with `READS_IDLE = 4`, copy in `bench/repo-4reads`, to isolate points 1–4).

| Mails | Before: total (ms/mail) | After, 4 reads: total (ms/mail) | After, as shipped: total (ms/mail, reads) | `db.counts` per build: before → after |
|---|---|---|---|---|
| 1,000 | 2.81 s (2.81) | 2.09 s (2.09) | 2.37 s (2.37, 4) | 30 → 2 |
| 2,000 | 4.24 s (2.12) | 3.67 s (1.84) | 4.72 s (2.36, 4) | 50 → 2 |
| 4,000 | 7.89 s (1.97) | 8.11 s (2.03) | 7.40 s (1.85, 8) | 90 → 2 |
| 8,000 | 16.67 s (2.08) | 16.66 s (2.08) | 15.34 s (1.92, 8) | 171 → 2 |
| 16,000 | 35.87 s (2.24) | 30.45 s (1.90) | 29.05 s (1.82, 8) | 332 → 2 |

(`db.counts` before = header phase + text phase calls. After: one real count at the start and one at the end of the header index, plus one at the end of the text pass, which the driver's window just misses.)

### Acceptance
- **db.counts a few times per pass**: 3 per build at every size (was 30 → 332, in proportion to the mails). ✓
- **Time per mail doesn't grow from 1k to 16k**: 2.09 → 1.84 → 2.03 → 2.08 → 1.90 ms (4 reads); was rising from 4k on (1.97 → 2.24). ✓
- **At 16k the text phase lasts as long as reading alone**: measured on its own (`bench/overhead-driver.js`, 16k, 4 reads, two rounds): text phase (build minus header index) 23.4–24.1 s, reading alone 22.9–25.1 s. ✓ Text writes cost 0.3–2.5 s of it (build with writes replaced by a no-op: 21.6–22.7 s). In the five-size benchmark the same ratio comes out at +19–22 % (26.6 s vs 21.8 s), within that benchmark's ±15–30 % run-to-run variance (noted in the analysis).

### What the numbers say
- The quadratic term is gone: nothing left grows faster than the number of mails. At 16k it was "only" 26 s of IndexedDB time running beside the reads, which is why 16k improves by 15–19 % and not more; the gain is at large sizes.
- **Point 4 hides less than estimated**: the whole build ≈ header index + reading alone (16k: 3–4 s + 22–25 s). While Thunderbird lists the folders (main thread), reading crawls (~100 messages/s instead of ~650). What point 4 saves is the second listing (1.6 s at 16k) and, at a first run, the 30 s wait.
- **Point 5 gains little here**: reading alone took 21.8 s with 4 reads and 22.9 s with 8 (the analysis's micro-benchmark had +15–35 %; both within noise). It costs nothing while the user works (4 reads), so it stays, but it isn't where the time goes.
- Bug found and fixed while testing: a `flush()` started while another write was still running returned at once, so `settled()` (tests) and `runPass()` (the listing of texts at startup) could take texts being written for missing ones. Writes now run one after the other and `flush()` waits for all of them.

### New estimate at 400k
Linear from 16k (nothing quadratic left; the two real counts cost ~2 s each at 400k):
- header index (Delete index includes `clearAll()`): 3–4 s per 16k → **~80–100 s**;
- text phase: 22–27 s per 16k → **~9–11 min**;
- **total ≈ 11–13 min** (was estimated at ~2.4 h, range 1.5–4.3 h): about 1/11–1/13 of the time, under the 1/3 target. At a first run (no `clearAll()`, no 30 s wait) about 20 s less.
- Memory: during the first build the announced messages wait in the priority queue (at 400k the header index is done after ~100 s, when ~65k are read), as many items as the old pass's backlog held; plus two Sets of keys (messages written, keys queued) for the build only.

### Point 5: how to check the stutter in Thunderbird
1. Load the add-on, open the search page and the activity log, click **Delete index** on a profile with many messages (tens of thousands).
2. Leave the computer alone for over a minute: the log gets "Index: text index: 8 reads at a time (Thunderbird idle)" (or "locked"), and the text status line's messages/s should rise a little.
3. Move the mouse in Thunderbird: "4 reads at a time (Thunderbird in use)". The stutter to look for is in the first second after you come back: up to 8 reads are still running. Scroll the message list, switch folders, open a message right away.
4. To judge 8 reads while you work (to see whether 8 could become the default): set `READS_ACTIVE = 8` in `lib/text-indexer.js`, Reload, Delete index, and use Thunderbird during the build; compare with 4. The idle state is the whole system's input, not only Thunderbird's.

### Also changed
- tb/test-driver.js holds the text index during its first (live) searches: in an empty profile the startup build is a first build, so new mail is read at once afterwards.
- DESCRIPTION.md and TODO.md: reads at a time, write batch, order of the phases, `counts()` / `totals()`.

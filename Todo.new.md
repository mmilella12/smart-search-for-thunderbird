# Smart Search: next step

Only what is still open. The full roadmap and its history stay in [TODO.md](TODO.md).

| Mark | Meaning |
|---|---|
| ✅ | Planned |
| 🟡 | Only if measurements or tests call for it |
| 🔍 | Check this fact before relying on it |

---


### The problem
Every search lists **every** message of the searched folders through Thunderbird before checking a single one: `listCandidates()` in `lib/search.js` (`messages.query` + `continueList`). On a real profile that's about 45k messages. The header index (step 3) already holds that list in IndexedDB and keeps it up to date.

The listing stayed on Thunderbird's side on purpose (step 4, "Hybrid"): it gives real MessageHeaders, and no mail goes missing if the saved list is behind. This step keeps that guarantee and drops the full listing.

### The idea
- Before searching, make sure the index is current. The catch-up already exists; add a count check of the searched folders (cheap).
- Take the candidates from IndexedDB. The `messages` and `locations` stores already hold the date, sender, recipients, subject and the folders of every copy.
- Ask Thunderbird only for what changed. That is the original note: "from today back to the mail we already have". For a folder whose count differs, `checkFolder()` in `lib/indexer.js` already does exactly this: it lists from `watermark − 7 days`, adds the missing copies, and lists the whole folder again only if the counts still differ.
- Get real MessageHeaders only where they're needed: for messages read live, and when a result is opened.


### What already exists (reuse, don't rewrite)
- `indexer.catchUp({budgetMs})` checks the dirty folders before a search. **Today its result is ignored** (`catchUpIndex()` in `search/search.js`).
- `findMessage({accountId, path, headerMessageId})` in `lib/indexer.js` turns a key into a MessageHeader, scanning one folder. It was written for "open a result in a later session" (step 3), and nothing uses it yet.
- `matchesHeaderFilters()` reads `author`, `recipients`, `ccList` and `bccList`. The index stores the same field names in `header`, so the function runs on index records unchanged.
- The text index Worker needs only `candidate.key` (`searchIndex()`).
- `copyOf()` / `keyOf()` give the same keys on both sides, so the two lists merge by key.

### Plan

2. ✅ **Decide, per search, between the index and the listing.** Use the index only when all of these hold:
   - the indexer state is `ready` (not `starting`, `building`, `verifying` or `error`);
   - `catchUp()` answers `done: true` within the budget;
   - every searched folder has a `complete` record, and its count matches Thunderbird's (`getFolderInfo().totalMessageCount` = stored copies + `offset`). A folder that differs is marked dirty and caught up. If that doesn't finish in time, fall back.

   Otherwise use Thunderbird's listing, as today. Log which path was taken and why.
3. ✅ **`listCandidatesFromIndex()`** in `lib/search.js`, with the same output as `listCandidates()`:
   - the folders: the set of folder keys from `listFolders()`, which covers accounts, `in:` and Junk/Trash. For selected folders, map `folderIds` → `folders.get(id)` to get accountId + path;
   - the copies in those folders from `locations`, grouped by message key, with `folders` in the order of `listFolders()` (archives last), as today;
   - `fromDate` / `toDate` and `matchesHeaderFilters()` applied to the index records;
   - sorted newest first, with `rank` set and the same `progress` updates (`listing`, `listed`, `total`, `duplicates`).
4. ✅ **Results without a MessageHeader.** A candidate from the index carries a light `message` (subject, author, date, recipients, `headerMessageId`, the current MailFolder) and no `id`. The results list shows it as today. **Open** resolves it on click with `findMessage()`. If the message is gone, say so in the result instead of failing silently.
5. ✅ **Live reads need real headers.** Before `getFull()`, resolve the candidates the Worker reports as `uncovered` (no text stored) with `findMessage()`. If there are more than a threshold (start at ~200 and set it from the measurements), or the text index is still building, use Thunderbird's listing for this search instead.
6. ✅ **Same output.** `search()` keeps its contract with the UI (`rank`, `folders`, `progress`, `notDecrypted`). Check every place that uses `message.id`: `messageDisplay.open` in `search/search.js` and `analyzeMessage()`.

### Decisions to take (with recommendation)

| Question | Recommendation | Why |
|---|---|---|
| A folder Thunderbird can't read (summary out of date, count unknown) | Use its index copies | Today's live search silently skips such a folder, so the index finds more. Opening a message from it fails until Thunderbird rebuilds the folder: say so |
| Too many live reads (step 5 threshold) | Full listing for that search | Resolving thousands of keys, each with its own folder scan, is slower than one listing |
| Keep the old path? | Yes, permanently, as the fallback | The search must work while the index isn't built yet, is building, or has failed |
| Also run a date query ("mail from the last N days") on every search? | 🟡 No, unless tests show missed mail | The count check catches new and deleted mail in every folder, including back-dated mail that a date query would miss |

### Tests (in `~/Hack-week-tests`)
- The index path and the listing path give the same results: the step 4 query set, plus every filter (`from:` `to:` `cc:` `bcc:` `subject:`, dates, `in:`, accounts, Junk/Trash, selected folder).
- Fallbacks: index building, `catchUp()` timeout, a count mismatch that can't be caught up in time, too many uncovered messages.
- Mail that arrived without an event (`messages.import()`): the count check finds it before the search.
- Opening a result found through the index: after a restart (new session ids), and after the message was deleted.
- Gmail label copies: one candidate, with all its folders.

---

## Choose "Substring" or "Whole words" in the UI (½ day)

Today the page always searches substrings, so `NSS` also finds `OpenSSL`. Let the user choose the match mode next to "Case-sensitive":
- **Substring** (the default, today's behavior): `NSS` finds `nss`, `OpenSSL`, `libnss3`.
- **Whole words**: `NSS` finds `nss`, `NSS.`, `(NSS)` and `NSS-3.90`, but not `OpenSSL`.
- Put as default the whole words

## Add some other filters  in the UI 
- Filter for folder, ( you can specify a folder and it will search only msg in that folder)
- Filter for range of dates


### What already exists
- The engine already has both modes: `buildTermMatchers({mode: "substring" | "word"})` in `lib/matchers.js`. The word boundaries are Unicode-aware (letters, accents, digits, `_`), so `caff` doesn't match inside `caffè`. Whole words was measured faster than checking the boundaries of each hit (TODO.md, step 4).
- The text index Worker receives `mode` with the request (`searchIndex()` → `lib/text-search-worker.js`), so the index and the live search find the same messages in either mode.
- The matcher is tested: `~/Hack-week-tests/test-pure.mjs`, and the "whole word caffè" query in `tb/test-driver.js`.
- The only missing piece is the page: `readOptions()` in `search/search.js` always sends `mode: "substring"`.

### Plan
1. ✅ `search/search.html`: a "Match" group with two radio buttons, **Substring** (checked by default) and **Whole words**, next to "Case-sensitive". Each gets a title with an example: `NSS also finds "OpenSSL" and "libnss3"` / `NSS finds "nss" and "NSS." but not "OpenSSL" or "libnss3"`.
2. ✅ `readOptions()`: send the `mode` of the checked radio button (`"substring"` or `"word"`), and update the comment above it. The log panel's "check the selected message" button also uses `readOptions()`, so it follows without changes.
3. ✅ `subject:` follows the chosen mode too (see the decisions). Today `matchText()` always checks it with `includesIgnoreCase()`. In word mode, give it a word matcher, both in the live search and in the Worker.
4. ✅ No change needed for `"quoted phrases"`, which already follow the mode (`"march 2024"` doesn't match `march 20245` in Whole words), or for snippet highlighting, which uses the matcher's hits.

### Decisions to take (with recommendation)

| Question | Recommendation | Why |
|---|---|---|
| Radio buttons, a drop-down, or a checkbox? | Two radio buttons | Both modes are visible, the active one is obvious, and switching takes one click. A drop-down hides the choice, and a checkbox doesn't name the default mode |
| `subject:` in Whole words mode | Whole words too | It's the same kind of text search, and `subject:NSS` finding "OpenSSL" would be a surprise. `from:` `to:` `cc:` `bcc:` stay substring in both modes: `from:mario` must keep finding `mario.rossi@example.com` |
| Digits and `_` count as part of a word, so in Whole words `NSS` doesn't find `nss3.dll`, `libnss3` or `NSS_Init` | Keep it | That's what "whole word" means in editors and in the existing tests. To find those, switch to Substring |
| Remember the chosen mode between sessions? | No, same as "Case-sensitive" | All the options behave the same way. If wanted, remember them all together later |
| Also offer "Regex" as a third mode? | 🟡 Later, if asked | The engine has it, but the page would need to show regex errors clearly. Not needed for this |

### Tests
- `test-pure.mjs`: in word mode, `NSS` finds `nss`, `NSS.`, `(NSS)` and `NSS-3.90`, and doesn't find `OpenSSL`, `libnss3` or `NSS_Init`. In substring mode, `NSS` finds `OpenSSL`. With case-sensitive and word mode, `NSS` doesn't find `nss`.
- `subject:` in both modes: `subject:NSS` matches a subject containing only "OpenSSL" in substring mode, and doesn't in word mode.
- Real Thunderbird: switching the mode changes `mode` in the "Search started" log entry, and in each mode the same query gives the same results from the text index and live.

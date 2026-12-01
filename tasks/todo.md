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

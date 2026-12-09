---
marp: true
theme: default
paginate: true
size: 16:9
style: |
  section { font-size: 26px; padding: 50px 70px; }
  h1 { color: #0c322c; }
  h2 { color: #30ba78; }
  code { background: #eef6f2; }
  table { font-size: 22px; }
  section.title { background: #0c322c; color: #fff; }
  section.title h1, section.title h2 { color: #fff; }
  .small { font-size: 20px; color: #666; }
---

<!-- _class: title -->
<!-- _paginate: false -->

# Smart Search for Thunderbird

## Exact, predictable email search — even in encrypted mail

SUSE Hack Week 26 · v0.11.0

---

# The problem

Thunderbird's built-in search is **not reliable for the message body**:

- The global index (Gloda) is **fuzzy** and tokenized: you can't ask for an *exact* word or phrase
- **Encrypted mail** (OpenPGP / S/MIME) is invisible: the subject is `...`, the body is never indexed
- The add-on API (`messages.query({body})`) has **no index either**: it downloads and parses every message, folder by folder
- No snippets, no "newest first", no explanation of *why* a message was (or wasn't) found

> Goal: **"if the word is in the mail, I find it"**. Exact, predictable, explainable.

---

# What Smart Search does

- Searches **subject + body** of every message, **newest first**
- **Exact modes**: Whole words (default) or Substring, Case-sensitive, `"exact phrases"`
- **Encrypted mail**: decrypted with Thunderbird's own keys, real subject from protected headers
- **Filters** in the page: folder, date range, accounts, Junk/Trash, encrypted only
- **Results**: sender, date, all folders holding a copy, **highlighted snippets**
- **Gmail labels**: a message in N folders is read **once** and shown **once**
- **Activity log**: explains every decision (decrypted? matched where? why not?)

---

# Query syntax (Gmail-style)

Filters typed in the box become **chips** while you type:

| Filter | Example |
|---|---|
| People | `from:acme` · `to:bob` · `cc:` · `bcc:` |
| Subject | `subject:report` |
| Dates | `after:2024-03` · `before:2024-04-01` · `newer_than:7d` |
| Flags | `has:attachment` · `is:encrypted` |
| Folders | `in:Inbox` · `in:sent` · `in:Work/2024` |

- Filters only is OK: `is:encrypted from:bob`
- Invalid filter → **red chip**, nothing searched · unknown `word:value` → searched as text, **orange chip**

---

# Encrypted email — the hard part

1. Read every candidate with `getFull({decrypt: false})` (cheap: no attachments decoded)
2. Encrypted? → read again with `{decrypt: true}` (TB 125+), **no prompts** to the user
3. Real subject taken from the **protected headers** (Thunderbird shows `...`)
4. Attachments counted on the **decrypted** MIME tree

When decryption fails (Primary Password locked, missing key):
- the **subject** is still searched (result marked ⚠️)
- the page lists every undecryptable message **with the reason**
- leftover PGP ciphertext is stripped, so random letters never "match"

---

# Architecture

```
 Search tab (UI)                      Background page (persistent MV2)
 ┌──────────────────────┐             ┌───────────────────────────────┐
 │ search.html / .js    │             │ indexer.js      header index  │
 │ query.js  → chips    │  search()   │ text-indexer.js text index    │
 │ log-panel.js         │────────────▶│   (newest first, resumable,   │
 └──────────────────────┘             │    4 reads / 8 when idle)     │
            │                         └───────────────┬───────────────┘
            ▼                                         ▼
 ┌──────────────────────┐             ┌───────────────────────────────┐
 │ text-search-worker   │◀── reads ───│ IndexedDB  smart-search-index │
 │ matchText() on saved │             │  messages · copies · texts    │
 │ texts (off main UI)  │             └───────────────────────────────┘
 └──────────────────────┘
   Not indexed yet → live getFull() read (16 in flight) → saved for next time
```

<span class="small">Split of work: Person A = engine (`lib/`), Person B = UI + query parser. Contract: one async generator, `search()`.</span>

---

# The saved index

**Header index** — every message + every folder holding a copy
- Key: `accountId · Message-ID · size` (never Thunderbird's per-session ids)
- Kept in sync by events **and** by comparing folder counts (events can lose mail, bug 1850289)
- Weekly **Verify & repair**; unreadable folders never empty the index

**Text index** — extracted subject + body per message
- Built in the background, **newest first**, **resumable**, pauses during searches
- Texts read live by a search are saved → next search is faster
- `EXTRACTOR_VERSION` bump → old texts re-extracted in background
- Decrypted text stored in the profile (team decision) · **Delete index** wipes it

---

# Results so far

**Speed** (Local Folders, 4000 messages):

| Path | Time |
|---|---|
| Live read of every message | 3.9 – 4.5 s |
| Text index + listing | 550 – 670 ms |
| Text index + candidates from header index | **380 – 440 ms** |

**Quality**
- 13 pure checks + 25 Node integration checks
- **66 checks in headless Thunderbird 140**, incl. the real search page
- Index path returns the **same results** as live search on all 19 test queries

**Shipping**: `.xpi` + auto-update via GitHub Releases (one click in Actions)

---

# Lessons learned

- **Measure before building**: a planned "lookup by Message-ID" scanned the whole folder (30 ms each) → replaced by one query per folder + a cost model that picks the cheaper path
- "Faster" whole-word matching was **slower** than the lookbehind regex in SpiderMonkey → kept the regex
- Thunderbird quirks: 25 ms pause per page of 100 messages (= 25 s per 100k) → `messagesPerPage: 1000`
- `getFull()` runs on Thunderbird's **main thread** → more parallel reads = UI stutter, not speed
- Rejected: MiniSearch/FlexSearch (no substrings, ~1.6 GB RAM), MV3 (kills the background page), body caps, fuzzy-by-default

---

# Next steps

| Next | Why |
|---|---|
| Test on **real large profiles** (IMAP, Gmail, real encrypted mail) | Only synthetic mailboxes tested so far |
| Fix UI lag when opening a tab during a search | Main-thread contention |
| Smarter listing: from today back, stop early | Faster first results |
| Optional: relevance sort, ignore quotes, fuzzy mode | Never the default: exact stays exact |
| **Semantic search** spike ("similar meaning") | CPU-only on Linux: 21–67 h per 100k mails → go/no-go first |

**Try it**: download the `.xpi` from GitHub Releases → *Add-ons → Install Add-on From File*

<span class="small">github.com/mmilella12/smart-search-for-thunderbird</span>

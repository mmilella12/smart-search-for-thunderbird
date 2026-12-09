# Smart Search for Thunderbird

**Exact, predictable email search for Thunderbird, including encrypted (OpenPGP / S/MIME) mail.**

A SUSE Hack Week 26 project. Smart Search looks for words and phrases in the **subject and body** of every message. You get exact matching, results newest first with highlighted snippets, and an activity log that explains why each message was or wasn't found.

> Goal: *if the word is in the mail, you find it.*

---

## Why

Thunderbird's built-in search falls short when you need to find a specific message:

- The global index is tokenized and fuzzy, so you can't ask for an *exact* word or phrase.
- Encrypted mail can't be searched: its subject shows as `...` and its body is never indexed.
- The add-on API (`messages.query({body})`) has no index either. It downloads and parses every message, folder by folder, without snippets or newest-first results.

## Features

- **Subject + body search**, newest first, with a progress bar and Cancel
- **Match modes**: Whole words (default) or Substring, Case-sensitive, `"exact phrases"`
- **Encrypted mail**: decrypted with Thunderbird's own keys and without prompts. The real subject is read from the protected headers. Messages that can't be decrypted are listed with the reason
- **Gmail-style query syntax**, shown as chips while you type (see below)
- **Page filters**: folder, date range, accounts, include Junk/Trash, encrypted only
- **No duplicates**: a message in several folders (Gmail labels, Sent + Inbox) is read once and shown once, with all its folders
- **Saved index**: a header index and a text index in IndexedDB, built in the background and kept up to date, so searches no longer read every message
- **Activity log**: errors, warnings and a per-message view of encrypted mail. *Inspect selected message* explains why a message did or didn't match
- **Automatic updates** from GitHub Releases

## Query syntax

| Filter | Meaning |
|---|---|
| `from:acme` | sender contains "acme" |
| `to:bob` | any recipient (To, Cc, Bcc) contains "bob" |
| `cc:bob`, `bcc:bob` | Cc / Bcc contain "bob" |
| `subject:report` | the (decrypted) subject contains "report" |
| `after:2024-03-01` | from that day on (`2024-03` and `2024` work too) |
| `before:2024-04-01` | before that day |
| `newer_than:7d` | last 7 days (`h` `d` `w` `m` `y`) |
| `has:attachment` | at least one attachment, as Thunderbird's paperclip (images in the text, OpenPGP keys and vCards don't count), and calendar invitations (`invite.ics`) don't count either |
| `is:encrypted` | encrypted mail only |
| `in:Inbox` | folder name, path end (`in:Work/2024`) or special use (`in:sent`) |

Values with spaces go in quotes: `from:"Mario Rossi"`. A query can be filters only, for example `is:encrypted from:bob`. An invalid filter shows a **red** chip and nothing is searched. An unknown `word:value` is searched as plain text and shows an **orange** chip.

## Installation

1. Download the latest `smart-search-<version>.xpi` from the [Releases](https://github.com/mmilella12/smart-search-for-thunderbird/releases) page.
2. In Thunderbird: **Add-ons and Themes** → gear icon → **Install Add-on From File…** and pick the `.xpi`.
3. Click the **Smart Search** button in the toolbar.

Updates install automatically after that. Requires **Thunderbird 128.2 or later**.

**Installed version 1.1.2 or earlier?** The add-on ID changed after 1.1.2 (now `smart-search-for-thunderbird@extensions`), so those installs do not update: remove the old Smart Search in **Add-ons and Themes**, then install the new `.xpi`. Removing it also deletes its index; the new version builds its own.

The `smart-search-<version>-atn.xpi` file of each release is the same extension for [addons.thunderbird.net](https://addons.thunderbird.net), without the GitHub update link.

## How it works

```
Search tab (UI) ──search()──▶ engine (lib/search.js)
                                 ├─ candidates: saved header index (or Thunderbird listing)
                                 ├─ indexed texts → Worker runs matchText()
                                 └─ not indexed yet → live getFull() (+ decrypt) → saved for next time

Background page (persistent) ──▶ indexer.js       header index, kept in sync with folder counts + events
                                 text-indexer.js  text index, newest first, resumable, pauses during searches
                                        └──▶ IndexedDB "smart-search-index" (messages · copies · texts)
```

- **Header index**: every message and every folder holding a copy, keyed by `accountId · Message-ID · size`. Folder events give fast updates. Folder message counts are also checked at startup, before each search, and in a weekly *Verify & repair*, because Thunderbird's events can miss messages.
- **Text index**: the extracted subject and body of each message. Mail that Thunderbird can decrypt is stored decrypted in the profile. **Delete index** (or uninstalling) removes it. Mail that can't be decrypted, or that has only its headers downloaded, is never stored and is read live at every search.
- **Measured speed** (4000 messages, Local Folders): 3.9–4.5 s reading every message live, **380–440 ms** with the index.

Full technical details: [DESCRIPTION.md](DESCRIPTION.md). Roadmap and design decisions: [TODO.md](TODO.md).

## Project layout

```
manifest.json          extension configuration (MV2, persistent background)
background.js          opens the search page, runs the saved index
search/                UI: search page, chips, activity log panel
icons/                 the add-on's icon (SVG source + PNGs)
lib/                   engine
  search.js            search(): candidates, Worker over the index, live reads
  reader.js / body.js  reads a message (getFull + decryption), extracts text
  matchers.js          matching and snippets (shared with the Worker)
  query.js             query syntax parser
  index-db.js          IndexedDB stores
  indexer.js           header index
  text-indexer.js      text index
  text-search-worker.js  Worker that matches saved texts
scripts/               build.py (.xpi + updates.json), bump_version.py
.github/workflows/     release.yml (manual release)
Slides/                team presentation (Marp)
```

## Development

1. In Thunderbird open `about:debugging` → **Load Temporary Add-on…** → pick `manifest.json`.
2. After each change press **Reload**. Use **Inspect** for the consoles. The index lives in the background page, and its data is under Storage → IndexedDB → `smart-search-index`.
3. A temporary add-on is removed when Thunderbird closes. To test behaviour across restarts, install the `.xpi`.

Build locally:

```sh
python3 scripts/build.py --repo mmilella12/smart-search-for-thunderbird   # output in dist/
```

### Releasing

Releases are manual. Pushing to `main` publishes nothing.
GitHub → **Actions** → **Release** → **Run workflow** → type a version higher than the one in `manifest.json`.
The workflow bumps the version, builds the `.xpi`, creates the GitHub Release, and then updates `updates.json`. Every installed copy then updates itself.

### Testing

- 13 pure checks and 25 Node integration checks
- 66 checks in headless Thunderbird 140, including the real search page. On all 19 test queries the index returns the same results as the live search

## Status and roadmap

**Done (v0.11.0)**: exact search in subject and body, encrypted mail, query syntax, page filters, header and text index, activity log, auto-updates.

**Next**:
- validation on large real profiles (IMAP, Gmail, real encrypted mail)
- fix the UI lag when a tab is opened during a search
- smarter incremental listing
- optional relevance sort, ignore-quotes and fuzzy modes (never the default)
- a go/no-go spike on **semantic search** ("similar meaning")

## License

GNU Affero General Public License v3.0. See [LICENSE](LICENSE).

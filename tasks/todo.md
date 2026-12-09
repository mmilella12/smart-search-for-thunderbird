# has:attachment come la graffetta di Thunderbird

Plan: `~/.claude/plans/refine-attachment-policy-non-typed-salamander.md` (approvato 2026-12-04). Branch `main`, niente commit senza richiesta.

- [x] 1. `lib/body.js`: pgp-keys / vcard in NOT_ATTACHMENTS, embeddedParts() per i cid di multipart/related, EXTRACTOR_VERSION 3 + UPGRADES[2]
- [x] 1b. Test unitari (body.test.mjs, upgrade, versioni scritte a mano) → `npm test` verde
- [x] 2. Corpus 16-inline-image, 17-key-and-vcard + expected.json
- [x] 2b. Crypto `pgp-key` (run.sh) + controlli allegati in phaseCrypto (driver.js)
- [x] 3. Docs: README, docs/DESCRIPTION.md, jtest/README.md
- [x] 4. TB reale 140.17 e 128.14 → review qui sotto

## Review
- **Regola:** `attachmentNames()` conta come la graffetta della lista messaggi di Thunderbird (`msgHdrView.js` `markHasAttachments`: barra allegati meno vCard e `application/pgp-keys`; libmime `mimemrel.cpp` nasconde le parti di `multipart/related` mostrate dall'HTML con `cid:`). Il `name` di `getFull()` da solo non va: lo dà a firme, cifrato e immagini inline, e diversamente fra 128 e 140.
- **Nuovo:** immagini mostrate nel testo (cid in related), chiavi OpenPGP e vCard non contano più. Restano esclusi firme, versione PGP/MIME, cifrato non decifrato, `smime.p7m`. `EXTRACTOR_VERSION` 3; `UPGRADES[2]` tiene i testi senza allegati, rilegge solo quelli con allegati.
- **Verifica:** `npm test` 252/252. TB 140.17: 276 ok, 0 falliti, 1 skip (soggetto protetto S/MIME). TB 128.14: 274 ok, 0 falliti, 2 skip (+ letture raw). Nuovi controlli: corpus 16 (logo Outlook) e 17 (chiave + vCard) a 0 allegati; `pgp-key` (chiave pubblica dentro la parte cifrata, decifrata davvero) a 0 allegati, e `has:attachment` non la trova; nessun messaggio crypto ha allegati. Invariati `from + has:attachment` = 7 e i nomi dei PDF.
- **Controprova:** con il vecchio `lib/body.js` (TB 140, fasi corpus+crypto) falliscono esattamente i 9 nuovi controlli (image001.png, chiave+vCard, `OpenPGP_0x….asc` della mail cifrata).
- **Non coperto:** riferimenti per `Content-Location` invece di `cid:` (libmime li gestisce, rari); immagini inline in `multipart/mixed` (stile iPhone) contano, come in Thunderbird.

## Inviti calendario (richiesta 2026-12-04, eccezione esplicita alla graffetta di TB)
- [x] `lib/body.js`: `isCalendar()` (`text/calendar`, `application/ics`, nome `*.ics`) non conta; `EXTRACTOR_VERSION` 4 (la 3 è già su `main`, `d632c55`) + `UPGRADES[3]`
- [x] Test unitari (Google/TB, Outlook, `.ics` generico, invito + PDF; upgrade v2/v3 → v4) → `npm test` 253/253
- [x] Corpus `18-invitation.eml` (stile Google: text/calendar nell'alternative + `invite.ics`) → 0 allegati
- [x] Docs: README, docs/DESCRIPTION.md
- [x] TB reale: 140.17 282 ok / 0 falliti / 1 skip; 128.14 280 ok / 0 falliti / 2 skip (skip già noti). Controprova: il codice di HEAD (v3) dà ["invite.ics"], il nuovo []

## Pubblicazione su addons.thunderbird.net (2026-12-04)
Errori di ATN: "impossibile determinare versione minima e massima" (128.0.1 non è nella lista appversions di ATN: per la 128 solo 128.0, 128.2.0, 128.*) e "update_url is not allowed". Scelta dell'utente: due canali, GitHub + ATN.
- [x] `manifest.json`: `strict_min_version` 128.2.0
- [x] `scripts/build.py`: due pacchetti, `smart-search-X.xpi` (con update_url) e `smart-search-X-atn.xpi` (senza), stessi file. `CONTENTS` resta la lista completa (la legge anche `run.sh`)
- [x] Test build-script: pacchetto ATN = stessi file, manifest senza update_url; min version accettata da ATN → `npm test` 255/255
- [x] Workflow (commenti), README, docs/DESCRIPTION.md
- [x] TB reale: 128.14 280 ok / 0 falliti / 2 skip; 140.17 282 ok / 0 falliti / 1 skip (skip già noti). Primo tentativo rotto da me: avevo tolto manifest.json da CONTENTS, che run.sh legge

## Icona (2026-12-09, avviso di ATN "Adding an add-on icon in manifest.json improves user acceptance")
- [x] `icons/smart-search.svg` (busta + lente su quadrato blu; toolbar, sorgente) + PNG 32/48/64/96/128 (ImageMagick + librsvg, comando in docs/DESCRIPTION.md)
- [x] `manifest.json`: `icons` (PNG) + `browser_action.default_icon` (SVG); `build.py` CONTENTS + "icons"
- [x] Test build: ogni PNG è grande quanto la sua chiave (ATN lo controlla) → `npm test` 256/256
- [x] TB reale 128.14 (280 ok, 0 falliti) e 140.17 (282 ok, 0 falliti); nessun avviso di manifest nei log

## Nuovo ID (2026-12-09, marchio Mozilla: niente nomi che iniziano con "Thunderbird")
- [x] `manifest.json`: id `smart-search-for-thunderbird@extensions` (un ID deve essere `nome@qualcosa` o un GUID)
- [x] `run.sh`: il file proxy prende l'ID dal manifest invece che scritto a mano
- [x] Docs: DESCRIPTION (`id`: cambiato una volta dopo la 1.1.2 — la 1.1.2 è uscita ancora col vecchio ID —, il perché), README (chi ha la 1.1.2 o prima: disinstalla e reinstalla)
- [x] `npm test` 256/256
- [x] TB reale: 128.14 280 ok / 0 falliti; 140.17 282 ok / 0 falliti; installato come smart-search-for-thunderbird@extensions
- Da fare a mano: ATN → nuovo add-on (la scheda in revisione è legata al vecchio ID), cancellare la richiesta vecchia
- [x] Repo rinominato su GitHub in `mmilella12/smart-search-for-thunderbird` (dall'utente): `update_url`, link e comandi di build in README/DESCRIPTION, slide; il vecchio indirizzo reindirizza (anche il raw di updates.json)

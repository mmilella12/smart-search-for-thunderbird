# Test di Smart Search

Test dell'estensione con il test runner di Node (`node --test`), senza Thunderbird, e in
Thunderbird vero (`thunderbird/`, sotto). Girano su GitHub Actions a ogni push su `main` e a
ogni pull request (`.github/workflows/tests.yml`).
Servono Node 22 o più recente e `python3` (per i test degli script di build).

```sh
cd jtest
npm ci                    # installa fake-indexeddb
npm test                  # unit + integration (~15 s)
npm run test:unit
npm run test:integration
node --test unit/body.test.mjs   # un solo file
```

`JTEST_VERBOSE=1 npm test` lascia attiva la console (di norma `lib/log.js` scrive ogni voce
in console e i test la silenziano). `PYTHON=/percorso/python3` sceglie l'interprete per
`unit/build-script.test.mjs`.

## Cartelle

- `unit/`: un file per modulo, senza stato condiviso.
  - `matchers.test.mjs`: parole intere (fuzz contro la vecchia regex con lookbehind, limite di
    velocità solo come controllo di sanità), modalità substring/regex, `matchText`, opzione
    Whole words / Substring, `parseTerms`, range, segmenti e snippet.
  - `query.test.mjs`: parser della casella di ricerca e campi data della pagina.
  - `body.test.mjs`: testo (multipart/alternative, allegati, HTML), soggetto (protected headers,
    segnaposto), nomi e numero degli allegati, completamento dei testi di una versione vecchia
    (`upgradeTextRecord`), PGP inline, `describeStructure`.
  - `reader.test.mjs`: lettura in chiaro / con decifratura e relativi errori, `analyzeMessage`,
    `textRecord`.
  - `read-paths.test.mjs`: quali letture chiede `readMessage()` e quanto costano
    (`tasks/indexing-real-profile-plan.md`): lettura in chiaro grezza (`decodeContent: false`),
    soggetto segnaposto (`...`) → solo la lettura con decifratura, errori, tempi ed esiti in
    `newReadStats()`, `summarize()`, Thunderbird senza `decodeContent` (ultimo test: cambia lo
    stato del modulo).
  - `raw-content.test.mjs`: `decodeRawContent()` decodifica come jsmime (base64, quoted-printable,
    charset, nessun charset, allegati senza testo, PGP inline nascosto in base64).
  - `index-status.test.mjs`: `search/index-status.js`, la riga di stato dell'indice delle due
    pagine e quando Verify & repair / Delete index possono partire.
  - `log.test.mjs`, `index-db-keys.test.mjs` (chiavi e record, senza database),
    `text-search-worker.test.mjs` (`searchTexts` su fake-indexeddb e il gestore dei messaggi
    del Worker).
  - `build-script.test.mjs`: `scripts/build.py` su una copia temporanea del repository (mai
    in `dist/` del repository): l'.xpi contiene ogni file referenziato da manifest, HTML
    (`<script src>`, `<link href>`), JS (`import`, `new URL(..., import.meta.url)`,
    `runtime.getURL`) e CSS (`@import`, `url()`); `scripts/bump_version.py` su una copia del
    manifest.
- `integration/`: indice delle intestazioni, indice dei testi e ricerca ibrida insieme, su
  fake-indexeddb con un Thunderbird finto e un Worker finto.
  - `index-and-search.test.mjs`: i test condividono casella e indice e girano in ordine;
    dopo un errore i successivi vengono saltati (sarebbero solo conseguenze). Tra l'altro: testi
    di una versione vecchia completati senza rileggere la mail, nomi degli allegati uguali live e
    dal text index, filtro `hasAttachment`.
  - `index-db-upgrade.test.mjs`: apertura di un database versione 1.
  - `text-indexer-real-profile.test.mjs`: riga di log sulla velocità di ogni passata (ogni
    minuto e alla fine, pause per le ricerche), cifrate lette dopo la posta in chiaro e prima di
    Junk/Trash, mail non decifrabili ricordate tra un riavvio e l'altro (7 giorni, nuova prova
    quando una ricerca ne decifra una, dimenticate se cancellate o con Delete index).
  - `background.test.mjs`: `background.js` caricato com'è: port della pagina di ricerca e della
    pagina opzioni, richieste Verify & repair / Delete index / testi / prepare, pausa durante
    una ricerca, pulsante della barra.
- `helpers/`: radice del repository (da `import.meta.url`), Thunderbird finto (`messenger`
  con account, cartelle, messaggi, eventi, idle, runtime; risultati di `getFull` e hook di
  lettura configurabili), Worker finto, costruttori di alberi MIME, accesso diretto a
  IndexedDB, silenziatore della console, test in sequenza.

Ogni file di test gira in un processo separato: lo stato dei moduli (`lib/log.js`, il
database fake-indexeddb) non passa da un file all'altro.

Un test marcato `todo` documenterebbe un bug noto dell'estensione: compare nel riepilogo ma non
fa fallire `npm test`. (L'unico trovato finora, `newer_than:` con mesi e anni a fine mese, è
corretto.)

La cartella `thunderbird/` non fa parte di questi script: ha il suo `run.sh`.

## Thunderbird vero (`thunderbird/`)

L'estensione gira in Thunderbird headless, con un profilo usa e getta e un corpus di mail
finto (circa 75 s). Servono Thunderbird 128 o più recente e `python3`. Per la posta cifrata
servono anche `openssl`, `certutil` e `pk12util` (S/MIME) e `gpg` (OpenPGP): se mancano, quella
parte viene saltata.

```sh
sh jtest/thunderbird/run.sh                                   # thunderbird nel PATH
THUNDERBIRD=/percorso/thunderbird WORKDIR=/tmp/tb-work sh jtest/thunderbird/run.sh
PHASES=generated,raw sh jtest/thunderbird/run.sh              # solo alcune fasi
```

`run.sh` fa tre cose:

1. Copia in `WORKDIR` i file che finiscono nell'.xpi (`CONTENTS` di `scripts/build.py`) e
   modifica **la copia** per i test: `driver.js` nella pagina di background, `page-test.js` nella
   pagina di ricerca, `options-test.js` nella pagina opzioni.
2. Genera le chiavi S/MIME e OpenPGP e le mail cifrate. Nel repository non c'è niente di privato.
3. Avvia Thunderbird e stampa le righe `[TEST]`.

Esce con 0 se tutto passa, 1 se qualche controllo fallisce, 2 se Thunderbird crasha o va in
timeout.

Le fasi del driver:

- `generated`: circa 300 mail generate. Ogni ricerca va fatta in tre modi: live, dal text index e
  con i candidati dall'indice; i risultati devono coincidere. Coperti anche cancellazione e
  spostamento, import senza eventi e la pagina di ricerca vera, compreso il link «Index settings…»,
  che deve aprire le opzioni. La prima passata del text index viene controllata lettura per
  lettura (`getFull()` registrata):
  - una sola lettura in chiaro grezza per ogni mail in chiaro;
  - il messaggio PGP con soggetto `...` letto prima con decifratura;
  - le mail non decifrabili salvate nel record meta `undecryptable`;
  - la riga di log sulla velocità alla fine della passata.
- `corpus`: le fixture MIME di `corpus/` contro `corpus/expected.json`, live e dal text index.
- `crypto`: S/MIME e OpenPGP decifrati davvero (PGP/MIME, PGP inline, S/MIME), con le letture
  attese:
  - soggetto `...`: solo la lettura con decifratura;
  - altrimenti: prima la lettura in chiaro, poi quella con decifratura.

  Nessuno ha allegati, né per il reader né per `has:attachment`: nemmeno `pgp-key`, che dentro
  la parte cifrata ha la chiave pubblica allegata come fa "Allega la mia chiave pubblica".

  Il soggetto protetto S/MIME viene saltato: il `getFull()` di Thunderbird non lo restituisce.
- `raw`: ogni mail del profilo letta grezza (`decodeContent: false`) e decodificata da
  `decodeRawContent()`, confrontata con la decodifica di Thunderbird (alberi e testo estratto).
  Thunderbird 128 non ha `decodeContent`: lì si controlla che il reader sia tornato alla lettura
  decodificata e l'abbia scritto nel log una volta sola.
- `options`: la pagina opzioni. Prima Verify & repair. Poi Delete index…: Cancel ed Escape non
  devono cancellare niente. Infine Delete and rebuild, che deve dare di nuovo lo stesso indice e
  le stesse mail non decifrabili. È l'ultima fase perché cancella l'indice.

# Ricerca Esatta: descrizione dello scheletro

Questo è uno scheletro minimo di estensione per Thunderbird che cerca testo direttamente nel corpo delle email. I punti da completare sono marcati con `// TODO:` nel codice (o `<!-- TODO -->` nell'HTML e `/* TODO */` nel CSS).

## Stato attuale
- **Funziona già:** il pulsante nella barra apre la pagina di ricerca. Il form si invia, il pulsante «Annulla» si attiva e si disattiva, e il messaggio di stato si aggiorna.
- **Non funziona ancora:** la ricerca non trova nulla, perché `search()` è vuota e non restituisce risultati.

## Struttura
```
Hack-week/
├── manifest.json        configurazione dell'estensione
├── background.js        apre la pagina di ricerca
├── search/              interfaccia            (Persona B)
│   ├── search.html
│   ├── search.css
│   └── search.js
└── lib/                 motore di ricerca      (Persona A)
    ├── matchers.js
    ├── body.js
    └── search.js
```

## File per file

### `manifest.json`
Dice a Thunderbird cos'è l'estensione.
- `permissions`: `messagesRead` serve per leggere i messaggi, `accountsRead` per leggere account e cartelle.
- `browser_action`: il pulsante nella barra degli strumenti.
- `background`: lo script sempre attivo (`background.js`).
- `strict_min_version: 115.0`: versione minima di Thunderbird. **Da controllare** con `thunderbird --version`. Con Thunderbird 128 o più recente si può passare a `manifest_version: 3`, rinominando `browser_action` in `action`.
- `id`: identificativo dell'estensione. Va cambiato con uno vostro prima di pubblicarla.

### `background.js` (completo)
Quando si clicca il pulsante, apre `search/search.html` in una nuova tab. Non c'è niente da fare qui.

### `search/search.html` (Persona B)
La pagina di ricerca. Contiene:
- il campo testo `#query`;
- il selettore della modalità `#mode` (sottostringa, parola intera, regex);
- la checkbox `#caseSensitive`;
- i filtri: `#from`, `#subject`, `#fromDate`, `#toDate`, `#hasAttachment`;
- i pulsanti «Cerca» e `#cancel`;
- il paragrafo di stato `#status` e la lista dei risultati `#results`.

**TODO:** aggiungere l'opzione «fuzzy» (fase 2) e il selettore cartella/account.

### `search/search.css` (Persona B)
Stile minimo: lista dei risultati e `<mark>` giallo per evidenziare il testo trovato.
**TODO:** layout del form, colori, tema scuro.

### `search/search.js` (Persona B)
Collega il form al motore di ricerca.
- **Fatto:** all'invio del form chiama `search()` e aggiunge ogni risultato alla lista man mano che arriva. Gestisce il pulsante «Annulla» con `AbortController`. Il click su un risultato apre il messaggio con `messenger.messageDisplay.open()`.
- **TODO in `readFilters()`:** leggere i campi dei filtri e restituire `{from, subject, fromDate, toDate, hasAttachment, folderIds}`.
- **TODO in `renderResult()`:** mostrare mittente, data e snippet con `<mark>` attorno al testo trovato.
- **TODO:** barra di avanzamento con `result.progress`.
- **TODO:** messaggi d'errore diversi per regex non valida, permessi mancanti e altri errori.
- **Regola di sicurezza:** usare sempre `textContent` o `createElement`, **mai** `innerHTML` con testo che arriva dalle email.

### `lib/matchers.js` (Persona A)
Decide se e dove un testo corrisponde alla query.
- `buildMatcher({query, mode, caseSensitive})` restituisce un oggetto con `find(text)`, che ritorna la lista dei match `[{start, end}]`.
  - **TODO:** sottostringa esatta, parola intera (con confini Unicode, così «car» non trova «carta» e funziona con le lettere accentate), regex.
  - Se la regex non è valida deve lanciare un `Error` con un messaggio leggibile.
- `makeSnippet(text, match, radius)` restituisce `{before, hit, after}`, cioè il testo attorno al match.
  - **TODO:** calcolare i tre pezzi e sostituire gli a-capo con spazi.

### `lib/body.js` (Persona A)
- `extractText(fullMessage)` riceve il risultato di `messenger.messages.getFull()` e restituisce il testo del corpo.
  - **TODO:** visitare tutte le `parts` annidate, preferire `text/plain` e, se manca, usare `text/html` togliendo i tag.

### `lib/search.js` (Persona A)
- `search({query, mode, caseSensitive, filters, signal})` è un generatore asincrono: restituisce i risultati uno alla volta, così l'interfaccia li mostra subito.
- Ogni risultato ha la forma `{message, snippets: [{before, hit, after}], progress: {done, total}}`.
- **TODO (passi nel codice):**
  1. `messenger.messages.query()` con i filtri leggeri;
  2. scorrere le pagine con `continueList()`;
  3. `getFull()` a lotti di 5-10 messaggi, poi `extractText()`;
  4. `matcher.find()` e `makeSnippet()` per ogni match, con un limite di snippet per messaggio;
  5. fermarsi se `signal.aborted`;
  6. `yield` del risultato.

## Contratto tra Persona A e Persona B
Le due parti comunicano solo tramite `search()`. Finché la Persona A non ha finito, la Persona B può sostituire temporaneamente `search()` con una versione finta che restituisce dati fissi:
```js
export async function* search() {
  yield {
    message: { id: 1, subject: "Prova", author: "a@b.it", date: new Date() },
    snippets: [{ before: "testo prima ", hit: "parola", after: " testo dopo" }],
    progress: { done: 1, total: 1 },
  };
}
```

## Come provare l'estensione
1. In Thunderbird: menu **Strumenti → Strumenti per sviluppatori → Debug componenti aggiuntivi** (oppure apri `about:debugging`).
2. **Carica componente aggiuntivo temporaneo…** e scegli `manifest.json`.
3. Compare il pulsante «Ricerca Esatta» nella barra. Cliccandolo si apre la pagina di ricerca.
4. Dopo ogni modifica al codice, premi **Ricarica** nella stessa pagina.
5. Per vedere gli errori, usa **Ispeziona** nella pagina di debug.

## Fasi successive (dopo l'MVP)
- **Fase 2:** ricerca fuzzy e ordinamento per rilevanza.
- **Fase 3:** sintassi stile Gmail (`from:`, `subject:`, `has:attachment`, `after:`, `"frase esatta"`), con un parser che produce lo stesso oggetto `{query, mode, filters}`.
- **Fase 4:** indice locale (IndexedDB, oppure SQLite/FTS5 tramite Native Messaging con un backend Python) per ricerche più veloci.

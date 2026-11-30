// Apre la pagina di ricerca in una nuova tab quando si clicca il pulsante.
messenger.browserAction.onClicked.addListener(() => {
  messenger.tabs.create({ url: messenger.runtime.getURL("search/search.html") });
});

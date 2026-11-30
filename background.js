// Opens the search page in a new tab when the toolbar button is clicked.
messenger.browserAction.onClicked.addListener(() => {
  messenger.tabs.create({ url: messenger.runtime.getURL("search/search.html") });
});

// Interfaccia della pagina di ricerca. Responsabile: Persona B.
import { search } from "../lib/search.js";

const $ = (id) => document.getElementById(id);
let controller = null;

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("results").replaceChildren();
  $("status").textContent = "Ricerca in corso…";
  $("cancel").disabled = false;
  controller = new AbortController();

  try {
    const stream = search({
      query: $("query").value,
      mode: $("mode").value,
      caseSensitive: $("caseSensitive").checked,
      filters: readFilters(),
      signal: controller.signal,
    });

    let found = 0;
    for await (const result of stream) {
      found++;
      $("results").append(renderResult(result));
      // TODO: mostrare la barra di avanzamento con result.progress
    }
    $("status").textContent = `Finito: ${found} messaggi trovati.`;
  } catch (error) {
    // TODO: distinguere regex non valida / permessi / altri errori
    $("status").textContent = `Errore: ${error.message}`;
  } finally {
    $("cancel").disabled = true;
  }
});

$("cancel").addEventListener("click", () => controller?.abort());

function readFilters() {
  // TODO: leggere from, subject, fromDate, toDate, hasAttachment (e cartella)
  return {};
}

function renderResult({ message, snippets }) {
  const li = document.createElement("li");
  // Usare sempre textContent / nodi DOM, MAI innerHTML con testo delle email.
  li.textContent = message.subject;
  // TODO: mostrare mittente e data
  // TODO: mostrare gli snippet con <mark> attorno a snippet.hit
  li.addEventListener("click", () => {
    messenger.messageDisplay.open({ messageId: message.id });
  });
  return li;
}

// Search page UI. Owner: Person B.
import { search } from "../lib/search.js";

const $ = (id) => document.getElementById(id);
let controller = null;

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("results").replaceChildren();
  $("status").textContent = "Searching…";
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
      // TODO: show a progress bar using result.progress
    }
    $("status").textContent = `Done: ${found} messages found.`;
  } catch (error) {
    // TODO: distinguish invalid regex / missing permissions / other errors
    $("status").textContent = `Error: ${error.message}`;
  } finally {
    $("cancel").disabled = true;
  }
});

$("cancel").addEventListener("click", () => controller?.abort());

function readFilters() {
  // TODO: read from, subject, fromDate, toDate, hasAttachment (and folder)
  return {};
}

function renderResult({ message, snippets }) {
  const li = document.createElement("li");
  // Always use textContent / DOM nodes, NEVER innerHTML with email text.
  li.textContent = message.subject;
  // TODO: show sender and date
  // TODO: show snippets with <mark> around snippet.hit
  li.addEventListener("click", () => {
    messenger.messageDisplay.open({ messageId: message.id });
  });
  return li;
}

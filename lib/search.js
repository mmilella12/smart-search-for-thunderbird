// Search orchestration. Owner: Person A.
import { buildMatcher, makeSnippet } from "./matchers.js";
import { extractText } from "./body.js";

/**
 * Searches messages and yields results as they are found.
 * @param {{
 *   query: string,
 *   mode: "substring"|"word"|"regex",
 *   caseSensitive: boolean,
 *   filters: {from?: string, subject?: string, fromDate?: Date, toDate?: Date,
 *             hasAttachment?: boolean, folderIds?: string[]},
 *   signal?: AbortSignal
 * }} opts
 * @yields {{message: object, snippets: Array<{before: string, hit: string, after: string}>,
 *           progress: {done: number, total: number}}}
 */
export async function* search({ query, mode, caseSensitive, filters = {}, signal }) {
  const matcher = buildMatcher({ query, mode, caseSensitive });

  // TODO: 1. messenger.messages.query({...}) with the lightweight filters
  //          (map filters -> query fields; check which fields are supported)
  // TODO: 2. go through all pages with messenger.messages.continueList(listId)
  // TODO: 3. for each message: getFull() in batches (5-10 at a time), then extractText()
  // TODO: 4. matcher.find(text) -> makeSnippet() for each match (with a cap)
  // TODO: 5. check signal.aborted between batches
  // TODO: 6. yield { message, snippets, progress }
}

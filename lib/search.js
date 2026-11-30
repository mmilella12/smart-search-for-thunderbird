// Orchestrazione della ricerca. Responsabile: Persona A.
import { buildMatcher, makeSnippet } from "./matchers.js";
import { extractText } from "./body.js";

/**
 * Cerca nei messaggi e restituisce i risultati man mano che li trova.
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

  // TODO: 1. messenger.messages.query({...}) con i filtri leggeri
  //          (mappare filters -> campi di query; controllare i campi supportati)
  // TODO: 2. scorrere tutte le pagine con messenger.messages.continueList(listId)
  // TODO: 3. per ogni messaggio: getFull() a lotti (5-10 alla volta), poi extractText()
  // TODO: 4. matcher.find(testo) -> makeSnippet() per ogni match (con un limite)
  // TODO: 5. controllare signal.aborted tra un lotto e l'altro
  // TODO: 6. yield { message, snippets, progress }
}

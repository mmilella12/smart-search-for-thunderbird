// A fake Worker that runs lib/text-search-worker.js in this process, so that
// search() in lib/search.js can use the text index under Node.
// Messages are delivered asynchronously and in order, as postMessage does.
import { openIndex } from "../../lib/index-db.js";
import { searchTexts } from "../../lib/text-search-worker.js";

/**
 * Sets globalThis.Worker. Returns the object that controls the Workers created after:
 *   mode           "ok"; "construct": `new Worker()` throws (no Workers);
 *                  "error": the Worker fails at once (onerror)
 *   beforeDeliver  async (message, request) => void, awaited before each message of the
 *                  Worker is delivered to the page (e.g. to change the index meanwhile)
 *   created        how many Workers were created
 */
export function installFakeWorker() {
  const control = { mode: "ok", beforeDeliver: null, created: 0 };

  class FakeWorker {
    constructor() {
      if (control.mode === "construct") throw new Error("Workers are not available");
      control.created++;
      this.terminated = false;
    }

    postMessage(request) {
      const mode = control.mode;
      setTimeout(async () => {
        if (mode === "error") {
          this.onerror?.({ message: "boom", preventDefault() {} });
          return;
        }
        const store = await openIndex();
        let chain = Promise.resolve();
        const deliver = async (message) => {
          if (this.terminated) return;
          await control.beforeDeliver?.(message, request);
          setTimeout(() => !this.terminated && this.onmessage?.({ data: message }));
        };
        try {
          await searchTexts(store, request, (message) => (chain = chain.then(() => deliver(message))));
        } catch (error) {
          chain = chain.then(() => deliver({ type: "error", message: error?.message || String(error) }));
        }
      });
    }

    terminate() {
      this.terminated = true;
    }
  }

  globalThis.Worker = FakeWorker;
  return control;
}

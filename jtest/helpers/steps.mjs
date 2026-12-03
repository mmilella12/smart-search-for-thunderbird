// Tests that share state and must run in order (node:test runs the tests of a
// file one after the other). After a failure the next steps are skipped: their
// failures would only be consequences of the first one.
import { test } from "node:test";

/** Returns step(name, fn, options?), a test() that is skipped after an earlier step failed. */
export function sequence() {
  let failed = null;
  return (name, fn, options = {}) => test(name, options, async (t) => {
    if (failed) {
      t.skip(`after the failure of "${failed}"`);
      return;
    }
    try {
      await fn(t);
    } catch (error) {
      failed = name;
      throw error;
    }
  });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

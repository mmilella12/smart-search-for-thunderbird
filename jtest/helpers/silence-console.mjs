// lib/log.js writes every entry to the console: silence it, or the test output
// drowns in log lines. Import it first, before the modules of the extension.
// JTEST_VERBOSE=1 keeps the console (to debug a failing test).
// The test runner's own output does not go through console: it is not affected.

const METHODS = ["log", "info", "warn", "error", "debug"];

/** Replaces the console methods with no-ops (unless JTEST_VERBOSE is set). */
export function silenceConsole() {
  if (process.env.JTEST_VERBOSE) return;
  for (const name of METHODS) console[name] = () => {};
}

silenceConsole();

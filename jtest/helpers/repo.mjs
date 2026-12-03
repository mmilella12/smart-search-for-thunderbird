// The repository root, from this file's location: no absolute paths, so the
// tests run in any checkout (and in CI).
import { fileURLToPath } from "node:url";

/** The repository root (the folder with manifest.json), with a trailing separator. */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

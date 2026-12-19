import picomatch from "picomatch";
import type { FilePatch } from "../types.js";

const DEFAULT_IGNORE = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  "go.sum",
];

/** true when a repo path matches the default or configured ignore patterns */
export function createIgnoreMatcher(
  ignorePatterns: string[] = [],
  options: { nocase?: boolean } = {},
): (path: string) => boolean {
  const allPatterns = [...DEFAULT_IGNORE, ...ignorePatterns];
  // picomatch's basename option also retries slash patterns against the file name
  // (so `vendor/**` would match `src/vendor/a.ts`), hence the two matchers
  const isNameIgnored = picomatch(
    allPatterns.filter((p) => !p.includes("/")),
    { basename: true, ...options },
  );
  const isPathIgnored = picomatch(
    allPatterns.filter((p) => p.includes("/")),
    options,
  );
  return (path) => isNameIgnored(path) || isPathIgnored(path);
}

export function filterFiles(patches: FilePatch[], ignorePatterns: string[] = []): FilePatch[] {
  const isIgnored = createIgnoreMatcher(ignorePatterns);
  return patches.filter((p) => !p.isBinary && !isIgnored(p.path));
}

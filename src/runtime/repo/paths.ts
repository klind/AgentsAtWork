/**
 * The files that start with one of the paths, ignoring case: the one matching rule for
 * `human_merge_paths` and for `protected_paths` (decided 2026-11-01, as
 * the earlier pipeline does it). An entry is a prefix, not a pattern, so `.github/workflows/` covers
 * everything under that folder.
 */
export function underPaths(files: readonly string[], paths: readonly string[]): string[] {
  const prefixes = paths.map((path) => path.toLowerCase());
  return files.filter((file) => prefixes.some((prefix) => file.toLowerCase().startsWith(prefix)));
}

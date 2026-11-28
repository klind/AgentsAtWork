/**
 * The oldest gh the forge and tracker adapters work with: they read every list of the code host with
 * `gh api --paginate --slurp`, and `--slurp` came in gh 2.48.0. An older gh refuses the flag with
 * "unknown flag: --slurp", so intake and the pull request poller fail on every call. Ubuntu's own
 * `gh` package can be older than that; GitHub's apt repository has a current one.
 */
export const GH_MINIMUM = [2, 48, 0] as const;

/** Where GitHub's own packages of gh, with the lines that install them, are described. */
export const GH_INSTALL_PAGE = 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md';

/**
 * Why the gh that printed `output` for `gh --version` is too old, or null when it is new enough.
 * Output that names no version is treated as too old, since the flag cannot be shown to work.
 */
export function ghVersionProblem(output: string): string | null {
  const match = /gh version (\d+)\.(\d+)\.(\d+)/.exec(output);
  const wanted = GH_MINIMUM.join('.');
  if (!match) return `gh did not say its version (gh --version printed "${output.trim().split('\n')[0] ?? ''}"); AgentsAtWork needs gh ${wanted} or newer`;
  const found = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index++) {
    if (found[index]! > GH_MINIMUM[index]!) return null;
    if (found[index]! < GH_MINIMUM[index]!) {
      return `gh ${found.join('.')} is too old; AgentsAtWork needs gh ${wanted} or newer, for gh api --paginate --slurp`;
    }
  }
  return null;
}

/** The fix for a gh that is too old: GitHub's own apt package, not the distribution's. */
export const GH_UPGRADE =
  `Install gh from GitHub's own apt repository, as ${GH_INSTALL_PAGE} shows (the distribution's own gh package may be older). ` +
  'A person who may use sudo runs those lines, then sudo apt install gh.';

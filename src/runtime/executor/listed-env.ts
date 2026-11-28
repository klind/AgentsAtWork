/** The two settings of the runtime config that each name the variables one kind of process may see. */
export type EnvSetting = 'command_env' | 'session_env';

/** A variable the config lists is not set where the runtime was started. */
export class ListedEnvError extends Error {
  constructor(file: string, setting: EnvSetting, missing: readonly string[]) {
    super(
      `${file}: ${setting} lists ${missing.join(', ')}, not set in the environment the runtime was started from. ` +
        'Set it there, or take it off the list.',
    );
  }
}

/**
 * The environment of a process the runtime starts for a job: the variables the config names under
 * `setting`, with the values the runtime itself was started with, and nothing else (decided
 * 2026-10-03). `command_env` is for a repository's build and test commands, `session_env` for an
 * agent session; the lists differ, since a registry token belongs to the build and never to the
 * agent. A listed variable that is not set is refused, never passed on as empty.
 */
export function listedEnvironment(
  setting: EnvSetting,
  names: readonly string[],
  file: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const missing = names.filter((name) => source[name] === undefined);
  if (missing.length > 0) throw new ListedEnvError(file, setting, missing);
  return Object.fromEntries(names.map((name) => [name, source[name]!]));
}

/**
 * The environment of an agent session: `session_env`, with what keeps a push or a code host call
 * that gets past the deny list (inside `sh -c`, say) from finding the operator's login, even with
 * the operator's `HOME` (decided 2026-10-24). gh is pointed at an empty config folder. git ignores
 * the system config, where a credential helper such as `osxkeychain` is set, never asks on a
 * terminal, and cannot reach a remote over ssh. The operator's own git config still applies, so
 * commits keep the operator's name. The config refuses to list any of these variables there. The
 * pipeline's own git and gh calls do not run in a session and keep the runtime's environment.
 */
export function sessionEnvironment(
  names: readonly string[],
  file: string,
  noGhLogin: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return {
    ...listedEnvironment('session_env', names, file, source),
    GH_CONFIG_DIR: noGhLogin,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: 'false',
  };
}

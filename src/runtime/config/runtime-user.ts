import { userInfo } from 'node:os';

/**
 * The runtime runs as the account `runtime_user` names, and nothing else (DESIGN.md section 13,
 * setup decisions 2 and 12): that account holds the clone, the agent logins, the secrets file, and
 * the service, and nothing of a person's, so an agent in host mode reaches nothing personal.
 * `setup`, `doctor`, and `start` refuse to run as any other account. Nothing here uses sudo; the
 * lines are for the person to run.
 */
export function wrongAccount(runtimeUser: string, file: string, current: string = userInfo().username): string | null {
  if (current === runtimeUser) return null;
  return [
    `${file} says the runtime runs as ${runtimeUser} (runtime_user), and this is ${current}.`,
    `Switch to that account and run the command again:`,
    '',
    `  sudo -iu ${runtimeUser}`,
    '',
    'If the account does not exist yet, make it first. It holds nothing but AgentsAtWork:',
    '',
    `  sudo useradd --create-home --shell /bin/bash ${runtimeUser}`,
    '',
  ].join('\n');
}

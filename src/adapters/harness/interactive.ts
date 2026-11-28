import { spawn } from 'node:child_process';

/** What a conversation needs from a harness: the person's own terminal, the script, and the opener. */
export interface InteractiveRequest {
  /** The folder the tool works in. */
  cwd: string;
  /** The conversation script, given to the tool as (an addition to) its system prompt. */
  systemPrompt: string;
  /** The first message, sent for the person: it names the files the conversation works with. */
  initialPrompt: string;
  /** The person's own environment: the conversation runs as them, with their login. */
  env: Record<string, string | undefined>;
}

/**
 * Start a program in the person's own terminal and wait for it to end. Standard input, output, and
 * errors are the terminal's, so the person talks to the tool directly. Resolves with the exit code,
 * 1 when the program was ended by a signal; rejects when it could not be started.
 */
export function runInTerminal(argv: readonly [string, ...string[]], cwd: string, env: Record<string, string | undefined>): Promise<number> {
  const [program, ...args] = argv;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, stdio: 'inherit' });
    child.on('error', (error) => reject(new Error(`cannot start ${program}: ${error.message}`)));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

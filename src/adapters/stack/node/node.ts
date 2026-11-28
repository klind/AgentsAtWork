import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commandGates } from '../commands.js';
import { failedTestsIn, jest, mocha, nodeTest, vitest } from '../failed-tests.js';
import type { StackAdapter } from '../stack.js';
import { trimmer } from '../trim.js';

/** The first line that looks like a failure from the TypeScript compiler, a package manager, or a test runner. */
const ERROR = /error TS\d+|npm ERR!|npm error|ERR_PNPM_|\bFAIL\b|AssertionError|\b(?:Syntax|Type|Reference)Error\b|Error: /;

export const nodeStack: StackAdapter = {
  id: 'node',

  async detect(repoRoot) {
    return existsSync(join(repoRoot, 'package.json'));
  },

  ...commandGates,

  trimLog: trimmer(ERROR),

  failedTests: (log) => failedTestsIn(log, [vitest, jest, mocha, nodeTest]),
};

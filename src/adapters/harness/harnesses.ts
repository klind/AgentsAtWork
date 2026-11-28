import { claudeCode } from './claude-code/claude-code.js';
import { codex } from './codex/codex.js';
import type { HarnessAdapter } from './harness.js';
import { opencode } from './opencode/opencode.js';

/** Every harness adapter this runtime has, by the id a role's `harness` names. */
export const HARNESSES: Record<string, HarnessAdapter> = {
  [claudeCode.id]: claudeCode,
  [codex.id]: codex,
  [opencode.id]: opencode,
};

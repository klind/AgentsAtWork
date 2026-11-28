import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { commandGates } from '../commands.js';
import { dotnetTest, failedTestsIn } from '../failed-tests.js';
import type { StackAdapter } from '../stack.js';
import { trimmer } from '../trim.js';

/** What marks the root of a .NET repository: a solution, a project, or the SDK pin. */
const MARKERS = /\.(?:sln|slnx|csproj|fsproj|vbproj)$/i;

/**
 * The first line that looks like a failure: a compiler or MSBuild error, a NuGet restore error, or a
 * failed test as `dotnet test` reports it.
 */
const ERROR = /\berror (?:CS|FS|BC|MSB|NU|NETSDK)\d+|^\s*Failed (?!:\s*0\b)\S|Failed!\s+-|Build FAILED|Unhandled exception/;

/** .NET (DESIGN.md section 6): the repository writes its `dotnet` commands; this reads their logs. */
export const dotnetStack: StackAdapter = {
  id: 'dotnet',

  async detect(repoRoot) {
    if (existsSync(join(repoRoot, 'global.json'))) return true;
    try {
      return readdirSync(repoRoot).some((name) => MARKERS.test(name));
    } catch {
      return false;
    }
  },

  ...commandGates,

  trimLog: trimmer(ERROR),

  failedTests: (log) => failedTestsIn(log, [dotnetTest]),
};

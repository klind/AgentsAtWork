import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only this project's own tests. A runtime root kept in this folder (`.runtime/`) holds
    // worktrees of target repositories, whose test files are not ours to run. The dashboard keeps
    // the tests of its own logic beside it.
    include: ['test/**/*.test.ts', 'dashboard/src/**/*.test.ts'],
  },
});

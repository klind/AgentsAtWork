import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ExecStartError, type ExecRequest, type ProcessHandle } from '../../src/runtime/executor/executor.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';

const CWD = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-exec-')));
const ENV = { PATH: '/usr/bin:/bin' };

function shell(line: string, overrides: Partial<ExecRequest> = {}): ExecRequest {
  return { command: { shell: line }, cwd: CWD, env: ENV, timeoutMs: 10_000, ...overrides };
}

describe('the host executor', () => {
  it('runs a line through the shell, in the folder it is given', async () => {
    const result = await hostExecutor.run(shell('pwd && echo done | tr a-z A-Z'));
    expect(result).toMatchObject({ exitCode: 0, ended: 'exited', stdout: `${CWD}\nDONE\n`, stderr: '' });
  });

  it('reports a failing command as a result, with both streams kept apart', async () => {
    const result = await hostExecutor.run(shell('echo out; echo err >&2; exit 3'));
    expect(result).toMatchObject({ exitCode: 3, ended: 'exited', stdout: 'out\n', stderr: 'err\n' });
  });

  it('gives the process exactly the environment it is handed, nothing from the runtime', async () => {
    process.env.AGENTSATWORK_TEST_LEAK = 'leaked';
    try {
      const result = await hostExecutor.run(shell('echo "[$ONLY][$AGENTSATWORK_TEST_LEAK][$HOME]"', { env: { ...ENV, ONLY: 'this' } }));
      expect(result.stdout).toBe('[this][][]\n');
    } finally {
      delete process.env.AGENTSATWORK_TEST_LEAK;
    }
  });

  it('starts a program from its arguments with no shell in between', async () => {
    const result = await hostExecutor.run({ command: { argv: ['echo', '$HOME && x'] }, cwd: CWD, env: ENV, timeoutMs: 10_000 });
    expect(result.stdout).toBe('$HOME && x\n');
  });

  it('hands over output as it arrives', async () => {
    const chunks: string[] = [];
    await hostExecutor.run(shell('echo one; echo two >&2', { onOutput: (chunk, stream) => chunks.push(`${stream}:${chunk}`) }));
    expect(chunks.sort()).toEqual(['stderr:two\n', 'stdout:one\n']);
  });

  it('kills the process and everything it started when the time runs out', async () => {
    const marker = join(CWD, 'survived');
    const result = await hostExecutor.run(shell(`(sleep 1; touch ${marker}) & echo started; sleep 30`, { timeoutMs: 200 }));
    expect(result).toMatchObject({ exitCode: null, ended: 'timeout', stdout: 'started\n' });
    expect(result.durationMs).toBeLessThan(5_000);
    await sleep(1_200);
    expect(existsSync(marker)).toBe(false);
  });

  it('stops when the caller aborts, and does not start when already aborted', async () => {
    const controller = new AbortController();
    const running = hostExecutor.run(shell('sleep 30'), controller.signal);
    setTimeout(() => controller.abort(), 100);
    expect(await running).toMatchObject({ exitCode: null, ended: 'aborted' });

    const marker = join(CWD, 'ran-anyway');
    const result = await hostExecutor.run(shell(`touch ${marker}`), controller.signal);
    expect(result.ended).toBe('aborted');
    expect(existsSync(marker)).toBe(false);
  });

  it('names the process it started, and ends that process later with everything it started', async () => {
    const marker = join(CWD, 'leftover-survived');
    let handle: ProcessHandle | undefined;
    // Stands in for an agent a dead runtime left behind: still going, with a child of its own.
    const running = hostExecutor.run(shell(`(sleep 2; touch ${marker}) & sleep 30`, { onStarted: (process) => (handle = process) }));
    while (handle === undefined) await sleep(20);
    expect(handle.pid).toBeGreaterThan(1);
    expect(handle.startedAt).not.toBe('');

    // The same number with another start time is some other process: it is left alone.
    expect(await hostExecutor.endLeftover({ pid: handle.pid, startedAt: 'Thu Jan  1 00:00:00 1970' })).toBe(false);
    expect(await hostExecutor.endLeftover({ pid: process.pid, startedAt: handle.startedAt })).toBe(false);

    expect(await hostExecutor.endLeftover(handle)).toBe(true);
    expect((await running).exitCode).toBeNull();
    // Gone, so there is nothing to end a second time, and its child did not live on.
    expect(await hostExecutor.endLeftover(handle)).toBe(false);
    await sleep(2_200);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses with the program and folder named when the process cannot start', async () => {
    const missing = hostExecutor.run({ command: { argv: ['no-such-program-here'] }, cwd: CWD, env: ENV, timeoutMs: 1_000 });
    await expect(missing).rejects.toThrow(ExecStartError);
    await expect(missing).rejects.toThrow(`cannot start no-such-program-here in ${CWD}`);
  });
});

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CONTAINER_LABEL, containerExecutor, endLeftoverContainers } from '../../src/runtime/executor/container.js';

/**
 * A stand-in for the docker CLI: it writes down its arguments and the environment file it was
 * given, and runs the process on this machine instead of in a container.
 */
const FAKE = `#!/bin/sh
printf '%s\\n' "$@" > "$DIR/args"
case "$1" in
  run)
    shift
    while [ "$1" != "test-image" ]; do
      if [ "$1" = "--env-file" ]; then shift; cp "$1" "$DIR/env"; echo "$1" > "$DIR/env-path"; fi
      shift
    done
    shift
    set -a; . "$DIR/env"; set +a
    exec "$@"
    ;;
  kill) shift; echo "$@" >> "$DIR/killed" ;;
  ps) echo abc123; echo def456 ;;
esac
`;

let dir: string;
let worktree: string;
let home: string;
let program: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-container-')));
  worktree = join(dir, 'worktree');
  home = join(dir, 'home');
  mkdirSync(worktree);
  mkdirSync(home);
  program = join(dir, 'docker');
  writeFileSync(program, FAKE);
  chmodSync(program, 0o755);
});

const executor = () =>
  containerExecutor({ image: 'test-image', mounts: [worktree, home], home, runtimeRoot: '/srv/agentsatwork', cliEnv: { PATH: '/usr/bin:/bin', DIR: dir }, program });

describe('the container executor', () => {
  it('runs the process in a container of the image that sees only the mounted folders, at the same paths', async () => {
    const result = await executor().run({ command: { shell: 'echo "$GREETING from $HOME"' }, cwd: worktree, env: { GREETING: 'hello', PATH: '/opt/homebrew/bin', HOME: '/Users/op' }, timeoutMs: 10_000 });
    expect(result).toMatchObject({ exitCode: 0, ended: 'exited', stdout: `hello from ${home}\n` });

    const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n');
    expect(args.slice(0, 3)).toEqual(['run', '--rm', '--init']);
    expect(args).toContain(`${CONTAINER_LABEL}=/srv/agentsatwork`);
    expect(args.join(' ')).toContain(`--volume ${worktree}:${worktree} --volume ${home}:${home} --workdir ${worktree}`);
    expect(args).not.toContain('--interactive');
    expect(args.slice(-4)).toEqual(['test-image', '/bin/sh', '-c', 'echo "$GREETING from $HOME"']);
  });

  it('hands over the environment in a file, with the job home as HOME and none of the machine paths, and deletes the file', async () => {
    await executor().run({ command: { argv: ['true'] }, cwd: worktree, env: { TOKEN: 'secret', PATH: '/opt/homebrew/bin', HOME: '/Users/op' }, timeoutMs: 10_000 });
    expect(readFileSync(join(dir, 'env'), 'utf8')).toBe(`TOKEN=secret\nHOME=${home}\n`);
    expect(readFileSync(join(dir, 'args'), 'utf8')).not.toContain('secret');
    expect(existsSync(readFileSync(join(dir, 'env-path'), 'utf8').trim())).toBe(false);
  });

  it('passes standard input through', async () => {
    const result = await executor().run({ command: { argv: ['cat'] }, cwd: worktree, env: {}, stdin: 'the prompt', timeoutMs: 10_000 });
    expect(result.stdout).toBe('the prompt');
    expect(readFileSync(join(dir, 'args'), 'utf8').split('\n')).toContain('--interactive');
  });

  it('kills the container when the run times out, since killing the CLI leaves it running', async () => {
    const result = await executor().run({ command: { argv: ['sleep', '5'] }, cwd: worktree, env: {}, timeoutMs: 200 });
    expect(result.ended).toBe('timeout');
    expect(readFileSync(join(dir, 'killed'), 'utf8')).toMatch(/^agentsatwork-[0-9a-f-]{12}\n$/);
  });
});

describe('leftover containers', () => {
  it('are found by the runtime root label and killed', async () => {
    expect(await endLeftoverContainers('/srv/agentsatwork', { PATH: '/usr/bin:/bin', DIR: dir }, program)).toBe(2);
    expect(readFileSync(join(dir, 'killed'), 'utf8')).toBe('abc123 def456\n');
  });

  it('answer null when there is no container CLI', async () => {
    expect(await endLeftoverContainers('/srv/agentsatwork', { PATH: '/usr/bin:/bin' }, join(dir, 'missing'))).toBeNull();
  });
});

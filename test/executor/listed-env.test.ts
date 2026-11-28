import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ListedEnvError, listedEnvironment, sessionEnvironment } from '../../src/runtime/executor/listed-env.js';

const FILE = '/etc/agentsatwork/agentsatwork.yaml';
const SOURCE = { PATH: '/usr/bin:/bin', HOME: '/home/runner', GH_TOKEN: 'secret', NPM_TOKEN: 'npm-secret', EMPTY: '' };

describe('the environment of a process the runtime starts for a job', () => {
  it('holds the listed variables and nothing else', () => {
    expect(listedEnvironment('command_env', ['PATH', 'HOME'], FILE, SOURCE)).toEqual({ PATH: '/usr/bin:/bin', HOME: '/home/runner' });
    expect(listedEnvironment('command_env', [], FILE, SOURCE)).toEqual({});
  });

  it('keeps the two lists apart: a build may see a registry token the agent does not', () => {
    expect(listedEnvironment('command_env', ['PATH', 'NPM_TOKEN'], FILE, SOURCE)).toHaveProperty('NPM_TOKEN', 'npm-secret');
    expect(listedEnvironment('session_env', ['PATH', 'HOME'], FILE, SOURCE)).not.toHaveProperty('NPM_TOKEN');
  });

  it('passes on a variable that is set to nothing: it is set', () => {
    expect(listedEnvironment('session_env', ['EMPTY'], FILE, SOURCE)).toEqual({ EMPTY: '' });
  });

  it('refuses a listed variable that is not set, naming every one, the setting, and the file', () => {
    const attempt = () => listedEnvironment('session_env', ['PATH', 'ANTHROPIC_API_KEY', 'HTTPS_PROXY'], FILE, SOURCE);
    expect(attempt).toThrow(ListedEnvError);
    expect(attempt).toThrow(`${FILE}: session_env lists ANTHROPIC_API_KEY, HTTPS_PROXY, not set in the environment the runtime was started from`);
  });
});

describe('the environment of an agent session', () => {
  it('points gh at the empty folder and turns off what gives git a login, beside the listed variables', () => {
    expect(sessionEnvironment(['PATH', 'HOME'], FILE, '/runtime/no-gh-login', SOURCE)).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/runner',
      GH_CONFIG_DIR: '/runtime/no-gh-login',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'false',
    });
  });
});

/**
 * Against real git, with a stand-in for a keychain: a system config whose helper hands out a made-up
 * password. The operator's real credentials are never asked for.
 */
describe('git in an agent session', () => {
  let temp: string;
  let base: Record<string, string>;

  beforeEach(() => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-git-login-')));
    const system = join(temp, 'gitconfig');
    writeFileSync(system, '[credential]\n\thelper = "!f() { echo username=someone; echo password=made-up; }; f"\n');
    const home = join(temp, 'home');
    mkdirSync(home);
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Operator\n\temail = operator@example.com\n');
    // GIT_CONFIG_SYSTEM stands in for the system file a machine has, as /opt/homebrew/etc/gitconfig.
    base = { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_SYSTEM: system };
  });

  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  const fill = (env: Record<string, string>) =>
    spawnSync('git', ['credential', 'fill'], { cwd: temp, env, input: 'protocol=https\nhost=example.com\n\n', encoding: 'utf8' });

  it('gets no password from a helper in the system config, and still has the operator name', () => {
    expect(fill(base).stdout).toContain('password=made-up');

    const session = { ...base, ...sessionEnvironment([], FILE, join(temp, 'no-gh-login'), {}) };
    const filled = fill(session);
    expect(filled.stdout).not.toContain('password=made-up');
    expect(filled.status).not.toBe(0);
    expect(spawnSync('git', ['config', 'user.name'], { cwd: temp, env: session, encoding: 'utf8' }).stdout.trim()).toBe('Operator');
  });

  it('cannot reach a remote over ssh', () => {
    const session = { ...base, ...sessionEnvironment([], FILE, join(temp, 'no-gh-login'), {}) };
    const pushed = spawnSync('git', ['ls-remote', 'git@example.com:acme/api.git'], { cwd: temp, env: session, encoding: 'utf8' });
    expect(pushed.status).not.toBe(0);
  });
});

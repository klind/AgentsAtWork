import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { pinoLogger } from '../src/runtime/log.js';
import { journalArgs, mayReadJournal, readableLines, writeReadable } from '../src/runtime/logs.js';

/** The runtime's log in pino's own shape, and `agentsatwork logs`, which shows it readably (decided 2026-11-28). */
describe('the runtime\'s log', () => {
  it('is written in pino\'s own shape: a number for the level, msg, time, pid, and hostname', () => {
    const lines: string[] = [];
    const logger = pinoLogger(pino({}, { write: (line: string) => lines.push(line) }));
    logger.info('issue accepted', { repo: 'acme/api', issue: 36 });
    logger.error('issues could not be read', { repo: 'acme/api' });

    const [info, error] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(info).toMatchObject({ level: 30, msg: 'issue accepted', repo: 'acme/api', issue: 36 });
    expect(info).toHaveProperty('time');
    expect(info).toHaveProperty('pid');
    expect(info).toHaveProperty('hostname');
    expect(error).toMatchObject({ level: 50, msg: 'issues could not be read' });
  });
});

describe('agentsatwork logs', () => {
  it('shows a line as its time, level, message, and fields on one line, without pid and hostname', () => {
    const line = JSON.stringify({ level: 30, time: Date.parse('2026-11-28T14:05:56Z'), pid: 6870, hostname: 'srv', msg: 'issue accepted', repo: 'acme/api', issue: 36 });
    const shown = readableLines(false)(line);
    expect(shown).toMatch(/^\[2026-11-28 \d\d:05:56\] INFO: issue accepted \{"repo":"acme\/api","issue":36\}\n$/);
    expect(shown).not.toContain('6870');
    expect(shown).not.toContain('srv');
  });

  it('keeps a line that is not the runtime\'s own as it is', () => {
    expect(readableLines(false)('Stopping agentsatwork.service - AgentsAtWork runtime...')).toBe('Stopping agentsatwork.service - AgentsAtWork runtime...\n');
  });

  it('writes every line of the journal readably', async () => {
    const out: string[] = [];
    const journal = Readable.from([`${JSON.stringify({ level: 50, time: 0, msg: 'boom' })}\nStarted agentsatwork.service\n`]);
    await writeReadable(journal, (text) => out.push(text), false);
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('ERROR: boom');
    expect(out[1]).toBe('Started agentsatwork.service\n');
  });

  it('follows the last 50 lines by default, or from a time journalctl understands', () => {
    expect(journalArgs({ follow: true })).toEqual(['-u', 'agentsatwork', '-o', 'cat', '--no-pager', '-n', '50', '-f']);
    expect(journalArgs({ since: '1 hour ago', follow: false })).toEqual(['-u', 'agentsatwork', '-o', 'cat', '--no-pager', '--since', '1 hour ago']);
  });

  it('may read the journal as root or in systemd-journal or adm, and not otherwise', () => {
    expect(mayReadJournal(0, [])).toBe(true);
    expect(mayReadJournal(1001, ['agentsatwork', 'systemd-journal'])).toBe(true);
    expect(mayReadJournal(1001, ['adm'])).toBe(true);
    expect(mayReadJournal(1001, ['agentsatwork'])).toBe(false);
  });
});

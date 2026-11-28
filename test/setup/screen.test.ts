import { describe, expect, it } from 'vitest';
import { Screen, stopText, wrap } from '../../src/runtime/setup/screen.js';

const screen = (width?: number, color = false) => {
  const io = { printed: '', answers: [] as string[] };
  const ui = new Screen(
    {
      out: (text) => (io.printed += text),
      ask: async (question) => {
        io.printed += question;
        return io.answers.shift() ?? '';
      },
      askHidden: async () => '',
      runInTerminal: async () => 1,
    },
    { ...(width === undefined ? {} : { width }), color },
  );
  return { io, ui };
};

describe('setup screen', () => {
  it('wraps on whole words to the width, each line indented, and keeps lines that start with a space as written', () => {
    expect(wrap('aaaaaaaaaa bbbbbbbbbb cccccccccc', 25, '   ')).toBe('   aaaaaaaaaa bbbbbbbbbb\n   cccccccccc');
    expect(wrap('  sudo systemctl enable --now agentsatwork', 15, '   ')).toBe('     sudo systemctl enable --now agentsatwork');
    expect(wrap('see https://example.com/a/very/long/link/that/does/not/fit here', 20, ' ')).toBe(' see\n https://example.com/a/very/long/link/that/does/not/fit\n here');
    expect(wrap('first\n\nsecond', undefined, '  ')).toBe('  first\n\n  second');
  });

  it('caps the width at 100 columns, so text on a wide terminal stays easy to read', () => {
    const { io, ui } = screen(300);
    ui.say('word '.repeat(60).trim());
    expect(Math.max(...io.printed.split('\n').map((line) => line.length))).toBeLessThanOrEqual(100);
  });

  it('prints a check line with the name in a column, and colours only when asked', () => {
    const plain = screen();
    plain.ui.ok('teampack', 'example version 1, 3 roles');
    expect(plain.io.printed).toBe(' ✓ teampack          example version 1, 3 roles\n');
    const colored = screen(80, true);
    colored.ui.ok('teampack', 'example');
    expect(colored.io.printed).toContain('\u001b[32m✓\u001b[39m');
  });

  it('takes a choice by its number or its name, and asks again for one that is neither', async () => {
    const { io, ui } = screen();
    io.answers = ['4', 'codex'];
    expect(await ui.choose('Which agent tool?', ['claude-code', 'codex', 'opencode'], 'claude-code')).toBe('codex');
    expect(io.printed).toContain('   "4" is not one of claude-code, codex, opencode.\n');
    io.answers = [''];
    expect(await ui.choose('Which agent tool?', ['claude-code', 'codex'], 'codex')).toBe('codex');
  });

  it('prints why setup stopped behind a cross, wrapped', () => {
    expect(stopText('aaaaaaaaa bbbbbbbbb ccccccccc\n  the line to run', { width: 25 })).toBe('\n ✗ aaaaaaaaa bbbbbbbbb\n   ccccccccc\n     the line to run\n');
  });
});

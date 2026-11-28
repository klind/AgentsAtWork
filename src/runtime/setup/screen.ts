import { styleText } from 'node:util';
import type { AddIo } from '../people/add.js';

/** How setup draws in the terminal (setup decision 20). */
export interface ScreenOptions {
  /** The terminal's width in columns; text is wrapped to it on whole words. None: no wrapping. */
  width?: number;
  /** Whether to colour: a green check, a red cross, bold headings, dimmed explanations. */
  color?: boolean;
}

/** The widest a line of text is wrapped to, even on a wide terminal, so it stays easy to read. */
const MAX_WIDTH = 100;
/** Text sits this far in from the left, under its step's heading. */
const INDENT = '   ';
/** The width of the name column of the check lines, the longest name being "repository config". */
const LABEL = 17;

type Style = 'bold' | 'dim' | 'green' | 'red' | 'cyan';

/**
 * Setup's terminal output: a heading for each step that asks something, explanations wrapped at the
 * terminal's width on whole words and dimmed, a green check for each step that holds, choices as a
 * numbered list, and plain text when the output is not a terminal or colour is turned off
 * (`NO_COLOR`). Lines that start with a space are kept as written, so commands and links are never
 * broken.
 */
export class Screen {
  private readonly width: number | undefined;

  constructor(
    private readonly io: AddIo,
    private readonly options: ScreenOptions = {},
  ) {
    this.width = options.width === undefined ? undefined : Math.min(options.width, MAX_WIDTH);
  }

  private style(style: Style, text: string): string {
    return this.options.color ? styleText(style, text, { validateStream: false }) : text;
  }

  /** The heading of a step that asks something or explains itself: "Step 3 of 12 · The teampack". */
  heading(step: number, of: number, title: string): void {
    this.io.out(`\n${this.style('bold', ` Step ${step} of ${of} · ${title}`)}\n\n`);
  }

  /** An explanation, wrapped and dimmed, with a blank line after it. */
  explain(text: string): void {
    this.io.out(`${this.style('dim', wrap(text, this.width, INDENT))}\n\n`);
  }

  /** Text that must be read, such as the lines to run or a link to open, kept bright. */
  say(text: string): void {
    this.io.out(`${wrap(text, this.width, INDENT)}\n`);
  }

  /** A step that holds: a green check, its name, and what was found. */
  ok(label: string, found: string): void {
    const body = this.width === undefined ? found : wrap(found, this.width, ' '.repeat(3 + LABEL + 1)).trimStart();
    this.io.out(` ${this.style('green', '✓')} ${label.padEnd(LABEL)} ${body}\n`);
  }

  /** One line typed in answer, with the suggested answer in brackets, taken on Enter. */
  async ask(question: string, suggested?: string): Promise<string> {
    const answer = (await this.io.ask(`${INDENT}${question}${suggested === undefined ? '' : ` [${suggested}]`}: `)).trim();
    return answer === '' && suggested !== undefined ? suggested : answer;
  }

  /** One of a few choices, as a numbered list, answered by its number or its name; asked until one fits. */
  async choose(question: string, choices: readonly string[], suggested: string): Promise<string> {
    const lines = choices.map((choice, index) => `${INDENT}  ${index + 1}) ${choice}${choice === suggested ? this.style('dim', '  (suggested)') : ''}`);
    this.io.out(`${INDENT}${question}\n${lines.join('\n')}\n`);
    for (;;) {
      const answer = await this.ask('Number or name', String(choices.indexOf(suggested) + 1));
      const picked = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : choices.find((choice) => choice === answer);
      if (picked !== undefined) return picked;
      this.io.out(`${INDENT}"${answer}" is not one of ${choices.join(', ')}.\n`);
    }
  }
}

/** Why setup stopped, as the command prints it: a red cross, then the message wrapped. */
export function stopText(message: string, options: ScreenOptions = {}): string {
  const width = options.width === undefined ? undefined : Math.min(options.width, MAX_WIDTH);
  const cross = options.color ? styleText('red', '✗', { validateStream: false }) : '✗';
  const [first = '', ...rest] = message.split('\n');
  const body = [wrap(first, width === undefined ? undefined : width - 3, INDENT).trimStart(), ...rest.map((line) => wrap(line, width, INDENT))];
  return `\n ${cross} ${body.join('\n')}\n`;
}

/**
 * Wrap text on whole words to the width, each line indented. A line that starts with a space is kept
 * as written (a command, a list), and a word longer than a line (a link) stands on its own line.
 */
export function wrap(text: string, width: number | undefined, indent: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (line.trim() === '') return '';
      if (/^\s/.test(line) || width === undefined) return `${indent}${line}`;
      const room = Math.max(width - indent.length, 20);
      const out: string[] = [];
      let current = '';
      for (const word of line.split(/ +/)) {
        if (current !== '' && current.length + 1 + word.length > room) {
          out.push(current);
          current = word;
        } else current = current === '' ? word : `${current} ${word}`;
      }
      if (current !== '') out.push(current);
      return out.map((part) => `${indent}${part}`).join('\n');
    })
    .join('\n');
}

import { LineCounter, isMap, isScalar, isSeq, parseDocument, type Node, type YAMLMap } from 'yaml';

export interface Problem {
  /** Where in the file, as a dotted key path. */
  path: string;
  message: string;
  line?: number;
  column?: number;
}

/** Everything wrong with a file, reported together so one run fixes them all. */
export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly problems: Problem[],
  ) {
    const lines = problems.map((p) => {
      const where = p.line === undefined ? '' : `:${p.line}:${p.column}`;
      return `  ${file}${where}  ${p.path}: ${p.message}`;
    });
    super(`${file} is not valid:\n${lines.join('\n')}`);
  }
}

/** Parses a YAML document and hands out its root as a strict section. */
export class Reader {
  readonly problems: Problem[] = [];
  private readonly lineCounter = new LineCounter();
  readonly root: Section | null;

  constructor(text: string) {
    const doc = parseDocument(text, { lineCounter: this.lineCounter });
    for (const error of doc.errors) {
      const pos = error.linePos?.[0];
      this.problems.push({
        path: '(file)',
        message: error.message.split('\n')[0] ?? error.message,
        ...(pos ? { line: pos.line, column: pos.col } : {}),
      });
    }
    if (doc.errors.length > 0) {
      this.root = null;
    } else if (!isMap(doc.contents)) {
      this.problems.push({ path: '(file)', message: 'expected a mapping of settings at the top level' });
      this.root = null;
    } else {
      this.root = new Section(this, doc.contents, '');
    }
  }

  report(path: string, message: string, node?: Node | null): void {
    const start = node?.range?.[0];
    const pos = start === undefined ? undefined : this.lineCounter.linePos(start);
    this.problems.push({ path, message, ...(pos ? { line: pos.line, column: pos.col } : {}) });
  }
}

/**
 * One mapping in the file. Strict: every key must be asked for by the schema, so a misspelled key
 * is an error instead of a silent fall back to the default (decided 2026-09-20).
 */
export class Section {
  private readonly seen = new Set<string>();

  constructor(
    private readonly reader: Reader,
    private readonly map: YAMLMap,
    private readonly prefix: string,
  ) {}

  private pathOf(key: string): string {
    return this.prefix === '' ? key : `${this.prefix}.${key}`;
  }

  private node(key: string): Node | null {
    this.seen.add(key);
    return (this.map.get(key, true) as Node | undefined) ?? null;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Keys in file order, for mappings whose keys are data, such as the repo allow list. */
  keys(): string[] {
    return this.map.items.map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key));
  }

  string(key: string): string | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    if (isScalar(node) && typeof node.value === 'string') return node.value;
    this.reader.report(this.pathOf(key), 'expected text', node);
    return undefined;
  }

  boolean(key: string): boolean | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    if (isScalar(node) && typeof node.value === 'boolean') return node.value;
    this.reader.report(this.pathOf(key), 'expected true or false', node);
    return undefined;
  }

  integer(key: string, options: { min?: number } = {}): number | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    const value = isScalar(node) ? node.value : undefined;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      this.reader.report(this.pathOf(key), 'expected a whole number', node);
      return undefined;
    }
    if (options.min !== undefined && value < options.min) {
      this.reader.report(this.pathOf(key), `must be at least ${options.min}`, node);
      return undefined;
    }
    return value;
  }

  oneOf<T extends string>(key: string, allowed: readonly T[]): T | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    const value = isScalar(node) ? node.value : undefined;
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
    this.reader.report(this.pathOf(key), `expected one of: ${allowed.join(', ')}`, node);
    return undefined;
  }

  stringList(key: string): string[] | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    const value: unknown = (node as { toJSON(): unknown }).toJSON();
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value as string[];
    this.reader.report(this.pathOf(key), 'expected a list of text values', node);
    return undefined;
  }

  number(key: string, options: { above?: number } = {}): number | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    const value = isScalar(node) ? node.value : undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      this.reader.report(this.pathOf(key), 'expected a number', node);
      return undefined;
    }
    if (options.above !== undefined && value <= options.above) {
      this.reader.report(this.pathOf(key), `must be more than ${options.above}`, node);
      return undefined;
    }
    return value;
  }

  /** A list of mappings, each handed out as a section named `key[index]`. */
  sections(key: string): Section[] | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    if (isSeq(node) && node.items.every((item) => isMap(item))) {
      return node.items.map((item, index) => new Section(this.reader, item as YAMLMap, `${this.pathOf(key)}[${index}]`));
    }
    this.reader.report(this.pathOf(key), 'expected a list of mappings', node);
    return undefined;
  }

  /** A nested mapping. An explicit empty value (`key: {}` or `key:`) is an empty section. */
  section(key: string): Section | undefined {
    const node = this.node(key);
    if (node === null) return undefined;
    if (isMap(node)) return new Section(this.reader, node, this.pathOf(key));
    if (isScalar(node) && node.value === null) {
      return new Section(this.reader, parseDocument('{}').contents as YAMLMap, this.pathOf(key));
    }
    this.reader.report(this.pathOf(key), 'expected a mapping', node);
    return undefined;
  }

  required(key: string): void {
    this.reader.report(this.pathOf(key), 'is required');
  }

  /**
   * Every setting must be written (decided 2026-10-03): one left out is a problem naming it, never
   * a built-in default. What the runtime uses is then exactly what the file says.
   */
  must(...keys: string[]): void {
    for (const key of keys) if (!this.has(key)) this.required(key);
  }

  problem(key: string, message: string): void {
    this.reader.report(this.pathOf(key), message, this.map.get(key, true) as Node | undefined);
  }

  /** Call last: every key the schema did not ask for is an error, with a suggestion when one is close. */
  done(known: readonly string[]): void {
    for (const pair of this.map.items) {
      const key = String(isScalar(pair.key) ? pair.key.value : pair.key);
      if (this.seen.has(key)) continue;
      const near = known.find((candidate) => distance(candidate, key) <= 2);
      const hint = near ? ` Did you mean "${near}"?` : '';
      this.reader.report(this.pathOf(key), `unknown setting.${hint}`, pair.key as Node);
    }
  }
}

const FRONT_MATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Split a Markdown file into its YAML front matter, as a strict reader, and the text after it.
 * Reported line numbers match the file.
 */
export function readFrontMatter(text: string, file: string): { reader: Reader; root: Section; body: string } {
  const match = FRONT_MATTER.exec(text);
  if (!match) {
    throw new ConfigError(file, [{ path: '(file)', message: 'expected YAML front matter between two --- lines at the top' }]);
  }
  // The leading newline stands in for the opening --- line.
  const reader = new Reader(`\n${match[1]}`);
  if (!reader.root) throw new ConfigError(file, reader.problems);
  return { reader, root: reader.root, body: text.slice(match[0].length).trim() };
}

/** Edit distance, small inputs only. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length]!;
}

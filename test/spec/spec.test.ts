import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/runtime/config/reader.js';
import { parseSpec, specHash, titleSlug } from '../../src/runtime/spec/spec.js';

const FRONT: Record<string, string> = {
  title: 'title: Add a health endpoint',
  repo: 'repo: acme/api',
  flow: 'flow: brownfield',
  auto_merge: 'auto_merge: true',
  approval: 'approval: not_required',
};

/** A complete spec with some front matter lines replaced, added, or (with null) left out. */
function spec(changes: Record<string, string | null> = {}, body = '# Add a health endpoint\n\nIt answers 200.\n'): string {
  const lines = Object.values({ ...FRONT, ...changes }).filter((line) => line !== null);
  return `---\n${lines.join('\n')}\n---\n\n${body}`;
}

function problems(text: string): string[] {
  try {
    parseSpec(text, 'spec.md');
  } catch (error) {
    if (error instanceof ConfigError) return error.problems.map((p) => `${p.path}: ${p.message}`);
    throw error;
  }
  throw new Error('expected the spec to be rejected');
}

describe('a valid spec', () => {
  it('reads the front matter and keeps the body', () => {
    expect(parseSpec(spec(), 'spec.md')).toEqual({
      title: 'Add a health endpoint',
      repo: 'acme/api',
      flow: 'brownfield',
      autoMerge: true,
      approval: 'not_required',
      body: '# Add a health endpoint\n\nIt answers 200.',
    });
  });

  it('takes the information keys when they are written', () => {
    const parsed = parseSpec(spec({ author: 'author: Ada <ada@example.com>', tracker_ref: 'tracker_ref: "#12"' }), 'spec.md');
    expect(parsed).toMatchObject({ author: 'Ada <ada@example.com>', trackerRef: '#12' });
  });

  it('wants a title of one line that says something: it becomes the title of the pull request', () => {
    expect(problems(spec({ title: null }))).toEqual(['title: is required']);
    expect(problems(spec({ title: 'title: "  "' }))).toEqual(['title: must not be empty']);
    expect(problems(spec({ title: 'title: "Two\\nlines"' }))).toEqual(['title: must be one line']);
  });
});

describe('a wrong spec is refused', () => {
  it('needs front matter at the top', () => {
    expect(problems('# Just a heading\n')).toEqual(['(file): expected YAML front matter between two --- lines at the top']);
  });

  it('has no defaults: every key that changes behavior must be written', () => {
    expect(problems('---\nauthor: Someone\n---\ntext\n')).toEqual([
      'title: is required',
      'repo: is required',
      'flow: is required',
      'auto_merge: is required',
      'approval: is required',
    ]);
  });

  it('reports every problem at once, with the line in the file', () => {
    try {
      parseSpec(spec({ flow: 'flow: sideways', auto_merge: 'auto_merge: "yes"', approval: 'approval: maybe', priorty: 'priorty: high' }), 'spec.md');
      throw new Error('expected the spec to be rejected');
    } catch (error) {
      expect((error as ConfigError).problems).toEqual([
        { path: 'flow', message: 'expected one of: brownfield, greenfield', line: 4, column: 7 },
        { path: 'auto_merge', message: 'expected true or false', line: 5, column: 13 },
        { path: 'approval', message: 'expected one of: required, not_required', line: 6, column: 11 },
        { path: 'priorty', message: 'unknown setting.', line: 7, column: 1 },
      ]);
    }
  });

  it('refuses a repo that is not owner/name', () => {
    expect(problems(spec({ repo: 'repo: api' }))).toEqual(['repo: expected owner/name']);
  });

  it('refuses an id, and says the runtime names the job', () => {
    expect(problems(spec({ id: 'id: SPEC-1' }))).toEqual([
      'id: is not a spec setting: the runtime names every job. Remove the line; a ticket key goes in tracker_ref',
    ]);
  });

  it('refuses a base branch in the spec, and says where it lives', () => {
    expect(problems(spec({ target_branch: 'target_branch: develop' }))).toEqual([
      "target_branch: is not a spec setting: the base branch comes from the repository's own .agentsatwork.yml",
    ]);
  });

  it('refuses a spec with nothing after the front matter', () => {
    expect(problems(spec({}, '  \n'))).toEqual(['(body): the spec has no text after the front matter']);
  });
});

describe('the hash of a spec', () => {
  it('is the same for the same text, whatever the line endings and the spaces at line ends', () => {
    const text = spec();
    expect(specHash(text)).toMatch(/^[0-9a-f]{64}$/);
    expect(specHash(text.replace(/\n/g, '\r\n'))).toBe(specHash(text));
    expect(specHash(text.replace('It answers 200.', 'It answers 200.   ') + '\n\n')).toBe(specHash(text));
  });

  it('differs for any other change, even one character', () => {
    expect(specHash(spec({}, 'It answers 201.\n'))).not.toBe(specHash(spec({}, 'It answers 200.\n')));
    expect(specHash(spec({ auto_merge: 'auto_merge: false' }))).not.toBe(specHash(spec()));
  });
});

describe('the branch part taken from a title', () => {
  it('is lower case words joined by hyphens', () => {
    expect(titleSlug('Clear done tasks')).toBe('clear-done-tasks');
    expect(titleSlug('  PATCH /tasks/:id, renamed!  ')).toBe('patch-tasks-id-renamed');
    expect(titleSlug('Café über')).toBe('cafe-uber');
  });

  it('is cut at a word to 40 characters, and empty when the title has no letter or digit', () => {
    const slug = titleSlug('Let a client remove every task that is done in one call');
    expect(slug).toBe('let-a-client-remove-every-task-that-is');
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(titleSlug('!!!')).toBe('');
  });
});

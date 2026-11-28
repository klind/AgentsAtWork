import { ConfigError, readFrontMatter } from '../config/reader.js';

/** One agent definition: `agents/<role>.md` in the teampack (DESIGN.md section 7). */
export interface Agent {
  description: string;
  /**
   * Whether the agent may change files. Written here and nowhere else (decided 2026-10-03): the
   * permission travels with the prompt it belongs to.
   */
  readOnly: boolean;
  /** The role prompt: everything after the front matter. */
  prompt: string;
}

const KEYS = ['name', 'description', 'read_only'] as const;

/**
 * Validate an agent file: Markdown with YAML front matter, as strict as every other file an adopter
 * writes. `role` is the name the teampack gives it, which the file must repeat exactly.
 */
export function parseAgent(text: string, file: string, role: string): Agent {
  const { reader, root, body } = readFrontMatter(text, file);

  root.must(...KEYS);
  const name = root.string('name');
  if (name !== undefined && name !== role) root.problem('name', `expected ${role}, the role this file is named after`);
  const description = root.string('description');
  if (description !== undefined && description.trim() === '') root.problem('description', 'must not be empty');

  // No tool list in v1 (decided 2026-10-03): read_only is the one permission an agent file states.
  if (root.has('tools')) {
    root.problem('tools', 'is not an agent file setting: read_only is the only permission written here, and each harness derives its tool settings from it');
    root.stringList('tools');
  }

  // The values after `??` are never used: any problem throws below.
  const agent: Agent = { description: description ?? '', readOnly: root.boolean('read_only') ?? true, prompt: body };
  root.done(KEYS);
  if (body === '') reader.report('(body)', 'the agent has no prompt after the front matter');
  if (reader.problems.length > 0) throw new ConfigError(file, reader.problems);
  return agent;
}

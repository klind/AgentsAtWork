import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Teampack } from '../teampack/teampack.js';

/** Where the teampack's standards are left in the worktree, with the index the prompts point to. */
export const STANDARDS_DIR = join('.agent', 'standards');
export const STANDARDS_INDEX = join(STANDARDS_DIR, 'INDEX.md');

/** Where the skills of the role about to run are left in the worktree. */
export const SKILLS_DIR = join('.agent', 'skills');

/** Where the files attached to the job's issue are left in the worktree (decided 2026-11-22). */
export const ATTACHMENTS_DIR = join('.agent', 'attachments');

/**
 * Copy the files attached to the job's issue, kept under the job's folder at intake, into the
 * worktree's `.agent/attachments/`, fresh, so every session finds them where the spec says.
 */
export function leaveAttachments(worktree: string, from: string | undefined): void {
  const into = join(worktree, ATTACHMENTS_DIR);
  rmSync(into, { recursive: true, force: true });
  if (from === undefined || !existsSync(from)) return;
  cpSync(from, into, { recursive: true });
}

/** Every Markdown file under `dir`, as paths relative to it, in a stable order. */
function markdownUnder(dir: string): string[] {
  const found: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(relative(dir, path));
    }
  };
  walk(dir);
  return found;
}

/** The first `# ` heading of a Markdown file, or the file's name when it has none. */
function titleOf(path: string, name: string): string {
  const heading = /^#\s+(.+)$/m.exec(readFileSync(path, 'utf8'));
  return heading ? heading[1]!.trim() : name;
}

/**
 * Copy the teampack's `standards/` folder into the worktree's `.agent/standards/`, fresh, with an
 * `INDEX.md` that lists every file and its title (DESIGN.md section 7). Standards are always
 * loaded: every role reads the same ones. A teampack without the folder leaves none, and the prompts
 * say to read the index only when it is there.
 */
export function leaveStandards(worktree: string, teampack: Teampack): string[] {
  const into = join(worktree, STANDARDS_DIR);
  rmSync(into, { recursive: true, force: true });
  const from = join(teampack.dir, 'standards');
  if (!existsSync(from)) return [];
  cpSync(from, into, { recursive: true });
  const files = markdownUnder(from).filter((file) => file !== 'INDEX.md');
  const lines = [
    '# Standards',
    '',
    'The standards this team follows, copied from the teampack. Read the ones that bear on your task before you change anything.',
    '',
    ...files.map((file) => `- [${titleOf(join(from, file), file)}](${file.split('\\').join('/')})`),
    '',
  ];
  writeFileSync(join(into, 'INDEX.md'), lines.join('\n'));
  return files;
}

/**
 * Copy only the skills of the role about to run into `.agent/skills/`, fresh, so a reviewer never
 * sees the engineer's skills (decided 2026-09-19), and answer the index to add to the role's
 * prompt: each skill's name, its one-line description, and where its file is. Empty when the role
 * has no skills.
 */
export function leaveSkills(worktree: string, teampack: Teampack, roleName: string): string {
  const into = join(worktree, SKILLS_DIR);
  rmSync(into, { recursive: true, force: true });
  const names = teampack.roles[roleName]!.skills;
  if (names.length === 0) return '';
  mkdirSync(into, { recursive: true });
  for (const name of names) cpSync(join(teampack.dir, 'skills', name), join(into, name), { recursive: true });
  return [
    '# Skills',
    '',
    'Each skill is an instruction file for one kind of task. When your task is one of these, read the skill file first and follow it.',
    '',
    ...names.map((name) => `- ${name}: ${teampack.skills[name]!.description} Read ${join(SKILLS_DIR, name, 'SKILL.md').split('\\').join('/')}.`),
  ].join('\n');
}

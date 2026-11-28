import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadTeampack, type Teampack } from '../../src/runtime/teampack/teampack.js';
import { ATTACHMENTS_DIR, SKILLS_DIR, STANDARDS_DIR, STANDARDS_INDEX, leaveAttachments, leaveSkills, leaveStandards } from '../../src/runtime/sessions/context.js';

const EXAMPLE = loadTeampack(fileURLToPath(new URL('../../teampacks/example', import.meta.url)));

let worktree: string;
beforeEach(() => {
  worktree = mkdtempSync(join(tmpdir(), 'agentsatwork-context-'));
});

describe("the issue's attachments", () => {
  it('are copied fresh from the job folder, and none are left when the job has none', () => {
    const kept = mkdtempSync(join(tmpdir(), 'agentsatwork-attachments-'));
    writeFileSync(join(kept, 'screen.png'), 'png');
    mkdirSync(join(worktree, ATTACHMENTS_DIR), { recursive: true });
    writeFileSync(join(worktree, ATTACHMENTS_DIR, 'old.md'), 'old');

    leaveAttachments(worktree, kept);
    expect(readFileSync(join(worktree, ATTACHMENTS_DIR, 'screen.png'), 'utf8')).toBe('png');
    expect(existsSync(join(worktree, ATTACHMENTS_DIR, 'old.md'))).toBe(false);

    leaveAttachments(worktree, join(kept, 'missing'));
    expect(existsSync(join(worktree, ATTACHMENTS_DIR))).toBe(false);
  });
});

describe('the standards', () => {
  it('are copied with an index listing every file by its title', () => {
    const files = leaveStandards(worktree, EXAMPLE);
    expect(files).toEqual(['code.md', 'testing.md']);
    const index = readFileSync(join(worktree, STANDARDS_INDEX), 'utf8');
    expect(index).toContain('- [Code](code.md)');
    expect(index).toContain('- [Testing](testing.md)');
    expect(readFileSync(join(worktree, STANDARDS_DIR, 'testing.md'), 'utf8')).toContain('# Testing');
  });

  it('are copied fresh, so a file the teampack no longer has is gone', () => {
    mkdirSync(join(worktree, STANDARDS_DIR), { recursive: true });
    writeFileSync(join(worktree, STANDARDS_DIR, 'old.md'), '# Old\n');
    leaveStandards(worktree, EXAMPLE);
    expect(existsSync(join(worktree, STANDARDS_DIR, 'old.md'))).toBe(false);
  });

  it('list files in sub-folders, and a file without a heading by its path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentsatwork-teampack-'));
    mkdirSync(join(dir, 'standards', 'api'), { recursive: true });
    writeFileSync(join(dir, 'standards', 'api', 'errors.md'), 'Errors are problem details.\n');
    writeFileSync(join(dir, 'standards', 'notes.txt'), 'not a standard\n');
    const files = leaveStandards(worktree, { ...EXAMPLE, dir } as Teampack);
    expect(files).toEqual(['api/errors.md']);
    expect(readFileSync(join(worktree, STANDARDS_INDEX), 'utf8')).toContain('- [api/errors.md](api/errors.md)');
  });

  it('leave nothing when the teampack has none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentsatwork-teampack-'));
    mkdirSync(join(worktree, STANDARDS_DIR), { recursive: true });
    expect(leaveStandards(worktree, { ...EXAMPLE, dir } as Teampack)).toEqual([]);
    expect(existsSync(join(worktree, STANDARDS_DIR))).toBe(false);
  });
});

describe('the skills', () => {
  it('of the role are copied, and indexed for its prompt', () => {
    const index = leaveSkills(worktree, EXAMPLE, 'engineer');
    expect(readFileSync(join(worktree, SKILLS_DIR, 'write-migration', 'SKILL.md'), 'utf8')).toContain('# Write a migration');
    expect(index).toContain('- write-migration: Write a database schema migration when a change to the data model needs one. Read .agent/skills/write-migration/SKILL.md.');
  });

  it('of another role are removed before a role without skills runs', () => {
    leaveSkills(worktree, EXAMPLE, 'engineer');
    expect(leaveSkills(worktree, EXAMPLE, 'reviewer')).toBe('');
    expect(existsSync(join(worktree, SKILLS_DIR))).toBe(false);
  });
});

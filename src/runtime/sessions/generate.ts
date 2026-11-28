import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { git } from '../git.js';
import { renderPrompt } from '../teampack/prompts.js';
import { checkRequirements } from './requirements.js';
import { runSession, type SessionRun, type SessionSetup } from './session.js';

/** Where the foundation pass leaves the slice manifest (DESIGN.md section 15, closed 2026-11-09). */
export const MANIFEST_FILE = join('.agent', 'manifest.json');

/** Where the teampack's reference sample is copied into the worktree for the passes to read. */
export const SAMPLE_DIR = join('.agent', 'sample');

/** Which passes are done, and the commit the pass under way started from. */
const PROGRESS_FILE = join('.agent', 'generation.json');

interface Progress {
  done: string[];
  /** The slice under way: the commit it started from, and the files already changed then, which are not its. */
  current?: { pass: string; head: string; before: string[] };
}

export interface Slice {
  name: string;
  /** The folders the slice's pass may change, relative to the worktree: its code and its tests. */
  folders: string[];
  /** Earlier slices this one builds on. */
  dependsOn: string[];
}

/** The manifest is not what the runtime can run passes from. The message says what is wrong. */
export class ManifestError extends Error {}

const SLICE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Read the manifest the foundation pass wrote: `{"slices": [{name, folders, dependsOn}]}`. A slice
 * may build only on slices listed before it, since the passes run in the manifest's order, and its
 * folders must lie inside the worktree and outside `.agent/`.
 */
export function parseManifest(text: string): Slice[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ManifestError(`it is not JSON (${(error as Error).message})`);
  }
  const slices = (value as { slices?: unknown } | null)?.slices;
  if (!Array.isArray(slices) || slices.length === 0) throw new ManifestError('it needs `slices`, a list of at least one slice');

  const seen: string[] = [];
  return slices.map((entry: unknown, index) => {
    const at = `slice ${index + 1}`;
    if (typeof entry !== 'object' || entry === null) throw new ManifestError(`${at} is not an object`);
    const { name, folders, dependsOn } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !SLICE_NAME.test(name)) throw new ManifestError(`${at}: \`name\` must be lowercase letters, digits, and dashes, such as create-note`);
    if (seen.includes(name)) throw new ManifestError(`${at}: the name ${name} is used twice`);
    if (!Array.isArray(folders) || folders.length === 0 || !folders.every((folder) => typeof folder === 'string' && folder.trim() !== '')) {
      throw new ManifestError(`${name}: \`folders\` must list at least one folder`);
    }
    const cleaned = folders.map((folder: string) => normalize(folder).replace(/\/+$/, ''));
    for (const [i, folder] of cleaned.entries()) {
      if (isAbsolute(folder) || folder === '.' || folder === '..' || folder.startsWith('../')) throw new ManifestError(`${name}: the folder ${folders[i]} is not inside the repository`);
      if (folder === '.agent' || folder.startsWith('.agent/')) throw new ManifestError(`${name}: the folder ${folders[i]} is under .agent/, which is never committed`);
    }
    if (!Array.isArray(dependsOn) || !dependsOn.every((other) => typeof other === 'string')) throw new ManifestError(`${name}: \`dependsOn\` must be a list of slice names, empty when it builds on none`);
    for (const other of dependsOn as string[]) {
      if (!seen.includes(other)) throw new ManifestError(`${name}: it depends on ${other}, which is not a slice listed before it`);
    }
    seen.push(name);
    return { name, folders: cleaned, dependsOn: dependsOn as string[] };
  });
}

/** The changed files that lie outside every one of the folders. */
export function outsideFolders(files: readonly string[], folders: readonly string[]): string[] {
  return files.filter((file) => !folders.some((folder) => file === folder || file.startsWith(`${folder}/`)));
}

export interface GenerateRequest extends SessionSetup {
  /** The job's name. */
  job: string;
  /** The spec's text, as the person wrote it. */
  spec: string;
  branch: string;
  /** Called each time a pass is done, with its name: `foundation`, `slice:<name>`, `tests`, `finalize`. */
  onPass?: (pass: string) => Promise<void>;
}

export interface GenerateOutcome {
  /** The sessions that ran, in order. The last one is where a failure happened, if one did. */
  passes: SessionRun[];
  /** Every pass is done. */
  completed: boolean;
  /** Set when the sessions ran without an error but the work cannot go on: the reason the job parks. */
  fault?: string;
}

/**
 * Generating a new service or module in passes (DESIGN.md section 2): the foundation, which reads
 * the reference sample and the spec, writes the shared parts, and ends with the slice manifest; then
 * one pass per slice, in the manifest's order, each writing its code and its tests and held to its
 * folders; then the test-engineer's tests pass; then finalize, which wires the slices in.
 *
 * Restartable from what is on disk: the passes that are done are kept in `.agent/generation.json`
 * and are not run again, and a pass that was cut off runs again in a fresh session.
 */
export async function runGenerate(request: GenerateRequest, signal?: AbortSignal): Promise<GenerateOutcome> {
  const passes: SessionRun[] = [];
  const progressFile = join(request.worktree, PROGRESS_FILE);
  const progress: Progress = existsSync(progressFile) ? (JSON.parse(readFileSync(progressFile, 'utf8')) as Progress) : { done: [] };
  const save = () => writeFileSync(progressFile, `${JSON.stringify(progress, null, 2)}\n`);
  const base = { job: request.job, branch: request.branch, spec: request.spec, sample_dir: SAMPLE_DIR, manifest_file: MANIFEST_FILE };

  const run = async (label: string, roleName: string, prompt: string, resumeSessionId?: string): Promise<SessionRun> => {
    const ran = await runSession(request, { label, roleName, prompt, ...(resumeSessionId === undefined ? {} : { resumeSessionId }) }, signal);
    passes.push(ran);
    return ran;
  };
  const finished = async (pass: string): Promise<void> => {
    progress.done.push(pass);
    delete progress.current;
    save();
    await request.onPass?.(pass);
  };
  const failed = (fault?: string): GenerateOutcome => ({ passes, completed: false, ...(fault === undefined ? {} : { fault }) });

  const engineer = request.teampack.phases.generate;
  const manifestFile = join(request.worktree, MANIFEST_FILE);
  const readManifest = (): Slice[] => {
    if (!existsSync(manifestFile)) throw new ManifestError(`there is no file at ${MANIFEST_FILE}`);
    return parseManifest(readFileSync(manifestFile, 'utf8'));
  };

  // The foundation, and the manifest it ends with. One that cannot be read is asked for once more
  // in the same session, then the job parks, as an unreadable verdict does.
  if (!progress.done.includes('foundation')) {
    let ran = await run('foundation', engineer, renderPrompt('foundation', request.teampack.prompts.foundation, base));
    if (ran.result.isError) return failed();
    try {
      readManifest();
    } catch (error) {
      if (!(error instanceof ManifestError)) throw error;
      const again =
        `The slice manifest at \`${MANIFEST_FILE}\` cannot be used: ${error.message}. ` +
        'Write it again in the shape you were given, and change nothing else.';
      const retry = await run('foundation-manifest', engineer, again, ran.result.sessionId || undefined);
      if (retry.result.isError) return failed();
      ran = retry;
      try {
        readManifest();
      } catch (second) {
        if (!(second instanceof ManifestError)) throw second;
        return failed(`the slice manifest could not be used, twice: ${second.message}`);
      }
    }
    // A greenfield job has no plan step, so the foundation writes the plan's numbered Requirements
    // for the reviewer to tick off, checked here as the plan step's are (decided 2026-11-21).
    const checked = await checkRequirements(request.worktree, (prompt) => run('foundation-requirements', engineer, prompt, ran.result.sessionId || undefined));
    if (!checked.ok) return failed(checked.fault);
    await finished('foundation');
  }

  const slices = readManifest();
  for (const slice of slices) {
    const pass = `slice:${slice.name}`;
    if (progress.done.includes(pass)) continue;
    // A pass that was cut off keeps where it started, so what it changed is still known. Work an
    // earlier pass left uncommitted is not this slice's.
    if (progress.current?.pass !== pass) {
      const head = (await git(request.worktree, ['rev-parse', 'HEAD'])).trim();
      progress.current = { pass, head, before: await changedSince(request.worktree, head) };
      save();
    }
    const { head, before } = progress.current!;
    const changed = async () => (await changedSince(request.worktree, head)).filter((file) => !before.includes(file));

    const values = { ...base, slice: slice.name, folders: slice.folders.map((folder) => `\`${folder}\``).join(', '), depends_on: slice.dependsOn.join(', ') || 'none' };
    const ran = await run(`slice-${slice.name}`, engineer, renderPrompt('slice', request.teampack.prompts.slice, values));
    if (ran.result.isError) return failed();

    // Held to its folders (decided 2026-11-09): once sent back with the list, then the job parks.
    let outside = outsideFolders(await changed(), slice.folders);
    if (outside.length > 0) {
      const again =
        `This pass may change files only under ${values.folders}, and it changed ${outside.map((file) => `\`${file}\``).join(', ')}. ` +
        'Move that work into the slice\'s folders, or undo it and leave shared wiring to the finalize pass. Commit when done.';
      const retry = await run(`slice-${slice.name}-scope`, engineer, again, ran.result.sessionId || undefined);
      if (retry.result.isError) return failed();
      outside = outsideFolders(await changed(), slice.folders);
      if (outside.length > 0) return failed(`the ${slice.name} slice changed files outside its folders twice: ${outside.slice(0, 5).join(', ')}`);
    }
    await finished(pass);
  }

  for (const pass of ['tests', 'finalize'] as const) {
    if (progress.done.includes(pass)) continue;
    const roleName = pass === 'tests' ? request.teampack.phases.tests : engineer;
    const ran = await run(pass, roleName, renderPrompt(pass, request.teampack.prompts[pass], base));
    if (ran.result.isError) return failed();
    await finished(pass);
  }
  return { passes, completed: true };
}

/** Every file changed since `head`, committed or not, new files included. `.agent/` is ignored by git, so never listed. */
async function changedSince(worktree: string, head: string): Promise<string[]> {
  const changed = (await git(worktree, ['diff', '--name-only', head])).split('\n');
  const added = (await git(worktree, ['ls-files', '--others', '--exclude-standard'])).split('\n');
  return [...new Set([...changed, ...added].map((file) => file.trim()).filter((file) => file !== ''))];
}

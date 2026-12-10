import { describe, expect, it } from 'vitest';
import type { Finding, LedgerEntry } from './api';
import { codeSpans } from './code-spans';
import { splitDiff } from './diff';
import { span, took } from './format';
import { timeSplit } from './time-split';
import { budgetNote, checkSaid, describedSaid, disagreementOf, handOverReason, lastExplanation, parkReason, timeline, workSaid } from './ledger';
import { loopCard } from './loops';
import { settingGroups } from './settings';
import { progressOf, stagesOf } from './stages';
import { isWorking, stateName, stateTone } from './states';

/** What the dashboard reads out of the runtime's answers, ported from the pages it embedded before (2026-11-28). */

let seq = 0;
const entry = (kind: LedgerEntry['kind'], fields: Partial<LedgerEntry> = {}): LedgerEntry => ({ seq: ++seq, at: '2026-11-28T15:06:00Z', kind, eventType: null, from: null, to: null, detail: {}, ...fields });

describe('a diff split per file', () => {
  it('numbers each line on both sides, and keeps the path of a new file', () => {
    const diff = ['diff --git a/a.ts b/a.ts', 'index 1..2 100644', '--- a/a.ts', '+++ b/a.ts', '@@ -3,2 +3,2 @@', ' keep', '-old', '+new', 'diff --git a/n.ts b/n.ts', 'new file mode 100644', '--- /dev/null', '+++ b/n.ts', '@@ -0,0 +1 @@', '+hello'].join('\n');
    const files = splitDiff(diff);
    expect(files.map((file) => file.path)).toEqual(['a.ts', 'n.ts']);
    expect(files[0]!.rows).toEqual([
      { kind: 'hunk', oldLine: null, newLine: null, text: '@@ -3,2 +3,2 @@' },
      { kind: 'same', oldLine: 3, newLine: 3, text: 'keep' },
      { kind: 'del', oldLine: 4, newLine: null, text: 'old' },
      { kind: 'add', oldLine: null, newLine: 4, text: 'new' },
    ]);
    expect(files[1]!.rows[1]).toEqual({ kind: 'add', oldLine: null, newLine: 1, text: 'hello' });
  });

  it('says a binary file is one, and finds no file in an empty diff', () => {
    expect(splitDiff('diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ')[0]!.rows).toEqual([{ kind: 'hunk', oldLine: null, newLine: null, text: 'A binary file.' }]);
    expect(splitDiff('')).toEqual([]);
  });
});

describe('the timeline', () => {
  it('puts each piece of work under the state change its effect id names', () => {
    const received = entry('JobReceived');
    const moved = entry('Transition', { from: 'Received', to: 'PreparingWorktree' });
    const preflight = entry('EffectExecuted', { detail: { kind: 'preflight', effect: 'job:1:0' } });
    const worktree = entry('EffectExecuted', { detail: { kind: 'worktree', effect: 'job:2:0' } });
    const unknown = entry('EffectFailed', { detail: { kind: 'odd', effect: 'nonsense' } });
    expect(timeline([received, preflight, moved, worktree, unknown])).toEqual([
      { change: received, work: [preflight] },
      { change: moved, work: [worktree, unknown] },
    ]);
  });

  it("shows the park's latest explanation only while it follows the park", () => {
    const park = entry('Transition', { from: 'Generating', to: 'NeedsHuman' });
    const triage = entry('EffectExecuted', { detail: { kind: 'triage', triage: { headline: 'Stopped by a restart', summary: 'Exit 143.' } } });
    expect(lastExplanation([entry('JobReceived'), park, triage])).toEqual(triage.detail);
    expect(lastExplanation([entry('JobReceived'), triage, park])).toBeNull();
    expect(lastExplanation([entry('JobReceived')])).toBeNull();
  });
});

describe('a piece of work in words', () => {
  it('counts a review round\'s findings, names its sessions with their cost, and marks a failure', () => {
    const review = entry('EffectExecuted', { detail: { kind: 'review', round: 2, findings: { reviewer: [{}, {}], security: [{}] }, sessions: [{ label: 'review', transcriptPath: '/t', costUsd: 0.5 }] } });
    expect(workSaid(review)).toEqual({ words: 'review round 2: 3 findings review, $0.50', bad: false, links: [] });
    expect(workSaid(entry('EffectFailed', { detail: { kind: 'push', error: 'rejected' } }))).toMatchObject({ words: 'push failed: rejected', bad: true });
  });

  it("says what became of the pull request's description", () => {
    expect(describedSaid({ stopped: 'a person edited it' })).toEqual({ failed: true, words: 'no longer updated: a person edited it' });
    expect(describedSaid({ unchanged: true, resumed: true })).toEqual({ failed: false, words: 'unchanged, updated again since its part was put back' });
    expect(describedSaid({ described: true })).toEqual({ failed: false, words: 'updated' });
  });

  it('says what a check after the merge found, with links, and that one which could not run failed', () => {
    expect(checkSaid({ kind: 'flaky-tests', gaveUp: 'no CI runs' })).toEqual({ failed: true, words: 'could not run: no CI runs', links: [] });
    expect(checkSaid({ kind: 'flaky-tests', flaky: ['a'], issues: [{ scope: 'a', filed: 9, url: 'https://x/9' }] })).toEqual({ failed: false, words: '1 flaky test', links: [{ label: 'a: filed issue #9', url: 'https://x/9' }] });
    expect(checkSaid({ kind: 'slow-tests', slow: [], timed: [1, 2] }).words).toBe('2 timed, none over its limit');
  });
});

describe('a state as the dashboard shows it', () => {
  it('is red when it needs a person, green when merged, and gray while in progress', () => {
    expect([stateName('NeedsHuman'), stateTone('NeedsHuman')]).toEqual(['Needs a person', 'bad']);
    expect(stateTone('Merged')).toBe('good');
    expect(stateTone('Implementing')).toBe('idle');
    expect(stateName('SomethingNew')).toBe('SomethingNew');
  });

  it('turns while the runtime works on the job, and not while it waits on a person or has ended', () => {
    expect(['Implementing', 'AwaitingCi', 'Reviewing'].map((state) => isWorking(state))).toEqual([true, true, true]);
    expect(['NeedsHuman', 'AwaitingApproval', 'Merged', 'Cancelled'].map((state) => isWorking(state))).toEqual([false, false, false, false]);
    // A dry run ends waiting on CI for a pull request that was never opened.
    expect(isWorking('AwaitingCi', true)).toBe(false);
  });
});

describe('the settings page', () => {
  it('puts the plain settings first, then one group per section, each row named by its path', () => {
    const groups = settingGroups({
      dry_run: false,
      repos: ['acme/api', 'acme/web'],
      forge: { kind: 'github', coder: 'coder-bot' },
      people: [{ email: 'dana@acme.example', github: 'dana' }, { email: 'eli@acme.example', weekly: { day: 'monday' } }],
      notify: null,
      session_env: [],
    });
    expect(groups).toEqual([
      {
        name: null,
        rows: [
          { key: 'dry_run', value: 'false' },
          { key: 'repos', value: 'acme/api, acme/web' },
          { key: 'notify', value: '(empty)' },
          { key: 'session_env', value: '(none)' },
        ],
      },
      { name: 'forge', rows: [{ key: 'kind', value: 'github' }, { key: 'coder', value: 'coder-bot' }] },
      {
        name: 'people',
        rows: [],
        table: {
          columns: ['email', 'github', 'weekly.day'],
          rows: [
            ['dana@acme.example', 'dana', ''],
            ['eli@acme.example', '', 'monday'],
          ],
        },
      },
    ]);
  });
});

describe('the teampack page', () => {
  it("shows named entries, such as a teampack's roles, as a table with their name first", () => {
    const groups = settingGroups({ roles: { engineer: { model: 'opus', skills: ['write-migration'] }, reviewer: { model: 'fable', skills: [] } } });
    expect(groups).toEqual([
      {
        name: 'roles',
        rows: [],
        table: {
          columns: ['name', 'model', 'skills'],
          rows: [
            ['engineer', 'opus', 'write-migration'],
            ['reviewer', 'fable', '(none)'],
          ],
        },
      },
    ]);
  });
});

describe('the stage bar', () => {
  const labels = (approvalRequired: boolean) => stagesOf({ approvalRequired }).map((stage) => stage.label);

  it('has the Approval stage only when the job asks for approval', () => {
    expect(labels(true)).toContain('Approval');
    expect(labels(false)).not.toContain('Approval');
  });

  it('places a working job at the stage of its state, a loop within one stage', () => {
    const at = (state: string) => labels(true)[progressOf({ state, approvalRequired: true }, []).at];
    expect(at('Implementing')).toBe('Implement');
    expect(at('Fixing')).toBe('Review');
    expect(at('FixingCi')).toBe('CI and review');
    expect(progressOf({ state: 'Merged', approvalRequired: false }, [])).toEqual({ at: labels(false).length - 1, how: 'done', furthest: labels(false).length - 1 });
  });

  it('keeps the furthest stage reached when the job loops back to an earlier one', () => {
    const ledger = [entry('Transition', { from: 'BuildGate', to: 'Reviewing' }), entry('Transition', { from: 'Fixing', to: 'BuildGate' })];
    const back = progressOf({ state: 'BuildGate', approvalRequired: false }, ledger);
    expect([labels(false)[back.at], labels(false)[back.furthest], back.how]).toEqual(['Build', 'Review', 'working']);
  });

  it('places a parked or cancelled job at the stage it left, read from the ledger', () => {
    const ledger = [entry('Transition', { from: 'Implementing', to: 'Reviewing' }), entry('Transition', { from: 'Reviewing', to: 'NeedsHuman' })];
    const parked = progressOf({ state: 'NeedsHuman', approvalRequired: false }, ledger);
    expect([labels(false)[parked.at], parked.how]).toEqual(['Review', 'parked']);
    expect(progressOf({ state: 'Cancelled', approvalRequired: false }, [entry('Transition', { from: 'AwaitingCi', to: 'Cancelled' })]).how).toBe('cancelled');
  });
});

describe('took', () => {
  const start = '2026-11-29T10:00:00Z';

  it('writes how long a job ran in the two largest units that fit', () => {
    expect(took(start, '2026-11-29T10:00:40Z')).toBe('40 s');
    expect(took(start, '2026-11-29T10:12:00Z')).toBe('12 min');
    expect(took(start, '2026-11-29T12:00:00Z')).toBe('2 h');
    expect(took(start, '2026-11-29T12:05:00Z')).toBe('2 h 5 min');
    expect(took(start, '2026-12-02T14:00:00Z')).toBe('3 d 4 h');
  });

  it('counts to now for a job that has not ended', () => {
    expect(took(start, null, Date.parse('2026-11-29T10:30:00Z'))).toBe('30 min');
  });
});

describe('code spans', () => {
  it('takes the backticks off a code span and keeps a lone backtick as written', () => {
    expect(codeSpans('No filings under `tests/fixtures/`. See `a.ts`')).toEqual([
      { code: false, text: 'No filings under ' },
      { code: true, text: 'tests/fixtures/' },
      { code: false, text: '. See ' },
      { code: true, text: 'a.ts' },
    ]);
    expect(codeSpans('one ` alone')).toEqual([{ code: false, text: 'one ` alone' }]);
  });
});

describe('a disagreement park', () => {
  const finding = (id: string): Finding => ({
    id, role: 'reviewer', round: 1, file: 'a.ts', line: null, severity: 'major', title: `title ${id}`, detail: '',
    status: 'open', answer: 'declined', answerReason: `engineer ${id}`, declines: 2, reply: `reviewer ${id}`, followUp: null,
  });
  const findings = [finding('reviewer-1-1'), finding('reviewer-1-2'), finding('reviewer-1-3')];
  const park = (about: string) => entry('Transition', { from: 'Fixing', to: 'NeedsHuman', detail: { event: { type: 'PersonNeeded', about, reason: 'long' } } });

  it('names the findings the fix that parked the job declined again, in its order', () => {
    const ledger = [park('disagreement'), entry('EffectExecuted', { detail: { kind: 'fix', declinedAgain: ['reviewer-1-3', 'reviewer-1-1'] } })];
    expect(disagreementOf(ledger, findings)?.map((one) => one.id)).toEqual(['reviewer-1-3', 'reviewer-1-1']);
  });

  it('is nothing for another park, or for a disagreement from before the last park', () => {
    expect(disagreementOf([park('cap'), entry('EffectExecuted', { detail: { declinedAgain: ['reviewer-1-1'] } })], findings)).toBeNull();
    const earlier = [park('disagreement'), entry('EffectExecuted', { detail: { declinedAgain: ['reviewer-1-1'] } }), entry('Transition', { from: 'NeedsHuman', to: 'Fixing' }), park('cap')];
    expect(disagreementOf(earlier, findings)).toBeNull();
  });
});

describe('a park', () => {
  const budget = { job_cost_usd: 25, job_hours: 6, job_tokens: 8_000_000, job_turns: 1500 };
  const park = (eventType: string, event: Record<string, unknown> = {}, reason = 'why') =>
    entry('Transition', { eventType, from: 'Implementing', to: 'NeedsHuman', detail: { event: { type: eventType, ...event }, reason } });

  it('shows on the timeline why it happened, for every kind of park, and only at the park itself', () => {
    expect(parkReason(park('BudgetExceeded', { cap: 'job_cost_usd' }, 'budget used up: cost, $25.10 of $25.00'))).toBe('budget used up: cost, $25.10 of $25.00');
    expect(parkReason(park('ReviewRoundCompleted', { fixable: 1 }, 'cap reached: review_rounds'))).toBe('cap reached: review_rounds');
    expect(parkReason(entry('Transition', { eventType: 'AutoMergeLabelAdded', from: 'NeedsHuman', to: 'NeedsHuman', detail: { reason: 'why' } }))).toBeNull();
    expect(parkReason(entry('Transition', { from: 'AwaitingCi', to: 'WaitingOnBase', detail: { reason: 'the base is red' } }))).toBeNull();
  });

  it('shows on the timeline why a person merges, only where the merge was handed over', () => {
    const reason = 'it changes files that a person must merge: infra/README.md';
    expect(handOverReason(entry('Transition', { eventType: 'HumanMergeRequired', from: 'ReadyToMerge', to: 'HumanDriven', detail: { reason } }))).toBe(reason);
    expect(handOverReason(entry('Transition', { eventType: 'QuestionAsked', from: 'HumanDriven', to: 'HumanDriven', detail: { reason } }))).toBeNull();
    expect(handOverReason(entry('Transition', { eventType: 'HumanMergeRequired', from: 'ReadyToMerge', to: 'HumanDriven', detail: {} }))).toBeNull();
    expect(handOverReason(park('BudgetExceeded', {}, 'budget used up'))).toBeNull();
  });

  it('says on the Cost card which level of the budget is used up, only when the last park was on the budget', () => {
    const note = (cap: string) => budgetNote([park('BudgetExceeded', { cap, budget })]);
    expect(note('job_cost_usd')).toBe('Stopped: budget of $25.00 used up. Resume gives a full new budget.');
    expect(note('job_hours')).toContain('budget of 6 hours used up');
    expect(note('job_tokens')).toContain('budget of 8.0M tokens used up');
    expect(note('job_turns')).toContain('budget of 1,500 turns used up');
    expect(budgetNote([park('BudgetExceeded', { cap: 'job_cost_usd' })])).toBe('Stopped: budget used up. Resume gives a full new budget.');
    expect(budgetNote([park('BudgetExceeded', { cap: 'job_cost_usd', budget }), park('Fault')])).toBeNull();
    expect(budgetNote([entry('JobReceived')])).toBeNull();
  });
});

describe('the Loops card', () => {
  const loop = (name: string, used: number, limit: number | null) => ({ name, used, limit });
  const stop = (name?: string) => entry('Transition', { from: 'Reviewing', to: 'NeedsHuman', detail: name ? { loop: name } : {} });

  it('shows the loop nearest its limit, and says so when none has run', () => {
    expect(loopCard({ state: 'Reviewing' }, [loop('review_rounds', 6, 10), loop('build_repairs', 7, 100), loop('ci_fixes', 0, 4)], [])).toEqual({ value: '6 of 10', note: 'review rounds', stopped: false });
    expect(loopCard({ state: 'Reviewing' }, [loop('review_rounds', 0, 10)], [])).toEqual({ value: '0', note: 'no repeats yet', stopped: false });
    expect(loopCard({ state: 'Merged' }, [loop('review_rounds', 3, null), loop('ci_fixes', 1, null)], [])).toEqual({ value: '3', note: 'review rounds', stopped: false });
  });

  it('names the loop that stopped the job, only while that is why it waits', () => {
    const loops = [loop('review_rounds', 10, 10), loop('conflict_resolutions', 2, 2)];
    expect(loopCard({ state: 'NeedsHuman' }, loops, [stop('conflict_resolutions')])).toEqual({ value: '2 of 2', note: 'Stopped: 2 of 2 merge conflicts used. Resume counts from zero again.', stopped: true });
    expect(loopCard({ state: 'NeedsHuman' }, loops, [stop('review_rounds'), stop()]).stopped).toBe(false);
    expect(loopCard({ state: 'Reviewing' }, loops, [stop('review_rounds')]).stopped).toBe(false);
  });
});

describe('where the time went', () => {
  const at = (minute: number) => new Date(Date.parse('2026-11-29T15:00:00Z') + minute * 60_000).toISOString();
  const move = (minute: number, from: string, to: string) => entry('Transition', { at: at(minute), from, to });

  it('groups the states into stretches, a round per review, and ends at the merge', () => {
    const ledger = [
      entry('JobReceived', { at: at(0), to: 'Received' }),
      move(1, 'Received', 'PreparingWorktree'),
      move(2, 'PreparingWorktree', 'Implementing'),
      move(10, 'Implementing', 'BuildGate'),
      move(12, 'BuildGate', 'Reviewing'),
      move(14, 'Reviewing', 'Fixing'),
      move(16, 'Fixing', 'Reviewing'),
      move(17, 'Reviewing', 'OpeningPullRequest'),
      move(18, 'OpeningPullRequest', 'AwaitingCi'),
      move(23, 'AwaitingCi', 'Merging'),
      move(30, 'Merging', 'Merged'),
    ];
    const split = timeSplit({ createdAt: at(0), endedAt: at(30) }, ledger);
    expect(split.segments.map((segment) => [segment.kind, segment.round, (segment.end - segment.start) / 60_000])).toEqual([
      ['working', null, 12],
      ['review', 1, 2],
      ['working', null, 2],
      ['review', 2, 1],
      ['working', null, 1],
      ['ci', null, 5],
      ['merge', null, 7],
    ]);
    expect(split.totals).toEqual({ working: 15 * 60_000, review: 3 * 60_000, ci: 5 * 60_000, person: 0, merge: 7 * 60_000 });
  });

  it('runs a live job to now, and counts a park as time on a person', () => {
    const ledger = [entry('JobReceived', { at: at(0), to: 'Received' }), move(1, 'Received', 'Implementing'), move(4, 'Implementing', 'NeedsHuman')];
    const split = timeSplit({ createdAt: at(0), endedAt: null }, ledger, Date.parse(at(10)));
    expect(split.segments.map((segment) => [segment.kind, (segment.end - segment.start) / 60_000])).toEqual([
      ['working', 4],
      ['person', 6],
    ]);
  });

  it('writes a length to the second under an hour', () => {
    expect([span(3_000), span(293_000), span(240_000), span(7_500_000)]).toEqual(['3 s', '4 min 53 s', '4 min', '2 h 5 min']);
  });
});

/**
 * The page of one job on the dashboard (DESIGN.md section 14, item 5, decided 2026-11-21), embedded
 * in the runtime with no build step, like the job list:
 *
 * - the timeline: the state changes as the main line, the work each one did folded under it; a
 *   session row opens its transcript, a review row its round; parks and failures always open;
 * - the review: "Round 1", "Round 2", ... and "Now". A round shows the code as that round saw it,
 *   with its findings on their lines, the engineer's answer to each, and each reviewer's word on
 *   every requirement; "Now" shows the current code, live, with no notes;
 * - the sessions: each transcript one line per step with the whole input and output on a click,
 *   and a chart of the context each model call read.
 *
 * It reads `GET /jobs/:id`, `GET /jobs/:id/diff`, and `GET /jobs/:id/sessions/:n/transcript`, and
 * refreshes while the job runs. Every value is written with `textContent`, never as markup, so
 * nothing a spec, a diff, or a transcript contains can run in the page. String.raw keeps the
 * script's backslashes as written.
 */
export const JOB_PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Job</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #888; --add: #2a7d2a22; --del: #b0303022; --note: #c9a22722; --bad: #b03030; --good: #2a7d2a; --bar: #4a78c2; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px 16px; }
  main { max-width: 1100px; margin: 0 auto; }
  a { color: inherit; }
  h1 { font-size: 18px; margin: 8px 0 4px; }
  h2 { font-size: 15px; margin: 28px 0 8px; }
  h3 { font-size: 14px; margin: 16px 0 6px; }
  p, .muted { color: var(--muted); }
  p { margin: 0 0 8px; }
  code, pre, .mono { font: 12px/1.45 ui-monospace, monospace; }
  pre { white-space: pre-wrap; word-break: break-word; margin: 6px 0; padding: 8px; border: 1px solid var(--line); border-radius: 4px; max-height: 480px; overflow: auto; }
  button { font: inherit; margin: 0 6px 6px 0; }
  button[aria-pressed="true"] { font-weight: 600; }
  .scroll { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; vertical-align: top; padding: 4px 10px 4px 0; border-bottom: 1px solid var(--line); }
  th { color: var(--muted); font-weight: 500; }
  details { margin: 2px 0; }
  summary { cursor: pointer; }
  .group { margin: 6px 0 10px; }
  .group > .head { font-weight: 500; }
  .work { margin-left: 18px; }
  .failed, .bad { color: var(--bad); }
  .good { color: var(--good); }
  .message { margin: 8px 0; white-space: pre-wrap; }
  .file { margin: 14px 0 4px; font-weight: 600; }
  .diff { border-collapse: collapse; width: 100%; }
  .diff td { border: 0; padding: 0 8px; white-space: pre-wrap; word-break: break-all; }
  .diff td.n { color: var(--muted); text-align: right; width: 1%; white-space: nowrap; user-select: none; }
  .diff tr.add { background: var(--add); }
  .diff tr.del { background: var(--del); }
  .diff tr.hunk td { color: var(--muted); }
  .note { background: var(--note); border-left: 3px solid #c9a227; padding: 6px 10px; margin: 4px 0; font: 13px/1.45 system-ui, sans-serif; white-space: normal; }
  .explained { border-left: 3px solid var(--bar); padding: 4px 12px; margin: 8px 0 12px; }
  .explained ol { margin: 6px 0; padding-left: 22px; }
  .explained li { margin: 4px 0; }
  svg { display: block; max-width: 100%; }
</style>
</head>
<body>
<main>
  <a href="/dashboard">All jobs</a>
  <h1 id="title">Loading.</h1>
  <p id="facts"></p>
  <p id="reason"></p>
  <div id="explanation"></div>
  <div id="actions"></div>
  <p id="status"></p>
  <div id="follow-ups"></div>

  <h2>Timeline</h2>
  <div id="timeline"></div>

  <h2 id="review-heading">Review</h2>
  <div id="rounds"></div>
  <div id="round"></div>

  <h2>Sessions</h2>
  <div class="scroll"><table>
    <thead><tr><th>#</th><th>Session</th><th>Role</th><th>Tool</th><th>Started</th><th>Cost</th><th>Turns</th><th></th></tr></thead>
    <tbody id="sessions"></tbody>
  </table></div>
  <div id="transcript"></div>
</main>
<script>
  const id = decodeURIComponent(location.pathname.split('/').pop());
  const $ = (name) => document.getElementById(name);
  let data = null;
  let shownLedger = -1;
  let selected = null;
  let openSession = null;
  let shownSteps = -1;

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }

  function time(iso) {
    return iso ? new Date(iso).toLocaleString() : '';
  }

  function money(value) {
    return typeof value === 'number' ? '$' + value.toFixed(2) : '';
  }

  // A link only to an address on the web, never to anything a value could smuggle in.
  function link(text, href) {
    if (typeof href !== 'string' || !/^https:\/\//.test(href)) return el('span', text);
    const a = el('a', text);
    a.href = href;
    a.rel = 'noreferrer';
    return a;
  }

  async function getJson(path) {
    const response = await fetch(path);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || body.why || ('answered ' + response.status));
    return body;
  }

  // ---- The job, its timeline, and its sessions, refreshed while it runs.

  async function refresh() {
    try {
      data = await getJson('/jobs/' + encodeURIComponent(id));
      header();
      followUps();
      if (data.ledger.length !== shownLedger) {
        shownLedger = data.ledger.length;
        timeline();
        roundButtons();
        sessions();
      }
      $('status').textContent = '';
    } catch (error) {
      $('status').textContent = 'Cannot read the job: ' + error.message;
    }
  }

  function header() {
    const job = data.job;
    document.title = job.name;
    $('title').textContent = job.name + ': ' + job.state;
    const facts = $('facts');
    facts.replaceChildren(el('span', job.repo + ', ' + job.flow + ', ' + money(job.spend.costUsd) + ', ' + job.spend.turns + ' turns, updated ' + time(job.updatedAt)));
    if (data.pullRequest) facts.append(el('span', ', '), link('pull request #' + data.pullRequest.number, data.pullRequest.url));
    // Whose agent logins run the job, fixed when it was taken (setup decision 14).
    facts.append(el('span', job.person ? ', on the agent logins of ' + job.person : ", on nobody's agent logins: it was made before people were kept"));
    $('reason').textContent = job.reason || '';
    // While the job waits, what its park's triage said to do (decided 2026-11-21).
    const said = job.state === 'NeedsHuman' ? lastExplanation() : null;
    $('explanation').replaceChildren(...(said ? [explained(said)] : []));
    const actions = $('actions');
    actions.replaceChildren();
    const ended = job.state === 'Merged' || job.state === 'Cancelled';
    if (job.state === 'AwaitingApproval') actions.append(button('Approve', 'approve'), button('Decline', 'decline'));
    if (job.state === 'NeedsHuman') actions.append(button('Resume', 'resume'));
    if (!ended) actions.append(button('Cancel', 'cancel'));
  }

  function button(label, action) {
    const element = el('button', label);
    element.addEventListener('click', async () => {
      const name = data.job.name;
      if (action === 'cancel' && !confirm('Cancel ' + name + '? A running session is stopped at once.')) return;
      if (action === 'decline' && !confirm('Decline ' + name + '? The job ends, and its branch stays on this machine only.')) return;
      element.disabled = true;
      const response = await fetch('/jobs/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
      if (!response.ok) $('status').textContent = label + ' ' + name + ': ' + ((await response.json()).why || response.status);
      shownLedger = -1;
      refresh();
    });
    return element;
  }

  // ---- The findings nobody fixed, once the job merged (decided 2026-11-21): each filed as an
  // issue that starts a job, with an optional note, or dismissed. Drawn again only when a decision
  // changes, so a note being written is not wiped by the refresh.

  let shownFollowUps = null;

  function followUps() {
    const box = $('follow-ups');
    const unfixed = data.job.state === 'Merged' ? data.findings.filter((finding) => finding.status === 'open' || finding.answer === 'declined') : [];
    const key = JSON.stringify(unfixed.map((finding) => [finding.id, finding.followUp]));
    if (key === shownFollowUps) return;
    shownFollowUps = key;
    if (unfixed.length === 0) return box.replaceChildren();
    const waiting = unfixed.filter((finding) => !finding.followUp || finding.followUp.decision === 'filing').length;
    box.replaceChildren(
      el('h2', 'Findings nobody fixed'),
      el('p', waiting === 0 ? 'Each one is decided.' : waiting + ' of ' + unfixed.length + ' wait for a decision. Filing one starts a job that fixes it; dismissing one says it is not worth it.'),
      ...unfixed.map(followUpRow),
    );
  }

  function followUpRow(finding) {
    const row = el('div', null, 'group');
    const where = finding.line === null ? finding.file : finding.file + ':' + finding.line;
    row.append(el('div', finding.severity + '  ' + finding.title + '  (' + where + ', ' + finding.id + ')', 'head'));
    const facts = el('details', null, 'work');
    facts.append(el('summary', finding.answer === 'declined' ? 'Declined by the engineer: ' + (finding.answerReason || '') : 'Left open: below the severity the engineer fixes'));
    facts.append(el('div', finding.detail, 'message'));
    row.append(facts);
    const decision = finding.followUp;
    const act = el('div', null, 'work');
    if (decision && decision.decision === 'filed') {
      act.append(el('span', 'Filed ' + time(decision.at) + ' as '), link('issue #' + decision.issue, decision.url));
    } else if (decision && decision.decision === 'dismissed') {
      act.append(el('span', 'Dismissed ' + time(decision.at) + '. '), followUpButton('Bring back', finding, 'undismiss'));
    } else if (decision && decision.decision === 'filing') {
      act.append(el('span', 'Being filed since ' + time(decision.at) + '.'));
    } else {
      const note = el('textarea');
      note.rows = 2;
      note.maxLength = 4000;
      note.placeholder = 'Optional note for the job, such as what to leave alone';
      note.style.width = '100%';
      act.append(note, el('br'), followUpButton('File and start as job', finding, 'file', note), followUpButton('Dismiss', finding, 'dismiss'));
    }
    row.append(act);
    return row;
  }

  function followUpButton(label, finding, action, note) {
    const element = el('button', label);
    element.addEventListener('click', async () => {
      if (action === 'file' && !confirm('File ' + finding.id + ' as an issue assigned to the coder? A job starts on it, and spends money.')) return;
      element.disabled = true;
      const path = '/jobs/' + encodeURIComponent(id) + '/findings/' + encodeURIComponent(finding.id) + '/' + action;
      const response = await fetch(path, { method: 'POST', ...(note ? { body: JSON.stringify({ note: note.value }) } : {}) });
      // A refusal is left on the page, and the note with it; the refresh would wipe the message.
      if (!response.ok) {
        $('status').textContent = label + ' ' + finding.id + ': ' + ((await response.json()).error || response.status);
        element.disabled = false;
        return;
      }
      shownFollowUps = null;
      refresh();
    });
    return element;
  }

  // The state changes as the main line. Each piece of work belongs to the state change that queued
  // it, which its effect id names: <job>:<version>:<index>, the version counting the job's arrival
  // and every state change.
  function timeline() {
    const changes = data.ledger.filter((entry) => entry.kind === 'JobReceived' || entry.kind === 'Transition');
    const work = new Map();
    for (const entry of data.ledger) {
      if (!entry.kind.startsWith('Effect')) continue;
      const version = Number(String(entry.detail.effect || '').split(':')[1]);
      const key = Number.isInteger(version) && version >= 1 && version <= changes.length ? version : changes.length;
      if (!work.has(key)) work.set(key, []);
      work.get(key).push(entry);
    }
    const box = $('timeline');
    box.replaceChildren(...changes.map((change, index) => {
      const group = el('div', null, 'group');
      const parked = change.to === 'NeedsHuman';
      const said = change.kind === 'JobReceived' ? 'Received' : (change.from + ' to ' + change.to);
      const event = change.kind === 'Transition' && change.eventType ? ' (' + change.eventType + ')' : '';
      group.append(el('div', time(change.at) + '  ' + said + event, 'head' + (parked ? ' bad' : '')));
      const reason = change.detail.event && (change.detail.event.reason || change.detail.event.why);
      if (parked && reason) group.append(el('div', reason, 'work bad'));
      for (const entry of work.get(index + 1) || []) group.append(workRow(entry));
      return group;
    }));
  }

  function workRow(entry) {
    const detail = entry.detail;
    const failed = entry.kind === 'EffectFailed';
    const row = el('details', null, 'work');
    row.open = failed;
    const words = [detail.kind || entry.kind];
    if (detail.phase) words.push(detail.phase);
    if (detail.kind === 'review' && typeof detail.round === 'number') {
      const count = Object.values(detail.findings || {}).reduce((sum, list) => sum + list.length, 0);
      words.push('round ' + detail.round + ': ' + count + (count === 1 ? ' finding' : ' findings'));
    }
    if (detail.kind === 'build' && 'passed' in detail) words.push(detail.passed ? 'passed' : 'failed');
    // The description kept current (decided 2026-11-22): a stop for a person's edit is shown open.
    const described = detail.kind === 'describe-pull-request' && entry.kind === 'EffectExecuted' ? describedSaid(detail) : null;
    if (described) words.push(described.words);
    if (Array.isArray(detail.sessions)) {
      const cost = detail.sessions.reduce((sum, run) => sum + (run.costUsd || 0), 0);
      words.push(detail.sessions.map((run) => run.label).join(', ') + (cost > 0 ? ', ' + money(cost) : ''));
    }
    if (failed) words.push('failed: ' + (detail.error || ''));
    if (entry.kind === 'EffectDeferred') words.push('deferred');
    // The checks after a merge (decided 2026-11-21): one that could not run shows as failed, with why.
    const checked = CHECKS[detail.kind] && entry.kind === 'EffectExecuted' ? checkSaid(detail) : null;
    if (checked) words.push(checked.words);
    const bad = failed || (checked !== null && checked.failed) || (described !== null && described.failed);
    row.open = bad;
    row.append(el('summary', time(entry.at) + '  ' + words.join(' '), bad ? 'failed' : ''));
    if (checked && checked.links.length > 0) {
      const list = el('ul');
      for (const one of checked.links) {
        const item = el('li');
        item.append(one.url ? link(one.label, one.url) : document.createTextNode(one.label));
        list.append(item);
      }
      row.append(list);
    }
    if (Array.isArray(detail.sessions)) {
      for (const run of detail.sessions) {
        const number = data.sessions.findIndex((one) => one.transcriptPath === run.transcriptPath) + 1;
        if (number > 0) row.append(goButton('Open the transcript of ' + run.label, () => showSession(number)));
      }
    }
    if (detail.kind === 'review' && typeof detail.round === 'number') row.append(goButton('Open round ' + detail.round, () => selectRound(detail.round, true)));
    // A park's explanation is always shown open, as the park is.
    if (detail.kind === 'triage' && (detail.triage || detail.failure)) {
      row.open = true;
      row.append(explained(detail));
    }
    row.append(el('pre', JSON.stringify(detail, null, 2)));
    return row;
  }

  const CHECKS = { 'follow-base-ci': true, 'flaky-tests': true, 'slow-tests': true };

  // What became of the pull request's description after a round, in words.
  function describedSaid(detail) {
    if (detail.failed) return { failed: true, words: 'not updated: ' + detail.failed };
    if (detail.stopped) return { failed: true, words: 'no longer updated: ' + detail.stopped };
    if (detail.skipped) return { failed: false, words: 'left as it is: ' + detail.skipped };
    if (detail.dryRun) return { failed: false, words: 'dry run, not updated' };
    const back = detail.resumed ? ', updated again since its part was put back' : '';
    if (detail.unchanged) return { failed: false, words: 'unchanged' + back };
    return { failed: false, words: (detail.described ? 'updated' : 'title updated') + back };
  }

  // What a check after the merge found, in words, with links to the CI jobs and the issues.
  function checkSaid(detail) {
    const links = [];
    const issues = (detail.issues || []).map((one) => {
      if (one.failure) return { label: one.scope + ': not filed: ' + one.failure, failed: true };
      if (one.dryRun) return { label: one.scope + ': dry run, would file "' + one.dryRun + '"' };
      if (one.toldAgain) return { label: one.scope + ': said again on issue #' + one.toldAgain, url: one.url };
      return { label: one.scope + ': filed issue #' + one.filed, url: one.url };
    });
    const why = detail.failure || detail.gaveUp;
    if (why) return { failed: true, words: 'could not run: ' + why, links };
    if (detail.skipped) return { failed: false, words: 'skipped: ' + detail.skipped, links };
    if (detail.none) return { failed: false, words: 'nothing to check: ' + detail.none, links };
    if (detail.kind === 'follow-base-ci') {
      for (const one of detail.failed || []) links.push({ label: 'failed: ' + one.workflow + ' / ' + one.job, url: one.url });
      for (const run of detail.runs || []) links.push({ label: 'run ' + run.workflow + ': ' + (run.conclusion || 'not ended'), url: run.url });
      const told = detail.notified ? ', the team was told' : detail.notifyFailed ? ', telling the team failed: ' + detail.notifyFailed : detail.notify ? ', not told (' + detail.notify + ')' : '';
      return { failed: false, words: detail.branch + ' at ' + String(detail.commit || '').slice(0, 12) + ' is ' + detail.outcome + told, links };
    }
    for (const one of detail.machine || []) links.push({ label: 'taken for the runner machine: ' + one });
    for (const one of detail.unread || []) links.push({ label: 'could not be read: ' + one });
    links.unshift(...issues);
    const notFiled = issues.some((one) => one.failed);
    if (detail.kind === 'flaky-tests') {
      const count = (detail.flaky || []).length;
      return { failed: notFiled, words: count === 0 ? 'no flaky test found' : count + (count === 1 ? ' flaky test' : ' flaky tests'), links };
    }
    const count = (detail.slow || []).length;
    const timed = (detail.timed || []).length;
    return { failed: notFiled, words: count === 0 ? timed + ' timed, none over its limit' : count + ' of ' + timed + ' timed over the limit', links };
  }

  function goButton(label, action) {
    const element = el('button', label);
    element.addEventListener('click', action);
    return element;
  }

  // ---- The park's explanation, laid out as in the notification and on the issue.

  function lastExplanation() {
    const ledger = data.ledger;
    let park = -1;
    for (let i = ledger.length - 1; i >= 0; i -= 1) {
      if (ledger[i].kind === 'Transition' && ledger[i].to === 'NeedsHuman' && ledger[i].from !== 'NeedsHuman') { park = i; break; }
    }
    if (park < 0) return null;
    for (let i = ledger.length - 1; i > park; i -= 1) {
      if (ledger[i].kind === 'EffectExecuted' && ledger[i].detail.kind === 'triage') return ledger[i].detail;
    }
    return null;
  }

  function explained(detail) {
    const box = el('div', null, 'explained');
    if (detail.triage) {
      const triage = detail.triage;
      box.append(el('strong', triage.headline), el('div', triage.summary, 'message'));
      const list = el('ol');
      for (const step of triage.steps || []) {
        const item = el('li');
        const lead = step.kind === 'option' ? (step.recommended ? 'Recommended: ' : 'Or: ') : step.kind === 'check' ? 'Check: ' : '';
        item.append(el('span', lead), el('strong', step.title), el('span', '. ' + step.text));
        if (Array.isArray(step.commands) && step.commands.length > 0) item.append(el('pre', step.commands.join('\n')));
        for (const one of step.links || []) item.append(el('br'), link(one.label + ' (' + one.url + ')', one.url));
        list.append(item);
      }
      box.append(list);
    } else {
      box.append(el('div', 'No explanation could be written: ' + (detail.failure || detail.skipped || 'no reason was kept') + '.', 'bad'));
    }
    return box;
  }

  // ---- The review: a round as it saw the code, or the code now.

  function roundButtons() {
    const box = $('rounds');
    const numbers = data.rounds.map((round) => round.round);
    if (selected === null) selected = numbers.length > 0 ? numbers[numbers.length - 1] : 'now';
    box.replaceChildren(...numbers.map((number) => roundButton('Round ' + number, number)), roundButton('Now', 'now'));
    if (!$('round').hasChildNodes()) selectRound(selected, false);
  }

  function roundButton(label, which) {
    const element = el('button', label);
    element.setAttribute('aria-pressed', String(which === selected));
    element.addEventListener('click', () => selectRound(which, false));
    return element;
  }

  async function selectRound(which, scroll) {
    selected = which;
    for (const element of $('rounds').children) element.setAttribute('aria-pressed', String(element.textContent === (which === 'now' ? 'Now' : 'Round ' + which)));
    if (scroll) $('review-heading').scrollIntoView();
    const box = $('round');
    try {
      const diff = await getJson('/jobs/' + encodeURIComponent(id) + '/diff?round=' + which);
      if (selected !== which) return;
      const round = which === 'now' ? null : data.rounds.find((one) => one.round === which);
      box.replaceChildren(...(round ? roundParts(round) : []), ...diffParts(diff, round ? roundFindings(round) : []));
    } catch (error) {
      box.replaceChildren(el('p', 'Cannot read the diff: ' + error.message));
    }
  }

  // The findings a round raised, each with the engineer's latest answer from the store.
  function roundFindings(round) {
    const answers = new Map(data.findings.map((finding) => [finding.id, finding]));
    return Object.entries(round.findings).flatMap(([role, list]) => list.map((finding) => ({ ...finding, role, kept: answers.get(finding.id) })));
  }

  function roundParts(round) {
    const parts = [el('p', 'Round ' + round.round + ' reviewed ' + round.head.slice(0, 12) + ' on ' + time(round.at) + '.')];
    if (round.plan === null || round.requirements === null) {
      parts.push(el('p', 'This round was reviewed before reviewers reported the requirements they checked.'));
    } else {
      const texts = new Map(round.plan.map((item) => [item.id, item.text]));
      for (const [role, list] of Object.entries(round.requirements)) {
        parts.push(el('h3', 'Requirements, as ' + role + ' found them'));
        const table = el('table');
        table.append(headRow(['#', 'Requirement', 'Status', 'Note']));
        for (const item of list) {
          const tr = el('tr');
          const status = el('td', item.status, item.status === 'done' ? 'good' : item.status === 'missing' ? 'bad' : '');
          tr.append(el('td', item.id), el('td', item.text || texts.get(item.id) || ''), status, el('td', item.note || ''));
          table.append(tr);
        }
        parts.push(wrap(table));
      }
    }
    const said = Object.entries(round.earlier).flatMap(([role, list]) => list.map((entry) => ({ ...entry, role })));
    if (said.length > 0) {
      parts.push(el('h3', 'Earlier findings, as this round found them'));
      for (const entry of said) parts.push(el('div', entry.id + ': ' + (entry.status === 'resolved' ? 'resolved' : 'still open. ' + entry.detail), entry.status === 'resolved' ? 'good' : 'bad'));
    }
    return parts;
  }

  function headRow(names) {
    const tr = el('tr');
    for (const name of names) tr.append(el('th', name));
    return tr;
  }

  function wrap(table) {
    const div = el('div', null, 'scroll');
    div.append(table);
    return div;
  }

  function note(finding) {
    const box = el('div', null, 'note');
    box.append(el('div', finding.id + ' (' + finding.severity + ', ' + finding.role + ')' + (finding.requirement ? ', requirement ' + finding.requirement : '') + ': ' + finding.title));
    box.append(el('div', finding.detail));
    const kept = finding.kept;
    if (kept) {
      const answer = kept.answer === null ? 'not answered' : kept.answer === 'declined' ? 'declined: ' + (kept.answerReason || '') : 'fixed';
      box.append(el('div', 'The engineer: ' + answer + '. Now ' + kept.status + '.' + (kept.reply ? ' The reviewer replied: ' + kept.reply : ''), 'muted'));
    }
    return box;
  }

  // A unified diff as a table per file, with each finding under the line it names. A finding on
  // the whole file, or on a line the diff does not show, comes first in its file; one on a file the
  // diff does not touch is listed at the end.
  function diffParts(diff, findings) {
    if (!diff.kept) return [el('p', diff.why)];
    const parts = [];
    const placed = new Set();
    const files = splitDiff(diff.diff);
    for (const file of files) {
      parts.push(el('div', file.path, 'file mono'));
      const onFile = findings.filter((finding) => finding.file === file.path);
      const lines = new Set(file.rows.filter((row) => row.kind !== 'del' && row.kind !== 'hunk').map((row) => row.newLine));
      for (const finding of onFile.filter((one) => one.line === null || !lines.has(one.line))) {
        parts.push(note(finding));
        placed.add(finding);
      }
      const table = el('table', null, 'diff mono');
      for (const row of file.rows) {
        const tr = el('tr', null, row.kind);
        tr.append(el('td', row.oldLine === null ? '' : row.oldLine, 'n'), el('td', row.newLine === null ? '' : row.newLine, 'n'), el('td', row.text));
        table.append(tr);
        if (row.kind === 'del' || row.kind === 'hunk') continue;
        for (const finding of onFile.filter((one) => one.line === row.newLine && !placed.has(one))) {
          const holder = el('tr');
          const cell = el('td');
          cell.colSpan = 3;
          cell.append(note(finding));
          holder.append(cell);
          table.append(holder);
          placed.add(finding);
        }
      }
      parts.push(wrap(table));
    }
    if (files.length === 0) parts.push(el('p', 'No changes against the base branch.'));
    const elsewhere = findings.filter((finding) => !placed.has(finding));
    if (elsewhere.length > 0) {
      parts.push(el('h3', 'Findings on files this diff does not change'));
      for (const finding of elsewhere) parts.push(el('div', finding.file + (finding.line ? ':' + finding.line : ''), 'mono'), note(finding));
    }
    if (diff.truncated) parts.push(el('p', 'The diff is cut here: it is longer than the page shows.'));
    if (diff.untracked.length > 0) parts.push(el('p', 'New files not committed yet: ' + diff.untracked.join(', ')));
    return parts;
  }

  function splitDiff(text) {
    const files = [];
    let file = null;
    let oldLine = 0;
    let newLine = 0;
    for (const line of text.split('\n')) {
      if (line.startsWith('diff --git ')) {
        const match = / b\/(.*)$/.exec(line);
        file = { path: match ? match[1] : line, rows: [] };
        files.push(file);
        continue;
      }
      if (!file) continue;
      if (line.startsWith('+++ ')) {
        if (line !== '+++ /dev/null') file.path = line.replace(/^\+\+\+ b\//, '');
        continue;
      }
      if (line.startsWith('--- ') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file') || line.startsWith('similarity') || line.startsWith('rename ') || line.startsWith('old mode') || line.startsWith('new mode') || line.startsWith('Binary files')) {
        if (line.startsWith('Binary files')) file.rows.push({ kind: 'hunk', oldLine: null, newLine: null, text: 'A binary file.' });
        continue;
      }
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        file.rows.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
      } else if (line.startsWith('+')) {
        file.rows.push({ kind: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) });
      } else if (line.startsWith('-')) {
        file.rows.push({ kind: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) });
      } else if (line.startsWith(' ')) {
        file.rows.push({ kind: 'same', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
      }
    }
    return files;
  }

  // ---- The sessions, and the transcript of the one opened.

  function sessions() {
    $('sessions').replaceChildren(...data.sessions.map((run, index) => {
      const tr = el('tr');
      const failed = run.isError === true;
      tr.append(el('td', index + 1), el('td', run.label + (failed ? ' (failed: ' + (run.errorKind || 'error') + ')' : ''), failed ? 'failed' : ''), el('td', run.role), el('td', run.harness), el('td', time(run.startedAt)), el('td', money(run.costUsd)), el('td', run.turns));
      const cell = el('td');
      cell.append(goButton('Transcript', () => showSession(index + 1)));
      tr.append(cell);
      return tr;
    }));
  }

  async function showSession(number) {
    if (openSession !== number) shownSteps = -1;
    openSession = number;
    const run = data.sessions[number - 1];
    const box = $('transcript');
    try {
      const view = await getJson('/jobs/' + encodeURIComponent(id) + '/sessions/' + number + '/transcript');
      if (openSession !== number) return;
      if (view.steps.length === shownSteps && view.ended) return;
      const open = new Set([...box.querySelectorAll('details[open]')].map((node) => node.dataset.step));
      const first = shownSteps === -1;
      shownSteps = view.steps.length;
      const parts = [el('h3', 'Session ' + number + ': ' + run.label + ' (' + run.harness + ')' + (view.ended ? '' : ', running'))];
      parts.push(...contextChart(view.context, run.harness));
      view.steps.forEach((step, index) => parts.push(stepRow(step, index, open)));
      if (view.steps.length === 0) parts.push(el('p', 'Nothing in the transcript yet.'));
      box.replaceChildren(...parts);
      if (first) box.scrollIntoView({ block: 'start' });
    } catch (error) {
      box.replaceChildren(el('p', 'Cannot read the transcript: ' + error.message));
    }
  }

  function stepRow(step, index, open) {
    if (step.kind === 'message') return el('div', step.title, 'message');
    if (step.kind === 'error') return el('div', step.title, 'message failed');
    const row = el('details');
    row.dataset.step = String(index);
    row.open = open.has(String(index));
    row.append(el('summary', step.title + (step.failed ? ' (failed)' : ''), step.failed ? 'failed mono' : 'mono'));
    row.append(el('pre', step.detail));
    return row;
  }

  // One bar per model call, the height its context; the model's limit as a line when it is known.
  // A limit far above the peak (a million tokens against fifty thousand) would flatten every bar,
  // so the chart then reaches a little above the peak, and the limit is said in words instead.
  function contextChart(context, harness) {
    if (context === null) return [el('p', harness + ' does not report the context each call read.')];
    if (context.calls.length === 0) return [el('p', 'No model call has finished yet.')];
    const peak = Math.max(...context.calls);
    const near = context.limit && peak * 4 >= context.limit;
    const top = near ? Math.max(peak, context.limit) : peak * 1.25;
    const width = 720;
    const height = 120;
    const gap = 1;
    const bar = Math.max(1, (width - gap * context.calls.length) / context.calls.length);
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + (height + 4));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Context per model call, peak ' + peak);
    context.calls.forEach((tokens, index) => {
      const rect = document.createElementNS(ns, 'rect');
      const h = Math.max(1, (tokens / top) * height);
      rect.setAttribute('x', String(index * (bar + gap)));
      rect.setAttribute('y', String(height + 2 - h));
      rect.setAttribute('width', String(bar));
      rect.setAttribute('height', String(h));
      rect.setAttribute('fill', 'var(--bar)');
      const label = document.createElementNS(ns, 'title');
      label.textContent = 'Call ' + (index + 1) + ': ' + tokens.toLocaleString() + ' tokens';
      rect.append(label);
      svg.append(rect);
    });
    if (near) {
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', '0');
      line.setAttribute('x2', String(width));
      line.setAttribute('y1', '2');
      line.setAttribute('y2', '2');
      line.setAttribute('stroke', 'var(--bad)');
      line.setAttribute('stroke-dasharray', '4 3');
      svg.append(line);
    }
    const limit = !context.limit ? '; the tool does not say the limit of its model.' : near ? ' of ' + context.limit.toLocaleString() + ' (the dashed line).' : ' of ' + context.limit.toLocaleString() + ', the limit far above this chart.';
    const said = 'Context per model call. Peak ' + peak.toLocaleString() + ' tokens' + limit;
    return [el('p', said), svg];
  }

  refresh();
  setInterval(() => {
    refresh();
    if (openSession !== null && data && data.sessions[openSession - 1] && data.sessions[openSession - 1].endedAt === null) showSession(openSession);
    if (selected === 'now') selectRound('now', false);
  }, 3000);
</script>
</body>
</html>
`;

/**
 * The dashboard page, embedded in the runtime with no build step (DESIGN.md section 10): the job
 * list with what each job has spent, refreshed from `GET /jobs`, with buttons to approve or decline
 * a job that waits before its first push, resume a parked job, and cancel a job. Each job's name
 * opens its own page (`job-page.ts`). Values are written with `textContent`, never as markup, so
 * nothing a spec or a ticket contains can run in the page.
 */
export const DASHBOARD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentsAtWork</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #888; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px 16px; }
  main { max-width: 960px; margin: 0 auto; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  p { color: var(--muted); margin: 0 0 16px; }
  .scroll { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { color: var(--muted); font-weight: 500; }
  td.reason { white-space: normal; }
  code { font: 12px ui-monospace, monospace; }
  button { font: inherit; margin-right: 6px; }
</style>
</head>
<body>
<main>
  <h1>AgentsAtWork</h1>
  <p><a href="/dashboard/people">People</a>: what each person's jobs spent, and how their agent logins fared.</p>
  <p id="status">Loading.</p>
  <div class="scroll">
    <table>
      <thead><tr><th>Job</th><th>Repo</th><th>Flow</th><th>State</th><th>Cost</th><th>Turns</th><th>Updated</th><th>Reason</th><th></th></tr></thead>
      <tbody id="jobs"></tbody>
    </table>
  </div>
</main>
<script>
  const status = document.getElementById('status');
  const rows = document.getElementById('jobs');

  function cell(text, className) {
    const td = document.createElement('td');
    td.textContent = text ?? '';
    if (className) td.className = className;
    return td;
  }

  // What a person can do to a job: approve or decline one that waits before its first push, resume
  // one that is parked, cancel one that has not ended.
  function actions(job) {
    const td = document.createElement('td');
    const ended = job.state === 'Merged' || job.state === 'Cancelled';
    if (job.state === 'AwaitingApproval') td.append(button('Approve', job, 'approve'), button('Decline', job, 'decline'));
    if (job.state === 'NeedsHuman') td.append(button('Resume', job, 'resume'));
    if (!ended) td.append(button('Cancel', job, 'cancel'));
    return td;
  }

  function button(label, job, action) {
    const element = document.createElement('button');
    element.textContent = label;
    element.addEventListener('click', async () => {
      if (action === 'cancel' && !confirm('Cancel ' + job.name + '? A running session is stopped at once.')) return;
      if (action === 'decline' && !confirm('Decline ' + job.name + '? The job ends, and its branch stays on this machine only.')) return;
      element.disabled = true;
      const response = await fetch('/jobs/' + job.id + '/' + action, { method: 'POST' });
      if (!response.ok) status.textContent = label + ' ' + job.name + ': ' + ((await response.json()).why ?? response.status);
      refresh();
    });
    return element;
  }

  async function refresh() {
    try {
      const response = await fetch('/jobs');
      if (!response.ok) throw new Error('GET /jobs answered ' + response.status);
      const { dryRun, waiting, jobs } = await response.json();
      rows.replaceChildren(...jobs.map((job) => {
        const tr = document.createElement('tr');
        const name = document.createElement('td');
        const link = document.createElement('a');
        link.textContent = job.name;
        link.href = '/dashboard/jobs/' + encodeURIComponent(job.id);
        name.append(link);
        // A merged job waits for nobody, but its unfixed findings wait for a person's decision on its page.
        const undecided = job.undecidedFindings || 0;
        const why = job.reason ?? (undecided > 0 ? undecided + (undecided === 1 ? ' unfixed finding' : ' unfixed findings') + ' to file or dismiss' : null);
        tr.append(name, cell(job.repo), cell(job.flow), cell(job.state), cell('$' + job.spend.costUsd.toFixed(2)), cell(String(job.spend.turns)), cell(job.updatedAt), cell(why, 'reason'), actions(job));
        return tr;
      }));
      // A rate limit of the code host stops every call of its account until it ends: said here,
      // since nothing on a job's row would show it.
      const waits = (waiting || []).map((wait) =>
        ', waiting for the ' + wait.limit + ' rate limit of ' + wait.account + ' on GitHub until ' + new Date(wait.until).toLocaleTimeString());
      status.textContent = jobs.length + (jobs.length === 1 ? ' job' : ' jobs') + (dryRun ? ', dry run' : '') + waits.join('');
    } catch (error) {
      status.textContent = 'Cannot reach the runtime: ' + error.message;
    }
  }

  refresh();
  setInterval(refresh, 2000);
</script>
</body>
</html>
`;

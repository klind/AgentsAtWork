/**
 * The People page of the dashboard (DESIGN.md section 13, setup decision 14): one row per person
 * with what their jobs spent today, in the last 7 days, and in the last 30, from `GET /people`, and
 * how their agent logins fared in the runtime's last daily look (setup decision 13). Values are
 * written with `textContent`, never as markup.
 */
export const PEOPLE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentsAtWork people</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #888; --bad: #c0392b; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px 16px; }
  main { max-width: 960px; margin: 0 auto; }
  h1 { font-size: 18px; margin: 8px 0 4px; }
  p { color: var(--muted); margin: 0 0 16px; }
  .scroll { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 500; white-space: nowrap; }
  td.spend { white-space: nowrap; }
  .small { color: var(--muted); font-size: 12px; }
  .bad { color: var(--bad); }
</style>
</head>
<body>
<main>
  <a href="/dashboard">All jobs</a>
  <h1>People</h1>
  <p id="status">Loading.</p>
  <div class="scroll">
    <table>
      <thead><tr><th>Person</th><th>Agent logins</th><th>Today</th><th>Last 7 days</th><th>Last 30 days</th></tr></thead>
      <tbody id="people"></tbody>
    </table>
  </div>
  <p class="small">The cost is each tool's own estimate. On a subscription it is not a bill; the tokens are the measure.</p>
</main>
<script>
  const status = document.getElementById('status');
  const rows = document.getElementById('people');

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }

  function tokens(count) {
    if (count >= 1e6) return (count / 1e6).toFixed(1) + 'M tokens';
    if (count >= 1e3) return Math.round(count / 1e3) + 'k tokens';
    return count + ' tokens';
  }

  function plural(count, one, many) {
    return count + ' ' + (count === 1 ? one : many);
  }

  // One window: the tokens and the cost, and under them the jobs and sessions.
  function spend(window) {
    const td = el('td', null, 'spend');
    td.append(el('div', tokens(window.tokens) + ', $' + window.costUsd.toFixed(2)));
    td.append(el('div', plural(window.jobs, 'job', 'jobs') + ', ' + plural(window.sessions, 'session', 'sessions'), 'small'));
    return td;
  }

  function person(row) {
    const td = el('td');
    td.append(el('div', row.email ?? 'Nobody named'));
    const note = row.email === null ? 'jobs made before people were kept' : row.listed ? 'GitHub ' + row.github : 'no longer on the people list';
    td.append(el('div', note, 'small'));
    return td;
  }

  // What the last daily look found: each tool's line, a problem in red.
  function logins(row) {
    const td = el('td');
    if (row.email === null) return td;
    if (row.logins.length === 0) td.append(el('div', 'not looked at yet', 'small'));
    for (const finding of row.logins) td.append(el('div', finding.found, finding.kind === 'works' ? null : 'bad'));
    return td;
  }

  async function refresh() {
    try {
      const response = await fetch('/people');
      if (!response.ok) throw new Error('GET /people answered ' + response.status);
      const { checkedAt, people } = await response.json();
      rows.replaceChildren(...people.map((row) => {
        const tr = el('tr');
        tr.append(person(row), logins(row), spend(row.today), spend(row.week), spend(row.month));
        return tr;
      }));
      const listed = people.filter((row) => row.listed).length;
      status.textContent = plural(listed, 'person', 'people') + ' on the list. ' +
        (checkedAt ? 'The logins were last looked at ' + new Date(checkedAt).toLocaleString() + '; the runtime looks once a day.' : 'The runtime has not looked at the logins yet; it looks once a day.');
    } catch (error) {
      status.textContent = 'Cannot reach the runtime: ' + error.message;
    }
  }

  refresh();
  setInterval(refresh, 10000);
</script>
</body>
</html>
`;

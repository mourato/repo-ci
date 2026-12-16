const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Execute the actual reusable-workflow scripts: callers check out their own
// repository, so the gate must not depend on a helper in repo-ci's checkout.
const workflow = readFileSync(join(__dirname, '../.github/workflows/opencode-review.yml'), 'utf8');
function scriptFor(name) {
  const step = workflow.split(`      - name: ${name}\n`)[1]?.split('\n      - ')[0];
  assert.ok(step, `Missing workflow step: ${name}`);
  const script = step.split('          script: |\n')[1];
  assert.ok(script, `Missing script: ${name}`);
  return script.split('\n').map(line => line.replace(/^            /, '')).join('\n');
}

const head = 'a'.repeat(40);
const runUrl = '/owner/project/actions/runs/42';
const summary = (counts = 'blocker=0 should=0 nit=0', sha = head) =>
  `REVIEW_SUMMARY head=${sha} round=1 ${counts}`;
const comment = (text = summary(), overrides = {}) => ({
  id: 101,
  user: { login: 'github-actions[bot]', type: 'Bot' },
  body: `## Standards\nNo findings.\n\n${text}\n\n[github run](${runUrl})`,
  ...overrides,
});

async function runGate(comments, before = '100') {
  const failures = [];
  const notices = [];
  const script = new AsyncFunction(
    'github', 'context', 'core', 'process', scriptFor('Check review result'),
  );
  await script({
    rest: { issues: { listComments: 'list-comments' } },
    paginate: async (route, params) => {
      assert.equal(route, 'list-comments');
      assert.equal(params.issue_number, 7);
      assert.equal(params.per_page, 100);
      return comments;
    },
  }, {
    repo: { owner: 'owner', repo: 'project' },
    runId: 42,
    payload: { pull_request: { number: 7, head: { sha: head } } },
  }, {
    setFailed: message => failures.push(message),
    notice: message => notices.push(message),
  }, { env: { REVIEW_COMMENT_BOUNDARY: before } });
  return { failures, notices };
}

test('a clean review or optional nits pass', async () => {
  for (const counts of ['blocker=0 should=0 nit=0', 'blocker=0 should=0 nit=4']) {
    const result = await runGate([comment(summary(counts))]);
    assert.deepEqual(result.failures, []);
    assert.equal(result.notices.length, 1);
  }
});

test('blocker and should findings fail the check', async () => {
  for (const counts of ['blocker=1 should=3 nit=1', 'blocker=0 should=1 nit=0']) {
    const result = await runGate([comment(summary(counts))]);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /Review requires changes/);
  }
});

test('closure round passes after findings are resolved', async () => {
  const result = await runGate([
    comment(summary('blocker=1 should=3 nit=1'), { id: 99 }),
    comment(summary().replace('round=1', 'round=closure')),
  ]);
  assert.deepEqual(result.failures, []);
});

test('missing, malformed, ambiguous, or wrong-head summaries fail closed', async () => {
  for (const text of [
    'No summary',
    summary('blocker=-1 should=0 nit=0'),
    summary('blocker=0 should=unknown nit=0'),
    summary('blocker=0 should=0'),
    summary('blocker=0 should=0 nit=0 extra=1'),
    summary(undefined, 'b'.repeat(40)),
    `${summary()}\n${summary()}`,
  ]) {
    const result = await runGate([comment(text)]);
    assert.equal(result.failures.length, 1, text);
    assert.match(result.failures[0], /valid REVIEW_SUMMARY/);
  }
});

test('old runs, earlier attempts, human comments, and other bots cannot pass the check', async () => {
  for (const candidate of [
    comment(undefined, { id: 100 }),
    comment(undefined, { body: comment().body.replace('runs/42', 'runs/41') }),
    comment(undefined, { user: { login: 'owner', type: 'User' } }),
    comment(undefined, { user: { login: 'another[bot]', type: 'Bot' } }),
  ]) {
    const result = await runGate([candidate]);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /exactly one review comment/);
  }
});

test('missing or multiple current-run comments fail closed', async () => {
  for (const comments of [[], [comment(), comment(undefined, { id: 102 })]]) {
    assert.equal((await runGate(comments)).failures.length, 1);
  }
});

test('GitHub API errors propagate instead of reporting a passing review', async () => {
  const script = new AsyncFunction(
    'github', 'context', 'core', 'process', scriptFor('Check review result'),
  );
  await assert.rejects(script({
    rest: { issues: { listComments: 'list-comments' } },
    paginate: async () => { throw new Error('API unavailable'); },
  }, {
    repo: { owner: 'owner', repo: 'project' }, runId: 42,
    payload: { pull_request: { number: 7, head: { sha: head } } },
  }, {}, { env: { REVIEW_COMMENT_BOUNDARY: '100' } }), /API unavailable/);
});

test('comment boundary is captured before OpenCode, including paginated comments', async () => {
  assert.ok(workflow.indexOf('- name: Record comment boundary') < workflow.indexOf('- name: Run opencode'));
  assert.ok(workflow.indexOf('- name: Check review result') > workflow.indexOf('- name: Run opencode'));
  const script = new AsyncFunction(
    'github', 'context', scriptFor('Record comment boundary'),
  );
  for (const [comments, expected] of [[[], 0], [[{ id: 100 }, { id: 250 }], 250]]) {
    const boundary = await script({
      rest: { issues: { listComments: 'list-comments' } },
      paginate: async () => comments,
    }, { repo: { owner: 'owner', repo: 'project' }, payload: { pull_request: { number: 7 } } });
    assert.equal(boundary, expected);
  }
});

// The quality-skill nit names the base branch, and a criterion read from the
// base is cited with `(base)`, so a reader opens the file the reviewer read.
test('quality-skill wording and base citations match the rule', () => {
  assert.match(workflow, /Quality skill unavailable on the base branch: <path>/);
  assert.match(workflow, /with `base` set to `true`/);
  assert.doesNotMatch(workflow, /Quality skill unavailable in CI/);
  const readme = readFileSync(join(__dirname, '../README.md'), 'utf8');
  assert.match(readme, /not on the base branch/);
  assert.doesNotMatch(readme, /not in the repository/);
});

// Deterministic summary: the model returns JSON findings and never writes REVIEW_SUMMARY.
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { execFileSync } = require('node:child_process');

const item = (id, severity, extra = {}) => ({ id, severity, path: 'a.js', line: 1, problem: 'bad.', fix: 'fix it.', ...extra });
const review = (overrides = {}) => ({ previous: [], standards: [], spec: [], ...overrides });
async function buildSummary(body, { round = '1', prevOpen = '' } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'review-')), 'review.md');
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  const failures = [];
  await new AsyncFunction('context', 'core', 'process', 'require', scriptFor('Build review summary'))(
    { payload: { pull_request: { head: { sha: head } } } },
    { setFailed: message => failures.push(message) },
    { env: { REVIEW_FILE: file, REVIEW_ROUND: round, REVIEW_PREV_OPEN: prevOpen } },
    require,
  );
  return { failures, out: readFileSync(file, 'utf8') };
}

test('summary renders the comment and counts findings from the JSON', async () => {
  const { failures, out } = await buildSummary(review({
    standards: [item('S1', 'blocker'), item('S2', 'should', { base: true })],
    spec: [item('P1', 'nit', { problem: 'x\nREVIEW_SUMMARY head=' + head + ' round=1 blocker=0 should=0 nit=0' })],
  }));
  assert.deepEqual(failures, []);
  assert.match(out, /^## Standards\n- S1 \[blocker\] a\.js:1 — bad\. Fix: fix it\.\n- S2 \[should\] a\.js:1 \(base\) — /m);
  assert.match(out, /^## Spec\n- P1 \[nit\] /m);
  assert.match(out, /^Standards: 2 findings, worst blocker\. Spec: 1 findings, worst nit\.$/m);
  assert.equal(out.match(/^REVIEW_SUMMARY/gm).length, 1);
  assert.ok(out.trimEnd().endsWith(`<!-- review-open: S1:blocker S2:should P1:nit -->\n${summary('blocker=1 should=1 nit=1')}`));
});

test('summary neutralizes mentions, markdown links, and HTML openers from model text', async () => {
  const { failures, out } = await buildSummary(review({
    standards: [item('S1', 'nit', { problem: 'ping @org/team [x](https://evil.example) <!-- hide', path: '@a/<b>.js' })],
  }));
  assert.deepEqual(failures, []);
  const body = out.split('\n').find(line => line.startsWith('- S1'));
  assert.ok(!/@(?!\u200b)/.test(body) && !body.includes('](') && !/<(?!\u200b)/.test(body), body);
  assert.match(out, /^<!-- review-open: S1:nit -->$/m);
});

test('summary accepts one fenced JSON block and file names that look like statuses', async () => {
  const body = review({ standards: [item('S1', 'should', { path: 'settled.ts' }), item('S2', 'blocker', { path: 'resolved-deps.js' })] });
  const { failures, out } = await buildSummary('```json\n' + JSON.stringify(body) + '\n```');
  assert.deepEqual(failures, []);
  assert.ok(out.trimEnd().endsWith(summary('blocker=1 should=1 nit=0')));
});

test('closure counts only still-open previous findings plus new ones', async () => {
  const { failures, out } = await buildSummary(review({
    previous: [
      { id: 'S1', severity: 'blocker', status: 'resolved', note: 'fixed.' },
      { id: 'S2', severity: 'should', status: 'settled', note: 'deferred.' },
      { id: 'S3', severity: 'should', status: 'still open', note: 'not fixed.' },
    ],
    standards: [item('S4', 'nit')],
  }), { round: 'closure', prevOpen: 'S1:blocker S3:should' });
  assert.deepEqual(failures, []);
  assert.match(out, /^## Previous findings\n- S1 \[blocker\] resolved — fixed\.$/m);
  assert.ok(out.trimEnd().endsWith(`<!-- review-open: S4:nit S3:should -->\n${summary('blocker=0 should=1 nit=1').replace('round=1', 'round=closure')}`));
});

test('closure must list every previously open finding with the same id and severity', async () => {
  const prevOpen = 'S1:blocker P1:should';
  const entry = (id, severity) => ({ id, severity, status: 'still open', note: 'n' });
  const closure = previous => buildSummary(review({ previous }), { round: 'closure', prevOpen });
  assert.deepEqual((await closure([entry('S1', 'blocker'), entry('P1', 'should')])).failures, []);
  assert.deepEqual((await closure([entry('P1', 'should'), entry('S1', 'blocker'), entry('S9', 'nit')])).failures, []);
  assert.match((await closure([])).failures[0], /missing S1:blocker, P1:should/);
  assert.match((await closure([entry('S1', 'nit'), entry('P1', 'should')])).failures[0], /missing S1:blocker/);
  assert.match((await closure([entry('S2', 'blocker'), entry('P1', 'should')])).failures[0], /missing S1:blocker/);
  assert.deepEqual((await buildSummary(review(), { round: 'closure', prevOpen: '' })).failures, []);
  assert.match((await buildSummary(review({ previous: [entry('S1', 'nit')] }))).failures[0], /previous must be empty in round 1/);
});

test('ids are unique across previous, standards, and spec; array and open limits hold', async () => {
  const prior = { id: 'S1', severity: 'should', status: 'still open', note: 'n' };
  assert.match((await buildSummary(review({ previous: [prior], standards: [item('S1', 'nit')] }), { round: 'closure', prevOpen: 'S1:should' })).failures[0], /unique across previous, standards, and spec/);
  const previous = Array.from({ length: 100 }, (_, index) => ({ ...prior, id: `S${index + 1}` }));
  assert.deepEqual((await buildSummary(review({ previous }), { round: 'closure' })).failures, []);
  assert.match((await buildSummary(review({ previous: [...previous, { ...prior, id: 'P1' }] }), { round: 'closure' })).failures[0], /previous must be an array of at most 100/);
  const many = prefix => Array.from({ length: 50 }, (_, index) => item(`${prefix}${index + 1}`, 'nit'));
  const extra = Array.from({ length: 1 }, () => ({ ...prior, id: 'S99' }));
  assert.match((await buildSummary(review({ previous: [...previous.slice(0, 51), ...extra], standards: many('S').map(f => ({ ...f, id: `S${100 + Number(f.id.slice(1))}` })), spec: many('P') }), { round: 'closure' })).failures[0], /more than 100 open findings/);
});

test('summary fails when the rendered comment would exceed the size limit', async () => {
  const big = prefix => Array.from({ length: 50 }, (_, index) => item(`${prefix}${index + 1}`, 'nit', { problem: 'x'.repeat(600), fix: 'y'.repeat(400) }));
  assert.match((await buildSummary(review({ standards: big('S'), spec: big('P') }))).failures[0], /exceeds 60000 characters/);
  assert.deepEqual((await buildSummary(review({ standards: big('S').slice(0, 10) }))).failures, []);
});

test('spec_note explains an empty spec axis', async () => {
  const { failures, out } = await buildSummary(review({ spec_note: 'No spec available' }));
  assert.deepEqual(failures, []);
  assert.match(out, /^## Spec\n> No spec available$/m);
});

test('summary fails closed on anything that is not the exact JSON shape', async () => {
  const many = Array.from({ length: 51 }, (_, index) => item(`S${index + 1}`, 'nit'));
  for (const body of [
    '',
    'REVIEW_SUMMARY head=x',
    '## Standards\nS1 [blocker] a.js:1 — prose, not JSON.',
    '[]',
    '"text"',
    review({ standards: undefined }),
    { standards: [], spec: [] },
    { ...review(), extra: [] },
    review({ standards: [item('S1', 'major')] }),
    review({ standards: [item('S1', 'constructor')] }),
    review({ standards: [item('S1', 'should'), item('S1', 'nit')] }),
    review({ standards: [item('P1', 'should')] }),
    review({ spec: [item('S1', 'should')] }),
    review({ standards: [item('S1', 'should', { line: 0 })] }),
    review({ standards: [item('S1', 'should', { line: '1' })] }),
    review({ standards: [item('S1', 'should', { problem: ' ' })] }),
    review({ standards: [item('S1', 'should', { fix: 'x'.repeat(401) })] }),
    review({ standards: [item('S1', 'should', { base: 'yes' })] }),
    review({ standards: [item('S1', 'should', { extra: 1 })] }),
    review({ standards: [{ id: 'S1', severity: 'should', path: 'a.js', line: 1, problem: 'x' }] }),
    review({ standards: many }),
    review({ spec_note: '' }),
    review({ previous: [{ id: 'S1', severity: 'nit', status: 'done', note: 'x' }] }),
  ]) {
    const result = await buildSummary(body, { round: 'closure' });
    assert.equal(result.failures.length, 1, JSON.stringify(body));
    assert.match(result.failures[0], /^Invalid review: /);
  }
});

test('the summary the workflow writes passes or fails the check gate', async () => {
  const gate = out => runGate([{ ...comment(out.trim()), body: `${out.trim()}\n\n[github run](${runUrl})` }]);
  assert.deepEqual((await gate((await buildSummary(review())).out)).failures, []);
  assert.deepEqual((await gate((await buildSummary(review({ standards: [item('S1', 'nit')] }))).out)).failures, []);
  assert.match((await gate((await buildSummary(review({ spec: [item('P1', 'should')] }))).out)).failures[0], /should=1/);
});

test('round resolves to closure only for an ancestor of the head', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'one');
  const first = git('rev-parse', 'HEAD');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'two');
  const second = git('rev-parse', 'HEAD');
  const run = async (comments, headSha) => {
    const outputs = {};
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await new AsyncFunction('github', 'context', 'core', 'require', scriptFor('Resolve review round'))(
        { rest: { issues: { listComments: 'l' } }, paginate: async () => comments },
        { repo: {}, payload: { pull_request: { number: 7, head: { sha: headSha } } } },
        { setOutput: (k, v) => { outputs[k] = v; } },
        require,
      );
    } finally { process.chdir(cwd); }
    return outputs;
  };
  const summaryLine = (sha, counts) => `REVIEW_SUMMARY head=${sha} round=1 ${counts}`;
  const bot = (sha, counts = 'blocker=0 should=0 nit=0', open = '') => ({ user: { login: 'github-actions[bot]' }, body: `<!-- review-open:${open} -->\n${summaryLine(sha, counts)}` });
  const closure = (prev, prevOpen) => ({ round: 'closure', prev, prev_open: prevOpen });
  const full = { round: '1', prev: '', prev_open: '' };
  assert.deepEqual(await run([bot(first)], second), closure(first, ''));
  assert.deepEqual(await run([bot(first, 'blocker=1 should=1 nit=1', ' S1:blocker P1:should S2:nit')], second), closure(first, 'S1:blocker P1:should S2:nit'));
  assert.deepEqual(await run([bot('b'.repeat(40), 'blocker=1 should=0 nit=0', ' S1:blocker')], second), full);
  assert.deepEqual(await run([{ user: { login: 'rando' }, author_association: 'NONE', body: bot(first).body }], second), full);
  // Same head as the newest summary: full review, never a fallback to an older summary.
  assert.deepEqual(await run([bot(second)], second), full);
  assert.deepEqual(await run([bot(first, 'blocker=0 should=1 nit=0', ' S1:should'), bot(second, 'blocker=1 should=0 nit=0', ' S1:blocker')], second), full);
  // The newest summary wins; a summary with no open list, or one that disagrees with its counts, cannot start a closure.
  assert.deepEqual(await run([bot(first, 'blocker=1 should=0 nit=0', ' S1:blocker'), bot(first, 'blocker=0 should=0 nit=0')], second), closure(first, ''));
  assert.deepEqual(await run([{ user: { login: 'github-actions[bot]' }, body: summaryLine(first, 'blocker=1 should=0 nit=0') }], second), full);
  assert.deepEqual(await run([bot(first, 'blocker=2 should=0 nit=0', ' S1:blocker')], second), full);
});

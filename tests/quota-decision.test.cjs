const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const script = path.join(root, 'scripts', 'quota-decision.sh');

function decide(pct, age, healthy, previous) {
  return execFileSync('bash', [script, pct, age, healthy, previous], { encoding: 'utf8' }).trim();
}

test('hard cut at 85%: below routes to GitHub, at/above never does', () => {
  assert.equal(decide('84.9', '30', 'true', 'none'), 'github');
  assert.equal(decide('85', '30', 'true', 'none'), 'vps');
  assert.equal(decide('87', '30', 'true', 'github'), 'vps');
  assert.equal(decide('90', '30', 'true', 'github'), 'vps');
});

test('missing or stale readings fall back to the VPS', () => {
  assert.equal(decide('', '', 'true', 'github'), 'vps');
  assert.equal(decide('unknown', 'unknown', 'true', 'github'), 'vps');
  assert.equal(decide('10', '721', 'true', 'none'), 'vps');
  assert.equal(decide('10', '720', 'true', 'none'), 'github');
});

test('VPS down routes to GitHub only with proven quota headroom', () => {
  assert.equal(decide('10', '30', 'false', 'none'), 'github');
  assert.equal(decide('95', '30', 'false', 'none'), 'wait');
  assert.equal(decide('', '', 'false', 'none'), 'wait');
});

test('a new quota cycle restores GitHub routing', () => {
  assert.equal(decide('99', '30', 'true', 'github'), 'vps');
  assert.equal(decide('1', '30', 'true', 'vps'), 'github');
});

test('read-quota uses gross upper bound, not netAmount (discount covers the quota)', () => {
  const script = path.join(root, 'scripts', 'read-quota.sh');
  const fixture = path.join(root, 'tests', 'fixtures', 'billing.json');
  const env = { ...process.env, INCLUDED_QUOTA_USD: '12' };
  // Reproduced case: product "Actions" (capital A), gross 10.8 fully
  // discounted (included quota), netAmount 0 -> 90% of $12, must cut.
  const out = execFileSync('bash', [script, '--fixture', fixture], {
    encoding: 'utf8',
    env: { ...env, NOW_EPOCH: String(1798700000 + 1800) },
  }).trim();
  assert.equal(out, '90.00 30');
  const [pct, age] = out.split(' ');
  assert.equal(decide(pct, age, 'true', 'github'), 'vps');
  // All products count toward the upper bound (5.0 + 5.2 of $12 = 85%).
  const multi = execFileSync('bash', [
    script, '--fixture', path.join(root, 'tests', 'fixtures', 'billing-multi.json'),
  ], { encoding: 'utf8', env: { ...env, NOW_EPOCH: String(1798700000 + 1800) } }).trim();
  assert.equal(multi, '85.00 30');
  // The same main fixture read 13 hours later is stale and must not route to GitHub.
  const stale = execFileSync('bash', [script, '--fixture', fixture], {
    encoding: 'utf8',
    env: { ...env, NOW_EPOCH: String(1798700000 + 13 * 3600) },
  }).trim().split(' ');
  assert.equal(decide(stale[0], stale[1], 'true', 'github'), 'vps');
  // No holder-confirmed included amount -> refuse to answer at all.
  const withoutIncluded = { ...process.env };
  delete withoutIncluded.INCLUDED_QUOTA_USD;
  assert.throws(() => execFileSync('bash', [script, '--fixture', fixture], {
    encoding: 'utf8', stdio: 'pipe', env: withoutIncluded,
  }));
  // An item without grossAmount is insufficient data -> fail closed.
  assert.throws(() => execFileSync('bash', [
    script, '--fixture', path.join(root, 'tests', 'fixtures', 'billing-broken.json'),
  ], { encoding: 'utf8', stdio: 'pipe', env }));
  // An empty usage list is refused, never read as 0%.
  assert.throws(() => execFileSync('bash', [
    script, '--fixture', path.join(root, 'tests', 'fixtures', 'billing-empty.json'),
  ], { encoding: 'utf8', stdio: 'pipe', env }));
});

test('a failed quota read routes fail-closed end to end', () => {
  const script = path.join(root, 'scripts', 'read-quota.sh');
  const env = { ...process.env, INCLUDED_QUOTA_USD: '12' };
  // API/reading failure (broken fixture stands in for a failed call):
  // the monitor substitutes unknown/unknown, never simulated inputs.
  assert.throws(() => execFileSync('bash', [
    script, '--fixture', path.join(root, 'tests', 'fixtures', 'billing-broken.json'),
  ], { encoding: 'utf8', stdio: 'pipe', env }));
  assert.equal(decide('unknown', 'unknown', 'true', 'github'), 'vps');
  assert.equal(decide('unknown', 'unknown', 'false', 'github'), 'wait');
});

test('resolve-runner expires hosted routing and never extends it', () => {
  const script = path.join(root, 'scripts', 'resolve-runner.sh');
  const resolve = (env) => execFileSync('bash', [script], {
    encoding: 'utf8', env: { ...process.env, ...env },
  }).trim();
  const base = { VPS_RUNNER_JSON: '["self-hosted","Linux","ARM64"]', NOW_EPOCH: '1000' };
  // Fresh hosted routing is honored while the pilot is on.
  assert.equal(resolve({ ...base, CI_OFFLOAD_POLICY: 'on', CI_OFFLOAD_RUNNER: '["ubuntu-latest"]', CI_OFFLOAD_EXPIRES_AT: '2000' }), '["ubuntu-latest"]');
  // Expired hosted routing falls back to the VPS labels (monitor stopped
  // or its write failed: the old destination is never perpetuated).
  assert.equal(resolve({ ...base, CI_OFFLOAD_POLICY: 'on', CI_OFFLOAD_RUNNER: '["ubuntu-latest"]', CI_OFFLOAD_EXPIRES_AT: '999' }), '["self-hosted","Linux","ARM64"]');
  // Missing expiry is not freshness.
  assert.equal(resolve({ ...base, CI_OFFLOAD_POLICY: 'on', CI_OFFLOAD_RUNNER: '["ubuntu-latest"]' }), '["self-hosted","Linux","ARM64"]');
  // While opted in, the legacy CI_RUNNER fallback is never consulted.
  assert.equal(resolve({ ...base, CI_OFFLOAD_POLICY: 'on', CI_RUNNER: '["ubuntu-latest"]' }), '["self-hosted","Linux","ARM64"]');
  // Without the pilot, the legacy fallback keeps today's behavior.
  assert.equal(resolve({ ...base, CI_RUNNER: '["ubuntu-latest"]' }), '["ubuntu-latest"]');
  assert.equal(resolve({ ...base }), '["self-hosted","Linux","ARM64"]');
});

test('the quota monitor refuses simulated writes and clears stale hosting', () => {
  const file = path.join(root, '.github', 'workflows', 'quota-monitor.yml');
  const text = fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  assert.ok(text.includes("inputs.source == 'simulation' && inputs.apply"),
    'simulation + apply must be refused before any write');
  assert.ok(!/mode=apply/.test(text.split("mode=preview")[1].split('\n').slice(0, 3).join('\n'))
    || text.includes('[ "$SOURCE" = real ] && [ "$APPLY" = true ]'),
    'writes require the real source');
  assert.ok(text.includes('scripts/read-quota.sh'), 'real mode must read via read-quota.sh');
  assert.ok(text.includes('variable delete CI_OFFLOAD_RUNNER'),
    'wait/vps-without-labels must clear the routed variable, not perpetuate hosting');
  assert.ok(text.includes('READ_OK'), 'a failed reading must be reported, not hidden');
  assert.ok(text.includes('SPEND_CAP_CONFIRMED'),
    'hosted routing must require the holder-confirmed spend cap');
  assert.ok(text.includes('INCLUDED_QUOTA_USD'),
    'the real reading must require the holder-confirmed included quota (USD)');
  assert.ok(text.includes('CI_OFFLOAD_EXPIRES_AT'),
    'every routing write must carry an expiry for consumer-side resolution');
  assert.ok(!text.includes('run rerun') && !text.includes('workflow run'),
    'the monitor must never dispatch or rerun jobs (wait dispatches nothing)');
  assert.ok(/if .*SOURCE.*real.*?QUOTA_PCT=unknown.*?QUOTA_AGE=unknown.*?READ_OK=false.*?else\s+QUOTA_PCT=\$SIM_PCT/s.test(text),
    'in real mode a missing reading must become unknown, never the simulation inputs');
  const scan = fs.readFileSync(path.join(root, '.github', 'workflows', 'secret-scan.yml'), 'utf8');
  assert.ok(scan.includes("CI_OFFLOAD_POLICY == 'on'") && scan.includes('head.repo.full_name'),
    'secret-scan route must be pilot-only and fork-guarded');
  assert.ok(scan.includes('needs.route.outputs.runner'),
    'secret-scan must consume the route job resolution');
});

test('the quota monitor is simulation-only until billing is confirmed', () => {
  const file = path.join(root, '.github', 'workflows', 'quota-monitor.yml');
  const active = fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'));
  const guard = active.join(' ').split('route:')[1].split('runs-on:')[0].replace(/\s+/g, ' ').trim();
  assert.equal(guard, "if: >- github.ref == 'refs/heads/main' && github.event.repository.private == false && (github.event_name == 'workflow_dispatch' || (github.event_name == 'schedule' && vars.QUOTA_MONITOR_ENABLED == 'true' && vars.SPEND_CAP_CONFIRMED == 'true' && vars.INCLUDED_QUOTA_USD != ''))");
  assert.ok(active.some(line => line.includes("cron: '17 */4 * * *'")));
  assert.ok(active.some(line => line.includes("runs-on: ubuntu-latest")));
  assert.ok(active.some(line => line.includes("github.event_name == 'schedule' && 'real' || inputs.source")));
  assert.ok(active.some(line => line.includes("github.event_name == 'schedule' || inputs.apply")));
  const text = active.join('\n');
  assert.ok(/apply:[\s\S]*?default:\s*false/.test(text),
    'quota-monitor.yml must default to simulation (apply=false)');
});

test('real routing never falls back to simulated usage or publishes private details', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/quota-monitor.yml'), 'utf8');
  const route = workflow.split('- name: Route every opted-in repository')[1].split('run: |')[1];
  const mock = `
    gh() {
      case "$1 $2" in
        "repo list") echo owner/private-example ;;
        "variable get") echo on ;;
        "variable set") echo "$3=$7" >> "$RUNNER_TEMP/writes" ;;
        *) return 1 ;;
      esac
    }
  `;
  for (const [reading, destination, status] of [['84.17 0', 'github', 0], ['85 0', 'vps', 0], ['', 'vps', 1]]) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'quota-test-'));
    try {
      const summary = path.join(dir, 'summary');
      fs.writeFileSync(path.join(dir, 'quota'), reading + '\n');
      const result = require('node:child_process').spawnSync('bash', ['-c', mock + route], {
        cwd: root, encoding: 'utf8',
        env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary,
          OWNER: 'owner', SOURCE: 'real', APPLY: 'true', SIM_PCT: '0', SIM_AGE: '0',
          VPS_HEALTHY: 'true', SPEND_CAP_CONFIRMED: 'true', GH_TOKEN: 'fixture' },
      });
      assert.equal(result.status, status, result.stderr);
      const output = fs.readFileSync(summary, 'utf8') + result.stdout + result.stderr;
      assert.ok(output.includes('Destination: ' + destination));
      assert.doesNotMatch(output, /private-example|84\.17/);
      const writes = fs.readFileSync(path.join(dir, 'writes'), 'utf8');
      assert.equal(writes.includes('ubuntu-latest'), destination === 'github');
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  }
});

test('compute excludes only confirmed free standard public usage', () => {
  const item = { product: 'Actions', unitType: 'minutes', sku: 'Actions Linux',
    repositoryName: 'example/open', grossAmount: 4.20, discountAmount: 4.20, netAmount: 0 };
  const privateUse = { ...item, repositoryName: 'example/private', grossAmount: 8.40, discountAmount: 8.40 };
  function read(change = {}, summary = 12.60) {
    const data = { publicRepos: ['example/open'], usageItems: [privateUse, { ...item, ...change }],
      summary: { usageItems: [{ grossAmount: summary }] } };
    return execFileSync('bash', [path.join(root, 'scripts/read-quota.sh'), '--fixture', '-'],
      { input: JSON.stringify(data), encoding: 'utf8', env: { ...process.env, INCLUDED_QUOTA_USD: '12' } }).trim();
  }
  assert.equal(read(), '70.00 0');
  assert.equal(read({ repositoryName: 'open', sku: 'actions_linux' }), '70.00 0');
  assert.equal(read({}, 14.40), '85.00 0');
  for (const change of [{ sku: 'actions_linux_32_core' }, { repositoryName: 'other/open' },
    { repositoryName: null }, { netAmount: 1 }, { discountAmount: 0 }, { product: 'Unknown' }]) {
    assert.equal(read(change), '105.00 0');
  }
});

test('a verified compute baseline charges new gross, never stacks discounts and expires', () => {
  function read(total, month = '2025-01', baseline = '2025-01:14.00:9.00') {
    const item = { product: 'Actions', unitType: 'minutes', sku: 'actions_linux',
      repositoryName: 'example/open', grossAmount: total, discountAmount: total, netAmount: 0 };
    return execFileSync('bash', [path.join(root, 'scripts/read-quota.sh'), '--fixture', '-'], {
      input: JSON.stringify({ usageItems: [item], publicRepos: ['example/open'] }),
      stdio: 'pipe', encoding: 'utf8', env: { ...process.env, INCLUDED_QUOTA_USD: '12',
        COMPUTE_BASELINE: baseline, NOW_EPOCH: String(Date.parse(month + '-02T00:00:00Z') / 1000) },
    }).trim();
  }
  assert.equal(read(14), '75.08 0');
  assert.equal(read(15.19), '85.00 0');
  assert.equal(read(2, '2025-02'), '0.00 0');
  assert.throws(() => read(13));
  assert.throws(() => read(14, '2025-01', '2025-01:14:-1'));
});

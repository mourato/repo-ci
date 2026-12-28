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

test('read-quota parses a saved billing response into pct and age', () => {
  const script = path.join(root, 'scripts', 'read-quota.sh');
  const fixture = path.join(root, 'tests', 'fixtures', 'billing.json');
  const out = execFileSync('bash', [script, '--fixture', fixture], {
    encoding: 'utf8',
    env: { ...process.env, NOW_EPOCH: String(1798700000 + 1800) },
  }).trim();
  assert.equal(out, '85.00 30');
  // The same fixture read 13 hours later is stale and must not route to GitHub.
  const stale = execFileSync('bash', [script, '--fixture', fixture], {
    encoding: 'utf8',
    env: { ...process.env, NOW_EPOCH: String(1798700000 + 13 * 3600) },
  }).trim().split(' ');
  assert.equal(decide(stale[0], stale[1], 'true', 'github'), 'vps');
  // A malformed response (no includedMinutes) fails closed: no output, exit 1.
  assert.throws(() => execFileSync('bash', [
    script, '--fixture', path.join(root, 'tests', 'fixtures', 'billing-broken.json'),
  ], { encoding: 'utf8', stdio: 'pipe' }));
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
});

test('the quota monitor is simulation-only until billing is confirmed', () => {
  const file = path.join(root, '.github', 'workflows', 'quota-monitor.yml');
  const active = fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'));
  assert.ok(!active.some((line) => line.trimStart().startsWith('schedule:')),
    'quota-monitor.yml must not run on a schedule before the spend cap is proven');
  const text = active.join('\n');
  assert.ok(/apply:[\s\S]*?default:\s*false/.test(text),
    'quota-monitor.yml must default to simulation (apply=false)');
});

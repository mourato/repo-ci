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

test('below 85% routes to GitHub; the cut is at 85', () => {
  assert.equal(decide('84.9', '30', 'true', 'none'), 'github');
  assert.equal(decide('85', '30', 'true', 'none'), 'vps');
  assert.equal(decide('90', '30', 'true', 'github'), 'vps');
});

test('the 85-90% band keeps the previous destination', () => {
  assert.equal(decide('87', '30', 'true', 'github'), 'github');
  assert.equal(decide('87', '30', 'true', 'vps'), 'vps');
  assert.equal(decide('87', '30', 'true', 'none'), 'vps');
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

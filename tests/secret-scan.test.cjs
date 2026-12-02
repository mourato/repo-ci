const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// The merge script trusts this check on every PR. If the job skipped
// local-review PRs again, each merge would need gitleaks on the local machine.
test('secret-scan job never depends on the local-review label', () => {
  const file = path.join(__dirname, '..', '.github', 'workflows', 'secret-scan.yml');
  const active = fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'));
  assert.ok(!active.some((line) => line.includes('local-review')),
    'secret-scan.yml must not reference the local-review label outside comments');
});

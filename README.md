# repo-ci

Shared AI workflows for my repositories.

- `opencode-review.yml`: automatic review on every non-draft PR, using OpenCode Go.
  The agent merge script labels private-repo PRs `local-review` by default, so
  there a local agent reviews instead and the VPS runner queue stays free.
- `claude-mention.yml`: Claude Code runs when the owner comments `@claude` on a PR or issue.
- `secret-scan.yml`: gitleaks scans the commits of every PR, drafts included, and
  fails the `secret-scan / gitleaks` check when it finds a secret. The log redacts
  secret values. It stands in for GitHub secret scanning, which private
  repositories on the Free plan lack, but only for commits that arrive through
  a PR: direct pushes to the default branch are not scanned. It runs on
  `local-review` PRs too, so merging never needs gitleaks installed locally.
  Repositories with an older `ai.yml` must add the `secret-scan` job from the
  template.

- `vps-fallback.yml`: moves private-repo CI off the VPS while it is down. See
  [VPS fallback](#vps-fallback).
- `quota-monitor.yml`: routes opted-in repositories by shared Actions quota
  (simulation only until billing access and the spend cap are confirmed). See
  [Quota offload pilot](#quota-offload-pilot).

## Add to a project repo

1. Copy `templates/ai.yml` to `.github/workflows/ai.yml`.
2. Set the secrets: `scripts/set-secrets.sh <repo>`.

## Review result

The `auto-review / review` check reflects the review findings. It fails when
`blocker` or `should` is greater than zero; optional `nit` findings do not fail
it. The full review remains a PR comment. This workflow does not submit a
formal approval or request-changes review.

The Standards axis also checks the criteria of each skill listed in the PR
body's `Skills de qualidade:` line, read from the base branch. A listed skill
that is not on the base branch yields one `nit`, so it never fails the check.
A finding that cites one of those criteria sets `base` to `true`, and the
comment shows `<path>:<line> (base)` so the reader knows the file is the base
version.

The model never writes the review text or the `REVIEW_SUMMARY` line. It returns
one JSON object with `previous`, `standards`, `spec`, and an optional
`spec_note`. Each finding has `id`, `severity` (`blocker`, `should`, `nit`),
`path`, `line`, `problem`, `fix`, and an optional `base` flag. The workflow
validates the exact shape, renders the comment, and counts the findings. The run
fails on anything else: prose, an extra or missing key, an unknown severity, a
duplicate ID across `previous`, `standards`, and `spec`, a rendered comment over
60000 characters, or an empty review.

The workflow also decides the round. It reads the newest `REVIEW_SUMMARY` from
the bot or a repository member. The round is `closure` only when that summary
names an older ancestor of the head and its hidden `review-open` list matches its
counts. Otherwise, including a rerun on the same head, it is a full round 1.
Round 1 must have an empty `previous`. A closure round must list in `previous`
every finding the last review left open, with the same `id` and `severity`. Every
`id` is unique across `previous`, `standards`, and `spec`. Only findings in
`standards`, `spec`, and `previous` entries marked `still open` count, up to 100.
The comment shows model text on one line, with mentions, markdown links, and HTML
openers neutralized.

The check accepts only the comment posted by `github-actions[bot]` for the
current run and attempt, with a valid `REVIEW_SUMMARY` for the reviewed head.
A missing, malformed, or ambiguous result fails the check. OpenCode or GitHub
API errors also fail it. Fork and Dependabot reviews remain skipped.

After a new push, the next review can pass once required findings are resolved
or settled through the existing `CI triage` procedure. Repositories calling
the shared workflow at `@main` receive the change when it is merged here;
their workflow template needs no update. To prevent merging on GitHub, make
`auto-review / review` and `secret-scan / gitleaks` required checks in the target branch's protection or
ruleset, where the repository's plan supports it. A failing optional check
alone does not prevent a merge.

## VPS fallback

Private repositories run CI on self-hosted runners on one VPS. Each such
`runs-on` reads the repository variable `CI_RUNNER` and uses the VPS when it is
unset. `vps-fallback.yml` sets `CI_RUNNER` to `["ubuntu-latest"]` in every
private repository when the VPS goes down, reruns runs stuck in the queue, and
deletes the variable when the VPS is back.

Setup, once:

1. Create a fine-grained token for all repositories with Variables and Actions
   read/write and Metadata read. Save it as the `FALLBACK_TOKEN` secret here.
2. Create a second fine-grained token for this repository only, with Contents
   read/write (needed by the dispatch API).
3. In healthchecks.io, create a check with period 1 minute and grace 2 minutes.
   On the VPS, ping it every minute from cron:
   `* * * * * curl -fsS -m 10 --retry 3 -o /dev/null https://hc-ping.com/<uuid>`.
4. Add a webhook integration to the check: POST to
   `https://api.github.com/repos/mourato/repo-ci/dispatches` with headers
   `Authorization: Bearer <token from step 2>` and
   `Accept: application/vnd.github+json`. Body on down:
   `{"event_type":"vps-down"}`; body on up: `{"event_type":"vps-up"}`.

Manual switch when the webhook did not fire: run the workflow from the Actions
tab, or `gh workflow run vps-fallback.yml -R mourato/repo-ci -f state=down`.

GitHub-hosted fallback runners are x86_64 and start clean, while the VPS is
ARM64 with preinstalled tools. A job that only works on the VPS fails during an
outage; keep setup steps in the workflow itself.

## Quota offload pilot

Repositories opt in explicitly; everyone else keeps the routing above
untouched. The pilot is designed in agent-config's
`docs/adr/0007-actions-quota-offload-pilot.md` (issue #664): strictly
below 85% of the shared Actions cycle, eligible jobs run on
GitHub-hosted runners; at/above 85% (hard cut, no hysteresis), or when
the reading is missing, unreadable, or older than 12 hours, jobs run on
the VPS; when the VPS is down without quota-proven headroom (`wait`),
jobs queue on the VPS labels and no billed minutes are spent.
Repositories with `CI_OFFLOAD_POLICY=on` are skipped by
`vps-fallback.yml`, so VPS recovery never deletes the offload policy
and an outage never forces billed minutes past the cap. While opted
in, consumer workflows never read the legacy `CI_RUNNER` variable:
routing comes from `CI_OFFLOAD_RUNNER` with the repo's VPS labels as
default, so a stale hosted destination cannot be perpetuated. Fork PRs
never run on the self-hosted runner.

Opt in a repository:

1. Set its variables: `CI_OFFLOAD_POLICY=on` and `CI_OFFLOAD_VPS_RUNNER`
   to that repository's own VPS runner labels as JSON
   (e.g. `["self-hosted","Linux","ARM64"]`).
2. Give its workflows the opted-in `runs-on` expression (priority to
   `CI_OFFLOAD_RUNNER` when the policy is on, else the existing
   `CI_RUNNER` logic), as in agent-config's `vps-validate.yml`.
3. Run `quota-monitor` from the Actions tab with `apply=false` first and
   read the anonymized decisions in the run summary; repeat with `apply=true`
   only after checking the decisions. Writes require
   `source=real` **and** `apply=true`; `source=simulation` with
   `apply=true` is refused before anything runs, so simulated data can
   never write a variable.

The monitor compares the monthly billing report and summary and uses
the higher gross total. It subtracts fully discounted standard Actions
minutes only for repositories listed as public under the same owner.
Private minutes count even when included credits reduce their bill to
zero. Unattributed costs and unknown SKUs still count. This is an
estimate, since visibility can change and billing reports can lag.
If billing or repository discovery fails, the monitor falls back to
the VPS. No additional token permissions are needed for public lookup.
When the report cannot classify free usage, the optional Actions secret
`COMPUTE_BASELINE` accepts `YYYY-MM:grossUSD:computeUsedUSD` from one
account overview for that UTC month. Use the total gross and the Compute
meter together, never the discount or net bill. This mode counts every
new gross dollar plus a cent for display rounding. It replaces the public
estimate and never subtracts it twice. A report behind the snapshot fails
closed. The next month ignores the snapshot automatically.
The reader requires the holder-confirmed
`INCLUDED_QUOTA_USD` repository variable. Activation additionally needs a `BILLING_TOKEN`
secret with billing read access (the billing API answered 404 without
the `user` scope on 2026-12-28, and `FALLBACK_TOKEN` does not hold that
permission) and `SPEND_CAP_CONFIRMED=true`, the holder's confirmation
that spending beyond the included quota is blocked — without it a
hosted destination is downgraded to the VPS. The monitor runs on a standard GitHub-hosted Linux runner only in this
public repository on main. After a successful manual real preview and
apply, set `QUOTA_MONITOR_ENABLED=true` here to refresh every four hours
at minute 17 UTC. The scheduled job requires the spend confirmation and
the included quota. It uses real readings only. Remove the enable flag
to stop refreshes. Existing decisions expire within six hours.
The public summary omits private repository names and quota percentages.

In real mode, a failed reading clears
opted-in repositories off GitHub-hosted runners and ends the run
failed. Every routing write carries `CI_OFFLOAD_EXPIRES_AT` (6 h);
consumer `route` jobs (`scripts/resolve-runner.sh` is the canonical
logic) resolve expired routing to the VPS labels, so a stopped monitor
or a failed write never perpetuates hosting. Adjust the reserve by
editing the 85/720 constants in `scripts/quota-decision.sh` and,
together, in agent-config's `scripts/ci_offload.py`.

Diagnosing a stuck queue: check the repository's `CI_OFFLOAD_*` variables
and the monitor's last summary. A `wait` decision clears
`CI_OFFLOAD_RUNNER`, so runs queue on the VPS labels by design rather
than spending — including when the previous destination was
GitHub-hosted. Disable the pilot for one repository with
`gh variable delete CI_OFFLOAD_POLICY --repo <repo>` and
`gh variable delete CI_OFFLOAD_RUNNER --repo <repo>`; routing and the
local full gate return to the pre-pilot behavior immediately, with no
effect on other repositories.

## Local validation

Run `make check` with Node.js 22 or later. The tests execute the scripts from
the reusable workflow with a simulated GitHub API, including clean and failing
reviews, closure rounds, stale or untrusted comments, and invalid summaries.

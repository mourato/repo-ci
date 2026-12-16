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

## Local validation

Run `make check` with Node.js 22 or later. The tests execute the scripts from
the reusable workflow with a simulated GitHub API, including clean and failing
reviews, closure rounds, stale or untrusted comments, and invalid summaries.

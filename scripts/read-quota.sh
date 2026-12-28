#!/usr/bin/env bash
# Usage: read-quota.sh [--fixture FILE]
#
# Prints "<pct> <age_minutes>" for the shared Actions quota, or exits 1
# with nothing on stdout when the reading is unavailable or malformed.
# Fail-closed is the point: quota-monitor treats any failure as
# "unknown" and routes opted-in repositories off GitHub-hosted runners.
#
# Live mode calls the billing API (users/$OWNER/settings/billing/actions)
# with GH_TOKEN; that token needs billing read access, which the
# FALLBACK_TOKEN does not hold. Age is 0 for a live reading. Fixture
# mode parses a saved billing response offline (used by the tests);
# age comes from its fetched_at_epoch vs NOW_EPOCH (default: now).
set -euo pipefail

fixture=''
if [[ ${1:-} == --fixture ]]; then
  [[ $# -ge 2 ]] || { echo 'usage: read-quota.sh [--fixture FILE]' >&2; exit 2; }
  fixture=$2
fi
now=${NOW_EPOCH:-$(date +%s)}

if [[ -n $fixture ]]; then
  json=$(cat "$fixture")
else
  : "${OWNER:?OWNER is required for a live billing reading}" >&2
  json=$(gh api "users/$OWNER/settings/billing/actions") \
    || { echo 'read-quota: billing API read failed' >&2; exit 1; }
fi

printf '%s' "$json" | python3 -c '
import json, sys
now = int(sys.argv[1])
try:
    data = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
included = data.get("includedMinutes")
used = data.get("totalMinutesUsed")
if used is None and isinstance(data.get("minutesUsedBreakdown"), list):
    used = sum(entry.get("minutesUsed", 0) for entry in data["minutesUsedBreakdown"]
               if isinstance(entry, dict))
if not isinstance(included, (int, float)) or included <= 0 \
        or not isinstance(used, (int, float)):
    sys.exit(1)
fetched = data.get("fetched_at_epoch")
age_minutes = 0 if fetched is None else max(0, (now - int(fetched)) // 60)
print(f"{used * 100.0 / included:.2f} {age_minutes}")
' "$now" || { echo 'read-quota: billing response malformed' >&2; exit 1; }

#!/usr/bin/env bash
# Usage: read-quota.sh [--fixture FILE]
#
# Prints "<pct> <age_minutes>": the percentage of the account's included
# Actions compute quota (a MONETARY amount, shared across products)
# already consumed in the current cycle, or exits 1 with nothing on
# stdout when the reading is unavailable or insufficient. Fail-closed
# is the point: quota-monitor treats any failure as "unknown" and
# routes opted-in repositories off GitHub-hosted runners.
#
# Live mode reads the billing usage summary API
# (GET /users/{username}/settings/billing/usage/summary, or
# /organizations/{org}/... when BILLING_ACCOUNT_TYPE=org) with GH_TOKEN;
# that token needs billing read access, which FALLBACK_TOKEN does not
# hold. The included amount is NOT in the API response: the holder
# confirms INCLUDED_QUOTA_USD externally (plan value, see the plan
# table at docs.github.com/en/billing/concepts/product-billing/
# github-actions) and this script refuses to answer without it.
#
# ESTIMATE (conservative upper bound): netAmount does NOT measure
# included-quota consumption — usage covered by the included amount
# lands in discountAmount (together with separately-free public
# usage), so netAmount is ~0 exactly while the quota is being consumed
# (Actions grossAmount 10.8 / discountAmount 10.8 / netAmount 0 is 90%
# of a $12 quota, not 0%). We sum grossAmount over ALL usage items —
# every product that might share the included compute quota, unknown
# products and any product-name casing included — as an upper bound on
# eligible gross consumption. Overcounting cuts to the VPS early (safe
# direction); undercounting would spend. An item without numeric
# grossAmount, or an empty/missing usageItems list, is insufficient
# data and fails closed.
# Age is 0 for a live reading. Fixture mode parses a saved billing
# response offline (used by the tests); age comes from its
# fetched_at_epoch vs NOW_EPOCH (default: now). NOW_EPOCH also selects
# the year/month queried live.
set -euo pipefail

fixture=''
if [[ ${1:-} == --fixture ]]; then
  [[ $# -ge 2 ]] || { echo 'usage: read-quota.sh [--fixture FILE]' >&2; exit 2; }
  fixture=$2
fi
now=${NOW_EPOCH:-$(date +%s)}

: "${INCLUDED_QUOTA_USD:?INCLUDED_QUOTA_USD (holder-confirmed included quota, USD) is required}" >&2

if [[ -n $fixture ]]; then
  json=$(cat "$fixture")
else
  : "${OWNER:?OWNER is required for a live billing reading}" >&2
  read -r year month <<< "$(python3 -c '
import datetime, sys
moment = datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc)
print(moment.year, moment.month)' "$now")"
  account_type=${BILLING_ACCOUNT_TYPE:-user}
  if [[ $account_type == org ]]; then
    endpoint="organizations/$OWNER/settings/billing/usage/summary"
  else
    endpoint="users/$OWNER/settings/billing/usage/summary"
  fi
  json=$(gh api "$endpoint?year=$year&month=$month") \
    || { echo 'read-quota: billing API read failed' >&2; exit 1; }
fi

printf '%s' "$json" | python3 -c '
import json, os, sys
now = int(sys.argv[1])
try:
    included = float(os.environ["INCLUDED_QUOTA_USD"])
    data = json.load(sys.stdin)
except (ValueError, KeyError):
    sys.exit(1)
items = data.get("usageItems")
if included <= 0 or not isinstance(items, list) or not items:
    sys.exit(1)
used_usd = 0.0
for item in items:
    if not isinstance(item, dict):
        sys.exit(1)
    amount = item.get("grossAmount")
    if not isinstance(amount, (int, float)):
        sys.exit(1)
    used_usd += amount
fetched = data.get("fetched_at_epoch")
age_minutes = 0 if fetched is None else max(0, (now - int(fetched)) // 60)
print(f"{used_usd * 100.0 / included:.2f} {age_minutes}")
' "$now" || { echo 'read-quota: billing response insufficient' >&2; exit 1; }

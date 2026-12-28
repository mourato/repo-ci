#!/usr/bin/env bash
# Usage: quota-decision.sh PCT AGE_MINUTES VPS_HEALTHY PREVIOUS
#
# PCT is the Actions quota used this cycle, in percent (empty or
# "unknown" when unavailable). AGE_MINUTES is the reading's age; a
# reading older than 720 minutes (12 h) counts as unavailable.
# VPS_HEALTHY is true|false. PREVIOUS is github|vps|none.
# Prints one word: github, vps, or wait.
#
# Mirrors scripts/ci_offload.py in agent-config (ADR 0007) for eligible
# jobs: GitHub-hosted below 85% of the cycle, keep the previous
# destination inside the 85-90% hysteresis band, the VPS at/above it or
# whenever the reading is unavailable, and wait (no billed minutes, no
# routing change) when the VPS is down without a quota-proven fallback.
set -euo pipefail

pct=${1:-}
age=${2:-}
healthy=${3:-true}
previous=${4:-none}

num='^[0-9]+([.][0-9]+)?$'
usable=false
if [[ $pct =~ $num && $age =~ $num ]] \
  && (( $(awk -v a="$age" 'BEGIN { print (a <= 720) }') )); then
  usable=true
fi

prefer_github=false
if [[ $usable == true ]]; then
  if (( $(awk -v p="$pct" 'BEGIN { print (p < 85) }') )) \
    || { [[ $previous == github ]] \
      && (( $(awk -v p="$pct" 'BEGIN { print (p < 90) }') )); }; then
    prefer_github=true
  fi
fi

if [[ $prefer_github == true ]]; then
  echo github
elif [[ $healthy == true ]]; then
  echo vps
else
  echo wait
fi

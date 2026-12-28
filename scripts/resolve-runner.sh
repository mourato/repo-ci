#!/usr/bin/env bash
# Canonical consumer-side routing for the quota offload pilot.
#
# Prints the runner JSON a consumer workflow should use, from:
#   CI_OFFLOAD_POLICY, CI_OFFLOAD_RUNNER, CI_OFFLOAD_EXPIRES_AT (epoch),
#   CI_RUNNER (legacy fallback), VPS_RUNNER_JSON (this repo's VPS labels),
#   NOW_EPOCH (optional; default: now)
#
# Consumer workflows embed this same logic in their `route` job because
# `runs-on` is chosen before any step of the consuming job can run; the
# route job itself runs on the VPS labels while the pilot is on, so a
# `wait` queues there and dispatches nothing.
#
# Rules:
# - Pilot on: CI_OFFLOAD_RUNNER only while unexpired; expired, missing
#   or cleared routing resolves to VPS_RUNNER_JSON. CI_RUNNER is never
#   consulted while opted in, so a stale hosted destination cannot be
#   perpetuated when the monitor stops or its write fails.
# - Pilot off: today's behavior (CI_RUNNER or the VPS labels).
set -euo pipefail

now=${NOW_EPOCH:-$(date +%s)}
vps=${VPS_RUNNER_JSON:-'["self-hosted","Linux","ARM64"]'}

if [[ ${CI_OFFLOAD_POLICY:-} == on ]]; then
  expires=${CI_OFFLOAD_EXPIRES_AT:-}
  case "$expires" in
    ''|*[!0-9]*) expires=0 ;;
  esac
  if [[ -n ${CI_OFFLOAD_RUNNER:-} ]] && (( now <= expires )); then
    printf '%s\n' "$CI_OFFLOAD_RUNNER"
  else
    printf '%s\n' "$vps"
  fi
elif [[ -n ${CI_RUNNER:-} ]]; then
  printf '%s\n' "$CI_RUNNER"
else
  printf '%s\n' "$vps"
fi

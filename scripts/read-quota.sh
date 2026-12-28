#!/usr/bin/env bash
# Print the conservative compute percentage and age, or fail without a reading.
set -euo pipefail
exec python3 "$(dirname "$0")/compute_quota.py" "$@"

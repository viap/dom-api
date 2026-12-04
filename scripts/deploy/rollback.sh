#!/usr/bin/env bash
set -euo pipefail

# An application-directory backup carries no evidence about compatible DB state.
echo "Old-binary rollback is disabled for the course cutover release. Keep writers fenced and follow docs/prepare-client-entries.md." >&2
exit 1

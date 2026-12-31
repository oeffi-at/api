#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

# Zweck und ENV_FILE wie in run-frequent-imports.sh.

cd "$(dirname "$(readlink -f "$0")")/../.."

# Der Soll-Fahrplan (ADR-0055) liest sehr große Dateien; die Grenze hält den
# Speicherbedarf klein.
exec node --max-old-space-size=512 --env-file="${ENV_FILE:-../config/.env}" dist/jobs/run-daily-imports.js

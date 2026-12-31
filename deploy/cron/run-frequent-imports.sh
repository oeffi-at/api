#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

# Für Scheduler, die nur ein Skript ohne Argumente und Umgebungsvariablen
# starten. Die Einstellungen stehen in config/.env neben dem App-Ordner,
# damit ein Update sie nicht überschreibt; ENV_FILE nennt eine andere Datei.

cd "$(dirname "$(readlink -f "$0")")/../.."

# Ein hängender Lauf würde sonst alle folgenden blockieren, wenn der
# Scheduler keine gleichzeitigen Läufe zulässt. 240 Sekunden liegen unter dem
# empfohlenen Takt von fünf Minuten.
exec timeout --signal=TERM --kill-after=30 "${FREQUENT_IMPORTS_TIMEOUT_SECONDS:-240}" \
  node --env-file="${ENV_FILE:-../config/.env}" dist/jobs/run-frequent-imports.js

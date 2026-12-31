// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Canonical spelling of Wiener Linien line names across the WL feeds.
 *
 * Wiener Linien does not spell every line the same way in all of its feeds.
 * The Badner Bahn (Wiener Lokalbahnen, WL `LineID` 399, `ptTramWLB`) is
 * `LB` in `wienerlinien-ogd-linien.csv` and in the trafficInfoList/newsList
 * `relatedLines`, but `WLB` in the real-time monitor (`lines[].name`) —
 * verified live 2026-11-25. Without one spelling the Abfahrtsmonitor drops
 * every Badner Bahn departure (the platform is `LB`, the departure `WLB`),
 * and disruptions land on a second `lines` row without a mode.
 *
 * `WLB` is the canonical name: it is what the real-time monitor shows, what
 * the `badner_bahn` mode pattern (`^WLB$`) matches and what the existing
 * `lines` row with that mode already carries. See ADR-0048.
 */
const WL_LINE_NAME_ALIASES: ReadonlyMap<string, string> = new Map([['LB', 'WLB']])

export function canonicalWlLineName(name: string): string {
  const trimmed = name.trim()
  return WL_LINE_NAME_ALIASES.get(trimmed.toUpperCase()) ?? trimmed
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0037: which member's text a grouped Disruption shows.
 *
 * Since grouping keys normalise decoration (content-hash.ts
 * #normalizeGroupingText), one group can hold members whose raw text still
 * differs slightly — e.g. "…Schlachthausgasse" and "…Schlachthausgasse >".
 * Writing each member's own text in turn ("last writer wins") would flip the
 * title on every tick and manufacture a new version each time. Instead the
 * group writes one deterministic representative:
 *
 *  1. the member whose raw text equals what is already stored (stable — no
 *     change at all while that member is still present);
 *  2. otherwise the member with the smallest external id.
 *
 * Pure function — no DB access — see group-representative.test.ts.
 */

export interface RepresentativeCandidate {
  normalized: { externalId: string; title: string; description: string }
}

export function pickGroupRepresentative<T extends RepresentativeCandidate>(
  entries: readonly T[],
  current: { title: string; description: string } | null,
): T | undefined {
  if (current !== null) {
    const matching = entries
      .filter(
        (e) =>
          e.normalized.title === current.title && e.normalized.description === current.description,
      )
      .sort(byExternalId)
    if (matching[0] !== undefined) return matching[0]
  }
  return [...entries].sort(byExternalId)[0]
}

function byExternalId(a: RepresentativeCandidate, b: RepresentativeCandidate): number {
  return a.normalized.externalId < b.normalized.externalId
    ? -1
    : a.normalized.externalId > b.normalized.externalId
      ? 1
      : 0
}

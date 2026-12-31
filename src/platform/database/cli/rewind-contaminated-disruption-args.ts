// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

export interface RewindContaminatedDisruptionArgs {
  force: boolean
  onlyPublicId: string
  keepThroughVersion: number
  retireExternalIds: string[]
  categoryId: number
  /**
   * `undefined` when `--related-lines` was omitted entirely (impacts left
   * untouched); an empty array when it was passed with an empty value
   * (impacts explicitly cleared) — see rewindContaminatedDisruption's own
   * `relatedLineNames` doc for why this distinction matters.
   */
  relatedLines: string[] | undefined
  /** ADR-0037: move the later versions into a new Disruption instead of deleting them. */
  splitOff: boolean
  /** Category of the split-off Disruption; only valid with --split-off. */
  newCategoryId: number | undefined
}

function readFlag(argv: string[], flag: string): string | null {
  const index = argv.indexOf(flag)
  if (index === -1) {
    return null
  }
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? null : value
}

function splitCsv(value: string | null): string[] {
  return value === null
    ? []
    : value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
}

function readPositiveInteger(argv: string[], flag: string): number {
  const raw = readFlag(argv, flag)
  if (raw === null) {
    throw new Error(`${flag} requires a positive integer`)
  }
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer, got "${raw}"`)
  }
  return value
}

// Category ids are not all positive: -1 is the seeded synthetic
// "aufzugsservice" (elevator) category (migration 20260816130000), and OeBB
// seeds -2/-3. Unlike --keep-through-version, --category-id must accept
// these while still rejecting non-integers.
function readSignedInteger(argv: string[], flag: string): number {
  const raw = readFlag(argv, flag)
  if (raw === null) {
    throw new Error(`${flag} requires an integer`)
  }
  const value = Number(raw)
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`${flag} must be an integer, got "${raw}"`)
  }
  return value
}

export function parseRewindContaminatedDisruptionArgs(
  argv: string[],
): RewindContaminatedDisruptionArgs {
  const onlyPublicId = readFlag(argv, '--only')
  if (!onlyPublicId) {
    throw new Error('--only requires a public ID, for example --only wl-example')
  }

  const keepThroughVersion = readPositiveInteger(argv, '--keep-through-version')
  const categoryId = readSignedInteger(argv, '--category-id')

  const retireExternalIds = splitCsv(readFlag(argv, '--retire-external-ids'))
  if (retireExternalIds.length === 0) {
    throw new Error(
      '--retire-external-ids requires a comma-separated list of external IDs, for example --retire-external-ids R147-0,R189-0',
    )
  }

  const relatedLinesRaw = readFlag(argv, '--related-lines')

  const splitOff = argv.includes('--split-off')
  const newCategoryId = argv.includes('--new-category-id')
    ? readSignedInteger(argv, '--new-category-id')
    : undefined
  if (newCategoryId !== undefined && !splitOff) {
    throw new Error('--new-category-id only applies together with --split-off')
  }

  return {
    force: argv.includes('--force'),
    onlyPublicId,
    keepThroughVersion,
    retireExternalIds,
    categoryId,
    relatedLines: relatedLinesRaw === null ? undefined : splitCsv(relatedLinesRaw),
    splitOff,
    newCategoryId,
  }
}

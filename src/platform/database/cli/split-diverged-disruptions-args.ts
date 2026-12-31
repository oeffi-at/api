// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

export interface ForceSplitArgs {
  externalIds: string[]
  title: string
  description: string
  descriptionHtml: string | null
  relatedLines: string[]
  startTime: string | null
  categoryId: number
}

export interface SplitDivergedDisruptionsArgs {
  force: boolean
  refetch: boolean
  onlyPublicId: string | null
  forceSplit: ForceSplitArgs | null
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

export function parseSplitDivergedDisruptionsArgs(argv: string[]): SplitDivergedDisruptionsArgs {
  const onlyPublicId = readFlag(argv, '--only')
  const forceSplitValue = readFlag(argv, '--force-split')
  const forceSplitIds = splitCsv(forceSplitValue)

  if (argv.includes('--only') && !onlyPublicId) {
    throw new Error('--only requires a public ID, for example --only wl-example')
  }

  if (argv.includes('--force-split') && forceSplitIds.length === 0) {
    throw new Error(
      '--force-split requires a comma-separated list of external IDs, for example --force-split R668-571,R665-571',
    )
  }

  let forceSplit: ForceSplitArgs | null = null
  if (forceSplitIds.length > 0) {
    if (!onlyPublicId) {
      throw new Error('--force-split requires --only <publicId>')
    }
    const title = readFlag(argv, '--title')
    const description = readFlag(argv, '--description')
    if (!title || !description) {
      throw new Error('--force-split requires --title and --description')
    }
    const categoryIdRaw = readFlag(argv, '--category-id')
    if (categoryIdRaw === null) {
      throw new Error('--force-split requires --category-id <positive integer>')
    }
    const categoryId = Number(categoryIdRaw)
    if (!/^\d+$/.test(categoryIdRaw) || !Number.isSafeInteger(categoryId) || categoryId <= 0) {
      throw new Error(`--category-id must be a positive integer, got "${categoryIdRaw}"`)
    }
    forceSplit = {
      externalIds: forceSplitIds,
      title,
      description,
      descriptionHtml: readFlag(argv, '--description-html'),
      relatedLines: splitCsv(readFlag(argv, '--related-lines')),
      startTime: readFlag(argv, '--start-time'),
      categoryId,
    }
  }

  return {
    force: argv.includes('--force'),
    refetch: argv.includes('--refetch'),
    onlyPublicId,
    forceSplit,
  }
}

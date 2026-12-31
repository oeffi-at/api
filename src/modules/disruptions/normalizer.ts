// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sanitize, toPlainText } from '../../platform/security/html-sanitizer.js'
import { isNewsDisplayCategory } from './domain/category-scope.js'
import { computeContentHash, computeGroupingKey } from './domain/content-hash.js'
import { CLASSIFIER_VERSION, classifyDisruptionKind } from './domain/kind-classifier.js'
import type { DisruptionKind } from './domain/kind-classifier.js'
import { classifyStopChange } from './domain/stop-change-classifier.js'
import type { ElevatorAttributes, RawDisruptionFeedEntry } from './provider.js'

/**
 * Turns one RawDisruptionFeedEntry into the fields the repository needs to
 * persist it — the normalization step of the vertical slice
 * (the original rebuild plan's Phase 2: "Provider-Client -> Validierung ->
 * Normalisierung -> Deduplizierung -> PostgreSQL"). Applies, once, at
 * import time rather than per-request (ADR-0003's rationale, extended
 * here to sanitization too): kind classification, HTML sanitization/
 * plaintext extraction, and the two content hashes (content-hash.ts) that
 * drive deduplication and versioning downstream.
 */

export interface NormalizeContext {
  providerId: string
  operatorId: number
  /**
   * If set, `<img src>` in descriptionHtml is restricted to this prefix
   * (plus html-sanitizer.ts's ALLOWED_IMAGE_HOSTS) — should already be the
   * *final* URL prefix after any media mirroring (see
   * media-mirroring.ts), which must run before this function.
   */
  mediaUrlPrefix: string | null
}

export interface NormalizedEntry {
  externalId: string
  providerId: string
  operatorId: number
  categoryId: number
  kind: DisruptionKind
  classifierVersion: number
  isNews: boolean
  isStopChange: boolean
  title: string
  description: string
  descriptionHtml: string
  startTime: Date | null
  endTime: Date | null
  resumeTime: Date | null
  contentHash: string
  groupingKey: string
  providerMeta: Record<string, unknown>
  relatedLineNames: string[]
  kindMeta: ElevatorAttributes | null
  /** RawDisruptionFeedEntry.source, passed through untouched (ADR-0052). */
  source?: unknown
}

function toDate(seconds: number | null): Date | null {
  return seconds === null ? null : new Date(seconds * 1000)
}

function toIso(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString()
}

export function normalizeEntry(
  entry: RawDisruptionFeedEntry,
  context: NormalizeContext,
): NormalizedEntry {
  const kind = classifyDisruptionKind(entry.categoryId, entry.title, entry.resumeTimeSeconds)
  const isStopChange = classifyStopChange(entry.title)
  const descriptionHtml = sanitize(entry.descriptionHtml, context.mediaUrlPrefix)
  const description = toPlainText(entry.descriptionHtml)
  const status = 'active' as const

  const contentHash = computeContentHash({
    categoryId: entry.categoryId,
    title: entry.title,
    description,
    descriptionHtml,
    status,
    startTime: toIso(entry.startTimeSeconds),
    endTime: toIso(entry.endTimeSeconds),
    resumeTime: toIso(entry.resumeTimeSeconds),
  })

  const priority =
    typeof entry.providerMeta.priority === 'number' ? entry.providerMeta.priority : null
  const owner = typeof entry.providerMeta.owner === 'string' ? entry.providerMeta.owner : null

  const groupingKey = computeGroupingKey({
    categoryId: entry.categoryId,
    priority,
    owner,
    title: entry.title,
    description,
    deleted: false,
  })

  return {
    externalId: entry.externalId,
    providerId: context.providerId,
    operatorId: context.operatorId,
    categoryId: entry.categoryId,
    kind,
    classifierVersion: CLASSIFIER_VERSION,
    isNews: isNewsDisplayCategory(entry.categoryId),
    isStopChange,
    title: entry.title,
    description,
    descriptionHtml,
    startTime: toDate(entry.startTimeSeconds),
    endTime: toDate(entry.endTimeSeconds),
    resumeTime: toDate(entry.resumeTimeSeconds),
    contentHash,
    groupingKey,
    providerMeta: entry.providerMeta,
    relatedLineNames: entry.relatedLineNames,
    kindMeta: entry.elevatorAttributes,
    ...(entry.source === undefined ? {} : { source: entry.source }),
  }
}

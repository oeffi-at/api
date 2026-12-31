// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sanitize, toPlainText } from '../../../platform/security/html-sanitizer.js'
import { computeContentHash } from '../domain/content-hash.js'

/**
 * Reconstructs a defensible `disruption_versions` timeline for one migrated
 * legacy disruption (a `traffic_info_group` or a standalone `traffic_info`
 * row — see legacy-migration-repository.ts) from its raw legacy building
 * blocks.
 *
 * Legacy never stores a group-level content history (verified write-semantics): `traffic_info.description` is frozen at
 * INSERT and never updated again; genuine text changes are logged instead as
 * `traffic_info_update` rows against that specific raw row. A still-valid
 * group's members always share byte-identical (category, title, description)
 * by construction of the legacy grouping hash (a divergence dissolves the
 * group instead) — so it is safe to inherit title/description from each
 * member's own state, and only start/end/resume times may legitimately vary
 * member-to-member (they are not part of the grouping hash).
 *
 * So the full text history of a disruption is: every member's own
 * (timestampCreated, description) as its initial state, plus every member's
 * `traffic_info_update` rows (description replaced, everything else
 * inherited from that member) — merged across all members and sorted
 * chronologically. Consecutive states with an identical `content_hash`
 * collapse into one version, mirroring the live importer's "no new version
 * on an unchanged hash" rule (modules/disruptions/disruptions-repository.ts)
 * and mechanically resolving the redundant-content groups of the legacy data (e.g. the 3,785-identical-member group).
 *
 * Pure function — no DB access — see version-timeline.test.ts.
 */

export interface TimelineMember {
  /** legacy `traffic_info.id` — used only for deterministic tie-breaking. */
  trafficInfoId: number
  timestampCreated: Date
  title: string
  /** Raw (unsanitized) HTML — legacy `traffic_info.description`. */
  descriptionHtml: string
  startTime: Date | null
  endTime: Date | null
  resumeTime: Date | null
}

export interface TimelineUpdate {
  /** legacy `traffic_info_update.id` — used only for deterministic tie-breaking. */
  updateId: number
  trafficInfoId: number
  timestamp: Date
  /** Raw (unsanitized) HTML — legacy `traffic_info_update.description`. */
  descriptionHtml: string
}

export interface VersionState {
  timestamp: Date
  title: string
  description: string
  descriptionHtml: string
  status: 'active' | 'deleted'
  startTime: Date | null
  endTime: Date | null
  resumeTime: Date | null
  contentHash: string
}

export interface ReconstructVersionTimelineInput {
  categoryId: number
  members: TimelineMember[]
  /** All updates across all of this disruption's members, any order. */
  updates: TimelineUpdate[]
  /** `traffic_info_group.timestamp_deleted` (or the single member's, for a standalone disruption) — null if still active. */
  deletedAt: Date | null
  mediaUrlPrefix: string | null
}

interface StateCandidate {
  timestamp: Date
  title: string
  descriptionHtml: string
  startTime: Date | null
  endTime: Date | null
  resumeTime: Date | null
  /** [trafficInfoId, 0 for a member's own insert, else the update's id] — deterministic tie-break on equal timestamps. */
  sortKey: [number, number]
}

function toActiveState(
  candidate: StateCandidate,
  categoryId: number,
  mediaUrlPrefix: string | null,
): VersionState {
  const descriptionHtml = sanitize(candidate.descriptionHtml, mediaUrlPrefix)
  const description = toPlainText(candidate.descriptionHtml)
  const status = 'active' as const

  const contentHash = computeContentHash({
    categoryId,
    title: candidate.title,
    description,
    descriptionHtml,
    status,
    startTime: candidate.startTime ? candidate.startTime.toISOString() : null,
    endTime: candidate.endTime ? candidate.endTime.toISOString() : null,
    resumeTime: candidate.resumeTime ? candidate.resumeTime.toISOString() : null,
  })

  return {
    timestamp: candidate.timestamp,
    title: candidate.title,
    description,
    descriptionHtml,
    status,
    startTime: candidate.startTime,
    endTime: candidate.endTime,
    resumeTime: candidate.resumeTime,
    contentHash,
  }
}

export function reconstructVersionTimeline(input: ReconstructVersionTimelineInput): VersionState[] {
  const updatesByMember = new Map<number, TimelineUpdate[]>()
  for (const update of input.updates) {
    const list = updatesByMember.get(update.trafficInfoId) ?? []
    list.push(update)
    updatesByMember.set(update.trafficInfoId, list)
  }

  const candidates: StateCandidate[] = []
  for (const member of input.members) {
    candidates.push({
      timestamp: member.timestampCreated,
      title: member.title,
      descriptionHtml: member.descriptionHtml,
      startTime: member.startTime,
      endTime: member.endTime,
      resumeTime: member.resumeTime,
      sortKey: [member.trafficInfoId, 0],
    })

    const memberUpdates = updatesByMember.get(member.trafficInfoId) ?? []
    for (const update of memberUpdates) {
      candidates.push({
        timestamp: update.timestamp,
        title: member.title,
        descriptionHtml: update.descriptionHtml,
        startTime: member.startTime,
        endTime: member.endTime,
        resumeTime: member.resumeTime,
        sortKey: [member.trafficInfoId, update.updateId],
      })
    }
  }

  candidates.sort((a, b) => {
    const timeDiff = a.timestamp.getTime() - b.timestamp.getTime()
    if (timeDiff !== 0) {
      return timeDiff
    }
    const memberDiff = a.sortKey[0] - b.sortKey[0]
    if (memberDiff !== 0) {
      return memberDiff
    }
    return a.sortKey[1] - b.sortKey[1]
  })

  const states: VersionState[] = []
  for (const candidate of candidates) {
    const state = toActiveState(candidate, input.categoryId, input.mediaUrlPrefix)
    const previous = states[states.length - 1]
    if (previous && previous.contentHash === state.contentHash) {
      continue
    }
    states.push(state)
  }

  if (input.deletedAt) {
    const last = states[states.length - 1]!
    const deletedStatus = 'deleted' as const
    const deletedHash = computeContentHash({
      categoryId: input.categoryId,
      title: last.title,
      description: last.description,
      descriptionHtml: last.descriptionHtml,
      status: deletedStatus,
      startTime: last.startTime ? last.startTime.toISOString() : null,
      endTime: last.endTime ? last.endTime.toISOString() : null,
      resumeTime: last.resumeTime ? last.resumeTime.toISOString() : null,
    })
    states.push({
      timestamp: input.deletedAt,
      title: last.title,
      description: last.description,
      descriptionHtml: last.descriptionHtml,
      status: deletedStatus,
      startTime: last.startTime,
      endTime: last.endTime,
      resumeTime: last.resumeTime,
      contentHash: deletedHash,
    })
  }

  return states
}

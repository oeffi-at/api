// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { RawBuilder } from 'kysely'

import type { NoticeType } from './domain/disruption-stats.js'

/**
 * The display type, mirroring the frontend's `noticeType()`
 * (oeffi/src/lib/noticeTypes.ts) 1:1 and in the same priority:
 * stop change before construction before elevator before planned
 * (`is_news` or a start still ahead of `now`) before acute.
 */
export function noticeTypeExpression(now: Date): RawBuilder<NoticeType> {
  return sql<NoticeType>`case
    when disruptions.is_stop_change then 'stop_change'
    when disruptions.kind = 'construction' then 'construction'
    when disruptions.kind = 'elevator' then 'elevator'
    when disruptions.is_news or disruptions.start_time > ${now} then 'planned'
    else 'acute'
  end`
}

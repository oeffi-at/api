// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'

/**
 * Configuration for the one-time legacy-history migration job
 * (jobs/migrate-legacy-history.ts) — deliberately a separate schema from
 * platform/config/env.ts rather than folded into it: these vars are only
 * ever required for this one migration job, and env.ts's fields are
 * required (`.min(1)`) for every process that boots the app or a regular
 * import job, which must not gain a new mandatory legacy-DB dependency.
 */

const legacyMysqlConfigSchema = z.object({
  LEGACY_MYSQL_HOST: z.string().min(1),
  LEGACY_MYSQL_PORT: z.coerce.number().int().positive().default(3306),
  LEGACY_MYSQL_USER: z.string().min(1),
  LEGACY_MYSQL_PASSWORD: z.string().min(1),
  LEGACY_MYSQL_DATABASE: z.string().min(1),
  /** Groups/standalone rows read per keyset page in Pass 1 (disruptions). */
  LEGACY_MIGRATION_DISRUPTION_BATCH_SIZE: z.coerce.number().int().positive().default(500),
  /** traffic_info_platform rows read per keyset chunk in Pass 2 (platform archive). */
  LEGACY_MIGRATION_PLATFORM_CHUNK_SIZE: z.coerce.number().int().positive().default(5_000),
})

export type LegacyMysqlConfig = z.infer<typeof legacyMysqlConfigSchema>

export function loadLegacyMysqlConfig(source: NodeJS.ProcessEnv = process.env): LegacyMysqlConfig {
  const result = legacyMysqlConfigSchema.safeParse(source)
  if (!result.success) {
    throw new Error(
      `Invalid legacy MySQL configuration:\n${result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')}`,
    )
  }
  return result.data
}

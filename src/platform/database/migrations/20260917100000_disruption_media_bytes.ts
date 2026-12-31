import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Moves mirrored media bytes off local disk into `disruption_media` itself
 * (see platform/media/media-store.ts's rewrite and ADR-0026's "kill switch
 * completeness" sibling investigation into this exact bug). `filename` and
 * `source_url` alone were metadata — the actual bytes lived at
 * `MEDIA_STORAGE_PATH/filename` (default `./var/media`, a relative local
 * path). Confirmed live: every tested `/v1/media/...` reference 404s, even
 * one from 2 days ago, because an update can replace the whole
 * application directory — local disk may not survive that, Postgres does. Storing the bytes in the row they already
 * belong to survives it by construction, no new
 * infrastructure/credentials required.
 *
 * `content_type` replaces re-sniffing the file's magic bytes on every read
 * (media-store.ts previously re-validated via `file-type` on each GET) —
 * the type is already known and validated once, at mirror time, from the
 * exact same sniff; no reason to redo it per request now that the bytes are
 * a single trusted-source column instead of a filesystem anyone could in
 * principle have written to.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE disruption_media ADD COLUMN bytes bytea`.execute(db)
  await sql`ALTER TABLE disruption_media ADD COLUMN content_type text`.execute(db)
  // Existing rows' files are already gone (see migration doc above) — there
  // is nothing to backfill them from. They stay NULL and are cleaned up by
  // the ordinary orphan-pruning pass the next time their owning disruption
  // re-imports with a different image reference, same as any other stale
  // media row.
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE disruption_media DROP COLUMN IF EXISTS content_type`.execute(db)
  await sql`ALTER TABLE disruption_media DROP COLUMN IF EXISTS bytes`.execute(db)
}

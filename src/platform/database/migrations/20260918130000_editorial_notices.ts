import { sql } from 'kysely'
import type { Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE editorial_notices (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      scope_type text NOT NULL CHECK (scope_type IN ('global', 'line', 'station', 'disruption')),
      scope_id text,
      title text CHECK (title IS NULL OR char_length(title) BETWEEN 1 AND 120),
      text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
      text_html text NOT NULL,
      enabled boolean NOT NULL DEFAULT true,
      valid_from timestamptz,
      valid_until timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK ((scope_type = 'global' AND scope_id IS NULL) OR (scope_type <> 'global' AND scope_id IS NOT NULL)),
      CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until > valid_from)
    )
  `.execute(db)
  await sql`CREATE INDEX editorial_notices_active_idx ON editorial_notices (scope_type, scope_id) WHERE enabled`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS editorial_notices`.execute(db)
}

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Phase 2 (Wiener-Linien-Vertical-Slice): implements the canonical model
 * from docs/ARCHITECTURE.md §2 and the table shapes documented in
 * src/platform/database/types.ts.
 *
 * Written as raw SQL (like 20260816120000_enable_postgis.ts) rather than
 * against Kysely's typed schema builder or the app's own `DB` interface —
 * migrations must stay valid and reviewable independent of how the
 * application's TypeScript types evolve later (see docs/ARCHITECTURE.md
 * §7 / ADR-0001: "Migrationen werden unabhängig von der Bibliothekswahl
 * handgeschrieben und reviewt").
 *
 * Seed rows (providers/operators/modes, the synthetic -1 "aufzugsservice"
 * category) are idempotent via ON CONFLICT DO NOTHING, per the rebuild
 * plan's "Seed idempotent" expectation — safe if this migration is ever
 * re-run against a database that already has them (e.g. a restore).
 *
 * Deferred to Phase 5 (no static Wiener-Linien data import in Phase 2 —
 * see ADR-0011):
 * disruption_impacts.stop_id / .geom (PostGIS geometry), and the `stops`
 * table itself. disruption_impacts.precision is restricted at the
 * application layer (see modules/disruptions/domain/location-precision.ts)
 * to only ever produce 'line' | 'unknown' until then.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // --- reference/seed tables ------------------------------------------

  await sql`
    CREATE TABLE providers (
      id text PRIMARY KEY,
      display_name text NOT NULL,
      kind text NOT NULL CHECK (kind IN ('transit_provider', 'weather_provider')),
      capabilities text[] NOT NULL DEFAULT '{}',
      active boolean NOT NULL DEFAULT true
    )
  `.execute(db)

  await sql`
    CREATE TABLE operators (
      id serial PRIMARY KEY,
      slug text NOT NULL UNIQUE,
      name text NOT NULL,
      provider_id text NOT NULL REFERENCES providers(id),
      active boolean NOT NULL DEFAULT true
    )
  `.execute(db)
  await sql`CREATE INDEX operators_provider_id_idx ON operators (provider_id)`.execute(db)

  await sql`
    CREATE TABLE modes (
      id serial PRIMARY KEY,
      slug text NOT NULL UNIQUE,
      label_de text NOT NULL,
      label_en text,
      color_default text,
      sort_order integer NOT NULL,
      wl_name_pattern text
    )
  `.execute(db)

  await sql`
    CREATE TABLE category_groups (
      id integer PRIMARY KEY,
      name text NOT NULL
    )
  `.execute(db)

  await sql`
    CREATE TABLE categories (
      id integer PRIMARY KEY,
      group_id integer REFERENCES category_groups(id),
      name text NOT NULL,
      title text NOT NULL,
      short_name text,
      is_news boolean NOT NULL DEFAULT false
    )
  `.execute(db)

  // --- dynamic tables ---------------------------------------------------

  await sql`
    CREATE TABLE lines (
      id serial PRIMARY KEY,
      operator_id integer NOT NULL REFERENCES operators(id),
      mode_id integer REFERENCES modes(id),
      name text NOT NULL,
      color text,
      deleted boolean NOT NULL DEFAULT false,
      UNIQUE (operator_id, name)
    )
  `.execute(db)
  await sql`CREATE INDEX lines_mode_id_idx ON lines (mode_id)`.execute(db)

  await sql`
    CREATE TABLE disruptions (
      id bigserial PRIMARY KEY,
      public_id text NOT NULL UNIQUE,
      provider_id text NOT NULL REFERENCES providers(id),
      operator_id integer NOT NULL REFERENCES operators(id),
      category_id integer NOT NULL REFERENCES categories(id),
      kind text NOT NULL CHECK (kind IN ('disruption', 'construction', 'elevator')),
      classifier_version integer NOT NULL,
      is_news boolean NOT NULL DEFAULT false,
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
      title text NOT NULL,
      description text NOT NULL,
      description_html text NOT NULL DEFAULT '',
      start_time timestamptz,
      end_time timestamptz,
      resume_time timestamptz,
      first_seen_at timestamptz NOT NULL DEFAULT now(),
      last_changed_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      content_hash text NOT NULL,
      grouping_key text NOT NULL,
      provider_meta jsonb NOT NULL DEFAULT '{}'::jsonb
    )
  `.execute(db)
  await sql`CREATE INDEX disruptions_provider_id_idx ON disruptions (provider_id)`.execute(db)
  await sql`CREATE INDEX disruptions_operator_id_idx ON disruptions (operator_id)`.execute(db)
  await sql`CREATE INDEX disruptions_category_id_idx ON disruptions (category_id)`.execute(db)
  await sql`CREATE INDEX disruptions_status_idx ON disruptions (status)`.execute(db)
  await sql`CREATE INDEX disruptions_kind_idx ON disruptions (kind)`.execute(db)
  await sql`CREATE INDEX disruptions_grouping_key_idx ON disruptions (grouping_key)`.execute(db)

  await sql`
    CREATE TABLE disruption_impacts (
      id bigserial PRIMARY KEY,
      disruption_id bigint NOT NULL REFERENCES disruptions(id) ON DELETE CASCADE,
      line_id integer REFERENCES lines(id),
      precision text NOT NULL CHECK (precision IN ('stop', 'line', 'coordinates', 'area', 'unknown')),
      sort_order integer NOT NULL DEFAULT 0,
      kind_meta jsonb
    )
  `.execute(db)
  await sql`CREATE INDEX disruption_impacts_disruption_id_idx ON disruption_impacts (disruption_id)`.execute(
    db,
  )
  await sql`CREATE INDEX disruption_impacts_line_id_idx ON disruption_impacts (line_id)`.execute(db)

  await sql`
    CREATE TABLE import_runs (
      id bigserial PRIMARY KEY,
      provider_id text NOT NULL REFERENCES providers(id),
      source text NOT NULL,
      started_at timestamptz NOT NULL,
      finished_at timestamptz,
      status text NOT NULL CHECK (status IN ('running', 'success', 'stale', 'error')),
      records_read integer NOT NULL DEFAULT 0,
      records_created integer NOT NULL DEFAULT 0,
      records_changed integer NOT NULL DEFAULT 0,
      records_unchanged integer NOT NULL DEFAULT 0,
      records_skipped integer NOT NULL DEFAULT 0,
      validation_errors integer NOT NULL DEFAULT 0,
      technical_errors integer NOT NULL DEFAULT 0,
      triggered_by text NOT NULL DEFAULT 'cli',
      message text
    )
  `.execute(db)
  await sql`CREATE INDEX import_runs_source_started_at_idx ON import_runs (source, started_at)`.execute(
    db,
  )

  await sql`
    CREATE TABLE disruption_versions (
      id bigserial PRIMARY KEY,
      disruption_id bigint NOT NULL REFERENCES disruptions(id) ON DELETE CASCADE,
      version_no integer NOT NULL,
      content_hash text NOT NULL,
      valid_from timestamptz NOT NULL DEFAULT now(),
      valid_to timestamptz,
      title text NOT NULL,
      description text NOT NULL,
      description_html text NOT NULL,
      status text NOT NULL,
      start_time timestamptz,
      end_time timestamptz,
      resume_time timestamptz,
      -- ON DELETE SET NULL, not a bare/blocking FK: modules/source-health's
      -- retention (pruneOldImportRuns) must be able to delete old
      -- import_runs rows while permanent DisruptionVersion history stays —
      -- a version simply loses its now-irrelevant link to a since-pruned
      -- operational log row. Caught by end-to-end verification against a
      -- real database (a plain REFERENCES here throws a FK violation the
      -- first time retention runs on a database with real history).
      import_run_id bigint REFERENCES import_runs(id) ON DELETE SET NULL,
      UNIQUE (disruption_id, version_no)
    )
  `.execute(db)
  await sql`CREATE INDEX disruption_versions_disruption_id_idx ON disruption_versions (disruption_id)`.execute(
    db,
  )

  await sql`
    CREATE TABLE external_references (
      id bigserial PRIMARY KEY,
      entity_type text NOT NULL,
      entity_id bigint NOT NULL,
      provider_id text NOT NULL REFERENCES providers(id),
      external_id text NOT NULL,
      first_seen_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (entity_type, provider_id, external_id)
    )
  `.execute(db)
  await sql`CREATE INDEX external_references_entity_idx ON external_references (entity_type, entity_id)`.execute(
    db,
  )

  await sql`
    CREATE TABLE disruption_media (
      id bigserial PRIMARY KEY,
      disruption_id bigint NOT NULL REFERENCES disruptions(id) ON DELETE CASCADE,
      filename text NOT NULL,
      source_url text NOT NULL,
      UNIQUE (disruption_id, filename)
    )
  `.execute(db)

  await sql`
    CREATE TABLE source_status (
      source text PRIMARY KEY,
      status text NOT NULL CHECK (status IN ('ok', 'stale', 'error')),
      last_success_at timestamptz,
      last_attempt_at timestamptz,
      message text,
      updated_at timestamptz NOT NULL DEFAULT now(),
      provider_id text REFERENCES providers(id)
    )
  `.execute(db)

  // --- seed data (idempotent) -------------------------------------------

  await sql`
    INSERT INTO providers (id, display_name, kind, capabilities, active)
    VALUES ('wiener-linien', 'Wiener Linien', 'transit_provider', ARRAY['DisruptionProvider', 'StaticTransitDataProvider'], true)
    ON CONFLICT (id) DO NOTHING
  `.execute(db)

  await sql`
    INSERT INTO operators (slug, name, provider_id, active)
    VALUES ('wiener-linien', 'Wiener Linien', 'wiener-linien', true)
    ON CONFLICT (slug) DO NOTHING
  `.execute(db)

  // Ported from legacy misc/wienerlinien.sql's line_type seed rows
  // (see docs/ARCHITECTURE.md §2.1/§2.3 on splitting Mode out of Line).
  // wl_name_pattern is stored as a bare regex source (PCRE '/.../ ' delimiters
  // stripped) for direct use with `new RegExp(...)` at import time.
  // color_default is stored as '#rrggbb' (legacy stores the bare hex) — a
  // deliberate, documented formatting choice, not a carried-over quirk.
  await sql`
    INSERT INTO modes (slug, label_de, color_default, sort_order, wl_name_pattern)
    VALUES
      ('tram', 'Straßenbahn', '#ff0000', 2, '^([1-9][0-9]?|[A-Z])$'),
      ('bus', 'Autobus', '#0000ff', 4, '^[1-9][0-9]*[A-Z]$'),
      ('regionalbus', 'Regionalbus', '#00ab00', 5, '^[1-9][0-9][0-9]$'),
      ('u_bahn', 'U-Bahn', '#ff0000', 1, '^U[1-9][0-9]*$'),
      ('oebb', 'ÖBB', '#000000', 8, NULL),
      ('badner_bahn', 'Badner Bahn', '#003562', 3, '^WLB$'),
      ('s_bahn', 'S-Bahn', '#009ddc', 7, '^S[1-9][0-9]*$'),
      ('nightline', 'NightLine', '#191364', 6, '^N[1-9][0-9]*$')
    ON CONFLICT (slug) DO NOTHING
  `.execute(db)

  // Synthetic category, ported from legacy import_news.php's
  // ensure_aufzugsservice_category(). All other categories (including
  // 13296 "aktuelles") are upserted at import time from the live feed.
  await sql`
    INSERT INTO categories (id, group_id, name, title, short_name, is_news)
    VALUES (-1, NULL, 'aufzugsservice', 'Aufzugsservice', NULL, false)
    ON CONFLICT (id) DO NOTHING
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS disruption_media`.execute(db)
  await sql`DROP TABLE IF EXISTS external_references`.execute(db)
  await sql`DROP TABLE IF EXISTS disruption_versions`.execute(db)
  await sql`DROP TABLE IF EXISTS import_runs`.execute(db)
  await sql`DROP TABLE IF EXISTS disruption_impacts`.execute(db)
  await sql`DROP TABLE IF EXISTS disruptions`.execute(db)
  await sql`DROP TABLE IF EXISTS lines`.execute(db)
  await sql`DROP TABLE IF EXISTS categories`.execute(db)
  await sql`DROP TABLE IF EXISTS category_groups`.execute(db)
  await sql`DROP TABLE IF EXISTS modes`.execute(db)
  await sql`DROP TABLE IF EXISTS source_status`.execute(db)
  await sql`DROP TABLE IF EXISTS operators`.execute(db)
  await sql`DROP TABLE IF EXISTS providers`.execute(db)
}

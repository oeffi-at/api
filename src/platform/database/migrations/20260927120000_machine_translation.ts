import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Maschinelle Übersetzung als reines Enrichment (ADR-0034). Rein additiv:
 * keine bestehende Tabelle wird verändert, keine bestehende Zeile markiert
 * oder nachträglich befüllt — insbesondere setzt diese Migration KEIN
 * Eligibility-Watermark. Ohne Zeile in `translation_watermarks` ist nichts
 * übersetzbar; die Zeile schreibt erst der erste aktivierte Übersetzungslauf
 * (modules/disruptions/translation/translate-disruptions.ts).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // Global wiederverwendbarer Cache, nicht an eine Störung oder einen
  // Transit-Provider gebunden. `translation_provider` statt eines bloßen
  // `provider`, das im übrigen Schema den Transit-Provider meint.
  await sql`
    CREATE TABLE translation_cache (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      translation_provider text NOT NULL,
      policy_version integer NOT NULL CHECK (policy_version > 0),
      source_language text NOT NULL,
      target_language text NOT NULL,
      format text NOT NULL CHECK (format IN ('text', 'html')),
      source_hash char(64) NOT NULL,
      source_text text NOT NULL,
      translated_text text NOT NULL,
      machine_translated_text text NOT NULL,
      review_status text NOT NULL DEFAULT 'machine'
        CHECK (review_status IN ('machine', 'human_reviewed', 'human_edited')),
      quality_status text NOT NULL DEFAULT 'active'
        CHECK (quality_status IN ('active', 'flagged', 'suppressed')),
      quality_note text,
      source_char_count integer NOT NULL CHECK (source_char_count >= 0),
      generated_at timestamptz NOT NULL DEFAULT now(),
      reviewed_at timestamptz,
      quality_changed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (translation_provider, policy_version, source_language, target_language, format, source_hash)
    )
  `.execute(db)
  await sql`
    CREATE INDEX translation_cache_source_idx
      ON translation_cache (source_language, target_language, format, source_hash)
  `.execute(db)
  await sql`
    CREATE INDEX translation_cache_quality_idx
      ON translation_cache (quality_status) WHERE quality_status <> 'active'
  `.execute(db)

  // Persistierte Feature-Grenze für "nur neue Daten" — je Zielsprache genau
  // eine Zeile, die nach dem Anlegen nie mehr verändert wird.
  await sql`
    CREATE TABLE translation_watermarks (
      target_language text PRIMARY KEY,
      first_eligible_version_id bigint NOT NULL CHECK (first_eligible_version_id > 0),
      activated_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db)

  // Nur Fehler, die einem einzelnen Input zuzuordnen sind — damit ein
  // Text, dessen Übersetzung wiederholt verworfen wird, nicht in jedem Lauf
  // erneut Kosten verursacht.
  await sql`
    CREATE TABLE translation_failures (
      source_language text NOT NULL,
      target_language text NOT NULL,
      format text NOT NULL CHECK (format IN ('text', 'html')),
      source_hash char(64) NOT NULL,
      failure_count integer NOT NULL DEFAULT 1 CHECK (failure_count > 0),
      last_failed_at timestamptz NOT NULL DEFAULT now(),
      last_reason text NOT NULL,
      PRIMARY KEY (source_language, target_language, format, source_hash)
    )
  `.execute(db)

  // Tagesbudget (UTC-Tag) — reserviert vor jedem Provider-Request.
  await sql`
    CREATE TABLE translation_usage (
      usage_date date NOT NULL,
      translation_provider text NOT NULL,
      chars_sent bigint NOT NULL DEFAULT 0 CHECK (chars_sent >= 0),
      requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0),
      PRIMARY KEY (usage_date, translation_provider)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS translation_usage`.execute(db)
  await sql`DROP TABLE IF EXISTS translation_failures`.execute(db)
  await sql`DROP TABLE IF EXISTS translation_watermarks`.execute(db)
  await sql`DROP TABLE IF EXISTS translation_cache`.execute(db)
}

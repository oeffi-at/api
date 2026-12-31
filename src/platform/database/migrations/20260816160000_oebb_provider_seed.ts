import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Phase 5, module 1 (ÖBB-Adapter — original rebuild plan, Phase 5).
 * Seeds the provider/operator/category rows the ÖBB import job needs
 * before its first run — no schema changes, the Phase 2 canonical model
 * (20260816130000_wiener_linien_core_schema.ts) already fits (see
 * docs/adr/0009-oebb-category-and-state-mapping.md).
 *
 * Unlike Wiener Linien, ÖBB's two categories (`baustelle`/`streckeninfo`)
 * are not delivered by its feed at all — legacy's oebb_disruption.category
 * is a fixed PHP enum, not a dynamic per-feed category list. So, unlike
 * category_groups/categories.ts's upsertCategories() for Wiener Linien,
 * these two rows are seeded once here rather than upserted at every
 * import run. `group_id` stays NULL, the same convention the Phase 2
 * migration already used for the synthetic, non-feed-driven -1
 * "aufzugsservice" category.
 *
 * Category ids -2/-3 are picked from the same negative range as that -1
 * seed, deliberately outside the positive range Wiener Linien's own live
 * feed populates `categories.id` from (see kind-classifier.ts's
 * WL category-id constants) — see ADR-0009 for the full reasoning.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    INSERT INTO providers (id, display_name, kind, capabilities, active)
    VALUES ('oebb', 'ÖBB', 'transit_provider', ARRAY['DisruptionProvider'], true)
    ON CONFLICT (id) DO NOTHING
  `.execute(db)

  await sql`
    INSERT INTO operators (slug, name, provider_id, active)
    VALUES ('oebb', 'ÖBB', 'oebb', true)
    ON CONFLICT (slug) DO NOTHING
  `.execute(db)

  await sql`
    INSERT INTO categories (id, group_id, name, title, short_name, is_news)
    VALUES
      (-2, NULL, 'baustelle', 'Baustelle', NULL, false),
      (-3, NULL, 'streckeninfo', 'Streckeninfo', NULL, false)
    ON CONFLICT (id) DO NOTHING
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM categories WHERE id IN (-2, -3)`.execute(db)
  await sql`DELETE FROM operators WHERE slug = 'oebb'`.execute(db)
  await sql`DELETE FROM providers WHERE id = 'oebb'`.execute(db)
}

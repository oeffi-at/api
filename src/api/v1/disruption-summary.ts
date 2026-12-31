// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from '@hono/zod-openapi'

import {
  disruptionSchema,
  disruptionTranslationSchema,
  incidentSchema,
} from './disruption-model.js'

/**
 * Schlanke Form einer Störung für die Startseite (ADR-0051, `GET /v1/overview`).
 *
 * Feldbedarf erhoben am 2026-12-04 aus dem Frontend (oeffi): Startseite
 * `src/routes/(app)/+page.svelte`, `/embed/stoerungen` und alle dort
 * importierten Helfer und Komponenten. Weggelassen ist nur, was dort nirgends
 * gelesen wird:
 *
 * - `operator`, `source_url`, `resume_time`, `confirmation_count`
 * - `description_html` (die Liste zeigt nur Klartext) — auch in `translations.en`
 * - `incident.disruptions` (die Liste braucht vom Vorfall nur die Kennung, Titel und Linien;
 *   die Mitglieder lädt erst die Detailseite)
 *
 * Alles Übrige ist Feld für Feld gleich der vollen Form, denn die Summary
 * entsteht aus `toPublicDisruption` (keine zweite Fachlogik).
 */
const summaryTranslationSchema = disruptionTranslationSchema
  .omit({ description_html: true })
  .openapi('DisruptionSummaryTranslation')

const incidentSummarySchema = incidentSchema.omit({ disruptions: true }).openapi('IncidentSummary')

export const disruptionSummarySchema = disruptionSchema
  .omit({
    operator: true,
    source_url: true,
    resume_time: true,
    confirmation_count: true,
    description_html: true,
  })
  .extend({
    translations: z.object({ en: summaryTranslationSchema.optional() }).openapi({
      description:
        'As `Disruption.translations`, without `description_html` (the overview shows plain text only).',
    }),
    incident: incidentSummarySchema.nullable().openapi({
      description:
        'As `Disruption.incident` (ADR-0047), without the member list: the overview only groups by `id`. The members come with `GET /v1/disruptions/{id}`.',
    }),
  })
  .openapi('DisruptionSummary')

export type DisruptionSummary = z.infer<typeof disruptionSummarySchema>
type PublicDisruption = z.infer<typeof disruptionSchema>

/** Leitet die Summary aus der vollen öffentlichen Form ab (nur weglassen, nie umrechnen). */
export function toDisruptionSummary(full: PublicDisruption): DisruptionSummary {
  const {
    operator: _operator,
    source_url: _sourceUrl,
    resume_time: _resumeTime,
    confirmation_count: _confirmationCount,
    description_html: _descriptionHtml,
    translations,
    incident,
    ...rest
  } = full
  const en = translations.en
  return {
    ...rest,
    translations: en
      ? { en: { title: en.title, description: en.description, provenance: en.provenance } }
      : {},
    incident: incident
      ? {
          id: incident.id,
          title: incident.title,
          full_title: incident.full_title,
          lines: incident.lines,
          status: incident.status,
          start_time: incident.start_time,
          end_time: incident.end_time,
        }
      : null,
  }
}

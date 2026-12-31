# ADR-0042: ÖBB-Feed standardmäßig aktiv — Quellenvermerk, Originallink, keine Übersetzung

- **Status**: Accepted
- **Datum**: 2026-11-01
- **Bezug**: [ADR-0009](./0009-oebb-category-and-state-mapping.md), [ADR-0026](./0026-oebb-kill-switch-completeness.md), [ADR-0034](./0034-machine-translation-enrichment.md), [ADR-0036](./0036-disruption-feeds.md)

## Kontext

ÖBB-Störungsmeldungen kommen aus dem öffentlichen RSS-Feed der Verkehrsmeldungen auf `unsereoebb.at` (`providers/oebb/`). Sie sollen ohne weitere Einstellung erscheinen, mit sichtbarer Herkunft je Meldung, Verweis auf das Original, im unveränderten Wortlaut der ÖBB und ohne ÖBB-Marken.

## Entscheidung

1. **`OEBB_ENABLED` ist standardmäßig `true`** (`platform/config/env.ts`, `createApp` ohne Angabe). Der Schalter ist ein reiner Kill-Switch ([ADR-0026](./0026-oebb-kill-switch-completeness.md)): `false` stoppt den Import und blendet alles aus, ohne Daten zu löschen.
2. **`source_url` im öffentlichen `Disruption`-Schema** (additiv, nullable): der Link zur Originalmeldung beim Anbieter, den der ÖBB-Adapter bereits in `provider_meta.url` ablegt.
   - Das Feld ist provider-neutral benannt, `provider_meta` selbst bleibt kein Vertragsbestandteil (PROJECT_GUIDE §4).
   - Ausgegeben werden nur `https:`-URLs, sonst `null`. Für Wiener Linien ist das Feld `null`, dort gibt es keine Seite je Meldung.
   - Clients, die den Anbietertext zeigen, zeigen dazu einen Quellenvermerk mit diesem Link (Frontend: „Quelle: ÖBB (unsereoebb.at)“).
3. **RSS/Atom-Feeds** (ADR-0036) hängen bei Meldungen mit `source_url` einen Quellenvermerk mit Link „Originalmeldung“ an. Der Feed gibt den fremden Text sonst ohne Herkunft an Dritte weiter.
4. **Keine maschinelle Übersetzung von ÖBB-Texten** (`UNTRANSLATED_PROVIDERS` in `translate-disruptions.ts`), unabhängig vom Schalter. Die Meldungen bleiben im Wortlaut der ÖBB. Die englische Ansicht zeigt das deutsche Original, so wie bei jeder Meldung ohne Übersetzung (ADR-0034).
5. Die Cache-Keys von Liste, Detail, Haltestellen-Meldungen und Feeds werden hochgezählt. Ältere gecachte Antworten ohne `source_url` werden damit nicht mehr ausgeliefert.

## Konsequenzen

- ÖBB-Meldungen erscheinen ohne weitere Einstellung.
- Bereits importierte ÖBB-Zeilen werden ab dem ersten Import-Tick wieder aktualisiert. Es gibt keinen Backfill (PROJECT_GUIDE §6).
- Ob in der Datenbank ÖBB-Übersetzungen aus der Zeit vor ADR-0026 liegen, ist ungeprüft. Sie werden nicht gelöscht, aber auch nicht ausgeliefert: `toPublicDisruption`/`toPublicUpdates` geben für ÖBB nie eine Übersetzung aus (`isTranslatable`), und es entstehen keine neuen.
- `source_url` wird für alle Provider aus `provider_meta.url` gelesen; heute legt nur der ÖBB-Adapter dieses Feld an. Ein künftiger Adapter, der dort eine Adresse ablegt, erscheint damit automatisch als Originallink — nur als https-URL, sonst als `null`. Wer einen Adapter um `url` erweitert, entscheidet das also bewusst mit.
- `source_url` ist ein fremder Link (Originalmeldung). Clients zeigen ihn als Herkunftsverweis, nicht als Vertrauenssignal.
- Das Frontend (`oeffi-at/web`) übernimmt `source_url` in einem eigenen Auftrag: Quellenvermerk und Link auf der Störungsdetailseite, Nachweis auf `/lizenzen`.

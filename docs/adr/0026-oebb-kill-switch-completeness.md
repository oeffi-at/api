# ADR-0026: `OEBB_ENABLED` als Kill-Switch für die ÖBB-Quelle

- **Status**: Accepted
- **Datum**: 2026-09-16

## Kontext

`OEBB_ENABLED` (`platform/config/env.ts`) ist ein Kill-Switch für die ÖBB-Verkehrsmeldungen. Mit `false` lässt sich die Quelle als Ganzes abschalten, etwa bei einem fehlerhaften Feed, ohne bereits importierte Zeilen zu löschen. Der Default ist `true` ([ADR-0042](./0042-oebb-feed-default-on.md)).

Der Mechanismus (`disabledProviders: ['oebb']` in `app.ts`, durchgereicht als `excludedProviders`) galt anfangs nur für `GET /v1/disruptions` (Liste, Detail und deren Cache-Keys). An fünf Stellen fehlte er:

1. `GET /v1/context` zeigte die Quelle immer als `ok`/`stale`/`error`, nie als abgeschaltet.
2. `buildRevision()` zählte alle aktiven Störungen, also änderten auch ausgeblendete ÖBB-Meldungen die öffentliche `revision`.
3. `registerContextRoute` bekam `disabledProviders` nicht übergeben.
4. Der Cache-Key von `/v1/context` enthielt den Schalter nicht, ein Umschalten wirkte also nicht sofort.
5. `POST /v1/disruptions/{id}/confirmations` nahm weiter Bestätigungen für ausgeblendete ÖBB-Störungen an.

## Entscheidung

Der Schalter wirkt serverseitig auf allen Pfaden, ohne Sonderfälle im Frontend:

- **Import:** `jobs/import-oebb.ts` ruft den Feed bei `false` nicht ab (kein Datenbankzugriff, kein HTTP-Request).
- **Ausgabe:** Alle öffentlichen Antworten blenden `provider: "oebb"` aus, auch wenn der Client ausdrücklich danach filtert. `buildRevision()` nutzt denselben Filter.
- **Bestätigungen:** `findDisruptionRefByPublicId` nimmt `excludedProviders` entgegen, eine ausgeblendete Störung ist nicht bestätigbar.
- **Quellenstatus:** `GET /v1/context` meldet die Quelle als `'disabled'` (`last_success_at`, `last_attempt_at` und `message` sind `null`).
- **Cache:** Die Cache-Keys enthalten den Schalter (`disabledProvidersKeyPart`), ein Umschalten wirkt sofort.
- **Überwachung:** Betriebs-Benachrichtigungen übergehen die abgeschaltete Quelle.

Das Frontend zeigt `'disabled'` neutral und zählt die Quelle nicht zum Gesamtstatus.

## Konsequenzen

- Ausschalten und Wiedereinschalten braucht keine Migration und verliert keine Daten. Nach dem Wiedereinschalten aktualisiert der nächste Import die Zeilen.
- Der Schalter muss für den API-Prozess und für die Importe gleich gesetzt sein.
- Der Status-Wert `'disabled'` ist additiv.

## Alternativen

- **Zusätzliches Feld `enabled: false` neben `status`:** verworfen, weil es sich mit `status` überschneidet.
- **ÖBB-Zeilen beim Abschalten löschen:** verworfen, das Wiedereinschalten würde die Historie verlieren.

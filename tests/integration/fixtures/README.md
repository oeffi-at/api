# Integration-Test-Fixtures

## `wl-traffic-line18-*` (ADR-0037)

Fall Linie 18 vom 2026-09-27: `18-fahrtbehinderung-wegen-rettungseinsatz-2026-09-2` wechselte über dieselben Slot-IDs von Rettungseinsatz über Polizeieinsatz zu Veranstaltung.

| Datei                                              | Art                                                            | Inhalt                                                                                                                                                                                                                                 |
| -------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wl-traffic-line18-observed-2026-09-27T1729Z.json` | **beobachtet**                                                 | Roh-Auszug aus `trafficInfoList?relatedLine=18`, abgerufen 2026-09-27 17:29:16Z, also **nach** dem Ereigniswechsel. Nur die beiden Slots `R3607-118` (Ernst-Happel-Stadion) und `R2750-118` (Stadionbad) sind übernommen, unverändert. |
| `wl-traffic-line18-reconstructed-pre-switch.json`  | **rekonstruiert (synthetic reconstructed pre-switch fixture)** | Zustand **vor** dem Wechsel. Kein archivierter WL-Payload; der existiert nicht, weil das System keine Rohpayloads speichert.                                                                                                           |

Was die Daten belegen und was nicht:

- **Beobachtet:** der Zustand nach dem Wechsel (Kategorie 3, `priority` "1", `owner` "WL", `relatedLines ["18"]`, `time.start` je Slot).
- **Aus der DB-/API-Historie belegt:** Titel und Beschreibung vor dem Wechsel (Versionen), die unveränderte **aggregierte** `start_time` 12:29:14Z und die unveränderte Kategorie 3 der Störung.
- **Nicht belegt, nur angenommen:** `priority`, `owner`, `relatedLines`, `relatedStops`, `time.start` und `time.end` der einzelnen Slots vor dem Wechsel. Das rekonstruierte Fixture übernimmt sie aus dem beobachteten Snapshot; das Feld `_provenance` hält das pro Feld fest.

# ADR-0008: SSE/Streaming wird nicht in v1 übernommen

- **Status**: Proposed — abhängig von Bestätigung, siehe „Konsequenzen"
- **Datum**: 2026-08-16

## Kontext

Legacy exponiert sowohl in v1 als auch v2 einen Server-Sent-Events-Endpoint (`stream.php`): Polling-basiert (nicht binlog-basiert), fragt alle 30 Sekunden `traffic_info` nach geänderten Zeilen ab, maximale Verbindungsdauer 6 Stunden, eigene lang laufende DB-Verbindung (`db_user_long`/`db_pass_long`) getrennt von der regulären Anfrage-Verbindung.

Die vollständige Inventarisierung des Frontend-Codes (`src/lib/api/*.ts`, alle Routen und Komponenten) fand **keine** Verwendung von `EventSource` oder einem SSE-Client irgendeiner Art. Das Frontend nutzt stattdessen ausschließlich das 30-Sekunden-Polling von `/context` mit anschließendem bedingtem Nachladen bei geänderter `revision`.

## Entscheidung

SSE/Streaming wird **nicht** in den `/v1`-Vertrag aufgenommen.

Begründung: kein gefundener Konsument, ein separater lang laufender DB-Verbindungspfad wäre zusätzliche Betriebskomplexität bei begrenztem Arbeitsspeicher (der Rebuild-Plan verlangt ausdrücklich „geringer RAM-Verbrauch" und schließt „einen dauerhaft laufenden Queue-Worker" als Nicht-Ziel der ersten Version aus — ein 6-Stunden-Long-Poll-Endpoint ist demselben Betriebsmuster verwandt), und das bestehende 30-Sekunden-Revision-Polling erfüllt den fachlichen Zweck (zeitnahe Aktualisierung) bereits ohne diese Komplexität.

## Konsequenzen

- **Diese Entscheidung ist an eine Bestätigung gebunden, nicht endgültig.** Die Abwesenheit von SSE-Nutzung im Frontend-Repository ist kein Beweis dafür, dass kein anderer Konsument existiert — eine mobile App, eine Drittanbieter-Integration oder ein undokumentierter interner Client könnten den Endpoint nutzen. Vor einer endgültigen Umsetzung dieser Entscheidung muss feststehen, dass kein solcher Konsument existiert.
- Falls doch ein Konsument bestätigt wird, wird diese ADR auf „Superseded" gesetzt und eine neue ADR beschreibt die tatsächliche Streaming-Strategie für v1.
- Bis zur Bestätigung: nicht blockierend für Phase 1/2, da Streaming ohnehin kein Bestandteil der ersten geplanten Endpunkte ist.

## Alternativen

- **SSE 1:1 aus Legacy übernehmen**: verworfen mangels gefundenem Konsumenten und wegen des zusätzlichen Betriebs-Overheads auf der Zielplattform.
- **SSE durch WebSockets ersetzen**: nicht ernsthaft erwogen — löst nicht das Grundproblem „kein gefundener Bedarf", fügt eher mehr Komplexität hinzu.
- **Polling-Intervall im neuen `/v1/context` verkürzen, um Streaming implizit zu ersetzen**: bleibt eine Option für Phase 2, ist aber keine Streaming-Entscheidung und daher nicht Gegenstand dieser ADR.

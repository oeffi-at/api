# Route fixtures (ADR-0038)

`wl-route-{u3,25,18}.csv` are real excerpts from the Wiener Linien open data set, downloaded on 2026-09-27:

- `wienerlinien-ogd-fahrwegverlaeufe.csv` (LineID/PatternID/StopSeqCount/StopID/Direction)
- `wienerlinien-ogd-haltepunkte.csv` (StopID → DIVA)
- `wienerlinien-ogd-haltestellen.csv` (DIVA → station name)
- `wienerlinien-ogd-linien.csv` (line name → LineID: U3 = 303, 25 = 125, 18 = 118)

Source: Wiener Linien, <https://www.wienerlinien.at/open-data>, licensed under CC BY 4.0.

They are prepared exactly like the import does it (`mapMonitorStaticBatch`):

- exact duplicate rows are removed;
- rows whose StopID does not resolve to a station are dropped;
- a missing Direction is kept as an empty value.

Columns: `pattern_id;direction;stop_seq;rbl;diva;station_name` (`rbl` = StopID, `diva` = station id).

These are hard regressions for the line-route builder. If a new data set changes them, update them deliberately — see ADR-0038, "Drift-Check".

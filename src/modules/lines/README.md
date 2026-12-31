# modules/lines

Lines are auto-vivified from Wiener-Linien feed line names during import
(no static-data import yet — see `ROADMAP.md` scope note). `mode-classifier.ts`
is the pure regex-based Verkehrsmittel classifier (port of legacy
`line_type.name_pattern`); `lines-repository.ts` upserts lines and serves
`GET /v1/lines` / `GET /v1/line-types`.

# providers/mvo

Download client for the data platform of the Mobilitätsverbünde Österreich
(`data.mobilitaetsverbuende.at`, [ADR-0057](../../../docs/adr/0057-mvo-daten-oesterreich.md)).
No import logic here: the timetable job (planned) decides
what to load and stores it through the GTFS reader of ADR-0055.

- `listDataSets()`: public catalog, no login. A file changed only when its
  `dataSetVersion.id` changed (`hasNewVersion`); the platform sends no ETag,
  no Last-Modified and no ranges.
- `downloadFile(id, year, path)`: fresh Keycloak token per file (valid 300 s),
  streamed to disk, no redirects (the token would travel along), no retries.
- `latestLicenseVersion` / `acceptedLicenseVersions` + `checkLicense`: licence
  rule L5 on every run. A new licence version, an end date or a missing
  acceptance stops the import until the new text has been read.
- `mvoClientFromConfig`: `null` without `MVO_USERNAME` and `MVO_PASSWORD`
  (only needed by the import job). Credentials and token are never
  logged or returned.

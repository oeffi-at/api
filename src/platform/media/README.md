# platform/media

`media-store.ts` — local filesystem mirror for Wiener Linien news images,
downloaded once via `platform/http`'s SSRF-hardened client, content-type
sniffed via `file-type` (never trusted from the URL/Content-Type header,
SVG excluded), and re-served via `GET /v1/media/{file}`. Behavioral port of
legacy's `import_news.php`'s `download_news_media()`/`delete_news_media()`
and `api/media/index.php`. Added in Phase 2 (no Phase 1 stub existed) —
real cross-cutting infra, not domain logic, so it lives under `platform/`
alongside `http`/`security` rather than `modules/disruptions`.

# providers/geosphere

GeoSphere Austria `WeatherProvider` adapter (see
docs/adr/0010-weather-context-shape.md). Fetches and parses the public
GeoSphere Data Hub "station/current" API for a single station's current
temperature (`geosphere-client.ts`), called exclusively server-side —
never proxied to the browser.

Run via `pnpm job:weather` (`src/jobs/fetch-weather.ts`). The result is
cached in `weather_cache` (one row per station, no history) and surfaced
read-only via `GET /v1/context`'s `weather` field.

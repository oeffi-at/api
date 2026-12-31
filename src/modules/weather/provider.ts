// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * WeatherProvider capability (docs/ARCHITECTURE.md §4,
 * docs/PROJECT_GUIDE.md §4). Defined here, in the
 * consuming module, not under providers/* — same dependency-inversion
 * rationale as modules/disruptions/provider.ts's DisruptionProvider
 * (ADR-0002 point 2). Deliberately minimal: a single current-reading
 * fetch is the only thing this phase's one weather source needs; GeoSphere
 * is explicitly a WeatherProvider, not a DisruptionProvider (rebuild
 * plan's "GeoSphere wird als Weather-Provider behandelt und nicht als
 * Transit-Provider").
 */
export interface WeatherReading {
  temperatureC: number
  observedAt: Date
}

export interface WeatherProvider {
  readonly providerId: string
  /**
   * @returns the current reading for `stationId`, or `null` if the source
   *          is unreachable, times out, or returns an implausible/
   *          unparseable response. Never throws.
   */
  fetchCurrentTemperature(stationId: string): Promise<WeatherReading | null>
}

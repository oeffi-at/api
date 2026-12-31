// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The ok/stale/error decision for a failed GeoSphere fetch — port of the
 * one-line decision embedded in legacy's `WeatherRepository::storeFailure`
 * (see the legacy system's
 * libs/Database/Repositories/WeatherRepository.php),
 * extracted as its own pure, fixture-tested function (same domain/
 * subfolder convention as modules/disruptions/domain/deletion-guard.ts) —
 * see weather-status.test.ts, ported from WeatherServiceTest.php's
 * scenarios.
 */
export type WeatherFailureStatus = 'stale' | 'error'

/**
 * @param hasExistingValidValue whether a previously cached reading with a
 *        non-null temperature exists for this station
 * @returns 'stale' if a previously valid reading exists (existing data is
 *          still servable, just aging), 'error' if nothing usable has
 *          ever been cached
 */
export function deriveFailureStatus(hasExistingValidValue: boolean): WeatherFailureStatus {
  return hasExistingValidValue ? 'stale' : 'error'
}

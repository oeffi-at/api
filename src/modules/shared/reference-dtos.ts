// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Small, read-only reference shapes embedded in read-model output from
 * multiple modules (e.g. a Line's operator/mode, a Disruption's operator)
 * — lives in modules/shared because ≥2 modules need the same shape
 * (ADR-0002 point 1). Not a database table type (see
 * platform/database/types.ts for those); this is the already-narrowed
 * shape modules hand to api/v1 for building the public response DTOs.
 */

export interface ProviderRef {
  id: string
  displayName: string
}

export interface OperatorRef {
  id: number
  slug: string
  name: string
}

export interface ModeRef {
  id: number
  slug: string
  label: string
  colorDefault: string | null
}

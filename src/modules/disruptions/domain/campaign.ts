// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0050: the key under which a text is marked as a campaign. Case,
 * punctuation, line breaks and decorations like „---- Gewalt ----“ do not
 * count, so the same campaign matches however a display renders it.
 */
export function campaignTitleKey(title: string): string {
  return title
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Whether a disruption's title is marked as a campaign for its provider. */
export function isCampaign(
  marked: ReadonlySet<string>,
  providerId: string,
  title: string,
): boolean {
  const key = campaignTitleKey(title)
  return key !== '' && marked.has(`${providerId}\u0000${key}`)
}

/** Set entry for `isCampaign`, from a `campaign_titles` row. */
export function campaignSetEntry(providerId: string, titleKey: string): string {
  return `${providerId}\u0000${titleKey}`
}

export const MARKETING_STATUSES = [
  'New',
  'Contacted',
  'Interested',
  'Follow-up',
  'Hold',
  'Cold',
  'Lost',
  'Converted',
  'Invalid',
] as const;

export type MarketingStatus = (typeof MARKETING_STATUSES)[number];

/**
 * Pure read-only status mapping from internal CRM LeadStatus enum to Marketing's 9 statuses.
 * Existing CRM LeadStatus values remain the single source of truth.
 */
export function mapCrmStatusToMarketingStatus(
  rawStatus?: string | null,
  isConverted?: boolean,
): MarketingStatus {
  if (isConverted) {
    return 'Converted';
  }

  const normalized = String(rawStatus || '')
    .trim()
    .toLowerCase();

  switch (normalized) {
    case 'new':
    case 'assigned':
      return 'New';
    case 'contacted':
      return 'Contacted';
    case 'interested':
    case 'requirement':
    case 'quotation':
    case 'negotiation':
      return 'Interested';
    case 'not_connected':
    case 'not_picked':
      return 'Follow-up';
    case 'hold':
      return 'Hold';
    case 'cold':
      return 'Cold';
    case 'invalid':
      return 'Invalid';
    case 'lost':
      return 'Lost';
    case 'won':
      return 'Converted';
    default:
      return 'New';
  }
}

export function normalizePlatformLabel(source?: string | null, platform?: string | null): string {
  const rawPlatform = String(platform || '').trim();
  if (rawPlatform) {
    return rawPlatform;
  }
  const rawSource = String(source || '')
    .trim()
    .toLowerCase();
  switch (rawSource) {
    case 'meta':
      return 'facebook_meta';
    case 'instagram':
      return 'instagram';
    case 'google':
      return 'google_ads';
    case 'website':
      return 'website_form';
    default:
      return rawSource || 'unknown';
  }
}

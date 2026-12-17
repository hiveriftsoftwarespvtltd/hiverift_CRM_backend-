import * as crypto from 'crypto';

/**
 * Exhaustive field allowlist for all Marketing API responses and CSV exports.
 * Any attribute not listed here (including PII, ObjectIds, notes, followups,
 * clientRef, and assignedTo) is stripped at serialization time.
 */
export const MARKETING_PUBLIC_FIELDS = [
  'crm_lead_id',
  'marketing_reference',
  'lead_name',
  'source',
  'platform',
  'platform_lead_id',
  'campaign_id',
  'campaign_name',
  'adset_id',
  'adset_name',
  'ad_id',
  'ad_name',
  'lead_created_at',
  'current_status',
  'lost_reason',
  'status_updated_at',
  'last_synced_at',
] as const;

export interface MarketingLeadPublicRecord {
  crm_lead_id: string;
  marketing_reference: string;
  lead_name: string | null;
  source: string;
  platform: string;
  platform_lead_id: string | null;
  campaign_id: string | null;
  campaign_name: string | null;
  adset_id: string | null;
  adset_name: string | null;
  ad_id: string | null;
  ad_name: string | null;
  lead_created_at: Date | string;
  current_status: string;
  lost_reason: string | null;
  status_updated_at: Date | string;
  last_synced_at: Date | string;
}

export function serializeMarketingTrackingRecord(doc: any): MarketingLeadPublicRecord {
  return {
    crm_lead_id: doc?.crm_lead_id ?? '',
    marketing_reference: doc?.marketing_reference ?? '',
    lead_name: doc?.lead_name ?? null,
    source: doc?.source ?? 'other',
    platform: doc?.platform ?? 'unknown',
    platform_lead_id: doc?.platform_lead_id ?? null,
    campaign_id: doc?.campaign_id ?? null,
    campaign_name: doc?.campaign_name ?? null,
    adset_id: doc?.adset_id ?? null,
    adset_name: doc?.adset_name ?? null,
    ad_id: doc?.ad_id ?? null,
    ad_name: doc?.ad_name ?? null,
    lead_created_at: doc?.lead_created_at ?? null,
    current_status: doc?.current_status ?? 'New',
    lost_reason: doc?.lost_reason ?? null,
    status_updated_at: doc?.status_updated_at ?? null,
    last_synced_at: doc?.last_synced_at ?? null,
  };
}

/**
 * Generates an opaque, non-sequential Marketing Reference Number (e.g. MKT-A3F91C08).
 */
export function generateOpaqueMarketingReference(): string {
  return `MKT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

export function escapeCsvCell(value: any): string {
  if (value === null || value === undefined) return '';
  let str = value instanceof Date ? value.toISOString() : String(value);
  // Neutralize spreadsheet formula injection characters (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

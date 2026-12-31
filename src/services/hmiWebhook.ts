export interface HmiLeadWebhookPayload {
  leadId: string;
  status: string;
  source?: string | null;
  city?: string | null;
  estimatedValue?: number | null;
  utmCampaign?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  createdAt?: string | Date;
  occurredAtUtc?: string | Date;
}

const HMI_TIMEOUT_MS = 5000;
const HMI_MAX_BATCH_SIZE = 500;

function toIsoStringSafe(value: string | Date | undefined | null, fallbackIso: string): string {
  if (!value) return fallbackIso;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? fallbackIso : d.toISOString();
}

/**
 * Strictly constructs the Zero-PII payload accepted by HMI POST /api/integrations/crm/webhook.
 * Never includes customer names, phone numbers, WhatsApp numbers, email addresses, notes, or IP addresses.
 */
export function buildHmiLeadPayload(lead: HmiLeadWebhookPayload): Record<string, any> | null {
  const leadId = String(lead?.leadId || '').trim();
  const status = String(lead?.status || '').trim();
  if (!leadId || !status) return null;

  const nowIso = new Date().toISOString();
  const rawCity = typeof lead.city === 'string' ? lead.city.trim() : '';
  const city = rawCity ? rawCity.slice(0, 60) : null;

  const rawValue = lead.estimatedValue;
  const estimatedValue =
    typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0 ? rawValue : null;

  const rawSource = typeof lead.source === 'string' ? lead.source.trim() : '';
  const rawCampaign = typeof lead.utmCampaign === 'string' ? lead.utmCampaign.trim() : '';
  const rawUtmSource = typeof lead.utmSource === 'string' ? lead.utmSource.trim() : '';
  const rawUtmMedium = typeof lead.utmMedium === 'string' ? lead.utmMedium.trim() : '';

  return {
    leadId,
    status: status.toUpperCase(),
    source: rawSource || 'OTHER',
    city,
    estimatedValue,
    utmCampaign: rawCampaign || null,
    utmSource: rawUtmSource || null,
    utmMedium: rawUtmMedium || null,
    createdAt: toIsoStringSafe(lead.createdAt, nowIso),
    occurredAtUtc: toIsoStringSafe(lead.occurredAtUtc, nowIso),
  };
}

/**
 * Helper to extract strictly Zero-PII HMI payload fields from a CRM Lead Mongoose document.
 */
export function buildHmiPayloadFromLeadDoc(lead: any, occurredAtUtc: Date = new Date()): HmiLeadWebhookPayload {
  return {
    leadId: lead?.leadId || (lead?._id ? String(lead._id) : ''),
    status: lead?.status || 'NEW',
    source: lead?.source || 'OTHER',
    city: lead?.city || null,
    estimatedValue: typeof lead?.estimatedValue === 'number' ? lead.estimatedValue : null,
    utmCampaign: lead?.utmCampaign || lead?.campaignName || null,
    utmSource: lead?.utmSource || null,
    utmMedium: lead?.utmMedium || null,
    createdAt: lead?.createdAt || occurredAtUtc,
    occurredAtUtc,
  };
}

async function postToHmi(body: Record<string, any>, label: string): Promise<void> {
  const url = (process.env.HMI_WEBHOOK_URL || '').trim();
  const secret = (process.env.HMI_CRM_WEBHOOK_SECRET || '').trim();
  if (!url || !secret) return; // Safe no-op if disabled in local dev / missing env

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HMI_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-HMI-Webhook-Secret': secret,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.warn(`[HMI Webhook] Non-2xx response (${res.status}) for ${label}`);
    }
  } catch (err: any) {
    console.warn(`[HMI Webhook] Failed to notify HMI for ${label}: ${err?.message || 'unknown error'}`);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fire-and-forget single lead event push to HMI with a 5s timeout.
 */
export async function pushLeadToHmi(lead: HmiLeadWebhookPayload): Promise<void> {
  const payload = buildHmiLeadPayload(lead);
  if (!payload) return;
  await postToHmi(payload, `lead ${payload.leadId}`);
}

/**
 * Fire-and-forget bulk lead sync push to HMI (automatically chunked into batches of <= 500).
 */
export async function pushLeadsBatchToHmi(leads: HmiLeadWebhookPayload[]): Promise<void> {
  if (!Array.isArray(leads) || leads.length === 0) return;
  const sanitized = leads
    .map((l) => buildHmiLeadPayload(l))
    .filter((item): item is Record<string, any> => item !== null);
  if (sanitized.length === 0) return;

  for (let i = 0; i < sanitized.length; i += HMI_MAX_BATCH_SIZE) {
    const chunk = sanitized.slice(i, i + HMI_MAX_BATCH_SIZE);
    await postToHmi({ leads: chunk }, `batch ${Math.floor(i / HMI_MAX_BATCH_SIZE) + 1} (${chunk.length} leads)`);
  }
}

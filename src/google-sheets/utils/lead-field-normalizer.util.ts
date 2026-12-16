import { LeadSource, LeadStatus } from '../../leads/schemas/lead.schema';

export function normalizePhoneNumber(raw?: string): {
  valid: boolean;
  normalized: string;
  reason?: string;
} {
  if (!raw || !String(raw).trim()) {
    return { valid: false, normalized: '', reason: 'Mobile number is required' };
  }

  const trimmed = String(raw).trim();
  const hasPlus = trimmed.startsWith('+');
  let digits = trimmed.replace(/\D/g, '');

  if (!digits || digits.length < 7 || /^0+$/.test(digits)) {
    return { valid: false, normalized: '', reason: 'Invalid phone number format' };
  }

  // Handle Indian numbers cleanly: 0091..., 091..., +91..., 91..., 0XXXXXXXXXX
  if (digits.startsWith('0091') && digits.length === 14) {
    digits = digits.slice(4);
  } else if (digits.startsWith('091') && digits.length === 13) {
    digits = digits.slice(3);
  } else if (digits.startsWith('91') && digits.length === 12) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0') && digits.length === 11) {
    digits = digits.slice(1);
  }

  if (digits.length === 10) {
    if (!/^[6-9]\d{9}$/.test(digits) && !/^\d{10}$/.test(digits)) {
      return { valid: false, normalized: '', reason: 'Invalid 10-digit mobile number' };
    }
    return { valid: true, normalized: digits };
  }

  // Preserve valid international numbers without corrupting country code
  if (hasPlus || (digits.length >= 8 && digits.length <= 15)) {
    return { valid: true, normalized: hasPlus ? `+${digits}` : digits };
  }

  return { valid: false, normalized: '', reason: 'Phone number length must be 7-15 digits' };
}

export function normalizeEmail(raw?: string): {
  valid: boolean;
  normalized?: string;
  reason?: string;
} {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { valid: true, normalized: undefined };
  }
  const email = String(raw).trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  if (!emailRegex.test(email)) {
    return { valid: false, normalized: undefined, reason: `Invalid email format: "${raw}"` };
  }
  return { valid: true, normalized: email };
}

export function normalizeWebsite(raw?: string): {
  valid: boolean;
  normalized?: string;
  reason?: string;
} {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { valid: true, normalized: undefined };
  }
  let val = String(raw).trim();
  if (!/^https?:\/\//i.test(val)) {
    val = `https://${val}`;
  }
  try {
    const parsed = new URL(val);
    if (!parsed.hostname.includes('.')) {
      return { valid: false, reason: `Invalid website URL: "${raw}"` };
    }
    return { valid: true, normalized: parsed.toString() };
  } catch {
    return { valid: false, reason: `Invalid website URL: "${raw}"` };
  }
}

export function parseSheetDate(raw: any): {
  valid: boolean;
  date?: Date;
  reason?: string;
} {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { valid: true, date: undefined };
  }

  // Google Sheets serial date number (days since 1899-12-30)
  if (typeof raw === 'number' && !isNaN(raw) && raw > 25000 && raw < 90000) {
    const utcMs = Math.round((raw - 25569) * 86400 * 1000);
    const d = new Date(utcMs);
    if (!isNaN(d.getTime())) return { valid: true, date: d };
  }

  const str = String(raw).trim();
  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (dmy) {
    const day = parseInt(dmy[1], 10);
    const month = parseInt(dmy[2], 10);
    const year = parseInt(dmy[3], 10);
    const hour = dmy[4] ? parseInt(dmy[4], 10) : 9;
    const min = dmy[5] ? parseInt(dmy[5], 10) : 0;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      // Preserve IST local wall-clock calendar date cleanly in ISO UTC
      const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00.000+05:30`;
      const d = new Date(iso);
      if (!isNaN(d.getTime())) return { valid: true, date: d };
    }
  }

  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) {
    return { valid: false, reason: `Invalid Follow-up Date format: "${str}"` };
  }
  return { valid: true, date: parsed };
}

export function coerceLeadStatus(raw?: string): string | undefined {
  if (!raw || !String(raw).trim()) return undefined;
  const val = String(raw).trim().toLowerCase().replace(/\s+/g, '_');
  const all = Object.values(LeadStatus) as string[];
  return all.includes(val) ? val : undefined;
}

export function coerceLeadSource(raw?: string): string | undefined {
  if (!raw || !String(raw).trim()) return undefined;
  const trimmed = String(raw).trim();
  const lower = trimmed.toLowerCase();
  const matched = (Object.values(LeadSource) as string[]).find(
    (s) => s.toLowerCase() === lower,
  );
  if (matched) return matched;
  if (['meta', 'fb', 'ig', 'instagram', 'facebook'].includes(lower)) {
    return LeadSource.META;
  }
  if (['google_ads', 'adwords', 'gads'].includes(lower)) {
    return LeadSource.GOOGLE;
  }
  return LeadSource.OTHER;
}

/**
 * Strips Meta Instant Forms sheet ID prefixes such as l:, c:, as:, ag:, f:
 * so sheet IDs align cleanly with Meta Graph/Webhook numeric IDs.
 */
export function stripMetaTrackingPrefix(raw?: any): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  const cleaned = trimmed.replace(/^(?:l|c|as|ag|f):/i, '').trim();
  return cleaned || undefined;
}

export function serializeLeadFieldForSheet(lead: any, crmField: string): string {
  if (!lead) return '';
  switch (crmField) {
    case 'crm_lead_id':
      return String(lead.leadId || '');
    case 'metaLeadId':
      return String(lead.metaLeadId || '');
    case 'platform':
      return String(lead.platform || '');
    case 'campaignId':
      return String(lead.campaignId || '');
    case 'campaignName':
      return String(lead.campaignName || '');
    case 'adSetId':
      return String(lead.adSetId || '');
    case 'adSetName':
      return String(lead.adSetName || '');
    case 'adId':
      return String(lead.adId || '');
    case 'adName':
      return String(lead.adName || '');
    case 'formId':
      return String(lead.formId || '');
    case 'formName':
      return String(lead.formName || '');
    case 'name':
      return String(lead.name || '');
    case 'phone':
      return String(lead.phone || '');
    case 'email':
      return String(lead.email || '');
    case 'company':
      return String(lead.company || '');
    case 'website':
      return String(lead.website || '');
    case 'city':
      return String(lead.city || '');
    case 'requirement':
      return String(lead.requirement || '');
    case 'source':
      return String(lead.source || '');
    case 'assignedTo': {
      const a = lead.assignedTo;
      if (!a) return '';
      if (typeof a === 'object') return String(a.email || a.name || a._id || '');
      return String(a);
    }
    case 'status':
      return lead.isArchived ? 'archived' : String(lead.status || '');
    case 'nextFollowup':
      return lead.nextFollowup ? new Date(lead.nextFollowup).toISOString().slice(0, 10) : '';
    case 'priority':
      return String(lead.priority || 'medium');
    case 'notes': {
      const notesArr = Array.isArray(lead.notes) ? lead.notes : [];
      const latest = notesArr[notesArr.length - 1];
      return latest?.text ? String(latest.text) : '';
    }
    case 'createdAt':
      return lead.createdAt ? new Date(lead.createdAt).toISOString() : '';
    case 'updatedAt':
      return lead.updatedAt ? new Date(lead.updatedAt).toISOString() : '';
    default:
      return lead[crmField] !== undefined && lead[crmField] !== null
        ? String(lead[crmField])
        : '';
  }
}

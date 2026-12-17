import { Injectable } from '@nestjs/common';

export interface RawAttributionSignal {
  source?: string;
  medium?: string;
  campaign?: string;
  content?: string;
  term?: string;
  utmId?: string;
  landingPath?: string;
  referrer?: string;
  referrerHost?: string;
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
  fbclid?: string;
  adId?: string;
  adsetId?: string;
  placement?: string;
  originType?: string;
  timestamp?: Date | string;
}

export interface ClassifiedTouch {
  source: string;
  medium: string;
  canonicalChannel: string;
  rawSource?: string;
  rawMedium?: string;
  campaign?: string;
  content?: string;
  term?: string;
  utmId?: string;
  landingPath?: string;
  referrerHost?: string;
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
  fbclid?: string;
  adId?: string;
  adsetId?: string;
  placement?: string;
  isDirect: boolean;
  timestamp: Date;
}

export const APPROVED_CHANNEL_LABELS: Record<string, string> = {
  facebook_ads: 'Facebook Ads',
  instagram_ads: 'Instagram Ads',
  meta_ads: 'Meta Ads',
  google_ads: 'Google Ads',
  google_organic_search: 'Google Organic Search',
  google_business_profile: 'Google Business Profile',
  youtube_organic: 'YouTube Organic',
  facebook_organic: 'Facebook Organic',
  instagram_organic: 'Instagram Organic',
  linkedin_organic: 'LinkedIn Organic',
  whatsapp_campaign: 'WhatsApp Campaign',
  email_newsletter: 'Email Newsletter',
  influencer: 'Influencer',
  referral: 'Third-party Referral',
  offline_qr: 'Offline / QR',
  direct_unknown: 'Direct / Unknown',
  other: 'Other / Unassigned',
};

const PII_QUERY_KEYS = new Set([
  'name',
  'full_name',
  'fullname',
  'first_name',
  'last_name',
  'email',
  'mail',
  'phone',
  'mobile',
  'phone_number',
  'whatsapp',
  'contact',
  'password',
  'token',
  'access_token',
  'refresh_token',
  'otp',
  'address',
  'pan',
  'aadhaar',
]);

const SELF_REFERRAL_HOSTS = new Set([
  'hiverift.com',
  'www.hiverift.com',
  'hiveriftdesk.online',
  'www.hiveriftdesk.online',
  'api.hiveriftdesk.online',
  'localhost',
  '127.0.0.1',
]);

const META_PAID_SOURCES = new Set([
  'fb',
  'facebook',
  'ig',
  'instagram',
  'msg',
  'messenger',
  'an',
  'audience_network',
  'th',
  'threads',
  'meta',
]);

@Injectable()
export class ChannelClassifierService {
  normalizeToken(val?: string, maxLen = 128): string | undefined {
    if (!val || typeof val !== 'string') return undefined;
    const cleaned = val
      .trim()
      .toLowerCase()
      .replace(/[\r\n\t]+/g, ' ')
      .slice(0, maxLen);
    return cleaned || undefined;
  }

  stripMetaPrefix(val?: string): string | undefined {
    if (!val || typeof val !== 'string') return undefined;
    const cleaned = val.trim().replace(/^(?:l|c|as|ag|f):/i, '').trim();
    return cleaned || undefined;
  }

  containsPiiValue(val?: string): boolean {
    if (!val) return false;
    const s = String(val).trim();
    if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(s)) return true;
    const digitsOnly = s.replace(/[^\d]/g, '');
    if (digitsOnly.length >= 10 && digitsOnly.length <= 13 && /^\+?\d[\d\s\-()]{8,}$/.test(s)) {
      return true;
    }
    return false;
  }

  sanitizeLandingPath(rawPath?: string): string | undefined {
    if (!rawPath || typeof rawPath !== 'string') return undefined;
    const trimmed = rawPath.trim();
    if (!trimmed) return undefined;

    try {
      const dummyBase = 'https://www.hiverift.com';
      const parsed = trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? new URL(trimmed)
        : new URL(trimmed.startsWith('/') ? trimmed : `/${trimmed}`, dummyBase);

      const safeParams = new URLSearchParams();
      for (const [k, v] of parsed.searchParams.entries()) {
        const lowerKey = k.toLowerCase();
        if (PII_QUERY_KEYS.has(lowerKey) || this.containsPiiValue(v)) {
          continue;
        }
        safeParams.append(k, v.slice(0, 180));
      }
      const qs = safeParams.toString();
      return `${parsed.pathname}${qs ? `?${qs}` : ''}`.slice(0, 512);
    } catch {
      return trimmed.split('#')[0].split('?')[0].slice(0, 512) || '/';
    }
  }

  extractExternalReferrerHost(rawReferrer?: string, explicitHost?: string): string | undefined {
    const candidate = (explicitHost || rawReferrer || '').trim();
    if (!candidate) return undefined;

    let host = candidate.toLowerCase();
    try {
      const parsed =
        candidate.startsWith('http://') || candidate.startsWith('https://')
          ? new URL(candidate)
          : new URL(`https://${candidate}`);
      host = parsed.hostname.toLowerCase();
    } catch {
      host = candidate.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].toLowerCase();
    }

    if (!host || SELF_REFERRAL_HOSTS.has(host) || host.endsWith('.hiverift.com') || host.endsWith('.hiveriftdesk.online')) {
      return undefined;
    }
    return host.slice(0, 200);
  }

  classifyTouch(raw: RawAttributionSignal): ClassifiedTouch {
    const rawSource = this.normalizeToken(raw.source);
    const rawMedium = this.normalizeToken(raw.medium);
    const campaign = this.containsPiiValue(raw.campaign)
      ? undefined
      : this.normalizeToken(raw.campaign, 200);
    const content = this.containsPiiValue(raw.content)
      ? undefined
      : this.normalizeToken(raw.content, 200);
    const term = this.containsPiiValue(raw.term)
      ? undefined
      : this.normalizeToken(raw.term, 200);
    const utmId = this.stripMetaPrefix(raw.utmId);

    const gclid = raw.gclid?.trim().slice(0, 255) || undefined;
    const gbraid = raw.gbraid?.trim().slice(0, 255) || undefined;
    const wbraid = raw.wbraid?.trim().slice(0, 255) || undefined;
    const fbclid = raw.fbclid?.trim().slice(0, 255) || undefined;
    const adId = this.stripMetaPrefix(raw.adId);
    const adsetId = this.stripMetaPrefix(raw.adsetId);
    const placement = this.normalizeToken(raw.placement, 128);

    const landingPath = this.sanitizeLandingPath(raw.landingPath);
    const referrerHost = this.extractExternalReferrerHost(raw.referrer, raw.referrerHost);
    const timestamp = raw.timestamp ? new Date(raw.timestamp) : new Date();
    const safeTimestamp = Number.isNaN(timestamp.getTime()) ? new Date() : timestamp;

    let source = rawSource || '';
    let medium = rawMedium || '';
    let canonicalChannel = 'direct_unknown';
    let isDirect = false;

    const isPaidSocialMed = ['paid_social', 'paidsocial', 'cpc', 'ppc', 'paid'].includes(medium);
    const isPaidSearchMed = ['cpc', 'ppc', 'paid_search', 'paid', 'pmax', 'display'].includes(medium);
    const isSocialMed = ['social', 'organic_social', 'social_organic', 'organic'].includes(medium);

    // Priority 1: Google Business Profile (specific rule before general Google organic per PDF Page 5)
    if (source === 'google' && campaign?.startsWith('gbp_')) {
      source = 'google';
      medium = medium || 'organic';
      canonicalChannel = 'google_business_profile';
    }
    // Priority 2: Meta Ads (Facebook / Instagram / Messenger / Threads / AN)
    else if (META_PAID_SOURCES.has(source) && isPaidSocialMed) {
      if (source === 'ig' || source === 'instagram') {
        source = 'ig';
        canonicalChannel = 'instagram_ads';
      } else if (source === 'fb' || source === 'facebook') {
        source = 'fb';
        canonicalChannel = 'facebook_ads';
      } else {
        canonicalChannel = 'meta_ads';
      }
      medium = 'paid_social';
    }
    // Native Meta Lead Ad origin fallback
    else if (raw.originType === 'meta_instant_form' || source === 'meta_lead_ad') {
      const sLower = source;
      if (sLower === 'ig' || sLower === 'instagram') {
        source = 'ig';
        canonicalChannel = 'instagram_ads';
      } else {
        source = source === 'fb' || source === 'facebook' ? 'fb' : 'meta';
        canonicalChannel = source === 'fb' ? 'facebook_ads' : 'meta_ads';
      }
      medium = medium || 'paid_social';
    }
    // Priority 3: Google Ads (explicit UTM OR Google click identifiers gclid/gbraid/wbraid)
    else if (
      ((source === 'google' || source === 'google_ads' || source === 'adwords') && isPaidSearchMed) ||
      ((gclid || gbraid || wbraid) && (!medium || isPaidSearchMed))
    ) {
      source = 'google';
      medium = medium || 'cpc';
      canonicalChannel = 'google_ads';
    }
    // Priority 4: YouTube Organic
    else if (
      source === 'youtube' ||
      source === 'yt' ||
      (!source && referrerHost && /(^|\.)(youtube\.com|youtu\.be)$/i.test(referrerHost))
    ) {
      source = 'youtube';
      medium = medium || 'organic_video';
      canonicalChannel = 'youtube_organic';
    }
    // Priority 5: WhatsApp Campaign / Inbound
    else if (
      source === 'whatsapp' ||
      medium === 'messaging' ||
      (!source && referrerHost && /(^|\.)(wa\.me|whatsapp\.com)$/i.test(referrerHost))
    ) {
      source = 'whatsapp';
      medium = medium || 'messaging';
      canonicalChannel = 'whatsapp_campaign';
    }
    // Priority 6: Email Newsletter
    else if (source === 'newsletter' || medium === 'email') {
      source = source || 'newsletter';
      medium = 'email';
      canonicalChannel = 'email_newsletter';
    }
    // Priority 7: Influencer
    else if (medium === 'influencer') {
      source = source || 'influencer';
      medium = 'influencer';
      canonicalChannel = 'influencer';
    }
    // Priority 8: Offline / QR
    else if (
      source === 'qr' ||
      source === 'qr_code' ||
      source === 'offline' ||
      medium === 'offline' ||
      medium === 'qr' ||
      medium === 'qr_code'
    ) {
      source = source || 'qr_code';
      medium = medium || 'offline';
      canonicalChannel = 'offline_qr';
    }
    // Priority 9: Social Organic (Instagram, Facebook, LinkedIn)
    else if (
      source === 'ig' ||
      source === 'instagram' ||
      (!source && referrerHost && /(^|\.)instagram\.com$/i.test(referrerHost))
    ) {
      source = 'instagram';
      medium = isSocialMed ? medium : medium || 'social';
      canonicalChannel = 'instagram_organic';
    } else if (
      source === 'fb' ||
      source === 'facebook' ||
      (!source && referrerHost && /(^|\.)(facebook\.com|fb\.com|l\.facebook\.com|m\.facebook\.com)$/i.test(referrerHost))
    ) {
      source = 'facebook';
      medium = isSocialMed ? medium : medium || 'social';
      canonicalChannel = 'facebook_organic';
    } else if (
      source === 'linkedin' ||
      (!source && referrerHost && /(^|\.)(linkedin\.com|lnkd\.in)$/i.test(referrerHost))
    ) {
      source = 'linkedin';
      medium = isSocialMed ? medium : medium || 'social';
      canonicalChannel = 'linkedin_organic';
    }
    // Priority 10: Google Organic Search (referrer or explicit google + organic)
    else if (
      (source === 'google' && (!medium || medium === 'organic')) ||
      (!source && referrerHost && /(^|\.)google\.(com|[a-z]{2}|co\.[a-z]{2})$/i.test(referrerHost))
    ) {
      source = 'google';
      medium = 'organic';
      canonicalChannel = 'google_organic_search';
    }
    // Priority 11: Other Search Engines Organic
    else if (
      !source &&
      referrerHost &&
      /(^|\.)(bing\.com|yahoo\.com|duckduckgo\.com|search\.brave\.com)$/i.test(referrerHost)
    ) {
      source = referrerHost.split('.')[0];
      medium = 'organic';
      canonicalChannel = 'google_organic_search';
    }
    // Priority 12: Explicit Referral or Known External Referrer Host
    else if (medium === 'referral' || (!source && referrerHost)) {
      source = source || referrerHost || 'referral';
      medium = 'referral';
      canonicalChannel = 'referral';
    }
    // Priority 13: fbclid click signal without UTM/referrer (per PDF Page 6: signal, not campaign proof)
    else if (!source && fbclid) {
      source = 'facebook';
      medium = 'social_click_signal';
      canonicalChannel = 'facebook_organic';
    }
    // Priority 14: Unclassified explicit non-direct source/campaign
    else if (source && source !== 'direct' && source !== '(direct)' && source !== 'unknown') {
      medium = medium || 'other';
      canonicalChannel =
        medium === 'paid_social'
          ? 'meta_ads'
          : isPaidSearchMed
            ? 'google_ads'
            : medium === 'referral'
              ? 'referral'
              : 'other';
    }
    // Priority 15: Direct / Unknown
    else {
      source = 'direct';
      medium = '(none)';
      canonicalChannel = 'direct_unknown';
      isDirect = true;
    }

    return {
      source,
      medium,
      canonicalChannel,
      rawSource,
      rawMedium,
      campaign,
      content,
      term,
      utmId,
      landingPath,
      referrerHost,
      gclid,
      gbraid,
      wbraid,
      fbclid,
      adId,
      adsetId,
      placement,
      isDirect,
      timestamp: safeTimestamp,
    };
  }

  /**
   * Builds and strictly validates a tracking URL following HiveRift UTM standards:
   * - Lowercase & underscore standardized source/medium/campaign
   * - Preserves existing query parameters, destination path, and #fragment
   * - Blocks personal information (PII) and internal CRM/navigation tagging mistakes
   */
  buildAndValidateUtmUrl(input: {
    websiteUrl: string;
    source: string;
    medium: string;
    campaignName: string;
    campaignContent?: string;
    campaignTerm?: string;
    campaignId?: string;
  }): {
    trackingUrl: string;
    normalized: {
      source: string;
      medium: string;
      campaign: string;
      content?: string;
      term?: string;
      utmId?: string;
      canonicalChannel: string;
    };
    warnings: string[];
  } {
    const warnings: string[] = [];
    let parsed: URL;
    try {
      const rawUrl = input.websiteUrl.trim();
      parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
    } catch {
      throw new Error('Invalid Website URL');
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Website URL must use http or https protocol');
    }

    // Validate raw inputs for PII BEFORE sanitizing special characters like '@'
    for (const [label, rawVal] of [
      ['source', input.source],
      ['medium', input.medium],
      ['campaign', input.campaignName],
      ['content', input.campaignContent],
      ['term', input.campaignTerm],
      ['utm_id', input.campaignId],
    ]) {
      if (rawVal && this.containsPiiValue(String(rawVal))) {
        throw new Error(`Personal information is strictly prohibited in UTM parameter "${label}"`);
      }
    }

    const cleanSegment = (val?: string) =>
      val
        ? val
            .trim()
            .toLowerCase()
            .replace(/\s+/g, '_')
            .replace(/[^a-z0-9._\-/{}]/g, '')
        : undefined;

    const source = cleanSegment(input.source) || 'direct';
    const medium = cleanSegment(input.medium) || 'referral';
    const campaign = cleanSegment(input.campaignName) || '';
    const content = cleanSegment(input.campaignContent);
    const term = cleanSegment(input.campaignTerm);
    const utmId = input.campaignId?.trim();

    if (!campaign) {
      throw new Error('Campaign Name is required');
    }

    for (const [label, v] of [
      ['source', source],
      ['medium', medium],
      ['campaign', campaign],
      ['content', content],
      ['term', term],
      ['utm_id', utmId],
    ]) {
      if (v && this.containsPiiValue(v)) {
        throw new Error(`Personal information is strictly prohibited in UTM parameter "${label}"`);
      }
    }

    if (source === 'google' && medium === 'organic' && !campaign.startsWith('gbp_')) {
      warnings.push(
        'Do not manually tag Organic Google Search URLs (only use source=google&medium=organic for Google Business Profile campaigns starting with gbp_).',
      );
    }

    // Preserve existing functional query parameters and replace UTM keys cleanly before #fragment
    const preservedHash = parsed.hash || '';
    parsed.hash = '';
    parsed.searchParams.set('utm_source', source);
    parsed.searchParams.set('utm_medium', medium);
    parsed.searchParams.set('utm_campaign', campaign);
    if (content) parsed.searchParams.set('utm_content', content);
    if (term) parsed.searchParams.set('utm_term', term);
    if (utmId) parsed.searchParams.set('utm_id', utmId);

    const trackingUrl = `${parsed.toString()}${preservedHash}`;
    const classified = this.classifyTouch({ source, medium, campaign, content, term, utmId });

    return {
      trackingUrl,
      normalized: {
        source: classified.source,
        medium: classified.medium,
        campaign,
        content,
        term,
        utmId,
        canonicalChannel: classified.canonicalChannel,
      },
      warnings,
    };
  }
}

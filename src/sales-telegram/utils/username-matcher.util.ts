/**
 * Section 8 — Dynamic Character-Based CRM-to-Telegram Username Matching
 *
 * Normalization rules:
 * 1. Convert to lowercase
 * 2. Remove spaces, underscores, hyphens, dots, and all non-alphanumeric special characters
 * 3. Exact normalized string equality ONLY (no partial/prefix matching: "Yash" != "@yashika")
 */
export function normalizeIdentifier(input?: string | null): string {
  return String(input || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export interface TelegramCandidate {
  telegramUserId: string;
  telegramUsername: string;
}

export interface UsernameMatchResult {
  status: 'matched' | 'ambiguous' | 'unmatched';
  matchedUsername: string | null;
  matchedUserId: string | null;
  candidates: TelegramCandidate[];
}

export function matchTelegramUsername(
  crmFullName: string,
  candidates: TelegramCandidate[],
): UsernameMatchResult {
  const normCrm = normalizeIdentifier(crmFullName);
  if (!normCrm) {
    return { status: 'unmatched', matchedUsername: null, matchedUserId: null, candidates: [] };
  }

  const exactMatches = candidates.filter((c) => {
    const normTg = normalizeIdentifier(c.telegramUsername);
    return normTg.length > 0 && normTg === normCrm;
  });

  if (exactMatches.length === 1) {
    const clean = exactMatches[0].telegramUsername.replace(/^@+/, '');
    return {
      status: 'matched',
      matchedUsername: `@${clean}`,
      matchedUserId: exactMatches[0].telegramUserId,
      candidates: exactMatches,
    };
  }

  if (exactMatches.length > 1) {
    return {
      status: 'ambiguous',
      matchedUsername: null,
      matchedUserId: null,
      candidates: exactMatches,
    };
  }

  return { status: 'unmatched', matchedUsername: null, matchedUserId: null, candidates: [] };
}

export function formatMentionOrName(
  crmName?: string | null,
  verifiedUsername?: string | null,
): string {
  const cleanUser = String(verifiedUsername || '').trim().replace(/^@+/, '');
  if (cleanUser) return `@${cleanUser}`;
  return String(crmName || 'Unassigned').trim() || 'Unassigned';
}

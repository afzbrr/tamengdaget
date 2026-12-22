export const CODE_REGEX = /^[a-zA-Z0-9_-]+$/;
export const CODE_MIN_LEN = 6;
export const CODE_MAX_LEN = 28;
export const CREATOR_NAME_MIN_LEN = 2;
export const CREATOR_NAME_MAX_LEN = 40;
export const CREATOR_NAME_REGEX = /^[a-zA-Z0-9\s._-]+$/;
export const MIN_SLOTS = 1;
export const MAX_SLOTS = 1000;
export const DURATION_OPTIONS = [1, 3, 5, 10] as const;

export const OWNER_EMAIL = 'afzbrrfaiz@gmail.com';

export function sanitizeCreatorName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function isValidCreatorName(raw: string): boolean {
  const clean = sanitizeCreatorName(raw);
  return (
    clean.length >= CREATOR_NAME_MIN_LEN &&
    clean.length <= CREATOR_NAME_MAX_LEN &&
    CREATOR_NAME_REGEX.test(clean)
  );
}

export function normalizeCreatorKey(raw: string): string {
  const clean = sanitizeCreatorName(raw)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '');
  return clean.slice(0, CREATOR_NAME_MAX_LEN);
}

export function formatRelativeTimeId(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return 'baru saja';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} menit yang lalu`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} jam yang lalu`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} hari yang lalu`;
}

const wibTimeFormatter = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatClockWib(timestampMs: number): string {
  return `${wibTimeFormatter.format(new Date(timestampMs)).replace('.', ':')} WIB`;
}

export const SHARE_TEMPLATE_LINE_1 =
  'Aku lagi sebar DANA Kaget nih! Yuk, sikat segera sebelum melayang 💸💸💸';

export function buildShareText(shieldUrl: string): string {
  return `${SHARE_TEMPLATE_LINE_1}\n${shieldUrl}`;
}

export function normalizeDanaKagetUrl(raw: string): string | null {
  let cleaned = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!cleaned || cleaned.length > 2048) return null;

  const urlMatch = cleaned.match(/https?:\/\/[^\s<>'"]+/i);
  if (urlMatch) {
    cleaned = urlMatch[0];
  } else if (/^(link\.dana\.id|m\.dana\.id|www\.dana\.id|dana\.id)\//i.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host === 'dana.id' || host.endsWith('.dana.id')) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isValidDanaKagetUrl(raw: string): boolean {
  return normalizeDanaKagetUrl(raw) !== null;
}

export function formatSequentialDagetCode(sequenceNumber: number): string {
  const safeNum = Math.max(1, Math.floor(sequenceNumber));
  return `daget${String(safeNum).padStart(2, '0')}`;
}

export function formatEpochDagetDocId(sequenceNumber: number, epoch: number): string {
  const slug = formatSequentialDagetCode(sequenceNumber);
  const safeEpoch = Math.max(0, Math.floor(epoch));
  return safeEpoch > 0 ? `e${safeEpoch}_${slug}` : slug;
}

export function buildShieldPath(code: string): string {
  return `/danakaget/${code}`;
}

export function generateShieldCode(length = 8): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.floor(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function isValidCode(code: string): boolean {
  return (
    code.length >= CODE_MIN_LEN &&
    code.length <= CODE_MAX_LEN &&
    CODE_REGEX.test(code)
  );
}

import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

// Zero relative imports so Vercel compiles and runs cleanly under both CJS and ESM.

const rawEncKey = (process.env.LINK_ENCRYPTION_KEY || '').trim();
const encSeed =
  rawEncKey ||
  [
    process.env.VERCEL_PROJECT_ID,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.APP_URL,
    'tameng-daget-stateless-v1',
  ]
    .filter(Boolean)
    .join('|');
const ENCRYPTION_KEY: Buffer = crypto.createHash('sha256').update(encSeed).digest();

const rawIpSalt = (process.env.IP_HASH_SALT || '').trim();
const ipSaltSeed =
  rawIpSalt ||
  [
    process.env.VERCEL_PROJECT_ID,
    process.env.APP_URL,
    'tameng-daget-ip-salt-v1',
  ]
    .filter(Boolean)
    .join('|');
const IP_HASH_SALT: string = crypto.createHash('sha256').update(ipSaltSeed).digest('hex');

const META_SIGNING_KEY: Buffer = crypto
  .createHash('sha256')
  .update(`meta:${encSeed}`)
  .digest();

const OWNER_SESSION_KEY: Buffer = crypto
  .createHash('sha256')
  .update(`owner:${encSeed}`)
  .digest();

interface StoredPinHash {
  saltHex: string;
  hashHex: string;
}

let claimedFallbackPinHash: StoredPinHash | null = null;
const usedRedirectNonces = new Map<string, number>();
const usedMetaNonces = new Map<string, number>();
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

const CODE_REGEX = /^[a-zA-Z0-9_-]{6,28}$/;
const HASH_REGEX = /^[a-f0-9]{64}$/;
const SEALED_REGEX = /^[A-Za-z0-9_.-]{32,2048}$/;

const BOT_UA_PATTERNS = [
  /headlesschrome/i,
  /puppeteer/i,
  /playwright/i,
  /selenium/i,
  /phantomjs/i,
  /slimerjs/i,
  /scrapy/i,
  /python-requests/i,
  /python-urllib/i,
  /curl\//i,
  /wget\//i,
  /go-http-client/i,
  /java\//i,
  /libwww-perl/i,
  /axios\//i,
  /node-fetch/i,
  /undici/i,
  /postmanruntime/i,
  /insomnia/i,
  /googlebot/i,
  /bingbot/i,
  /bytespider/i,
  /claudebot/i,
  /gptbot/i,
  /ahrefsbot/i,
  /semrushbot/i,
  /bot\b/i,
  /crawler/i,
  /spider/i,
];

function sweepExpired(): void {
  const now = Date.now();
  if (usedRedirectNonces.size > 500) {
    for (const [nonce, exp] of usedRedirectNonces.entries()) {
      if (now > exp) usedRedirectNonces.delete(nonce);
    }
  }
  if (usedMetaNonces.size > 1000) {
    for (const [nonce, exp] of usedMetaNonces.entries()) {
      if (now > exp) usedMetaNonces.delete(nonce);
    }
  }
  if (rateLimitMap.size > 1000) {
    for (const [key, bucket] of rateLimitMap.entries()) {
      if (now > bucket.resetAt) rateLimitMap.delete(key);
    }
  }
}

function hmacHex(key: Buffer | string, message: string): string {
  return crypto.createHmac('sha256', key).update(message).digest('hex');
}

function hashPin(pin: string, saltHex?: string): StoredPinHash {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pin, salt, 32).toString('hex');
  return { saltHex: salt, hashHex: derived };
}

function verifyPinConstantTime(pin: string, stored: StoredPinHash): boolean {
  const candidate = crypto.scryptSync(pin, stored.saltHex, 32);
  const expected = Buffer.from(stored.hashHex, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function getEnvOwnerPinHash(): StoredPinHash | null {
  const envPin = (process.env.OWNER_PANEL_PIN || '').trim();
  if (!envPin) return null;
  return hashPin(envPin, 'tameng-owner-env-v1');
}

function signOwnerSessionToken(): string {
  const payload = Buffer.from(
    JSON.stringify({ role: 'owner', exp: Date.now() + 2 * 60 * 60_000 }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', OWNER_SESSION_KEY)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyOwnerSessionToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  if (!payload || !sig) return false;
  const expected = crypto
    .createHmac('sha256', OWNER_SESSION_KEY)
    .update(payload)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed.role === 'owner' && typeof parsed.exp === 'number' && Date.now() < parsed.exp;
  } catch {
    return false;
  }
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }
  if (/^10\./.test(lower) || /^192\.168\./.test(lower) || /^169\.254\./.test(lower)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(lower)) {
    return true;
  }
  return false;
}

function validateDanaUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!cleaned || cleaned.length > 2048) return null;

  const urlMatch = cleaned.match(/https?:\/\/[^\s<>'"]+/i);
  if (urlMatch) {
    cleaned = urlMatch[0];
  } else if (/^(link\.dana\.id|m\.dana\.id|www\.dana\.id|dana\.id)\//i.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return null;
  const isDanaHost = host === 'dana.id' || host.endsWith('.dana.id');
  if (!isDanaHost) return null;
  return parsed.toString();
}

function sealTextAesGcm(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function unsealTextAesGcm(envelope: string): string | null {
  const parts = envelope.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

function signMetaToken(
  ipHash: string,
  uaBot: boolean,
  serverTimeMs: number,
  nonce: string,
  serverDidHash: string,
  uaHash: string,
): string {
  const payload = Buffer.from(
    JSON.stringify({ ipHash, uaBot, serverTimeMs, nonce, serverDidHash, uaHash }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', META_SIGNING_KEY)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyMetaToken(
  token: unknown,
): {
  ipHash: string;
  uaBot: boolean;
  serverTimeMs: number;
  nonce: string;
  serverDidHash: string;
  uaHash: string;
} | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = crypto
    .createHmac('sha256', META_SIGNING_KEY)
    .update(payload)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (
      typeof parsed.ipHash !== 'string' ||
      !HASH_REGEX.test(parsed.ipHash) ||
      typeof parsed.uaBot !== 'boolean' ||
      typeof parsed.serverTimeMs !== 'number' ||
      typeof parsed.nonce !== 'string' ||
      parsed.nonce.length < 12 ||
      typeof parsed.serverDidHash !== 'string' ||
      !HASH_REGEX.test(parsed.serverDidHash) ||
      typeof parsed.uaHash !== 'string' ||
      !HASH_REGEX.test(parsed.uaHash)
    ) {
      return null;
    }
    if (Date.now() - parsed.serverTimeMs > 30 * 60_000) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function getHeader(req: IncomingMessage, name: string): string {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(', ').trim();
  return typeof value === 'string' ? value.trim() : '';
}

function parseCookieHeader(req: IncomingMessage, name: string): string {
  const raw = getHeader(req, 'cookie');
  if (!raw) return '';
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = raw.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

function isSecureRequest(req: IncomingMessage): boolean {
  const proto = getHeader(req, 'x-forwarded-proto').toLowerCase();
  if (proto.includes('https')) return true;
  const host = getHeader(req, 'host').toLowerCase();
  return !host.startsWith('localhost') && !host.startsWith('127.0.0.1');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function getClientIp(req: IncomingMessage): string {
  const vercelForwarded = getHeader(req, 'x-vercel-forwarded-for');
  if (vercelForwarded) return vercelForwarded.split(',')[0].trim();
  const realIp = getHeader(req, 'x-real-ip');
  if (realIp) return realIp;
  const forwarded = getHeader(req, 'x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isLikelyBotRequest(req: IncomingMessage): boolean {
  const ua = getHeader(req, 'user-agent');
  if (!ua || ua.length < 12) return true;
  if (BOT_UA_PATTERNS.some((re) => re.test(ua))) return true;
  return false;
}

function isSameOriginIfPresent(req: IncomingMessage): boolean {
  const origin = getHeader(req, 'origin');
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const rawHost = getHeader(req, 'x-forwarded-host') || getHeader(req, 'host');
    const reqHost = rawHost.split(',')[0].trim().toLowerCase();
    if (!reqHost) return true;
    return originHost === reqHost;
  } catch {
    return false;
  }
}

function checkRateLimit(bucketKey: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const current = rateLimitMap.get(bucketKey);
  if (!current || now > current.resetAt) {
    rateLimitMap.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (current.count >= maxRequests) return false;
  current.count += 1;
  return true;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderExpiredTokenHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(title)} — TAMENG DAGET</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
      background: #07122A;
      color: #0B1B3D;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: #ffffff;
      border-radius: 24px;
      padding: 32px 24px;
      text-align: center;
      box-shadow: 0 24px 60px -24px rgba(0, 0, 0, 0.55);
    }
    .shield { width: 64px; height: 64px; margin: 0 auto 20px; display: block; }
    h1 { font-size: 24px; font-weight: 800; color: #DC2626; margin-bottom: 10px; }
    p { font-size: 15px; line-height: 1.55; color: #475569; margin-bottom: 24px; }
    a {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 50px;
      padding: 12px 20px;
      border-radius: 14px;
      background: #1D4ED8;
      color: #ffffff;
      text-decoration: none;
      font-weight: 700;
      font-size: 15px;
    }
  </style>
</head>
<body>
  <div class="card">
    <svg class="shield" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M32 4L10 12V30C10 44.5 19.4 56.8 32 60C44.6 56.8 54 44.5 54 30V12L32 4Z" fill="#0B1B3D"/>
      <path d="M32 7L51 14V30C51 42.6 42.8 53.6 32 56.6V7Z" fill="#DC2626"/>
      <path d="M32 7L13 14V30C13 42.6 21.2 53.6 32 56.6V7Z" fill="#1D4ED8"/>
      <path d="M25 25L39 39M39 25L25 39" stroke="white" stroke-width="5" stroke-linecap="round"/>
    </svg>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <a href="/">Kembali ke TAMENG DAGET</a>
  </div>
</body>
</html>`;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.end(html);
}

async function readJsonBody(
  req: IncomingMessage & { body?: unknown },
): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === 'string' && req.body.trim().length > 0) {
    try {
      const parsed = JSON.parse(req.body);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return await new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total <= 16_384) chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) {
          resolve({});
          return;
        }
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

export default async function handler(
  req: IncomingMessage & { body?: unknown; query?: Record<string, unknown> },
  res: ServerResponse,
): Promise<void> {
  sweepExpired();

  const method = (req.method || 'GET').toUpperCase();
  const parsedUrl = new URL(req.url || '/', 'http://localhost');
  const queryPath = req.query?.__path ?? parsedUrl.searchParams.get('__path') ?? '';
  const rawQueryPath = Array.isArray(queryPath)
    ? typeof queryPath[0] === 'string'
      ? queryPath[0]
      : ''
    : typeof queryPath === 'string'
      ? queryPath
      : '';
  let decodedPath = rawQueryPath || parsedUrl.pathname;
  if (rawQueryPath && rawQueryPath.includes('%')) {
    try {
      decodedPath = decodeURIComponent(rawQueryPath);
    } catch {
      decodedPath = rawQueryPath;
    }
  }
  const routePath = decodedPath.split('?')[0].replace(/\/+$/, '') || '/';

  // 1. GET /api/client-meta
  if (routePath === '/api/client-meta' && method === 'GET') {
    const ipHash = hmacHex(IP_HASH_SALT, getClientIp(req));
    if (!checkRateLimit(`meta:${ipHash}`, 120, 60_000)) {
      sendJson(res, 429, { error: 'Terlalu banyak permintaan. Coba sebentar lagi.' });
      return;
    }

    // Issue or preserve an HttpOnly device cookie so clearing localStorage doesn't reset identity
    let rawDid = parseCookieHeader(req, 'td_did');
    if (!rawDid || rawDid.length < 24 || rawDid.length > 96) {
      rawDid = crypto.randomBytes(24).toString('base64url');
      const secureFlag = isSecureRequest(req) ? '; Secure' : '';
      res.setHeader(
        'Set-Cookie',
        `td_did=${encodeURIComponent(rawDid)}; HttpOnly; Path=/; Max-Age=31536000; SameSite=Lax${secureFlag}`,
      );
    }
    const serverDidHash = hmacHex(IP_HASH_SALT, `did:${rawDid}`);
    const uaHash = sha256Hex(getHeader(req, 'user-agent'));
    const uaBot = isLikelyBotRequest(req);
    const serverTimeMs = Date.now();
    const metaNonce = crypto.randomBytes(12).toString('base64url');
    const metaToken = signMetaToken(ipHash, uaBot, serverTimeMs, metaNonce, serverDidHash, uaHash);
    sendJson(res, 200, { ipHash, serverTimeMs, metaToken });
    return;
  }

  // 2. POST /api/seal-link
  if (routePath === '/api/seal-link' && method === 'POST') {
    const ipHash = hmacHex(IP_HASH_SALT, getClientIp(req));
    if (!checkRateLimit(`seal:${ipHash}`, 30, 60_000)) {
      sendJson(res, 429, { error: 'Terlalu sering membuat link. Tunggu sebentar ya.' });
      return;
    }
    const body = await readJsonBody(req);
    const validUrl = validateDanaUrl(body.originalUrl);
    if (!validUrl) {
      sendJson(res, 400, {
        error: 'Masukkan link DANA Kaget yang valid (contoh: https://link.dana.id/...).',
      });
      return;
    }
    const sealedUrl = sealTextAesGcm(validUrl);
    sendJson(res, 200, { sealedUrl });
    return;
  }

  // 3. POST /api/issue-redirect (stateless 10-second AES-256-GCM redirect token + strict anti-bot)
  if (routePath === '/api/issue-redirect' && method === 'POST') {
    const reqIpHash = hmacHex(IP_HASH_SALT, getClientIp(req));
    if (!checkRateLimit(`issue:${reqIpHash}`, 30, 60_000)) {
      sendJson(res, 429, { error: 'Permintaan tidak dapat diproses saat ini.' });
      return;
    }

    if (!isSameOriginIfPresent(req)) {
      sendJson(res, 403, { error: 'Akses lintas situs tidak diizinkan.' });
      return;
    }

    if (isLikelyBotRequest(req)) {
      sendJson(res, 403, { error: 'Akses otomatis tidak diizinkan.' });
      return;
    }

    const body = await readJsonBody(req);
    const { code, sealedUrl, deviceHash, metaToken, botSignals } = body;
    if (
      typeof code !== 'string' ||
      !CODE_REGEX.test(code) ||
      typeof deviceHash !== 'string' ||
      !HASH_REGEX.test(deviceHash) ||
      typeof sealedUrl !== 'string' ||
      !SEALED_REGEX.test(sealedUrl)
    ) {
      sendJson(res, 400, { error: 'Data klaim tidak valid.' });
      return;
    }

    const verifiedMeta = verifyMetaToken(metaToken);
    if (!verifiedMeta) {
      sendJson(res, 403, { error: 'Sesi verifikasi kedaluwarsa. Muat ulang halaman lalu coba lagi.' });
      return;
    }

    const rawDid = parseCookieHeader(req, 'td_did');
    const currentDidHash = rawDid ? hmacHex(IP_HASH_SALT, `did:${rawDid}`) : '';
    const reqUaHash = sha256Hex(getHeader(req, 'user-agent'));
    const ipMatches = verifiedMeta.ipHash === reqIpHash;
    const didMatches = Boolean(currentDidHash && currentDidHash === verifiedMeta.serverDidHash);
    const uaMatches = verifiedMeta.uaHash === reqUaHash;

    // Resilient across 4G/5G IPv4-IPv6 shifts AND WebViews that drop HttpOnly cookies
    if (!ipMatches && !didMatches && !uaMatches) {
      sendJson(res, 403, { error: 'Sesi jaringan berubah. Muat ulang halaman lalu coba lagi.' });
      return;
    }

    // Reject replayed metaToken nonces
    if (usedMetaNonces.has(verifiedMeta.nonce)) {
      sendJson(res, 403, { error: 'Token verifikasi sudah digunakan. Muat ulang halaman.' });
      return;
    }

    // Server-side clock enforcement: blocks bots claiming instantly upon notification arrival
    const serverDwellMs = Date.now() - verifiedMeta.serverTimeMs;
    if (serverDwellMs < 1800) {
      sendJson(res, 403, { error: 'Harap tunggu amplop terbuka terlebih dahulu.' });
      return;
    }

    const signals = (botSignals && typeof botSignals === 'object'
      ? botSignals
      : {}) as Record<string, unknown>;
    const clientIsTrusted = signals.isTrusted === true;
    const webdriverFlag = signals.webdriver === true;
    const headlessFlag = signals.headless === true;
    const honeypotTriggered = signals.honeypotTriggered === true;
    const dwellMs = typeof signals.dwellMs === 'number' ? signals.dwellMs : 0;

    if (
      verifiedMeta.uaBot ||
      webdriverFlag ||
      headlessFlag ||
      !clientIsTrusted ||
      honeypotTriggered ||
      dwellMs < 1800
    ) {
      sendJson(res, 403, { error: 'Akses otomatis tidak diizinkan.' });
      return;
    }

    const decrypted = unsealTextAesGcm(sealedUrl);
    const safeUrl = decrypted ? validateDanaUrl(decrypted) : null;
    if (!safeUrl) {
      sendJson(res, 404, { error: 'Link tujuan tidak ditemukan atau sudah tidak berlaku.' });
      return;
    }

    // Burn metaToken nonce so it cannot be replayed
    usedMetaNonces.set(verifiedMeta.nonce, Date.now() + 30 * 60_000);

    const uaHash = sha256Hex(getHeader(req, 'user-agent'));
    const nonce = crypto.randomBytes(12).toString('base64url');
    const tokenPayload = JSON.stringify({
      u: safeUrl,
      e: Date.now() + 10_000,
      n: nonce,
      c: code,
      ua: uaHash,
      ip: reqIpHash,
      dd: currentDidHash || verifiedMeta.serverDidHash,
    });
    const token = sealTextAesGcm(tokenPayload);

    sendJson(res, 200, {
      redirectPath: `/r/${token}`,
      expiresInSeconds: 10,
    });
    return;
  }

  // 4. GET /r/:token (stateless decryption across Vercel instances + 10s expiry + UA/IP/cookie binding + nonce guard)
  if (routePath.startsWith('/r/') && method === 'GET') {
    if (isLikelyBotRequest(req)) {
      sendHtml(
        res,
        410,
        renderExpiredTokenHtml('AKSES DITOLAK', 'Link ini hanya dapat dibuka dari browser perangkat asli.'),
      );
      return;
    }

    const token = routePath.slice(3);
    if (!token || token.length < 32 || token.length > 2048) {
      sendHtml(
        res,
        410,
        renderExpiredTokenHtml(
          'LINK SUDAH HANGUS',
          'Token pengalihan tidak valid atau sudah melewati batas 10 detik.',
        ),
      );
      return;
    }

    const decrypted = unsealTextAesGcm(token);
    if (!decrypted) {
      sendHtml(
        res,
        410,
        renderExpiredTokenHtml(
          'LINK SUDAH HANGUS',
          'Token sekali pakai tidak valid atau sudah kedaluwarsa.',
        ),
      );
      return;
    }

    let parsed: { u?: unknown; e?: unknown; n?: unknown; ua?: unknown; ip?: unknown; dd?: unknown };
    try {
      parsed = JSON.parse(decrypted);
    } catch {
      sendHtml(
        res,
        410,
        renderExpiredTokenHtml('LINK SUDAH HANGUS', 'Token pengalihan tidak dapat dibaca.'),
      );
      return;
    }

    const exp = typeof parsed.e === 'number' ? parsed.e : 0;
    const nonce = typeof parsed.n === 'string' ? parsed.n : '';
    const safeTarget = validateDanaUrl(parsed.u);

    if (!nonce || Date.now() > exp || usedRedirectNonces.has(nonce)) {
      sendHtml(
        res,
        410,
        renderExpiredTokenHtml(
          'LINK SUDAH HANGUS',
          'Token sekali pakai sudah digunakan atau melewati batas 10 detik.',
        ),
      );
      return;
    }

    // Bind redirect token to the same browser UA and IP/device cookie (prevents forwarding /r/:token to bots)
    const reqUaHash = sha256Hex(getHeader(req, 'user-agent'));
    const reqIpHash = hmacHex(IP_HASH_SALT, getClientIp(req));
    const rawDid = parseCookieHeader(req, 'td_did');
    const reqDidHash = rawDid ? hmacHex(IP_HASH_SALT, `did:${rawDid}`) : '';

    const uaMatches = typeof parsed.ua === 'string' && parsed.ua === reqUaHash;
    const ipMatches = typeof parsed.ip === 'string' && parsed.ip === reqIpHash;
    const didMatches = Boolean(reqDidHash && typeof parsed.dd === 'string' && parsed.dd === reqDidHash);

    // Prevent forwarding /r/:token to remote bots while staying resilient to 4G/5G IP flips and cookie-isolating WebViews
    if (!ipMatches && !didMatches && !uaMatches) {
      sendHtml(
        res,
        410,
        renderExpiredTokenHtml(
          'LINK SUDAH HANGUS',
          'Token pengalihan hanya berlaku pada perangkat yang menekan CLAIM.',
        ),
      );
      return;
    }

    if (!safeTarget) {
      sendHtml(
        res,
        404,
        renderExpiredTokenHtml('LINK TIDAK VALID', 'Link tujuan tidak dapat dibuka.'),
      );
      return;
    }

    usedRedirectNonces.set(nonce, exp + 60_000);

    const ua = getHeader(req, 'user-agent');
    const isAndroid = /\bandroid\b/i.test(ua);
    const redirectLocation = isAndroid
      ? (() => {
          const parsedTarget = new URL(safeTarget);
          return `intent://${parsedTarget.host}${parsedTarget.pathname}${parsedTarget.search}#Intent;scheme=https;package=id.dana;S.browser_fallback_url=${encodeURIComponent(safeTarget)};end`;
        })()
      : safeTarget;

    res.statusCode = 302;
    res.setHeader('Location', redirectLocation);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.end();
    return;
  }

  // 5. Owner Panel PIN routes
  if (routePath === '/api/owner/pin-status' && method === 'GET') {
    const configured =
      Boolean((process.env.OWNER_PANEL_PIN || '').trim()) || claimedFallbackPinHash !== null;
    sendJson(res, 200, { configured });
    return;
  }

  if (routePath === '/api/owner/setup-pin' && method === 'POST') {
    const ipHash = hmacHex(IP_HASH_SALT, getClientIp(req));
    if (!checkRateLimit(`owner-setup:${ipHash}`, 10, 60_000)) {
      sendJson(res, 429, { error: 'Terlalu banyak percobaan. Tunggu sebentar.' });
      return;
    }
    if ((process.env.OWNER_PANEL_PIN || '').trim() || claimedFallbackPinHash !== null) {
      sendJson(res, 409, { error: 'PIN owner sudah diatur.' });
      return;
    }
    const body = await readJsonBody(req);
    const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
    if (pin.length < 6 || pin.length > 64) {
      sendJson(res, 400, { error: 'PIN harus 6 sampai 64 karakter.' });
      return;
    }
    claimedFallbackPinHash = hashPin(pin);
    sendJson(res, 200, { token: signOwnerSessionToken() });
    return;
  }

  if (routePath === '/api/owner/verify-pin' && method === 'POST') {
    const ipHash = hmacHex(IP_HASH_SALT, getClientIp(req));
    if (!checkRateLimit(`owner-pin:${ipHash}`, 10, 60_000)) {
      sendJson(res, 429, { error: 'Terlalu banyak percobaan PIN. Tunggu 1 menit.' });
      return;
    }
    const body = await readJsonBody(req);
    const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
    if (!pin || pin.length > 64) {
      sendJson(res, 400, { error: 'Masukkan PIN owner terlebih dahulu.' });
      return;
    }
    const activeHash = getEnvOwnerPinHash() || claimedFallbackPinHash;
    if (!activeHash) {
      sendJson(res, 409, { error: 'PIN owner belum diatur.', needsSetup: true });
      return;
    }
    if (!verifyPinConstantTime(pin, activeHash)) {
      sendJson(res, 403, { error: 'PIN salah. Silakan coba lagi.' });
      return;
    }
    sendJson(res, 200, { token: signOwnerSessionToken() });
    return;
  }

  if (routePath === '/api/owner/verify-session' && method === 'GET') {
    const authHeader = getHeader(req, 'authorization');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || !verifyOwnerSessionToken(token)) {
      sendJson(res, 401, { valid: false });
      return;
    }
    sendJson(res, 200, { valid: true });
    return;
  }

  if (routePath === '/api/owner/reset-leaderboard' && method === 'POST') {
    const authHeader = getHeader(req, 'authorization');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || !verifyOwnerSessionToken(token)) {
      sendJson(res, 401, { error: 'Sesi owner tidak valid. Masukkan PIN ulang.' });
      return;
    }
    sendJson(res, 200, { resetAtMs: Date.now() });
    return;
  }

  if (routePath === '/api/owner/reset-activity' && method === 'POST') {
    const authHeader = getHeader(req, 'authorization');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || !verifyOwnerSessionToken(token)) {
      sendJson(res, 401, { error: 'Sesi owner tidak valid. Masukkan PIN ulang.' });
      return;
    }
    sendJson(res, 200, { resetAtMs: Date.now() });
    return;
  }

  sendJson(res, 404, { error: 'Endpoint tidak ditemukan.' });
}

import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

// Cryptographic keys: prefer env vars when configured, fall back to ephemeral in-memory keys
const rawEncKey = (process.env.LINK_ENCRYPTION_KEY || '').trim();
const ENCRYPTION_KEY: Buffer = rawEncKey
  ? crypto.createHash('sha256').update(rawEncKey).digest()
  : crypto.randomBytes(32);

const rawIpSalt = (process.env.IP_HASH_SALT || '').trim();
const IP_HASH_SALT: string = rawIpSalt || crypto.randomBytes(32).toString('hex');

const META_SIGNING_KEY: Buffer = crypto.randomBytes(32);
const OWNER_SESSION_KEY: Buffer = crypto.randomBytes(32);

interface StoredPinHash {
  saltHex: string;
  hashHex: string;
}

// One-time in-memory fallback hash claimed via first-run setup only when OWNER_PANEL_PIN env var is unset
let claimedFallbackPinHash: StoredPinHash | null = null;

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
  // Derive deterministic salt per process boot from env pin so constant-time scrypt still applies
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

const CODE_REGEX = /^[a-zA-Z0-9_-]{6,16}$/;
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

interface RedirectEntry {
  url: string;
  expiresAt: number;
  used: boolean;
  code: string;
}

const redirectTokens = new Map<string, RedirectEntry>();
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

// Sweep expired one-time tokens and rate-limit buckets every 30s
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of redirectTokens.entries()) {
    if (entry.used || now > entry.expiresAt) {
      redirectTokens.delete(token);
    }
  }
  for (const [key, bucket] of rateLimitMap.entries()) {
    if (now > bucket.resetAt) {
      rateLimitMap.delete(key);
    }
  }
}, 30_000);
cleanupTimer.unref();

function hmacHex(key: Buffer | string, message: string): string {
  return crypto.createHmac('sha256', key).update(message).digest('hex');
}

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || req.ip || 'unknown';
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
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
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

function sealUrlAesGcm(plainUrl: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plainUrl, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function unsealUrlAesGcm(envelope: string): string | null {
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

function signMetaToken(ipHash: string, uaBot: boolean, serverTimeMs: number): string {
  const payload = Buffer.from(
    JSON.stringify({ ipHash, uaBot, serverTimeMs }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', META_SIGNING_KEY)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyMetaToken(token: unknown): { ipHash: string; uaBot: boolean; serverTimeMs: number } | null {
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
      typeof parsed.serverTimeMs !== 'number'
    ) {
      return null;
    }
    // Meta token valid for 30 minutes
    if (Date.now() - parsed.serverTimeMs > 30 * 60_000) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isLikelyBotRequest(req: express.Request): boolean {
  const ua = String(req.headers['user-agent'] || '').trim();
  if (!ua || ua.length < 15) return true;
  if (BOT_UA_PATTERNS.some((re) => re.test(ua))) return true;
  const acceptLang = String(req.headers['accept-language'] || '').trim();
  if (!acceptLang) return true;
  return false;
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
      background: #F4F7FC;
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
      border: 1px solid #E2E8F0;
      border-radius: 24px;
      padding: 32px 24px;
      text-align: center;
      box-shadow: 0 20px 50px -24px rgba(11, 27, 61, 0.18);
    }
    .shield {
      width: 64px;
      height: 64px;
      margin: 0 auto 20px;
      display: block;
    }
    h1 {
      font-size: 24px;
      font-weight: 800;
      letter-spacing: -0.02em;
      color: #DC2626;
      margin-bottom: 10px;
    }
    p {
      font-size: 15px;
      line-height: 1.55;
      color: #475569;
      margin-bottom: 24px;
    }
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

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  app.use((_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  // 1. Client metadata: salted IP hash, server timestamp, invisible UA bot check
  app.get('/api/client-meta', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = getClientIp(req);
    const ipHash = hmacHex(IP_HASH_SALT, ip);
    if (!checkRateLimit(`meta:${ipHash}`, 120, 60_000)) {
      res.status(429).json({ error: 'Terlalu banyak permintaan. Coba sebentar lagi.' });
      return;
    }
    const uaBot = isLikelyBotRequest(req);
    const serverTimeMs = Date.now();
    const metaToken = signMetaToken(ipHash, uaBot, serverTimeMs);
    res.json({ ipHash, serverTimeMs, metaToken });
  });

  // 2. Seal original DANA Kaget URL with AES-256-GCM before storing in Firestore vault
  app.post('/api/seal-link', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = getClientIp(req);
    const ipHash = hmacHex(IP_HASH_SALT, ip);
    if (!checkRateLimit(`seal:${ipHash}`, 30, 60_000)) {
      res.status(429).json({ error: 'Terlalu sering membuat link. Tunggu sebentar ya.' });
      return;
    }
    const validUrl = validateDanaUrl(req.body?.originalUrl);
    if (!validUrl) {
      res.status(400).json({
        error: 'Masukkan link DANA Kaget yang valid (https://link.dana.id/...).',
      });
      return;
    }
    const sealedUrl = sealUrlAesGcm(validUrl);
    res.json({ sealedUrl });
  });

  // 3. Issue single-use 10-second redirect token after Firestore claim transaction succeeds
  app.post('/api/issue-redirect', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = getClientIp(req);
    const reqIpHash = hmacHex(IP_HASH_SALT, ip);
    if (!checkRateLimit(`issue:${reqIpHash}`, 40, 60_000)) {
      res.status(429).json({ error: 'Permintaan tidak dapat diproses saat ini.' });
      return;
    }

    const { code, sealedUrl, deviceHash, metaToken, botSignals } = req.body ?? {};
    if (
      typeof code !== 'string' ||
      !CODE_REGEX.test(code) ||
      typeof deviceHash !== 'string' ||
      !HASH_REGEX.test(deviceHash) ||
      typeof sealedUrl !== 'string' ||
      !SEALED_REGEX.test(sealedUrl)
    ) {
      res.status(400).json({ error: 'Data klaim tidak valid.' });
      return;
    }

    const verifiedMeta = verifyMetaToken(metaToken);
    if (!verifiedMeta || verifiedMeta.ipHash !== reqIpHash) {
      res.status(403).json({ error: 'Permintaan tidak dapat diverifikasi.' });
      return;
    }

    // Invisible server-side anti-bot verification
    const clientIsTrusted = botSignals?.isTrusted === true;
    const webdriverFlag = botSignals?.webdriver === true;
    const headlessFlag = botSignals?.headless === true;
    const dwellMs = typeof botSignals?.dwellMs === 'number' ? botSignals.dwellMs : 0;

    if (
      verifiedMeta.uaBot ||
      webdriverFlag ||
      headlessFlag ||
      !clientIsTrusted ||
      dwellMs < 80
    ) {
      res.status(403).json({ error: 'Akses otomatis tidak diizinkan.' });
      return;
    }

    const decrypted = unsealUrlAesGcm(sealedUrl);
    const safeUrl = decrypted ? validateDanaUrl(decrypted) : null;
    if (!safeUrl) {
      res.status(404).json({ error: 'Link tujuan tidak ditemukan atau sudah tidak berlaku.' });
      return;
    }

    const token = crypto.randomBytes(24).toString('base64url');
    redirectTokens.set(token, {
      url: safeUrl,
      expiresAt: Date.now() + 10_000,
      used: false,
      code,
    });

    res.json({
      redirectPath: `/r/${token}`,
      expiresInSeconds: 10,
    });
  });

  // 4. One-time 10-second HTTP 302 redirect directly to the DANA Kaget envelope
  app.get('/r/:token', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');

    const token = req.params.token;
    if (!token || token.length < 16 || token.length > 128) {
      res
        .status(410)
        .type('html')
        .send(renderExpiredTokenHtml('LINK SUDAH HANGUS', 'Token pengalihan tidak valid atau sudah melewati batas 10 detik.'));
      return;
    }

    const entry = redirectTokens.get(token);
    if (!entry) {
      res
        .status(410)
        .type('html')
        .send(renderExpiredTokenHtml('LINK SUDAH HANGUS', 'Token sekali pakai sudah digunakan atau hangus setelah 10 detik.'));
      return;
    }

    // Consume immediately (atomic single-use)
    entry.used = true;
    redirectTokens.delete(token);

    if (Date.now() > entry.expiresAt) {
      res
        .status(410)
        .type('html')
        .send(renderExpiredTokenHtml('LINK SUDAH HANGUS', 'Waktu pengalihan 10 detik telah habis. Silakan tunggu daget berikutnya.'));
      return;
    }

    const safeTarget = validateDanaUrl(entry.url);
    if (!safeTarget) {
      res
        .status(404)
        .type('html')
        .send(renderExpiredTokenHtml('LINK TIDAK VALID', 'Link tujuan tidak dapat dibuka.'));
      return;
    }

    const ua = String(req.headers['user-agent'] || '');
    const isAndroid = /\bandroid\b/i.test(ua);

    if (isAndroid) {
      const parsed = new URL(safeTarget);
      const intentTarget = `intent://${parsed.host}${parsed.pathname}${parsed.search}#Intent;scheme=https;package=id.dana;S.browser_fallback_url=${encodeURIComponent(safeTarget)};end`;
      res.redirect(302, intentTarget);
      return;
    }

    res.redirect(302, safeTarget);
  });

  // 5. Owner Panel PIN status, first-run bootstrap setup, and constant-time verification
  app.get('/api/owner/pin-status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const configured = Boolean((process.env.OWNER_PANEL_PIN || '').trim()) || claimedFallbackPinHash !== null;
    res.json({ configured });
  });

  app.post('/api/owner/setup-pin', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = getClientIp(req);
    const ipHash = hmacHex(IP_HASH_SALT, ip);
    if (!checkRateLimit(`owner-setup:${ipHash}`, 10, 60_000)) {
      res.status(429).json({ error: 'Terlalu banyak percobaan. Tunggu sebentar.' });
      return;
    }
    if ((process.env.OWNER_PANEL_PIN || '').trim() || claimedFallbackPinHash !== null) {
      res.status(409).json({ error: 'PIN owner sudah diatur.' });
      return;
    }
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (pin.length < 6 || pin.length > 64) {
      res.status(400).json({ error: 'PIN harus 6 sampai 64 karakter.' });
      return;
    }
    claimedFallbackPinHash = hashPin(pin);
    res.json({ token: signOwnerSessionToken() });
  });

  app.post('/api/owner/verify-pin', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = getClientIp(req);
    const ipHash = hmacHex(IP_HASH_SALT, ip);
    if (!checkRateLimit(`owner-pin:${ipHash}`, 10, 60_000)) {
      res.status(429).json({ error: 'Terlalu banyak percobaan PIN. Tunggu 1 menit.' });
      return;
    }
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!pin || pin.length > 64) {
      res.status(400).json({ error: 'Masukkan PIN owner terlebih dahulu.' });
      return;
    }
    const activeHash = getEnvOwnerPinHash() || claimedFallbackPinHash;
    if (!activeHash) {
      res.status(409).json({ error: 'PIN owner belum diatur.', needsSetup: true });
      return;
    }
    if (!verifyPinConstantTime(pin, activeHash)) {
      res.status(403).json({ error: 'PIN salah. Silakan coba lagi.' });
      return;
    }
    res.json({ token: signOwnerSessionToken() });
  });

  app.get('/api/owner/verify-session', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || !verifyOwnerSessionToken(token)) {
      res.status(401).json({ valid: false });
      return;
    }
    res.json({ valid: true });
  });

  app.post('/api/owner/reset-leaderboard', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || !verifyOwnerSessionToken(token)) {
      res.status(401).json({ error: 'Sesi owner tidak valid. Masukkan PIN ulang.' });
      return;
    }
    res.json({ resetAtMs: Date.now() });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('App build not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TAMENG DAGET server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

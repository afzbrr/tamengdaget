const DEVICE_ID_STORAGE_KEY = 'tameng_daget_device_id';
const CLAIM_PREFIX = 'tameng_daget_claimed_';
const IDB_NAME = 'tameng_daget_guard';
const IDB_STORE = 'kv';
const COOKIE_CLAIM_PREFIX = 'td_c_';

function bufferToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256Hex(raw: string): Promise<string> {
  const encoded = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return bufferToHex(digest);
}

function readCookie(name: string): string | null {
  try {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function writeCookie(name: string, value: string, maxAgeSeconds = 31536000): void {
  try {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${maxAgeSeconds}; Path=/; SameSite=Lax${secure}`;
  } catch {
    // Ignore cookie errors in restricted webviews
  }
}

function openGuardDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet(key: string): Promise<string | null> {
  const db = await openGuardDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(key);
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    } finally {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  });
}

async function idbSet(key: string, value: string): Promise<void> {
  const db = await openGuardDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    } finally {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  });
}

async function getOrCreateDeviceToken(): Promise<string> {
  let existing: string | null = null;
  try {
    existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
  } catch {
    // Ignore
  }
  if (!existing || existing.length < 16) {
    existing = readCookie('td_dev_local');
  }
  if (!existing || existing.length < 16) {
    existing = await idbGet(DEVICE_ID_STORAGE_KEY);
  }

  let token = existing && existing.length >= 16 ? existing : '';
  if (!token) {
    const randomBytes = new Uint8Array(16);
    crypto.getRandomValues(randomBytes);
    token = bufferToHex(randomBytes.buffer);
  }

  // Mirror across localStorage + cookie + IndexedDB so clearing one store doesn't reset device ID
  try {
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, token);
  } catch {
    // Ignore
  }
  writeCookie('td_dev_local', token);
  void idbSet(DEVICE_ID_STORAGE_KEY, token);
  return token;
}

function getCanvasSignature(): string {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 220;
    canvas.height = 48;
    const ctx = canvas.getContext('2d');
    if (!ctx) return 'no-canvas';
    ctx.textBaseline = 'top';
    ctx.font = '14px Arial, sans-serif';
    ctx.fillStyle = '#0B1B3D';
    ctx.fillRect(0, 0, 220, 48);
    ctx.fillStyle = '#DC2626';
    ctx.fillText('TamengDaget-FP', 10, 10);
    ctx.strokeStyle = '#1D4ED8';
    ctx.beginPath();
    ctx.arc(170, 24, 14, 0, Math.PI * 1.5);
    ctx.stroke();
    return canvas.toDataURL().slice(-64);
  } catch {
    return 'canvas-blocked';
  }
}

function getWebglRenderer(): string {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl || !('getExtension' in gl)) return 'no-webgl';
    const webgl = gl as WebGLRenderingContext;
    const ext = webgl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return String(webgl.getParameter(webgl.RENDERER) || 'webgl');
    return `${webgl.getParameter(ext.UNMASKED_VENDOR_WEBGL)}|${webgl.getParameter(ext.UNMASKED_RENDERER_WEBGL)}`;
  } catch {
    return 'webgl-blocked';
  }
}

function buildHardwareSignatureRaw(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown';
  const nav = window.navigator as Navigator & { deviceMemory?: number; maxTouchPoints?: number };
  const scr = window.screen;
  const prefersDark =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  const coarsePointer =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false;
  const anyHover =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(any-hover: hover)').matches
      : false;

  return [
    nav.userAgent,
    nav.language,
    (nav.languages || []).join(','),
    nav.platform,
    String(nav.hardwareConcurrency || 0),
    String(nav.deviceMemory || 0),
    String(nav.maxTouchPoints || 0),
    String(scr.width),
    String(scr.height),
    String(scr.availWidth),
    String(scr.availHeight),
    String(scr.colorDepth),
    String(window.devicePixelRatio || 1),
    tz,
    String(prefersDark),
    String(coarsePointer),
    String(anyHover),
    getCanvasSignature(),
    getWebglRenderer(),
  ].join('||');
}

export async function computeHardwareHash(): Promise<string> {
  return sha256Hex(`hw-v2||${buildHardwareSignatureRaw()}`);
}

export async function computeDeviceHash(): Promise<string> {
  const token = await getOrCreateDeviceToken();
  return sha256Hex(`${token}||${buildHardwareSignatureRaw()}`);
}

export async function computeComboHash(ipHash: string, hwHash: string): Promise<string> {
  return sha256Hex(`combo-v1||${ipHash}||${hwHash}`);
}

export function hasLocalClaim(code: string): boolean {
  try {
    if (window.localStorage.getItem(`${CLAIM_PREFIX}${code}`) === '1') {
      return true;
    }
  } catch {
    // Ignore storage errors
  }
  return readCookie(`${COOKIE_CLAIM_PREFIX}${code}`) === '1';
}

export async function hasLocalClaimDeep(code: string): Promise<boolean> {
  if (hasLocalClaim(code)) return true;
  const val = await idbGet(`${CLAIM_PREFIX}${code}`);
  if (val === '1') {
    markLocalClaim(code);
    return true;
  }
  return false;
}

export function markLocalClaim(code: string): void {
  try {
    window.localStorage.setItem(`${CLAIM_PREFIX}${code}`, '1');
  } catch {
    // Ignore storage quota / privacy mode failures
  }
  writeCookie(`${COOKIE_CLAIM_PREFIX}${code}`, '1');
  void idbSet(`${CLAIM_PREFIX}${code}`, '1');
}

export function clearLocalClaim(code: string): void {
  try {
    window.localStorage.removeItem(`${CLAIM_PREFIX}${code}`);
  } catch {
    // Ignore storage errors
  }
  try {
    document.cookie = `${COOKIE_CLAIM_PREFIX}${code}=; Max-Age=0; Path=/; SameSite=Lax`;
  } catch {
    // Ignore cookie errors
  }
  void idbSet(`${CLAIM_PREFIX}${code}`, '0');
}

export interface SilentBotSignals {
  webdriver: boolean;
  headless: boolean;
  isTrusted: boolean;
  dwellMs: number;
  hasLanguages: boolean;
  hasPlugins: boolean;
  pageVisible: boolean;
  pointerInsideButton: boolean;
  hasPointerCoords: boolean;
  pressDurationMs: number;
  honeypotTriggered: boolean;
}

export interface InteractionProof {
  pointerInsideButton: boolean;
  hasPointerCoords: boolean;
  pressDurationMs: number;
  honeypotTriggered: boolean;
}

export function collectSilentBotSignals(
  isTrustedEvent: boolean,
  mountTimeMs: number,
  proof: InteractionProof,
): SilentBotSignals {
  const nav = window.navigator as Navigator & {
    webdriver?: boolean;
    phantom?: unknown;
    __nightmare?: unknown;
  };
  const win = window as Window & {
    callPhantom?: unknown;
    _phantom?: unknown;
    __selenium_unwrapped?: unknown;
    cdc_adoQpoasnfa76pfcZLmcfl_Array?: unknown;
  };

  const ua = nav.userAgent || '';
  const headless =
    /headlesschrome|phantomjs|puppeteer|playwright|selenium/i.test(ua) ||
    Boolean(win.callPhantom || win._phantom || nav.phantom || nav.__nightmare) ||
    Boolean(win.__selenium_unwrapped || win.cdc_adoQpoasnfa76pfcZLmcfl_Array);

  return {
    webdriver: nav.webdriver === true,
    headless,
    isTrusted: isTrustedEvent,
    dwellMs: Math.max(0, Date.now() - mountTimeMs),
    hasLanguages: Array.isArray(nav.languages) && nav.languages.length > 0,
    hasPlugins: Boolean(nav.plugins && nav.plugins.length >= 0),
    pageVisible: document.visibilityState === 'visible',
    pointerInsideButton: proof.pointerInsideButton,
    hasPointerCoords: proof.hasPointerCoords,
    pressDurationMs: proof.pressDurationMs,
    honeypotTriggered: proof.honeypotTriggered,
  };
}

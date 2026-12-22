const DEVICE_ID_STORAGE_KEY = 'tameng_daget_device_id';
const CLAIM_PREFIX = 'tameng_daget_claimed_';

function bufferToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function getOrCreateDeviceToken(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.length >= 16) {
      return existing;
    }
    const randomBytes = new Uint8Array(16);
    crypto.getRandomValues(randomBytes);
    const created = bufferToHex(randomBytes.buffer);
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return 'storage-unavailable';
  }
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

export async function computeDeviceHash(): Promise<string> {
  const token = getOrCreateDeviceToken();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown';
  const nav = window.navigator;
  const scr = window.screen;
  const raw = [
    token,
    nav.userAgent,
    nav.language,
    (nav.languages || []).join(','),
    nav.platform,
    String(nav.hardwareConcurrency || 0),
    String(scr.width),
    String(scr.height),
    String(scr.colorDepth),
    String(window.devicePixelRatio || 1),
    tz,
    getCanvasSignature(),
    getWebglRenderer(),
  ].join('||');

  const encoded = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return bufferToHex(digest);
}

export function hasLocalClaim(code: string): boolean {
  try {
    return window.localStorage.getItem(`${CLAIM_PREFIX}${code}`) === '1';
  } catch {
    return false;
  }
}

export function markLocalClaim(code: string): void {
  try {
    window.localStorage.setItem(`${CLAIM_PREFIX}${code}`, '1');
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

export interface SilentBotSignals {
  webdriver: boolean;
  headless: boolean;
  isTrusted: boolean;
  dwellMs: number;
  hasLanguages: boolean;
  hasPlugins: boolean;
}

export function collectSilentBotSignals(isTrustedEvent: boolean, mountTimeMs: number): SilentBotSignals {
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
    Boolean(win.__selenium_unwrapped || win.cdc_adoQpoasnfa76pfcZLmcfl_Array) ||
    (window.outerWidth === 0 && window.outerHeight === 0);

  return {
    webdriver: nav.webdriver === true,
    headless,
    isTrusted: isTrustedEvent,
    dwellMs: Math.max(0, Date.now() - mountTimeMs),
    hasLanguages: Array.isArray(nav.languages) && nav.languages.length > 0,
    hasPlugins: Boolean(nav.plugins && nav.plugins.length >= 0),
  };
}

import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { doc, getDoc, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore';
import { ArrowLeft } from 'lucide-react';
import { ShieldLogo } from '../components/ShieldLogo';
import { SpiderDecor } from '../components/SpiderDecor';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  collectSilentBotSignals,
  computeDeviceHash,
  hasLocalClaim,
  markLocalClaim,
} from '../lib/fingerprint';
import { formatCountdown, isValidCode } from '../lib/validation';

interface ClaimPageProps {
  code: string;
  onNavigate: (path: string) => void;
}

interface DagetDoc {
  code: string;
  totalSlots: number;
  remainingSlots: number;
  durationMinutes: number;
  expiresAtMs: number;
  status: 'active' | 'empty';
}

interface MetaPayload {
  ipHash: string;
  serverTimeMs: number;
  metaToken: string;
}

type ClaimViewState =
  | 'loading'
  | 'not-found'
  | 'active'
  | 'already-claimed'
  | 'empty'
  | 'expired'
  | 'redirecting'
  | 'blocked';

export function ClaimPage({ code, onNavigate }: ClaimPageProps) {
  const [daget, setDaget] = useState<DagetDoc | null>(null);
  const [docLoaded, setDocLoaded] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [alreadyClaimed, setAlreadyClaimed] = useState(() => hasLocalClaim(code));
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [isClaiming, setIsClaiming] = useState(false);
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [isBlocked, setIsBlocked] = useState(false);
  const [claimError, setClaimError] = useState('');

  const mountTimeRef = useRef(Date.now());
  const deviceHashRef = useRef<string | null>(null);
  const metaRef = useRef<MetaPayload | null>(null);

  // Strict anti-copy, anti-contextmenu, and anti-shortcut guards
  useEffect(() => {
    const prevent = (e: Event) => {
      e.preventDefault();
    };
    const preventKeys = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if (
        e.key === 'F12' ||
        ((e.ctrlKey || e.metaKey) && ['c', 'u', 's', 'a', 'p', 'x'].includes(key)) ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'j', 'c'].includes(key))
      ) {
        e.preventDefault();
      }
    };

    document.addEventListener('contextmenu', prevent);
    document.addEventListener('copy', prevent);
    document.addEventListener('cut', prevent);
    document.addEventListener('dragstart', prevent);
    document.addEventListener('selectstart', prevent);
    document.addEventListener('keydown', preventKeys);

    return () => {
      document.removeEventListener('contextmenu', prevent);
      document.removeEventListener('copy', prevent);
      document.removeEventListener('cut', prevent);
      document.removeEventListener('dragstart', prevent);
      document.removeEventListener('selectstart', prevent);
      document.removeEventListener('keydown', preventKeys);
    };
  }, []);

  // Live countdown ticker synced to server clock offset
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now() + clockOffsetMs);
    }, 250);
    return () => window.clearInterval(timer);
  }, [clockOffsetMs]);

  // Real-time slot & expiry listener (NEVER fetches encrypted vault or original URL)
  useEffect(() => {
    if (!isValidCode(code)) {
      setNotFound(true);
      setDocLoaded(true);
      return;
    }

    const dagetPath = `dagets/${code}`;
    const unsubscribe = onSnapshot(
      doc(db, 'dagets', code),
      (snap) => {
        if (!snap.exists()) {
          setNotFound(true);
          setDaget(null);
        } else {
          const data = snap.data() as DagetDoc;
          setDaget(data);
          setNotFound(false);
        }
        setDocLoaded(true);
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, dagetPath);
      },
    );

    return unsubscribe;
  }, [code]);

  // Silent background device fingerprint + server IP-hash check
  useEffect(() => {
    if (!isValidCode(code)) return;
    let cancelled = false;

    const preloadIdentity = async () => {
      try {
        const [deviceHash, metaRes] = await Promise.all([
          computeDeviceHash(),
          fetch('/api/client-meta', { cache: 'no-store' }),
        ]);

        if (cancelled) return;
        deviceHashRef.current = deviceHash;

        if (metaRes.ok) {
          const meta = (await metaRes.json()) as MetaPayload;
          if (!cancelled && meta && typeof meta.ipHash === 'string') {
            metaRef.current = meta;
            if (typeof meta.serverTimeMs === 'number') {
              const offset = meta.serverTimeMs - Date.now();
              setClockOffsetMs(offset);
              setNowMs(Date.now() + offset);
            }
          }
        }

        // Check Firestore silently if this device or IP hash has already claimed
        if (hasLocalClaim(code)) {
          if (!cancelled) setAlreadyClaimed(true);
          return;
        }

        const checks: Promise<boolean>[] = [
          getDoc(doc(db, 'dagets', code, 'claims', deviceHash)).then((s) => s.exists()),
        ];
        if (metaRef.current?.ipHash) {
          checks.push(
            getDoc(doc(db, 'dagets', code, 'ip_claims', metaRef.current.ipHash)).then((s) =>
              s.exists(),
            ),
          );
        }

        const results = await Promise.all(checks);
        if (!cancelled && results.some(Boolean)) {
          markLocalClaim(code);
          setAlreadyClaimed(true);
        }
      } catch {
        // Silent background check: keep claiming safe via Firestore transaction
      }
    };

    void preloadIdentity();
    return () => {
      cancelled = true;
    };
  }, [code]);

  const remainingMs = daget ? Math.max(0, daget.expiresAtMs - nowMs) : 0;

  let viewState: ClaimViewState = 'loading';
  if (!docLoaded) {
    viewState = 'loading';
  } else if (notFound || !daget) {
    viewState = 'not-found';
  } else if (isRedirecting) {
    viewState = 'redirecting';
  } else if (alreadyClaimed) {
    viewState = 'already-claimed';
  } else if (isBlocked) {
    viewState = 'blocked';
  } else if (daget.status === 'empty' || daget.remainingSlots <= 0) {
    viewState = 'empty';
  } else if (remainingMs <= 0) {
    viewState = 'expired';
  } else {
    viewState = 'active';
  }

  const handleClaimClick = async (event: MouseEvent<HTMLButtonElement>) => {
    if (isClaiming || viewState !== 'active' || !daget) return;
    setClaimError('');
    setIsClaiming(true);

    try {
      // 1. Invisible browser humanity check (zero captcha, zero PIN)
      const botSignals = collectSilentBotSignals(event.nativeEvent.isTrusted, mountTimeRef.current);
      if (botSignals.webdriver || botSignals.headless || !botSignals.isTrusted) {
        setIsBlocked(true);
        return;
      }

      // 2. Ensure device fingerprint hash & server-signed IP hash token are ready
      let deviceHash = deviceHashRef.current;
      if (!deviceHash) {
        deviceHash = await computeDeviceHash();
        deviceHashRef.current = deviceHash;
      }

      let meta = metaRef.current;
      if (!meta) {
        const metaRes = await fetch('/api/client-meta', { cache: 'no-store' });
        if (!metaRes.ok) {
          setClaimError('Koneksi sedang sibuk. Coba tekan tombol CLAIM DAGET lagi.');
          return;
        }
        meta = (await metaRes.json()) as MetaPayload;
        metaRef.current = meta;
      }

      const ipHash = meta.ipHash;

      // 3. Atomic Firestore transaction: verify slot/expiry/duplicate, decrement slot, record device + IP hash
      type TxResult =
        | { status: 'ok'; sealedUrl: string }
        | { status: 'claimed' | 'empty' | 'expired' };

      let txResult: TxResult;

      try {
        txResult = await runTransaction(db, async (tx): Promise<TxResult> => {
          const dagetRef = doc(db, 'dagets', code);
          const vaultRef = doc(db, 'dagets', code, 'vault', 'target');
          const claimRef = doc(db, 'dagets', code, 'claims', deviceHash!);
          const ipClaimRef = doc(db, 'dagets', code, 'ip_claims', ipHash);

          const [dagetSnap, claimSnap, ipClaimSnap, vaultSnap] = await Promise.all([
            tx.get(dagetRef),
            tx.get(claimRef),
            tx.get(ipClaimRef),
            tx.get(vaultRef),
          ]);

          if (!dagetSnap.exists() || !vaultSnap.exists()) {
            return { status: 'empty' };
          }

          if (claimSnap.exists() || ipClaimSnap.exists()) {
            return { status: 'claimed' };
          }

          const current = dagetSnap.data() as DagetDoc;
          const serverNow = Date.now() + clockOffsetMs;
          if (serverNow >= current.expiresAtMs) {
            return { status: 'expired' };
          }
          if (current.status !== 'active' || current.remainingSlots <= 0) {
            return { status: 'empty' };
          }

          const nextSlots = current.remainingSlots - 1;
          const encryptedTarget = String(vaultSnap.data()?.sealedUrl || '');

          tx.update(dagetRef, {
            remainingSlots: nextSlots,
            status: nextSlots === 0 ? 'empty' : 'active',
            lastClaimId: deviceHash,
            lastIpHash: ipHash,
            updatedAt: serverTimestamp(),
          });

          tx.set(claimRef, {
            code,
            deviceHash,
            ipHash,
            claimedAt: serverTimestamp(),
          });

          tx.set(ipClaimRef, {
            code,
            deviceHash,
            ipHash,
            claimedAt: serverTimestamp(),
          });

          return { status: 'ok', sealedUrl: encryptedTarget };
        });
      } catch (txErr) {
        const message = txErr instanceof Error ? txErr.message : '';
        if (message.includes('permission-denied') || message.includes('PERMISSION_DENIED')) {
          setClaimError('Slot baru saja berubah atau sudah habis. Muat ulang sebentar.');
          return;
        }
        handleFirestoreError(txErr, OperationType.WRITE, `dagets/${code}`);
      }

      if (txResult.status === 'claimed') {
        markLocalClaim(code);
        setAlreadyClaimed(true);
        return;
      }

      if (txResult.status !== 'ok') {
        return;
      }

      const sealedUrl = txResult.sealedUrl;
      if (!sealedUrl) {
        setClaimError('Link tujuan tidak dapat dibuka saat ini.');
        return;
      }

      // 4. Mark claimed locally immediately so reopening blocks duplicate claims
      markLocalClaim(code);

      // 5. Exchange sealed payload for a single-use 10-second redirect token (original URL never sent to client)
      const redirectRes = await fetch('/api/issue-redirect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          sealedUrl,
          deviceHash,
          metaToken: meta.metaToken,
          botSignals,
        }),
      });

      const redirectData = await redirectRes.json().catch(() => ({}));
      if (!redirectRes.ok || typeof redirectData.redirectPath !== 'string') {
        setAlreadyClaimed(true);
        setIsBlocked(true);
        return;
      }

      setIsRedirecting(true);
      setAlreadyClaimed(true);
      window.location.assign(redirectData.redirectPath);
    } catch (err) {
      console.error('Claim failed:', err);
      setClaimError('Gagal memproses klaim. Coba ulangi sebentar lagi.');
    } finally {
      setIsClaiming(false);
    }
  };

  const slotRatio =
    daget && daget.totalSlots > 0
      ? Math.max(0, Math.min(100, (daget.remainingSlots / daget.totalSlots) * 100))
      : 0;
  const isUrgentTime = remainingMs > 0 && remainingMs <= 30_000;

  return (
    <div
      className="claim-protected relative min-h-screen flex flex-col items-center justify-center px-5 py-8"
      onContextMenu={(e) => e.preventDefault()}
      onCopy={(e) => e.preventDefault()}
      onDragStart={(e) => e.preventDefault()}
    >
      <SpiderDecor />

      <main className="relative z-10 w-full max-w-md">
        {/* Back to Home control */}
        <div className="mb-3 flex items-center">
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="min-h-[44px] px-3.5 rounded-2xl bg-white/10 backdrop-blur-md hover:bg-white/20 border border-white/20 text-white text-sm font-bold inline-flex items-center gap-2 shadow-[0_8px_20px_-10px_rgba(0,0,0,0.45)] transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            Home
          </button>
        </div>

        <div className="relative overflow-hidden bg-white rounded-3xl border border-white/80 shadow-[0_28px_70px_-24px_rgba(0,0,0,0.62)] p-7 sm:p-9 text-center">
          <div className="absolute inset-x-0 top-0 h-1.5 bg-gradient-to-r from-[#1D4ED8] via-[#0B1B3D] to-[#DC2626]" aria-hidden="true" />

          {/* Clean iconic shield logo */}
          <div className="flex justify-center mb-5">
            <ShieldLogo
              size={84}
              variant={
                viewState === 'already-claimed' || viewState === 'redirecting'
                  ? 'success'
                  : viewState === 'empty' || viewState === 'expired' || viewState === 'not-found' || viewState === 'blocked'
                    ? 'empty'
                    : 'default'
              }
            />
          </div>

          <h1 className="font-display font-black text-2xl sm:text-3xl tracking-tight text-[#0B1B3D] mb-2">
            TAMENG <span className="text-[#DC2626]">DAGET</span>
          </h1>

          {viewState === 'loading' && (
            <div className="py-8 space-y-3" aria-live="polite">
              <div className="h-5 w-40 mx-auto rounded-lg bg-slate-100 animate-pulse" />
              <div className="h-3 w-full rounded-full bg-slate-100 animate-pulse" />
              <div className="h-14 w-full rounded-2xl bg-slate-100 animate-pulse mt-6" />
            </div>
          )}

          {viewState === 'not-found' && (
            <div className="pt-4 space-y-5">
              <p className="font-display font-black text-2xl sm:text-3xl text-[#DC2626] leading-tight">
                DAGET TIDAK DITEMUKAN
              </p>
              <p className="text-sm text-slate-600">
                Link tameng yang kamu buka tidak valid atau sudah dihapus.
              </p>
              <button
                type="button"
                onClick={() => onNavigate('/')}
                className="w-full min-h-[52px] px-6 rounded-2xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-bold text-base transition-colors cursor-pointer"
              >
                Buat Link Tameng Baru
              </button>
            </div>
          )}

          {viewState === 'redirecting' && (
            <div className="pt-5 space-y-3" aria-live="polite">
              <p className="font-display font-extrabold text-2xl text-[#1D4ED8]">
                Membuka Amplop DANA Kaget...
              </p>
              <p className="text-sm text-slate-600">
                Slot berhasil diamankan. Kamu sedang diarahkan otomatis.
              </p>
            </div>
          )}

          {viewState === 'already-claimed' && (
            <div className="pt-5 space-y-4">
              <p className="font-display font-black text-2xl sm:text-[1.75rem] text-[#1D4ED8] leading-tight">
                LINK DAGET SUDAH KAMU CLAIM
              </p>
              <p className="text-sm text-slate-600 leading-relaxed">
                Satu perangkat hanya dapat melakukan claim satu kali untuk setiap link daget.
              </p>
              {daget && (
                <p className="text-xs font-medium text-slate-500 tabular-nums pt-1">
                  Sisa Slot: {daget.remainingSlots}/{daget.totalSlots}
                </p>
              )}
            </div>
          )}

          {(viewState === 'empty' || viewState === 'expired') && (
            <div className="pt-5 space-y-4">
              <p className="font-display font-black text-3xl sm:text-4xl text-[#DC2626] leading-tight">
                DAGET SUDAH HABIS
              </p>
              <p className="text-sm text-slate-600">
                {viewState === 'empty'
                  ? 'Semua slot pemenang sudah diambil.'
                  : 'Masa berlaku link tameng sudah berakhir.'}
              </p>
              {daget && (
                <p className="text-xs font-medium text-slate-500 tabular-nums pt-1">
                  Sisa Slot: {daget.remainingSlots}/{daget.totalSlots}
                </p>
              )}
            </div>
          )}

          {viewState === 'blocked' && (
            <div className="pt-5 space-y-4">
              <p className="font-display font-extrabold text-2xl text-[#DC2626] leading-tight">
                KLAIM TIDAK DAPAT DIPROSES
              </p>
              <p className="text-sm text-slate-600 leading-relaxed">
                Pastikan kamu membuka link ini langsung dari browser HP atau perangkat asli.
              </p>
            </div>
          )}

          {viewState === 'active' && daget && (
            <div className="mt-6 space-y-6">
              {/* Slot and countdown summary */}
              <div className="space-y-4">
                <div className="space-y-2">
                  <p className="font-display font-extrabold text-2xl sm:text-[1.75rem] text-[#0B1B3D] tabular-nums">
                    Sisa Slot: <span className="text-[#1D4ED8]">{daget.remainingSlots}</span>/{daget.totalSlots}
                  </p>
                  <div className="w-full h-3 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-[#1D4ED8] to-[#DC2626] transition-[transform] duration-300 origin-left"
                      style={{ transform: `scaleX(${slotRatio / 100})` }}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-center gap-2 text-base font-bold text-slate-700">
                  <span>Sisa Waktu:</span>
                  <span
                    className={`font-mono tabular-nums text-xl ${
                      isUrgentTime ? 'text-[#DC2626]' : 'text-[#0B1B3D]'
                    }`}
                  >
                    {formatCountdown(remainingMs)}
                  </span>
                </div>
              </div>

              {claimError && (
                <p
                  role="alert"
                  className="rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-sm font-semibold text-[#B91C1C]"
                >
                  {claimError}
                </p>
              )}

              {/* Single large thumb-friendly CLAIM button */}
              <button
                type="button"
                onClick={handleClaimClick}
                disabled={isClaiming}
                className="w-full min-h-[62px] px-6 rounded-2xl bg-[#DC2626] hover:bg-[#B91C1C] active:scale-[0.98] disabled:opacity-75 text-white font-display font-black text-xl tracking-wide shadow-[0_16px_32px_-12px_rgba(220,38,38,0.6)] transition-all cursor-pointer"
              >
                {isClaiming ? 'MEMPROSES...' : 'CLAIM DAGET'}
              </button>
            </div>
          )}
        </div>

        {/* Footer action back to creator page */}
        <div className="mt-6 text-center">
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="text-sm font-semibold text-blue-100/90 hover:text-white transition-colors cursor-pointer min-h-[44px] px-3"
          >
            Mau sebar daget? Buat Link Tameng Baru
          </button>
        </div>
      </main>
    </div>
  );
}

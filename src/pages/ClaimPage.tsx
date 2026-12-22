import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { doc, getDoc, getDocFromServer, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore';
import { ArrowLeft } from 'lucide-react';
import { ShieldLogo } from '../components/ShieldLogo';
import { SpiderDecor } from '../components/SpiderDecor';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  clearLocalClaim,
  collectSilentBotSignals,
  computeComboHash,
  computeDeviceHash,
  computeHardwareHash,
  hasLocalClaimDeep,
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
  const [alreadyClaimed, setAlreadyClaimed] = useState(false);
  const [identityChecked, setIdentityChecked] = useState(false);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [isClaiming, setIsClaiming] = useState(false);
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [isBlocked, setIsBlocked] = useState(false);
  const [claimError, setClaimError] = useState('');
  const [shieldWaitLeft, setShieldWaitLeft] = useState(2);
  const [resolvedDocId, setResolvedDocId] = useState<string | null>(null);

  const mountTimeRef = useRef(Date.now());
  const deviceHashRef = useRef<string | null>(null);
  const hwHashRef = useRef<string | null>(null);
  const metaRef = useRef<MetaPayload | null>(null);
  const metaReceivedAtRef = useRef<number>(0);
  const pointerDownAtRef = useRef<number>(0);
  const honeypotTriggeredRef = useRef(false);
  const claimBtnRef = useRef<HTMLButtonElement | null>(null);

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

  // Brief 2-second shield readiness countdown to block instant notification auto-claim bots
  useEffect(() => {
    mountTimeRef.current = Date.now();
    setShieldWaitLeft(2);
    const t1 = window.setTimeout(() => setShieldWaitLeft(1), 1000);
    const t2 = window.setTimeout(() => setShieldWaitLeft(0), 2050);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [code]);

  // Resolve public slug -> active epoch docId via fresh server lookup on /slug_map/{code}
  useEffect(() => {
    setResolvedDocId(null);
    setDaget(null);
    setDocLoaded(false);
    setNotFound(false);
    setAlreadyClaimed(false);
    setIdentityChecked(false);
    setIsRedirecting(false);
    setIsBlocked(false);
    setClaimError('');
    honeypotTriggeredRef.current = false;

    if (!isValidCode(code)) {
      setNotFound(true);
      setDocLoaded(true);
      setIdentityChecked(true);
      return;
    }

    let cancelled = false;
    const resolveSlug = async () => {
      try {
        const slugRef = doc(db, 'slug_map', code);
        // Always check server first (with one quick retry) so post-reset /danakaget/daget01 never hits a stale cache
        let snap = await getDocFromServer(slugRef).catch(() => null);
        if (!snap && !cancelled) {
          await new Promise((resolve) => window.setTimeout(resolve, 400));
          snap = await getDocFromServer(slugRef).catch(() => null);
        }
        if (!snap) {
          snap = await getDoc(slugRef);
        }
        if (cancelled) return;
        if (snap.exists()) {
          const mapped = String(snap.data()?.docId || '');
          if (mapped && isValidCode(mapped)) {
            setResolvedDocId(mapped);
            return;
          }
        }
        setResolvedDocId(code);
      } catch {
        if (!cancelled) {
          setResolvedDocId(code);
        }
      }
    };
    void resolveSlug();
    return () => {
      cancelled = true;
    };
  }, [code]);

  // Real-time slot & expiry listener (NEVER fetches encrypted vault or original URL)
  useEffect(() => {
    if (!resolvedDocId) return;

    const dagetPath = `dagets/${resolvedDocId}`;
    const unsubscribe = onSnapshot(
      doc(db, 'dagets', resolvedDocId),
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
  }, [resolvedDocId]);

  // Silent background device + hardware fingerprint + server IP-hash check scoped STRICTLY to resolvedDocId
  useEffect(() => {
    if (!resolvedDocId) return;
    let cancelled = false;
    const storageKey = resolvedDocId;
    setAlreadyClaimed(false);
    setIdentityChecked(false);

    const preloadIdentity = async () => {
      try {
        const [deepClaimed, deviceHash, hwHash, metaRes] = await Promise.all([
          hasLocalClaimDeep(storageKey),
          computeDeviceHash(),
          computeHardwareHash(),
          fetch('/api/client-meta', { cache: 'no-store', credentials: 'same-origin' }),
        ]);

        if (cancelled) return;
        deviceHashRef.current = deviceHash;
        hwHashRef.current = hwHash;

        if (metaRes.ok) {
          const meta = (await metaRes.json()) as MetaPayload;
          if (!cancelled && meta && typeof meta.ipHash === 'string') {
            metaRef.current = meta;
            metaReceivedAtRef.current = Date.now();
            if (typeof meta.serverTimeMs === 'number') {
              const offset = meta.serverTimeMs - Date.now();
              setClockOffsetMs(offset);
              setNowMs(Date.now() + offset);
            }
          }
        }

        // Check deviceHash and composite (IP + hardware) strictly for THIS link (resolvedDocId).
        // Standalone IP or hardware hashes are NOT checked so friends on shared Wi-Fi/CGNAT
        // or users with identical phone models are never falsely blocked.
        const deviceClaimedPromise = getDoc(
          doc(db, 'dagets', resolvedDocId, 'claims', deviceHash),
        )
          .then((s) => s.exists())
          .catch(() => null);

        let comboClaimedPromise: Promise<boolean | null> = Promise.resolve(false);
        if (metaRef.current?.ipHash) {
          const comboHash = await computeComboHash(metaRef.current.ipHash, hwHash);
          comboClaimedPromise = getDoc(
            doc(db, 'dagets', resolvedDocId, 'combo_claims', comboHash),
          )
            .then((s) => s.exists())
            .catch(() => null);
        }

        const [deviceClaimed, comboClaimed] = await Promise.all([
          deviceClaimedPromise,
          comboClaimedPromise,
        ]);

        if (!cancelled) {
          // Auto-heal stale local flags poisoned by the old IP/hardware-only check
          if (deepClaimed && deviceClaimed === false && comboClaimed === false) {
            clearLocalClaim(storageKey);
            setAlreadyClaimed(false);
            setIdentityChecked(true);
            return;
          }

          if (deviceClaimed === true) {
            markLocalClaim(storageKey);
            setAlreadyClaimed(true);
          } else if (comboClaimed === true) {
            // Do not poison persistent localStorage on a combo match so switching networks stays safe
            setAlreadyClaimed(true);
          } else {
            setAlreadyClaimed(deepClaimed);
          }
          setIdentityChecked(true);
        }
      } catch {
        // Silent background check: keep claiming safe via Firestore transaction
        if (!cancelled) {
          setIdentityChecked(true);
        }
      }
    };

    void preloadIdentity();
    return () => {
      cancelled = true;
    };
  }, [resolvedDocId]);

  const remainingMs = daget ? Math.max(0, daget.expiresAtMs - nowMs) : 0;

  let viewState: ClaimViewState = 'loading';
  if (!docLoaded || (!notFound && !identityChecked)) {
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
    if (isClaiming || viewState !== 'active' || !daget || !resolvedDocId || shieldWaitLeft > 0) return;
    const activeDocId = resolvedDocId;
    setClaimError('');
    setIsClaiming(true);

    try {
      // 1. Verify genuine physical interaction inside the button bounding rect
      const rect = claimBtnRef.current?.getBoundingClientRect();
      const hasPointerCoords =
        typeof event.clientX === 'number' &&
        typeof event.clientY === 'number' &&
        (event.clientX > 0 || event.clientY > 0);
      const pointerInsideButton = Boolean(
        rect &&
          hasPointerCoords &&
          event.clientX >= rect.left - 4 &&
          event.clientX <= rect.right + 4 &&
          event.clientY >= rect.top - 4 &&
          event.clientY <= rect.bottom + 4,
      );
      const pressDurationMs =
        pointerDownAtRef.current > 0 ? Math.max(0, Date.now() - pointerDownAtRef.current) : 0;

      // 2. Invisible browser humanity check (compatible with all social app WebViews / Custom Tabs)
      const botSignals = collectSilentBotSignals(event.nativeEvent.isTrusted, mountTimeRef.current, {
        pointerInsideButton,
        hasPointerCoords,
        pressDurationMs,
        honeypotTriggered: honeypotTriggeredRef.current,
      });
      if (
        botSignals.webdriver ||
        botSignals.headless ||
        !botSignals.isTrusted ||
        botSignals.honeypotTriggered ||
        botSignals.dwellMs < 1800
      ) {
        setIsBlocked(true);
        return;
      }

      // 3. Ensure device token hash, hardware hash, and server-signed metaToken are ready
      let deviceHash = deviceHashRef.current;
      let hwHash = hwHashRef.current;
      if (!deviceHash || !hwHash) {
        [deviceHash, hwHash] = await Promise.all([computeDeviceHash(), computeHardwareHash()]);
        deviceHashRef.current = deviceHash;
        hwHashRef.current = hwHash;
      }

      let meta = metaRef.current;
      if (!meta) {
        const metaRes = await fetch('/api/client-meta', {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (!metaRes.ok) {
          setClaimError('Koneksi sedang sibuk. Coba tekan tombol CLAIM DAGET lagi.');
          return;
        }
        meta = (await metaRes.json()) as MetaPayload;
        metaRef.current = meta;
        metaReceivedAtRef.current = Date.now();
        setClaimError('Sedang menyiapkan pengaman. Tekan CLAIM DAGET sekali lagi.');
        return;
      }

      const ipHash = meta.ipHash;
      const comboHash = await computeComboHash(ipHash, hwHash);

      // 4. Read-only pre-flight first so bots failing server checks NEVER burn a real winner slot!
      const [preClaim, preCombo, preVault] = await Promise.all([
        getDoc(doc(db, 'dagets', activeDocId, 'claims', deviceHash)),
        getDoc(doc(db, 'dagets', activeDocId, 'combo_claims', comboHash)),
        getDoc(doc(db, 'dagets', activeDocId, 'vault', 'target')),
      ]);

      if (preClaim.exists() || preCombo.exists()) {
        if (preClaim.exists()) {
          markLocalClaim(activeDocId);
        }
        setAlreadyClaimed(true);
        return;
      }

      const preSealedUrl = String(preVault.data()?.sealedUrl || '');
      if (!preSealedUrl) {
        setClaimError('Link tujuan tidak dapat dibuka saat ini.');
        return;
      }

      // Absorb rare slow-4G timing drift so legitimate users smoothly pass the server 1.8s dwell check
      const elapsedSinceMeta = metaReceivedAtRef.current > 0 ? Date.now() - metaReceivedAtRef.current : 0;
      if (elapsedSinceMeta < 1900) {
        await new Promise((resolve) => window.setTimeout(resolve, 1900 - elapsedSinceMeta));
      }

      // 5. Server anti-bot gate BEFORE consuming a Firestore slot
      const callIssueRedirect = (tokenToUse: string) =>
        fetch('/api/issue-redirect', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: activeDocId,
            sealedUrl: preSealedUrl,
            deviceHash,
            metaToken: tokenToUse,
            botSignals,
          }),
        });

      let redirectRes = await callIssueRedirect(meta.metaToken);
      let redirectData = await redirectRes.json().catch(() => ({}));

      if (!redirectRes.ok || typeof redirectData.redirectPath !== 'string') {
        const serverErr = typeof redirectData.error === 'string' ? redirectData.error : '';
        if (redirectRes.status === 403 && serverErr.includes('otomatis')) {
          setIsBlocked(true);
          return;
        }
        // If session token expired or was already used, silently refresh & retry once seamlessly
        if (
          redirectRes.status === 403 &&
          (serverErr.includes('Sesi') || serverErr.includes('Token') || serverErr.includes('jaringan'))
        ) {
          const refreshRes = await fetch('/api/client-meta', {
            cache: 'no-store',
            credentials: 'same-origin',
          }).catch(() => null);
          if (refreshRes && refreshRes.ok) {
            const refreshed = (await refreshRes.json()) as MetaPayload;
            if (refreshed && typeof refreshed.metaToken === 'string') {
              metaRef.current = refreshed;
              metaReceivedAtRef.current = Date.now();
              // Respect the server 1.8s dwell check on the fresh token
              await new Promise((resolve) => window.setTimeout(resolve, 1900));
              redirectRes = await callIssueRedirect(refreshed.metaToken);
              redirectData = await redirectRes.json().catch(() => ({}));
            }
          }
        }
      }

      if (!redirectRes.ok || typeof redirectData.redirectPath !== 'string') {
        const finalErr = typeof redirectData.error === 'string' ? redirectData.error : '';
        if (redirectRes.status === 403 && finalErr.includes('otomatis')) {
          setIsBlocked(true);
          return;
        }
        setClaimError(finalErr || 'Gagal memproses sebentar. Coba tekan CLAIM DAGET lagi.');
        return;
      }

      // 6. Atomic Firestore transaction: verify slot/expiry & duplicate guards (deviceHash + IP+hardware comboHash)
      type TxResult = { status: 'ok' | 'claimed' | 'empty' | 'expired'; byDevice?: boolean };
      let txResult: TxResult;

      try {
        txResult = await runTransaction(db, async (tx): Promise<TxResult> => {
          const dagetRef = doc(db, 'dagets', activeDocId);
          const claimRef = doc(db, 'dagets', activeDocId, 'claims', deviceHash!);
          const comboClaimRef = doc(db, 'dagets', activeDocId, 'combo_claims', comboHash);

          const [dagetSnap, claimSnap, comboClaimSnap] = await Promise.all([
            tx.get(dagetRef),
            tx.get(claimRef),
            tx.get(comboClaimRef),
          ]);

          if (!dagetSnap.exists()) {
            return { status: 'empty' };
          }

          if (claimSnap.exists() || comboClaimSnap.exists()) {
            return { status: 'claimed', byDevice: claimSnap.exists() };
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

          tx.update(dagetRef, {
            remainingSlots: nextSlots,
            status: nextSlots === 0 ? 'empty' : 'active',
            lastClaimId: deviceHash,
            lastComboHash: comboHash,
            updatedAt: serverTimestamp(),
          });

          tx.set(claimRef, {
            code: activeDocId,
            deviceHash,
            ipHash,
            hwHash,
            comboHash,
            claimedAt: serverTimestamp(),
          });

          tx.set(comboClaimRef, {
            code: activeDocId,
            deviceHash,
            comboHash,
            claimedAt: serverTimestamp(),
          });

          return { status: 'ok' };
        });
      } catch (txErr) {
        const errCode =
          typeof txErr === 'object' && txErr !== null && 'code' in txErr
            ? String((txErr as { code?: unknown }).code || '')
            : '';
        const message = txErr instanceof Error ? txErr.message : '';
        if (
          errCode === 'permission-denied' ||
          message.includes('permission-denied') ||
          message.includes('PERMISSION_DENIED')
        ) {
          console.error('Claim transaction denied:', errCode, message);
          setClaimError('Slot baru saja berubah atau sudah habis. Coba ulangi sebentar lagi.');
          return;
        }
        if (
          errCode === 'aborted' ||
          errCode === 'failed-precondition' ||
          errCode === 'unavailable' ||
          errCode === 'deadline-exceeded'
        ) {
          console.warn('Claim transaction transient error:', errCode, message);
          setClaimError('Jaringan atau slot sedang ramai. Tekan CLAIM DAGET sekali lagi.');
          return;
        }
        handleFirestoreError(txErr, OperationType.WRITE, `dagets/${activeDocId}`);
      }

      if (txResult.status === 'claimed') {
        if (txResult.byDevice) {
          markLocalClaim(activeDocId);
        }
        setAlreadyClaimed(true);
        return;
      }

      if (txResult.status !== 'ok') {
        return;
      }

      // 7. Mark claimed across localStorage + cookie + IndexedDB and jump straight to DANA
      markLocalClaim(activeDocId);
      setIsRedirecting(true);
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

              {/* Invisible honeypot trap — strictly unreachable by human fingers, triggered only by blind JS auto-click bots */}
              <button
                type="button"
                aria-hidden="true"
                tabIndex={-1}
                onClick={() => {
                  honeypotTriggeredRef.current = true;
                  setIsBlocked(true);
                }}
                className="fixed -left-[9999px] -top-[9999px] w-px h-px opacity-0 pointer-events-none overflow-hidden"
              >
                Claim DANA Kaget Cepat
              </button>

              {/* Single large thumb-friendly CLAIM button */}
              <button
                ref={claimBtnRef}
                type="button"
                onPointerDown={() => {
                  pointerDownAtRef.current = Date.now();
                }}
                onClick={handleClaimClick}
                disabled={isClaiming || shieldWaitLeft > 0}
                className="w-full min-h-[62px] px-6 rounded-2xl bg-[#DC2626] hover:bg-[#B91C1C] active:scale-[0.98] disabled:bg-slate-300 disabled:text-slate-600 disabled:shadow-none text-white font-display font-black text-xl tracking-wide shadow-[0_16px_32px_-12px_rgba(220,38,38,0.6)] transition-all cursor-pointer disabled:cursor-not-allowed tabular-nums"
              >
                {isClaiming
                  ? 'MEMPROSES...'
                  : shieldWaitLeft > 0
                    ? `MENYIAPKAN AMPLOP (${shieldWaitLeft}d)...`
                    : 'CLAIM DAGET'}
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

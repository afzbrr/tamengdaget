import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  collection,
  doc,
  getCountFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  type Timestamp,
} from 'firebase/firestore';
import {
  Activity,
  Check,
  Copy,
  Crown,
  Eye,
  EyeOff,
  Home,
  Lock,
  RotateCcw,
  Trophy,
} from 'lucide-react';
import { ShieldLogo } from '../components/ShieldLogo';
import { SpiderDecor } from '../components/SpiderDecor';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { buildShieldPath, formatClockWib, formatRelativeTimeId } from '../lib/validation';

interface OwnerPageProps {
  onNavigate: (path: string) => void;
}

interface ActivityRecord {
  id: string;
  code: string;
  slug: string;
  creatorName: string;
  creatorKey: string;
  totalSlots: number;
  durationMinutes: number;
  createdAtMs: number;
}

interface LeaderboardEntry {
  creatorKey: string;
  creatorName: string;
  totalDagets: number;
  totalSlots: number;
  lastCreatedAtMs: number;
}

export function OwnerPage({ onNavigate }: OwnerPageProps) {
  // Server-verified PIN session held strictly in React memory (never localStorage/sessionStorage)
  const [pinConfigured, setPinConfigured] = useState<boolean | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [pinError, setPinError] = useState('');
  const [isVerifyingPin, setIsVerifyingPin] = useState(false);
  const [ownerToken, setOwnerToken] = useState<string | null>(null);

  const [activities, setActivities] = useState<ActivityRecord[]>([]);
  const [totalCountAllTime, setTotalCountAllTime] = useState<number | null>(null);
  const [resetAtMs, setResetAtMs] = useState<number>(0);
  const [activityResetAtMs, setActivityResetAtMs] = useState<number>(0);
  const [loadingData, setLoadingData] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [confirmingReset, setConfirmingReset] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [resetNotice, setResetNotice] = useState('');
  const [confirmingActivityReset, setConfirmingActivityReset] = useState(false);
  const [isResettingActivity, setIsResettingActivity] = useState(false);
  const [activityResetNotice, setActivityResetNotice] = useState('');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Update relative timestamps every 15s (synced to WIB display)
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  // Check if server PIN is configured on mount
  useEffect(() => {
    let cancelled = false;

    const loadPinStatus = async () => {
      try {
        const res = await fetch('/api/owner/pin-status', { cache: 'no-store' });
        if (!res.ok) {
          if (!cancelled) setPinConfigured(true);
          return;
        }
        const data = (await res.json()) as { configured?: boolean };
        if (!cancelled) {
          setPinConfigured(Boolean(data.configured));
        }
      } catch {
        if (!cancelled) {
          setPinConfigured(true);
        }
      }
    };

    void loadPinStatus();
    return () => {
      cancelled = true;
    };
  }, []);

  const isUnlocked = ownerToken !== null;

  // Live owner activity + leaderboard reset setting subscriptions (only after PIN unlock)
  useEffect(() => {
    if (!isUnlocked) {
      setActivities([]);
      setTotalCountAllTime(null);
      return;
    }

    setLoadingData(true);
    const activityPath = 'owner_activity';
    const settingsPath = 'owner_settings/leaderboard';

    void getCountFromServer(collection(db, activityPath))
      .then((snap) => {
        setTotalCountAllTime(snap.data().count);
      })
      .catch((err) => {
        console.error('Count error:', err);
      });

    const unsubSettings = onSnapshot(
      doc(db, 'owner_settings', 'leaderboard'),
      (snap) => {
        if (snap.exists()) {
          const val = Number(snap.data()?.resetAtMs || 0);
          setResetAtMs(Number.isFinite(val) ? val : 0);
        } else {
          setResetAtMs(0);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, settingsPath);
      },
    );

    const unsubActivitySettings = onSnapshot(
      doc(db, 'owner_settings', 'activity'),
      (snap) => {
        if (snap.exists()) {
          const val = Number(snap.data()?.resetAtMs || 0);
          setActivityResetAtMs(Number.isFinite(val) ? val : 0);
        } else {
          setActivityResetAtMs(0);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'owner_settings/activity');
      },
    );

    const q = query(collection(db, activityPath), orderBy('createdAt', 'desc'), limit(150));
    const unsubActivity = onSnapshot(
      q,
      (snapshot) => {
        const rows: ActivityRecord[] = snapshot.docs.map((docSnap) => {
          const data = docSnap.data();
          const ts = data.createdAt as Timestamp | undefined;
          const docCode = String(data.code || docSnap.id);
          return {
            id: docSnap.id,
            code: docCode,
            slug: String(data.slug || docCode),
            creatorName: String(data.creatorName || 'Tanpa Nama'),
            creatorKey: String(data.creatorKey || docSnap.id),
            totalSlots: Number(data.totalSlots || 0),
            durationMinutes: Number(data.durationMinutes || 0),
            createdAtMs: ts && typeof ts.toMillis === 'function' ? ts.toMillis() : Date.now(),
          };
        });
        setActivities(rows);
        setTotalCountAllTime((prev) => (prev === null ? rows.length : Math.max(prev, rows.length)));
        setLoadingData(false);
      },
      (error) => {
        setLoadingData(false);
        handleFirestoreError(error, OperationType.LIST, activityPath);
      },
    );

    return () => {
      unsubSettings();
      unsubActivitySettings();
      unsubActivity();
    };
  }, [isUnlocked]);

  const visibleActivities = useMemo(
    () => activities.filter((item) => item.createdAtMs >= activityResetAtMs),
    [activities, activityResetAtMs],
  );

  const leaderboardActivities = useMemo(
    () => activities.filter((item) => item.createdAtMs >= resetAtMs),
    [activities, resetAtMs],
  );

  const leaderboard = useMemo<LeaderboardEntry[]>(() => {
    const map = new Map<string, LeaderboardEntry>();
    for (const item of leaderboardActivities) {
      const existing = map.get(item.creatorKey);
      if (!existing) {
        map.set(item.creatorKey, {
          creatorKey: item.creatorKey,
          creatorName: item.creatorName,
          totalDagets: 1,
          totalSlots: item.totalSlots,
          lastCreatedAtMs: item.createdAtMs,
        });
      } else {
        existing.totalDagets += 1;
        existing.totalSlots += item.totalSlots;
        if (item.createdAtMs > existing.lastCreatedAtMs) {
          existing.lastCreatedAtMs = item.createdAtMs;
          existing.creatorName = item.creatorName;
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (b.totalDagets !== a.totalDagets) return b.totalDagets - a.totalDagets;
      if (b.totalSlots !== a.totalSlots) return b.totalSlots - a.totalSlots;
      return b.lastCreatedAtMs - a.lastCreatedAtMs;
    });
  }, [leaderboardActivities]);

  const totalSlotsSum = useMemo(
    () => visibleActivities.reduce((sum, item) => sum + item.totalSlots, 0),
    [visibleActivities],
  );

  const handlePinSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setPinError('');
    const trimmed = pinInput.trim();
    if (!trimmed) {
      setPinError('Masukkan PIN owner terlebih dahulu.');
      return;
    }

    setIsVerifyingPin(true);
    try {
      const endpoint = pinConfigured === false ? '/api/owner/setup-pin' : '/api/owner/verify-pin';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.token !== 'string') {
        if (data.needsSetup) {
          setPinConfigured(false);
        }
        setPinError(data.error || 'PIN salah. Silakan coba lagi.');
        return;
      }
      setPinConfigured(true);
      setOwnerToken(data.token);
      setPinInput('');
    } catch {
      setPinError('Gagal memeriksa PIN. Periksa koneksi internet.');
    } finally {
      setIsVerifyingPin(false);
    }
  };

  const handleResetLeaderboard = async () => {
    if (!ownerToken) return;
    setIsResetting(true);
    setResetNotice('');
    try {
      const res = await fetch('/api/owner/reset-leaderboard', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setOwnerToken(null);
        setPinError('Sesi berakhir. Masukkan PIN owner lagi.');
        return;
      }
      if (!res.ok || typeof data.resetAtMs !== 'number') {
        setResetNotice(data.error || 'Belum berhasil mereset leaderboard.');
        return;
      }

      try {
        await setDoc(doc(db, 'owner_settings', 'leaderboard'), {
          resetAtMs: data.resetAtMs,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, 'owner_settings/leaderboard');
      }

      setConfirmingReset(false);
      setResetNotice('Leaderboard berhasil direset.');
      window.setTimeout(() => setResetNotice(''), 3500);
    } catch (err) {
      console.error('Reset leaderboard failed:', err);
      setResetNotice('Belum berhasil mereset leaderboard.');
    } finally {
      setIsResetting(false);
    }
  };

  const handleResetActivity = async () => {
    if (!ownerToken) return;
    setIsResettingActivity(true);
    setActivityResetNotice('');
    try {
      const res = await fetch('/api/owner/reset-activity', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setOwnerToken(null);
        setPinError('Sesi berakhir. Masukkan PIN owner lagi.');
        return;
      }
      if (!res.ok || typeof data.resetAtMs !== 'number') {
        setActivityResetNotice(data.error || 'Belum berhasil mereset aktivitas.');
        return;
      }

      try {
        await runTransaction(db, async (tx) => {
          const counterRef = doc(db, 'owner_settings', 'daget_counter');
          const activitySettingRef = doc(db, 'owner_settings', 'activity');
          const counterSnap = await tx.get(counterRef);
          const currentEpoch = counterSnap.exists() ? Number(counterSnap.data()?.epoch || 0) : 0;
          const nextEpoch = Number.isInteger(currentEpoch) && currentEpoch >= 0 ? currentEpoch + 1 : 1;

          if (counterSnap.exists()) {
            tx.update(counterRef, {
              count: 0,
              epoch: nextEpoch,
              updatedAt: serverTimestamp(),
            });
          } else {
            tx.set(counterRef, {
              count: 0,
              epoch: nextEpoch,
              updatedAt: serverTimestamp(),
            });
          }

          tx.set(activitySettingRef, {
            resetAtMs: data.resetAtMs,
            updatedAt: serverTimestamp(),
          });
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, 'owner_settings/activity');
      }

      setConfirmingActivityReset(false);
      setActivityResetNotice('Aktivitas direset! Link berikutnya mulai lagi dari /danakaget/daget01.');
      window.setTimeout(() => setActivityResetNotice(''), 4500);
    } catch (err) {
      console.error('Reset activity failed:', err);
      setActivityResetNotice('Belum berhasil mereset aktivitas.');
    } finally {
      setIsResettingActivity(false);
    }
  };

  const handleCopyShieldLink = async (slug: string) => {
    const url = `${window.location.origin}${buildShieldPath(slug)}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = url;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopiedCode(slug);
    window.setTimeout(() => {
      setCopiedCode((prev) => (prev === slug ? null : prev));
    }, 2000);
  };

  const handleLock = () => {
    setOwnerToken(null);
    setPinInput('');
    setPinError('');
    setConfirmingReset(false);
    setConfirmingActivityReset(false);
  };

  return (
    <div className="relative min-h-screen flex flex-col">
      <SpiderDecor />

      {/* Compact top bar */}
      <header className="relative z-10 w-full max-w-5xl mx-auto px-5 sm:px-8 pt-5 pb-3 flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="flex items-center gap-2.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#60A5FA] rounded-lg"
        >
          <ShieldLogo size={34} />
          <span className="font-display font-black text-lg tracking-tight text-white drop-shadow-sm">
            TAMENG <span className="text-[#EF4444]">DAGET</span>
          </span>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="min-h-[44px] px-3.5 rounded-xl border border-white/20 bg-white/10 backdrop-blur-md hover:bg-white/20 text-white text-sm font-bold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer"
          >
            <Home className="w-4 h-4 text-[#93C5FD]" aria-hidden="true" />
            Home
          </button>

          {isUnlocked && (
            <button
              type="button"
              onClick={handleLock}
              className="min-h-[44px] px-3.5 rounded-xl border border-red-400/30 bg-red-500/15 backdrop-blur-md hover:bg-[#DC2626] text-red-100 hover:text-white text-sm font-bold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer"
            >
              <Lock className="w-4 h-4" aria-hidden="true" />
              Kunci
            </button>
          )}
        </div>
      </header>

      <main className="relative z-10 flex-1 w-full max-w-5xl mx-auto px-5 sm:px-8 py-6 sm:py-8">
        {/* PIN-only Gate (No Google Login) */}
        {!isUnlocked && (
          <form
            onSubmit={handlePinSubmit}
            className="relative overflow-hidden max-w-md mx-auto mt-10 bg-white rounded-3xl border border-white/80 shadow-[0_28px_70px_-24px_rgba(0,0,0,0.62)] p-8 space-y-5"
          >
            <div className="absolute inset-x-0 top-0 h-1.5 bg-gradient-to-r from-[#1D4ED8] via-[#0B1B3D] to-[#DC2626]" aria-hidden="true" />
            <div className="text-center space-y-2">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-red-50 flex items-center justify-center">
                <Crown className="w-7 h-7 text-[#DC2626]" aria-hidden="true" />
              </div>
              <h1 className="font-display font-black text-2xl sm:text-3xl text-[#0B1B3D] tracking-tight">
                {pinConfigured === false ? 'ATUR PIN OWNER' : 'PANEL OWNER'}
              </h1>
              <p className="text-sm text-slate-600 leading-relaxed">
                {pinConfigured === false
                  ? 'PIN belum diatur di Secrets server. Ketik PIN pilihanmu sekali ini untuk mengunci Panel Owner.'
                  : 'Masukkan PIN owner untuk membuka leaderboard dan aktivitas tameng daget.'}
              </p>
            </div>

            <div>
              <label htmlFor="owner-pin" className="block text-sm font-bold text-[#0B1B3D] mb-2">
                PIN Owner
              </label>
              <div className="relative flex items-center">
                <input
                  id="owner-pin"
                  type={showPin ? 'text' : 'password'}
                  autoComplete="off"
                  placeholder="ketik PIN owner disini"
                  value={pinInput}
                  onChange={(e) => {
                    setPinInput(e.target.value);
                    if (pinError) setPinError('');
                  }}
                  className="w-full min-h-[52px] pl-4 pr-12 rounded-2xl border border-slate-300 bg-[#F8FAFC] text-[#0B1B3D] text-[15px] font-medium placeholder:text-slate-400 focus:outline-none focus:border-[#1D4ED8] focus:ring-3 focus:ring-[#1D4ED8]/15"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPin((prev) => !prev)}
                  aria-label={showPin ? 'Sembunyikan PIN' : 'Tampilkan PIN'}
                  className="absolute right-2 w-10 h-10 rounded-xl inline-flex items-center justify-center text-slate-500 hover:text-[#0B1B3D] cursor-pointer"
                >
                  {showPin ? (
                    <EyeOff className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Eye className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>

            {pinError && (
              <p role="alert" className="rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-sm font-semibold text-[#B91C1C]">
                {pinError}
              </p>
            )}

            <button
              type="submit"
              disabled={isVerifyingPin || pinConfigured === null}
              className="w-full min-h-[54px] px-6 rounded-2xl bg-[#DC2626] hover:bg-[#B91C1C] active:scale-[0.98] disabled:opacity-70 text-white font-display font-extrabold text-base tracking-wide shadow-[0_12px_24px_-12px_rgba(220,38,38,0.55)] transition-all cursor-pointer"
            >
              {isVerifyingPin
                ? 'MEMVERIFIKASI...'
                : pinConfigured === false
                  ? 'SIMPAN PIN & MASUK'
                  : 'BUKA PANEL OWNER'}
            </button>
          </form>
        )}

        {/* Unlocked Owner Dashboard */}
        {isUnlocked && (
          <div className="space-y-6">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-red-500/20 border border-red-400/30 flex items-center justify-center shrink-0">
                <Crown className="w-6 h-6 text-[#F87171]" aria-hidden="true" />
              </div>
              <div>
                <h1 className="font-display font-black text-3xl sm:text-4xl text-white tracking-tight leading-none drop-shadow-sm">
                  PANEL <span className="text-[#EF4444]">OWNER</span>
                </h1>
                <p className="text-sm text-slate-200 mt-1">
                  Pantau pemakaian web, peringkat pembuat terbanyak, dan aktivitas terbaru secara real-time (waktu WIB).
                </p>
              </div>
            </div>

            {/* 3 KPI Summary Cards */}
            <section className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-white rounded-3xl border border-slate-200/90 p-5 shadow-[0_14px_34px_-22px_rgba(11,27,61,0.16)]">
                <p className="text-xs font-semibold text-slate-500 mb-1.5">Total Tameng Dibuat</p>
                <p className="font-mono tabular-nums text-3xl font-bold text-[#0B1B3D]">
                  {activityResetAtMs > 0 ? visibleActivities.length : (totalCountAllTime ?? visibleActivities.length)}
                </p>
              </div>
              <div className="bg-white rounded-3xl border border-slate-200/90 p-5 shadow-[0_14px_34px_-22px_rgba(11,27,61,0.16)]">
                <p className="text-xs font-semibold text-slate-500 mb-1.5">Pengguna Leaderboard</p>
                <p className="font-mono tabular-nums text-3xl font-bold text-[#1D4ED8]">
                  {leaderboard.length}
                </p>
              </div>
              <div className="bg-white rounded-3xl border border-slate-200/90 p-5 shadow-[0_14px_34px_-22px_rgba(11,27,61,0.16)]">
                <p className="text-xs font-semibold text-slate-500 mb-1.5">Total Slot Terlindungi</p>
                <p className="font-mono tabular-nums text-3xl font-bold text-[#DC2626]">
                  {totalSlotsSum}
                </p>
              </div>
            </section>

            {/* Leaderboard + Live Activity Feed */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Leaderboard with Reset control */}
              <section className="lg:col-span-5 bg-white rounded-3xl border border-slate-200/90 shadow-[0_20px_50px_-28px_rgba(11,27,61,0.16)] p-6">
                <div className="flex items-center justify-between gap-3 mb-4">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Trophy className="w-5 h-5 text-[#DC2626] shrink-0" aria-hidden="true" />
                    <h2 className="font-display font-extrabold text-xl text-[#0B1B3D] truncate">
                      Leaderboard
                    </h2>
                  </div>

                  {!confirmingReset && (
                    <button
                      type="button"
                      onClick={() => setConfirmingReset(true)}
                      disabled={isResetting}
                      className="min-h-[38px] px-3 rounded-xl border border-red-200 bg-red-50 hover:bg-[#DC2626] hover:text-white text-[#DC2626] text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                      Reset Leaderboard
                    </button>
                  )}
                </div>

                {confirmingReset && (
                  <div className="mb-4 rounded-2xl bg-red-50 border border-red-200 p-3.5 space-y-2.5">
                    <p className="text-xs font-semibold text-[#991B1B]">
                      Yakin reset leaderboard? Peringkat mulai lagi dari nol untuk link baru berikutnya.
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleResetLeaderboard}
                        disabled={isResetting}
                        className="flex-1 min-h-[38px] px-3 rounded-xl bg-[#DC2626] hover:bg-[#B91C1C] text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-70"
                      >
                        {isResetting ? 'Mereset...' : 'Ya, Reset'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingReset(false)}
                        disabled={isResetting}
                        className="flex-1 min-h-[38px] px-3 rounded-xl border border-slate-200 bg-white text-[#0B1B3D] text-xs font-bold transition-colors cursor-pointer"
                      >
                        Batal
                      </button>
                    </div>
                  </div>
                )}

                {resetNotice && (
                  <p role="status" className="mb-3 text-xs font-bold text-[#1D4ED8]">
                    {resetNotice}
                  </p>
                )}

                {resetAtMs > 0 && (
                  <p className="mb-3 text-xs text-slate-500">
                    Dihitung sejak reset terakhir · {formatClockWib(resetAtMs)}
                  </p>
                )}

                {loadingData && activities.length === 0 ? (
                  <div className="space-y-3">
                    <div className="h-12 rounded-2xl bg-slate-100 animate-pulse" />
                    <div className="h-12 rounded-2xl bg-slate-100 animate-pulse" />
                    <div className="h-12 rounded-2xl bg-slate-100 animate-pulse" />
                  </div>
                ) : leaderboard.length === 0 ? (
                  <p className="text-sm text-slate-500 py-6 text-center">
                    {resetAtMs > 0
                      ? 'Leaderboard telah direset — menunggu pembuat baru.'
                      : 'Belum ada pengguna yang membuat tameng daget.'}
                  </p>
                ) : (
                  <ol className="divide-y divide-slate-100">
                    {leaderboard.map((entry, idx) => {
                      const rank = idx + 1;
                      const rankColor =
                        rank === 1
                          ? 'text-[#DC2626]'
                          : rank === 2
                            ? 'text-[#1D4ED8]'
                            : 'text-[#0B1B3D]';
                      return (
                        <li
                          key={entry.creatorKey}
                          className="py-3.5 flex items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <span
                              className={`font-mono tabular-nums font-bold text-base w-7 shrink-0 ${rankColor}`}
                            >
                              #{rank}
                            </span>
                            <div className="min-w-0">
                              <p className="font-bold text-[15px] text-[#0B1B3D] truncate">
                                {entry.creatorName}
                              </p>
                              <p className="text-xs text-slate-500 tabular-nums">
                                Total {entry.totalSlots} slot
                              </p>
                            </div>
                          </div>
                          <span className="font-mono tabular-nums font-bold text-sm text-[#1D4ED8] shrink-0">
                            {entry.totalDagets}x pakai
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </section>

              {/* Live Activity Feed — Name + right WIB relative time, slot count below, shield link below */}
              <section className="lg:col-span-7 bg-white rounded-3xl border border-slate-200/90 shadow-[0_20px_50px_-28px_rgba(11,27,61,0.16)] p-6">
                <div className="flex items-center justify-between gap-3 mb-4">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Activity className="w-5 h-5 text-[#1D4ED8] shrink-0" aria-hidden="true" />
                    <h2 className="font-display font-extrabold text-xl text-[#0B1B3D] truncate">
                      Aktivitas Terbaru
                    </h2>
                  </div>

                  {!confirmingActivityReset && (
                    <button
                      type="button"
                      onClick={() => setConfirmingActivityReset(true)}
                      disabled={isResettingActivity}
                      className="min-h-[38px] px-3 rounded-xl border border-red-200 bg-red-50 hover:bg-[#DC2626] hover:text-white text-[#DC2626] text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                      Reset Aktivitas
                    </button>
                  )}
                </div>

                {confirmingActivityReset && (
                  <div className="mb-4 rounded-2xl bg-red-50 border border-red-200 p-3.5 space-y-2.5">
                    <p className="text-xs font-semibold text-[#991B1B]">
                      Yakin reset aktivitas? Daftar aktivitas akan dikosongkan dan urutan link berikutnya otomatis mulai lagi dari <span className="font-mono font-bold">/danakaget/daget01</span>.
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleResetActivity}
                        disabled={isResettingActivity}
                        className="flex-1 min-h-[38px] px-3 rounded-xl bg-[#DC2626] hover:bg-[#B91C1C] text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-70"
                      >
                        {isResettingActivity ? 'Mereset...' : 'Ya, Reset'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingActivityReset(false)}
                        disabled={isResettingActivity}
                        className="flex-1 min-h-[38px] px-3 rounded-xl border border-slate-200 bg-white text-[#0B1B3D] text-xs font-bold transition-colors cursor-pointer"
                      >
                        Batal
                      </button>
                    </div>
                  </div>
                )}

                {activityResetNotice && (
                  <p role="status" className="mb-3 text-xs font-bold text-[#1D4ED8]">
                    {activityResetNotice}
                  </p>
                )}

                {activityResetAtMs > 0 && (
                  <p className="mb-3 text-xs text-slate-500">
                    Direset pada {formatClockWib(activityResetAtMs)} · Urutan link berikutnya kembali dari daget01
                  </p>
                )}

                {loadingData && activities.length === 0 ? (
                  <div className="space-y-3">
                    <div className="h-20 rounded-2xl bg-slate-100 animate-pulse" />
                    <div className="h-20 rounded-2xl bg-slate-100 animate-pulse" />
                  </div>
                ) : visibleActivities.length === 0 ? (
                  <p className="text-sm text-slate-500 py-6 text-center">
                    {activityResetAtMs > 0
                      ? 'Aktivitas telah direset — link baru berikutnya dimulai dari /danakaget/daget01.'
                      : 'Belum ada aktivitas pembuatan tameng daget.'}
                  </p>
                ) : (
                  <ul className="divide-y divide-slate-100 max-h-[560px] overflow-y-auto pr-1">
                    {visibleActivities.map((item) => {
                      const shieldUrl = `${window.location.origin}${buildShieldPath(item.slug)}`;
                      const isCopied = copiedCode === item.slug;
                      return (
                        <li key={item.id} className="py-4 space-y-1.5">
                          {/* Row 1: Creator Name (left) & relative time in WIB (right) */}
                          <div className="flex items-baseline justify-between gap-3">
                            <p className="font-display font-extrabold text-base text-[#0B1B3D] truncate">
                              {item.creatorName}
                            </p>
                            <span className="text-xs font-medium text-slate-500 whitespace-nowrap shrink-0 tabular-nums">
                              {formatRelativeTimeId(item.createdAtMs, nowMs)}
                              <span className="text-slate-300" aria-hidden="true"> · </span>
                              {formatClockWib(item.createdAtMs)}
                            </span>
                          </div>

                          {/* Row 2: Slot count */}
                          <p className="text-sm font-semibold text-slate-700 tabular-nums">
                            Jumlah slot pemenang:{' '}
                            <span className="font-mono font-bold text-[#DC2626]">
                              {item.totalSlots}
                            </span>
                          </p>

                          {/* Row 3: Shield link */}
                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <button
                              type="button"
                              onClick={() => onNavigate(buildShieldPath(item.slug))}
                              className="font-mono text-xs sm:text-[13px] font-semibold text-[#1D4ED8] hover:underline truncate text-left cursor-pointer"
                            >
                              {shieldUrl}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCopyShieldLink(item.slug)}
                              aria-label="Salin link tameng"
                              className="min-h-[32px] px-2.5 rounded-lg border border-slate-200 hover:border-[#1D4ED8] text-xs font-bold text-[#0B1B3D] inline-flex items-center gap-1 shrink-0 transition-colors cursor-pointer"
                            >
                              {isCopied ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-[#1D4ED8]" aria-hidden="true" />
                                  Tersalin
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                                  Salin
                                </>
                              )}
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

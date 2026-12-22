import { useState, type FormEvent } from 'react';
import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { ArrowLeft, Check, ClipboardPaste, Copy, Crown, ExternalLink, ShieldCheck } from 'lucide-react';
import { ShieldLogo } from '../components/ShieldLogo';
import { SpiderDecor } from '../components/SpiderDecor';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  buildShareText,
  buildShieldPath,
  CREATOR_NAME_MAX_LEN,
  DURATION_OPTIONS,
  formatEpochDagetDocId,
  formatSequentialDagetCode,
  isValidCreatorName,
  MAX_SLOTS,
  MIN_SLOTS,
  normalizeCreatorKey,
  normalizeDanaKagetUrl,
  sanitizeCreatorName,
} from '../lib/validation';

interface CreatorPageProps {
  onNavigate: (path: string) => void;
}

interface CreatedLink {
  code: string;
  shieldUrl: string;
  totalSlots: number;
  durationMinutes: number;
}

const CREATOR_NAME_KEY = 'tameng_daget_creator_name';

export function CreatorPage({ onNavigate }: CreatorPageProps) {
  const [creatorName, setCreatorName] = useState(() => {
    try {
      return window.localStorage.getItem(CREATOR_NAME_KEY) || '';
    } catch {
      return '';
    }
  });
  const [originalUrl, setOriginalUrl] = useState('');
  const [slotsInput, setSlotsInput] = useState('');
  const [durationMinutes, setDurationMinutes] = useState<number>(5);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [created, setCreated] = useState<CreatedLink | null>(null);
  const [copied, setCopied] = useState(false);

  const handlePaste = async () => {
    setErrorMsg('');
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setOriginalUrl(text.trim());
      }
    } catch {
      setErrorMsg('Tekan lama kolom link lalu pilih Tempel.');
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const cleanName = sanitizeCreatorName(creatorName);
    if (!isValidCreatorName(cleanName)) {
      setErrorMsg('Isi nama dulu (2–40 karakter, huruf/angka/spasi).');
      return;
    }

    const normalizedUrl = normalizeDanaKagetUrl(originalUrl);
    if (!normalizedUrl) {
      setErrorMsg('Masukkan link DANA Kaget asli yang valid (contoh: https://link.dana.id/kaget?c=...).');
      return;
    }

    const parsedSlots = Number.parseInt(slotsInput, 10);
    if (!Number.isInteger(parsedSlots) || parsedSlots < MIN_SLOTS || parsedSlots > MAX_SLOTS) {
      setErrorMsg(`Jumlah slot harus angka antara ${MIN_SLOTS} sampai ${MAX_SLOTS}.`);
      return;
    }

    setIsSubmitting(true);
    try {
      // Save name locally for convenience on next daget
      try {
        window.localStorage.setItem(CREATOR_NAME_KEY, cleanName);
      } catch {
        // Ignore storage errors
      }

      // 1. Fetch server timestamp (prevents mobile clock skew) & seal URL with AES-256-GCM
      const [metaRes, sealRes] = await Promise.all([
        fetch('/api/client-meta', { cache: 'no-store' }),
        fetch('/api/seal-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ originalUrl: normalizedUrl }),
        }),
      ]);

      const sealText = await sealRes.text();
      let sealData: { sealedUrl?: string; error?: string } = {};
      try {
        sealData = JSON.parse(sealText);
      } catch {
        // Non-JSON response (e.g., proxy or server routing error)
      }
      if (!sealRes.ok || typeof sealData.sealedUrl !== 'string') {
        setErrorMsg(
          sealData.error ||
            `Gagal mengamankan link DANA Kaget (HTTP ${sealRes.status}). Coba ulangi sebentar.`,
        );
        return;
      }

      const metaData = await metaRes.json().catch(() => ({}));
      const baseTimeMs = typeof metaData.serverTimeMs === 'number' ? metaData.serverTimeMs : Date.now();
      const expiresAtMs = baseTimeMs + durationMinutes * 60_000;

      // 2. Atomically allocate sequential slug (daget01, daget02, ...) inside the active reset epoch
      const creatorKey = normalizeCreatorKey(cleanName);
      const counterRef = doc(db, 'owner_settings', 'daget_counter');
      let code = 'daget01';

      try {
        code = await runTransaction(db, async (tx) => {
          const counterSnap = await tx.get(counterRef);
          const currentCount = counterSnap.exists() ? Number(counterSnap.data()?.count || 0) : 0;
          const currentEpoch = counterSnap.exists() ? Number(counterSnap.data()?.epoch || 0) : 0;
          const safeEpoch = Number.isInteger(currentEpoch) && currentEpoch >= 0 ? currentEpoch : 0;
          const nextNum = Number.isInteger(currentCount) && currentCount >= 0 ? currentCount + 1 : 1;

          const slug = formatSequentialDagetCode(nextNum);
          const docId = formatEpochDagetDocId(nextNum, safeEpoch);

          const dagetRef = doc(db, 'dagets', docId);
          const vaultRef = doc(db, 'dagets', docId, 'vault', 'target');
          const activityRef = doc(db, 'owner_activity', docId);
          const slugMapRef = doc(db, 'slug_map', slug);
          const existingSlugSnap = await tx.get(slugMapRef);

          tx.set(dagetRef, {
            code: docId,
            totalSlots: parsedSlots,
            remainingSlots: parsedSlots,
            durationMinutes,
            expiresAtMs,
            status: 'active',
            createdAt: serverTimestamp(),
          });
          tx.set(vaultRef, {
            code: docId,
            sealedUrl: sealData.sealedUrl,
            createdAt: serverTimestamp(),
          });
          tx.set(activityRef, {
            code: docId,
            slug,
            creatorName: cleanName,
            creatorKey,
            totalSlots: parsedSlots,
            durationMinutes,
            createdAt: serverTimestamp(),
          });
          if (existingSlugSnap.exists()) {
            tx.update(slugMapRef, {
              docId,
              updatedAt: serverTimestamp(),
            });
          } else {
            tx.set(slugMapRef, {
              slug,
              docId,
              updatedAt: serverTimestamp(),
            });
          }
          if (counterSnap.exists()) {
            tx.update(counterRef, {
              count: nextNum,
              epoch: safeEpoch,
              updatedAt: serverTimestamp(),
            });
          } else {
            tx.set(counterRef, {
              count: nextNum,
              epoch: safeEpoch,
              updatedAt: serverTimestamp(),
            });
          }
          return slug;
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, 'owner_settings/daget_counter');
      }

      const shieldUrl = `${window.location.origin}${buildShieldPath(code)}`;
      setCreated({
        code,
        shieldUrl,
        totalSlots: parsedSlots,
        durationMinutes,
      });
      setCopied(false);
    } catch (err) {
      console.error('Create shield link error:', err);
      setErrorMsg('Belum berhasil membuat link tameng. Periksa koneksi internet lalu coba lagi.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopyShareText = async () => {
    if (!created) return;
    const textToCopy = buildShareText(created.shieldUrl);
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = textToCopy;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
    }
  };

  const handleReset = () => {
    setCreated(null);
    setOriginalUrl('');
    setSlotsInput('');
    setDurationMinutes(5);
    setErrorMsg('');
    setCopied(false);
  };

  return (
    <div className="relative min-h-screen flex flex-col">
      <SpiderDecor variant="hero" />

      {/* Compact single-line header */}
      <header className="relative z-10 w-full max-w-5xl mx-auto px-5 sm:px-8 pt-5 pb-3 flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={handleReset}
          className="flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#60A5FA] rounded-lg"
        >
          <ShieldLogo size={34} />
          <span className="font-display font-black text-lg tracking-tight text-white drop-shadow-sm">
            TAMENG <span className="text-[#EF4444]">DAGET</span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('/owner')}
          className="min-h-[44px] px-3.5 rounded-xl border border-white/20 bg-white/10 backdrop-blur-md hover:bg-white/20 text-white text-sm font-bold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 shadow-[0_8px_20px_-10px_rgba(0,0,0,0.45)] transition-colors cursor-pointer"
        >
          <Crown className="w-4 h-4 text-[#F87171]" aria-hidden="true" />
          Owner
        </button>
      </header>

      {/* Main responsive canvas */}
      <main className="relative z-10 flex-1 w-full max-w-5xl mx-auto px-5 sm:px-8 py-6 sm:py-10 lg:py-12 flex items-center">
        <div className="w-full grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-center">
          {/* Left hero column — open cinematic composition over seamless Spider-Man backdrop */}
          <section className="lg:col-span-6 text-center lg:text-left">
            <div className="flex justify-center lg:justify-start mb-5">
              <div className="drop-shadow-[0_14px_30px_rgba(0,0,0,0.5)]">
                <ShieldLogo size={76} />
              </div>
            </div>

            <h1 className="font-display font-black text-[2.5rem] sm:text-5xl lg:text-[3.75rem] leading-[1.02] tracking-[-0.03em] text-white drop-shadow-[0_6px_24px_rgba(0,0,0,0.55)] mb-2">
              LINDUNGI <span className="text-[#EF4444]">DAGETMU</span>
            </h1>

            <p className="text-sm sm:text-[15px] font-semibold text-[#93C5FD] drop-shadow-sm mb-4">
              dibuat oleh faiz +3721 @istamina
            </p>

            <p className="text-base sm:text-lg text-slate-200 leading-relaxed max-w-md mx-auto lg:mx-0 drop-shadow-sm">
              Ubah link DANA Kaget menjadi link tameng anti bot dan anti claim ganda. Tanpa PIN, tanpa login, tanpa captcha.
            </p>

            {/* Concise unboxed protection points */}
            <div className="hidden sm:flex flex-wrap justify-center lg:justify-start items-center gap-x-4 gap-y-2 mt-7 text-sm font-medium text-blue-100/90">
              <span>Batas slot real-time</span>
              <span className="text-white/30" aria-hidden="true">·</span>
              <span>1 perangkat 1 claim</span>
              <span className="text-white/30" aria-hidden="true">·</span>
              <span>Token 10 detik sekali pakai</span>
            </div>
          </section>

          {/* Right interactive card column */}
          <section className="lg:col-span-6 w-full max-w-lg mx-auto lg:max-w-none">
            {!created ? (
              <form
                onSubmit={handleSubmit}
                noValidate
                className="relative overflow-hidden bg-white rounded-3xl border border-white/80 shadow-[0_28px_70px_-24px_rgba(0,0,0,0.6)] p-6 sm:p-8 space-y-5"
              >
                <div className="absolute inset-x-0 top-0 h-1.5 bg-gradient-to-r from-[#1D4ED8] via-[#0B1B3D] to-[#DC2626]" aria-hidden="true" />
                {/* Field 0: Creator Name */}
                <div>
                  <label
                    htmlFor="creator-name"
                    className="block text-sm font-bold text-[#0B1B3D] mb-2"
                  >
                    Nama Kamu
                  </label>
                  <input
                    id="creator-name"
                    type="text"
                    autoComplete="nickname"
                    maxLength={CREATOR_NAME_MAX_LEN}
                    placeholder="ketik namamu disini"
                    value={creatorName}
                    onChange={(e) => {
                      setCreatorName(e.target.value);
                      if (errorMsg) setErrorMsg('');
                    }}
                    className="w-full min-h-[52px] px-4 rounded-2xl border border-slate-300 bg-[#F8FAFC] text-[#0B1B3D] text-[15px] font-medium placeholder:text-slate-400 focus:outline-none focus:border-[#1D4ED8] focus:ring-3 focus:ring-[#1D4ED8]/15 transition-colors"
                    required
                  />
                </div>

                {/* Field 1: Original DANA Kaget link */}
                <div>
                  <label
                    htmlFor="dana-url"
                    className="block text-sm font-bold text-[#0B1B3D] mb-2"
                  >
                    Link DANA Kaget Asli
                  </label>
                  <div className="relative flex items-center">
                    <input
                      id="dana-url"
                      type="url"
                      inputMode="url"
                      autoComplete="off"
                      placeholder="https://link.dana.id/kaget?c=..."
                      value={originalUrl}
                      onChange={(e) => {
                        setOriginalUrl(e.target.value);
                        if (errorMsg) setErrorMsg('');
                      }}
                      className="w-full min-h-[52px] pl-4 pr-24 rounded-2xl border border-slate-300 bg-[#F8FAFC] text-[#0B1B3D] text-[15px] placeholder:text-slate-400 focus:outline-none focus:border-[#1D4ED8] focus:ring-3 focus:ring-[#1D4ED8]/15 transition-colors"
                      required
                    />
                    <button
                      type="button"
                      onClick={handlePaste}
                      className="absolute right-2 min-h-[40px] px-3 rounded-xl bg-white border border-slate-200 hover:border-[#1D4ED8] text-[#1D4ED8] text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <ClipboardPaste className="w-3.5 h-3.5" aria-hidden="true" />
                      Paste
                    </button>
                  </div>
                </div>

                {/* Field 2: Slot count */}
                <div>
                  <label
                    htmlFor="slot-count"
                    className="block text-sm font-bold text-[#0B1B3D] mb-2"
                  >
                    Jumlah Pemenang / Slot
                  </label>
                  <input
                    id="slot-count"
                    type="number"
                    inputMode="numeric"
                    min={MIN_SLOTS}
                    max={MAX_SLOTS}
                    step={1}
                    placeholder="ketik jumlah pemenang disini"
                    value={slotsInput}
                    onChange={(e) => {
                      setSlotsInput(e.target.value);
                      if (errorMsg) setErrorMsg('');
                    }}
                    className="w-full min-h-[52px] px-4 rounded-2xl border border-slate-300 bg-[#F8FAFC] text-[#0B1B3D] font-mono tabular-nums text-lg font-bold placeholder:font-sans placeholder:font-medium placeholder:text-[15px] placeholder:tracking-normal placeholder:text-slate-400 focus:outline-none focus:border-[#1D4ED8] focus:ring-3 focus:ring-[#1D4ED8]/15 transition-colors"
                    required
                  />
                </div>

                {/* Field 3: Link lifetime selector */}
                <div>
                  <span className="block text-sm font-bold text-[#0B1B3D] mb-2">
                    Masa Berlaku Link
                  </span>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2" role="group" aria-label="Pilih masa berlaku link">
                    {DURATION_OPTIONS.map((minutes) => {
                      const active = durationMinutes === minutes;
                      return (
                        <button
                          key={minutes}
                          type="button"
                          onClick={() => setDurationMinutes(minutes)}
                          className={`min-h-[48px] px-2 rounded-2xl text-sm font-bold whitespace-nowrap transition-all cursor-pointer border ${
                            active
                              ? 'bg-[#1D4ED8] text-white border-[#1D4ED8] shadow-[0_8px_20px_-8px_rgba(29,78,216,0.55)]'
                              : 'bg-[#F8FAFC] text-[#0B1B3D] border-slate-200 hover:border-[#1D4ED8]/50'
                          }`}
                        >
                          {minutes} Menit
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Validation error banner */}
                {errorMsg && (
                  <p
                    role="alert"
                    className="rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-sm font-semibold text-[#B91C1C]"
                  >
                    {errorMsg}
                  </p>
                )}

                {/* Primary CTA */}
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="w-full min-h-[58px] px-6 rounded-2xl bg-[#DC2626] hover:bg-[#B91C1C] active:scale-[0.98] disabled:opacity-70 text-white font-display font-extrabold text-lg tracking-wide shadow-[0_14px_28px_-12px_rgba(220,38,38,0.55)] transition-all cursor-pointer"
                >
                  {isSubmitting ? 'MEMBUAT TAMENG...' : 'BUAT LINK TAMENG'}
                </button>
              </form>
            ) : (
              <div className="relative overflow-hidden bg-white/95 backdrop-blur-sm rounded-3xl border border-slate-200/90 shadow-[0_24px_60px_-28px_rgba(11,27,61,0.22)] p-6 sm:p-8 space-y-5">
                <div className="absolute inset-x-0 top-0 h-1.5 bg-gradient-to-r from-[#1D4ED8] via-[#0B1B3D] to-[#DC2626]" aria-hidden="true" />
                <div className="flex items-center gap-3">
                  <div className="w-11 h-11 rounded-2xl bg-blue-50 flex items-center justify-center shrink-0">
                    <ShieldCheck className="w-6 h-6 text-[#1D4ED8]" aria-hidden="true" />
                  </div>
                  <div>
                    <h2 className="font-display font-extrabold text-xl text-[#0B1B3D] leading-tight">
                      Link Tameng Siap Disebar
                    </h2>
                    <p className="text-xs font-medium text-slate-500 mt-0.5 tabular-nums">
                      Slot: {created.totalSlots}/{created.totalSlots} · Berlaku {created.durationMinutes} menit
                    </p>
                  </div>
                </div>

                {/* Generated shield URL display */}
                <div className="rounded-2xl bg-[#F4F7FC] border border-slate-200 px-4 py-3.5">
                  <p className="font-mono text-sm sm:text-[15px] font-bold text-[#1D4ED8] break-all select-all">
                    {created.shieldUrl}
                  </p>
                </div>

                {/* Exact preview of the text to be copied */}
                <div className="rounded-2xl bg-[#F8FAFC] border border-slate-200/80 px-4 py-3.5 text-sm text-slate-700 whitespace-pre-line leading-relaxed">
                  {buildShareText(created.shieldUrl)}
                </div>

                {/* Big copy CTA */}
                <button
                  type="button"
                  onClick={handleCopyShareText}
                  className="w-full min-h-[58px] px-6 rounded-2xl bg-[#1D4ED8] hover:bg-[#1E40AF] active:scale-[0.98] text-white font-display font-extrabold text-lg tracking-wide shadow-[0_14px_28px_-12px_rgba(29,78,216,0.5)] inline-flex items-center justify-center gap-2.5 transition-all cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="w-5 h-5" aria-hidden="true" />
                      SALIN TEKS DAGET
                    </>
                  ) : (
                    <>
                      <Copy className="w-5 h-5" aria-hidden="true" />
                      SALIN TEKS DAGET
                    </>
                  )}
                </button>

                {copied && (
                  <p
                    role="status"
                    className="text-center text-sm font-bold text-[#1D4ED8]"
                  >
                    Berhasil disalin, tinggal paste ke grup
                  </p>
                )}

                {/* Secondary actions */}
                <div className="pt-2 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => onNavigate(buildShieldPath(created.code))}
                    className="min-h-[48px] px-4 rounded-2xl border border-slate-200 hover:border-[#0B1B3D] text-[#0B1B3D] text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <ExternalLink className="w-4 h-4" aria-hidden="true" />
                    Lihat Halaman Claim
                  </button>
                  <button
                    type="button"
                    onClick={handleReset}
                    className="min-h-[48px] px-4 rounded-2xl border border-slate-200 hover:border-[#DC2626] text-[#DC2626] text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                    Kembali ke Home
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      {/* Quiet minimal footer */}
      <footer className="relative z-10 w-full max-w-5xl mx-auto px-5 sm:px-8 pb-6 pt-2 text-center text-xs font-medium text-slate-300/80">
        1 link tameng hanya berlaku untuk 1 daget · Link asli tersimpan terenkripsi
      </footer>
    </div>
  );
}

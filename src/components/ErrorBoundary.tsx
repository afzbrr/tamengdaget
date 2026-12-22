import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ShieldLogo } from './ShieldLogo';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
  };

  public static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught app error:', error, errorInfo);
  }

  private handleReload = () => {
    window.location.href = '/';
  };

  public render() {
    if (this.state.hasError) {
      return (
        <main className="min-h-screen flex items-center justify-center p-6">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-3xl p-8 text-center shadow-[0_24px_60px_-28px_rgba(11,27,61,0.18)]">
            <ShieldLogo size={68} variant="empty" className="mx-auto mb-5" />
            <h1 className="text-2xl font-extrabold text-[#0B1B3D] tracking-tight mb-2">
              Terjadi Kendala
            </h1>
            <p className="text-[15px] text-slate-600 leading-relaxed mb-6">
              Halaman belum dapat dimuat dengan sempurna. Silakan kembali ke beranda dan coba lagi.
            </p>
            <button
              type="button"
              onClick={this.handleReload}
              className="w-full min-h-[52px] px-6 rounded-2xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-bold text-base transition-colors cursor-pointer"
            >
              Kembali ke Beranda
            </button>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}

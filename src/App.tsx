import { useEffect, useState } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ClaimPage } from './pages/ClaimPage';
import { CreatorPage } from './pages/CreatorPage';
import { OwnerPage } from './pages/OwnerPage';

function extractClaimCode(pathname: string): string | null {
  const match = pathname.match(/^\/(?:danakaget|d)\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export default function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPopState = () => {
      setPathname(window.location.pathname);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = (nextPath: string) => {
    if (nextPath !== window.location.pathname) {
      window.history.pushState({}, '', nextPath);
      setPathname(nextPath);
      window.scrollTo({ top: 0 });
    }
  };

  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  const claimCode = extractClaimCode(pathname);

  return (
    <ErrorBoundary>
      {normalizedPath === '/owner' ? (
        <OwnerPage onNavigate={navigate} />
      ) : claimCode ? (
        <ClaimPage key={claimCode} code={claimCode} onNavigate={navigate} />
      ) : (
        <CreatorPage onNavigate={navigate} />
      )}
    </ErrorBoundary>
  );
}

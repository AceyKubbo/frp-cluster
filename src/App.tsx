import React, { useCallback, useEffect, useState } from 'react';
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { ThemeProvider, ToastProvider, AuthProvider, UIProvider, useAuth } from './context/AppContext';
import { BrandBootScreen } from './components/BrandBootScreen';
import { Shell } from './components/Shell';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { TopologyPage } from './pages/TopologyPage';
import { NodesPage } from './pages/NodesPage';
import { BatchPage } from './pages/BatchPage';
import { AuditPage } from './pages/AuditPage';
import { SettingsPage } from './pages/SettingsPage';
import { BootstrapPage } from './pages/BootstrapPage';
import { getBootstrapStatus, invokeErrorMessage, type BootstrapStatus } from './api/bootstrap';
import { isTauriRuntime } from './api/client';

const MIN_BOOT_SCREEN_MS = 600;

function AuthenticatedApp() {
  const { user, loading } = useAuth();

  if (loading) return <BrandBootScreen />;
  if (!user) return <LoginPage />;

  return (
    <HashRouter>
      <Routes>
        <Route element={<Shell />}>
          <Route path="/" element={<Navigate to="/overview" replace />} />
          <Route path="/overview" element={<OverviewPage />} />
          <Route path="/topology" element={<TopologyPage />} />
          <Route path="/nodes" element={<NodesPage />} />
          <Route path="/batch" element={<BatchPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/overview" replace />} />
        </Route>
      </Routes>
    </HashRouter>
  );
}

function DesktopGate() {
  const [boot, setBoot] = useState<BootstrapStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ready, setReady] = useState(() => !isTauriRuntime());
  const [startedAt] = useState(() => Date.now());

  const load = useCallback(async () => {
    if (!isTauriRuntime()) {
      setReady(true);
      return;
    }
    setLoadError(null);
    try {
      const status = await getBootstrapStatus();
      // Keep the splash visible for a short minimum so fast startups never flash/flicker.
      const remaining = MIN_BOOT_SCREEN_MS - (Date.now() - startedAt);
      if (remaining > 0) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, remaining));
      }
      setBoot(status);
      if (status.state === 'ready') setReady(true);
    } catch (err) {
      setLoadError(invokeErrorMessage(err, '无法读取桌面核心状态'));
    }
  }, [startedAt]);

  useEffect(() => {
    void load();
  }, [load]);

  if (ready || boot?.state === 'ready') {
    return (
      <AuthProvider>
        <UIProvider>
          <AuthenticatedApp />
        </UIProvider>
      </AuthProvider>
    );
  }

  if (!boot && !loadError) return <BrandBootScreen />;

  return (
    <BootstrapPage
      initialStatus={boot}
      loadError={loadError}
      onRetryLoad={() => void load()}
      onReady={() => setReady(true)}
    />
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <DesktopGate />
      </ToastProvider>
    </ThemeProvider>
  );
}

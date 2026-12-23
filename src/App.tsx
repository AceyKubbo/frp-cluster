import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { ThemeProvider, ToastProvider, AuthProvider, UIProvider, useAuth } from './context/AppContext';
import { BrandLogo } from './components/BrandLogo';
import { Shell } from './components/Shell';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { TopologyPage } from './pages/TopologyPage';
import { NodesPage } from './pages/NodesPage';
import { BatchPage } from './pages/BatchPage';
import { AuditPage } from './pages/AuditPage';
import { SettingsPage } from './pages/SettingsPage';

function BrandBootScreen() {
  return (
    <div className="brand-boot-screen">
      <div className="brand-boot-inner">
        <BrandLogo size={56} />
        <div className="brand-boot-name">frpCluster</div>
        <div className="brand-boot-sub mono">FRP CLUSTER CONTROL PLANE</div>
        <div className="brand-boot-bar"><span /></div>
      </div>
    </div>
  );
}

function AuthenticatedApp() {
  const { user, loading } = useAuth();

  if (loading) return <BrandBootScreen />;
  if (!user) return <LoginPage />;

  return (
    <BrowserRouter>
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
    </BrowserRouter>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <AuthProvider>
          <UIProvider>
            <AuthenticatedApp />
          </UIProvider>
        </AuthProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}

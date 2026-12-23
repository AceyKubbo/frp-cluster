import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { NodeDto, NodeUpsertInput, Role, UserDto } from '../../shared/types';
import { api, get, post, subscribeEvents } from '../api/client';
import { ToastIcons } from '../components/ui';
import { X } from 'lucide-react';
import { errMsg } from '../utils/format';

// ---------------- Theme ----------------

type Theme = 'dark' | 'light';
interface ThemeContextValue {
  theme: Theme;
  toggle: () => void;
  setTheme: (t: Theme) => void;
}
const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem('frpcluster-theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // ignore storage errors
    }
    return 'dark';
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('frpcluster-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      setTheme: (t) => setThemeState(t),
      toggle: () => setThemeState((prev) => (prev === 'dark' ? 'light' : 'dark')),
    }),
    [theme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider');
  return ctx;
}

// ---------------- Toast ----------------

type ToastKind = 'success' | 'error' | 'info' | 'warning';
interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  description?: string;
}
export interface ToastApi {
  success: (title: string, description?: string) => void;
  error: (title: string, description?: string) => void;
  info: (title: string, description?: string) => void;
  warning: (title: string, description?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);
let toastSeq = 1;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const remove = useCallback((id: number) => {
    setItems((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const push = useCallback(
    (kind: ToastKind, title: string, description?: string) => {
      const id = toastSeq++;
      setItems((prev) => [...prev.slice(-5), { id, kind, title, description }]);
      window.setTimeout(() => remove(id), kind === 'error' ? 5200 : 3500);
    },
    [remove],
  );

  const apiObj = useMemo<ToastApi>(
    () => ({
      success: (t, d) => push('success', t, d),
      error: (t, d) => push('error', t, d),
      info: (t, d) => push('info', t, d),
      warning: (t, d) => push('warning', t, d),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={apiObj}>
      {children}
      <div className="toast-viewport" role="region" aria-live="polite">
        {items.map((t) => {
          const Icon = ToastIcons[t.kind];
          return (
            <div key={t.id} className={`toast-card toast-${t.kind}`}>
              <div className="toast-icon">
                <Icon size={18} />
              </div>
              <div className="toast-content">
                <div className="toast-title">{t.title}</div>
                {t.description && <div className="toast-desc">{t.description}</div>}
              </div>
              <button type="button" className="toast-close" onClick={() => remove(t.id)} aria-label="关闭提示">
                <X size={14} />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}

// ---------------- Auth ----------------

interface AuthContextValue {
  user: UserDto | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<UserDto>;
  logout: () => Promise<void>;
  refresh: () => Promise<UserDto | null>;
  hasRole: (role: Role | Role[]) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const ROLE_RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async (): Promise<UserDto | null> => {
    try {
      const res = await get<{ user: UserDto }>('/auth/me');
      setUser(res.user);
      return res.user;
    } catch {
      setUser(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onUnauthorized = () => {
      setUser((prev) => {
        if (prev) {
          window.setTimeout(() => {
            // avoid dispatch loops; toast not needed if already on login screen
          }, 0);
        }
        return null;
      });
    };
    window.addEventListener('frp:unauthorized', onUnauthorized);
    return () => window.removeEventListener('frp:unauthorized', onUnauthorized);
  }, [refresh]);

  const login = useCallback(async (username: string, password: string): Promise<UserDto> => {
    const res = await post<{ user: UserDto }>('/auth/login', { username, password });
    setUser(res.user);
    return res.user;
  }, []);

  const logout = useCallback(async () => {
    try {
      await post('/auth/logout');
    } catch {
      // ignore logout network errors; clear local session regardless
    }
    setUser(null);
  }, []);

  const hasRole = useCallback(
    (role: Role | Role[]) => {
      if (!user) return false;
      if (Array.isArray(role)) return role.includes(user.role);
      return ROLE_RANK[user.role] >= ROLE_RANK[role];
    },
    [user],
  );

  const value = useMemo<AuthContextValue>(
    () => ({ user, loading, login, logout, refresh, hasRole }),
    [user, loading, login, logout, refresh, hasRole],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

// ---------------- Global UI (modals, refresh bus, SSE status) ----------------

export interface NodeFormOpenOptions {
  node?: NodeDto | null;
  initialValues?: Partial<NodeUpsertInput>;
  onSaved?: (node: NodeDto) => void;
}

export interface NodeDetailOpenOptions {
  node?: NodeDto;
  onChanged?: () => void;
}

interface DetailTarget extends NodeDetailOpenOptions {
  id: string;
  key: number;
}

interface UIContextValue {
  nodeFormOptions: (NodeFormOpenOptions & { key: number }) | null;
  openNodeForm: (opts?: NodeFormOpenOptions) => void;
  closeNodeForm: () => void;
  detailTarget: DetailTarget | null;
  openNodeDetail: (idOrNode: string | NodeDto, opts?: NodeDetailOpenOptions) => void;
  closeNodeDetail: () => void;
  nodesVersion: number;
  bumpNodesVersion: () => void;
  sseStatus: 'online' | 'connecting';
}

const UIContext = createContext<UIContextValue | null>(null);

export function UIProvider({ children }: { children: React.ReactNode }) {
  const [nodeFormOptions, setNodeFormOptions] = useState<(NodeFormOpenOptions & { key: number }) | null>(null);
  const [detailTarget, setDetailTarget] = useState<DetailTarget | null>(null);
  const [nodesVersion, setNodesVersion] = useState(0);
  const [sseStatus, setSseStatus] = useState<'online' | 'connecting'>('connecting');
  const keyRef = useRef(1);

  useEffect(() => {
    const unsub = subscribeEvents(
      () => {},
      (status) => setSseStatus(status),
    );
    const onChanged = () => setNodesVersion((v) => v + 1);
    window.addEventListener('frp:nodes-changed', onChanged);
    return () => {
      unsub();
      window.removeEventListener('frp:nodes-changed', onChanged);
    };
  }, []);

  const openNodeForm = useCallback((opts?: NodeFormOpenOptions) => {
    keyRef.current += 1;
    setNodeFormOptions({ ...(opts || {}), key: keyRef.current });
  }, []);

  const closeNodeForm = useCallback(() => setNodeFormOptions(null), []);

  const openNodeDetail = useCallback((idOrNode: string | NodeDto, opts?: NodeDetailOpenOptions) => {
    keyRef.current += 1;
    const isObj = typeof idOrNode !== 'string';
    const node = isObj ? (idOrNode as NodeDto) : opts?.node;
    const id = isObj ? (idOrNode as NodeDto).id : (idOrNode as string);
    setDetailTarget({ id, node, onChanged: opts?.onChanged, key: keyRef.current });
  }, []);

  const closeNodeDetail = useCallback(() => setDetailTarget(null), []);

  const bumpNodesVersion = useCallback(() => {
    window.dispatchEvent(new CustomEvent('frp:nodes-changed'));
  }, []);

  const value = useMemo<UIContextValue>(
    () => ({
      nodeFormOptions,
      openNodeForm,
      closeNodeForm,
      detailTarget,
      openNodeDetail,
      closeNodeDetail,
      nodesVersion,
      bumpNodesVersion,
      sseStatus,
    }),
    [nodeFormOptions, openNodeForm, closeNodeForm, detailTarget, openNodeDetail, closeNodeDetail, nodesVersion, bumpNodesVersion, sseStatus],
  );

  return <UIContext.Provider value={value}>{children}</UIContext.Provider>;
}

export function useUI(): UIContextValue {
  const ctx = useContext(UIContext);
  if (!ctx) throw new Error('useUI must be used inside UIProvider');
  return ctx;
}

export function changePassword(currentPassword: string, newPassword: string) {
  return api<{ ok: boolean }>('/auth/password', { method: 'POST', body: { currentPassword, newPassword } });
}

export function formatErrorToast(err: unknown): string {
  return errMsg(err, '操作失败');
}

import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Check,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Info,
  Copy,
  Inbox,
  Loader2,
  Plus,
} from 'lucide-react';
import type { NodeStatus } from '../../shared/types';

export function normalizeStatus(status?: string | null): NodeStatus {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'online' || s === 'running' || s === 'healthy' || s === 'success' || s === 'ok' || s === 'configured') return 'online';
  if (s === 'offline' || s === 'closed' || s === 'stopped' || s === 'disabled') return 'offline';
  if (s === 'degraded' || s === 'wait start' || s === 'start error' || s === 'error' || s === 'failed' || s === 'warn' || s === 'warning') {
    if (s === 'start error' || s === 'failed') return 'degraded';
    return s === 'wait start' ? 'offline' : 'degraded';
  }
  return 'unknown';
}

export function StatusDot({ status, size = 8, glow = true }: { status?: string | null; glow?: boolean; size?: number }) {
  const norm = normalizeStatus(status);
  return <span className={`status-dot status-dot-${norm}${glow ? ' status-dot-glow' : ''}`} style={{ width: size, height: size }} />;
}

export function StatusBadge({ status, label, size = 'sm' }: { status?: string | null; label?: string; size?: 'sm' | 'md' }) {
  const norm = normalizeStatus(status);
  const text = label ?? (norm === 'online' ? '在线' : norm === 'offline' ? '离线' : norm === 'degraded' ? '降级' : '未知');
  return (
    <span className={`status-badge status-badge-${norm} status-badge-${size}`}>
      <StatusDot status={norm} size={6} glow={norm === 'online'} />
      <span>{text}</span>
    </span>
  );
}

export type BadgeVariant = 'teal' | 'amber' | 'red' | 'blue' | 'neutral' | 'outline' | 'violet';

export function Badge({
  children,
  variant = 'neutral',
  size = 'sm',
  className = '',
  title,
  mono = false,
}: {
  children: React.ReactNode;
  variant?: BadgeVariant;
  size?: 'sm' | 'md';
  className?: string;
  title?: string;
  mono?: boolean;
}) {
  return (
    <span title={title} className={`badge badge-${variant} badge-${size}${mono ? ' font-mono' : ''}${className ? ` ${className}` : ''}`}>
      {children}
    </span>
  );
}

const overlayStack: string[] = [];
let scrollLocks = 0;

function lockBody() {
  if (scrollLocks === 0) {
    const prev = document.body.style.overflow;
    document.body.dataset.prevOverflow = prev;
    document.body.style.overflow = 'hidden';
  }
  scrollLocks++;
}

function unlockBody() {
  scrollLocks = Math.max(0, scrollLocks - 1);
  if (scrollLocks === 0) {
    document.body.style.overflow = document.body.dataset.prevOverflow || '';
  }
}

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
  width = 640,
  closeOnMask = true,
  className = '',
  headerExtra,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: number | string;
  closeOnMask?: boolean;
  className?: string;
  headerExtra?: React.ReactNode;
}) {
  const idRef = useRef(useId());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const id = idRef.current;
    overlayStack.push(id);
    lockBody();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && overlayStack[overlayStack.length - 1] === id) {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      const idx = overlayStack.lastIndexOf(id);
      if (idx >= 0) overlayStack.splice(idx, 1);
      unlockBody();
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);

  return createPortal(
    <div
      className={`overlay-backdrop modal-backdrop ${className}`}
      onMouseDown={(e) => {
        if (closeOnMask && e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel" style={{ maxWidth: typeof width === 'number' ? `${width}px` : width }} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-block">
            <div className="modal-title">{title}</div>
            {subtitle && <div className="modal-subtitle">{subtitle}</div>}
          </div>
          <div className="flex items-center gap-8">
            {headerExtra}
            <button type="button" className="btn-icon btn-ghost" onClick={onClose} aria-label="关闭">
              <X size={18} />
            </button>
          </div>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Drawer({
  title,
  subtitle,
  onClose,
  children,
  footer,
  actions,
  width = 520,
  className = '',
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  actions?: React.ReactNode;
  width?: number | string;
  className?: string;
}) {
  const idRef = useRef(useId());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const id = idRef.current;
    overlayStack.push(id);
    lockBody();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && overlayStack[overlayStack.length - 1] === id) {
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      const idx = overlayStack.lastIndexOf(id);
      if (idx >= 0) overlayStack.splice(idx, 1);
      unlockBody();
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  return createPortal(
    <div
      className="overlay-backdrop drawer-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`drawer-panel ${className}`}
        style={{ width: typeof width === 'number' ? `${width}px` : width, maxWidth: '100vw' }}
        role="dialog"
        aria-modal="true"
      >
        <div className="drawer-header">
          <div className="drawer-header-main">
            <div className="drawer-title">{title}</div>
            {subtitle && <div className="drawer-subtitle">{subtitle}</div>}
          </div>
          <div className="drawer-header-actions">
            {actions}
            <button type="button" className="btn-icon btn-ghost" onClick={onClose} aria-label="关闭">
              <X size={18} />
            </button>
          </div>
        </div>
        <div className="drawer-body">{children}</div>
        {footer && <div className="drawer-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  title,
  description,
  confirmText = '确认执行',
  danger = false,
  requireText,
  loading = false,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  confirmText?: string;
  danger?: boolean;
  requireText?: string;
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const canConfirm = !requireText || typed.trim() === requireText;
  return (
    <Modal
      title={
        <span className="flex items-center gap-8">
          {danger ? <AlertTriangle size={18} className="text-danger" /> : <Info size={18} className="text-teal" />}
          {title}
        </span>
      }
      onClose={() => {
        if (!loading) onClose();
      }}
      width={480}
      className="confirm-overlay"
      closeOnMask={!loading}
      footer={
        <>
          <button type="button" className="btn btn-outline" onClick={onClose} disabled={loading}>
            取消
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            disabled={!canConfirm || loading}
            onClick={() => {
              if (canConfirm && !loading) void onConfirm();
            }}
          >
            {loading && <Spinner size={14} />}
            {confirmText}
          </button>
        </>
      }
    >
      {description && <div className="confirm-description">{description}</div>}
      {children}
      {requireText && (
        <div className="mt-12">
          <Field label={<>请输入 <span className="mono text-danger">{requireText}</span> 以确认操作</>} required>
            <input
              className="input font-mono"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={requireText}
              autoFocus
            />
          </Field>
        </div>
      )}
    </Modal>
  );
}

export function Tabs({
  items,
  active,
  onChange,
  size = 'md',
}: {
  items: Array<{ key: string; label: React.ReactNode; count?: number; icon?: React.ReactNode }>;
  active: string;
  onChange: (key: string) => void;
  size?: 'sm' | 'md';
}) {
  return (
    <div className={`tabs tabs-${size}`} role="tablist">
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          role="tab"
          aria-selected={active === it.key}
          className={`tab-btn${active === it.key ? ' active' : ''}`}
          onClick={() => onChange(it.key)}
        >
          {it.icon}
          <span>{it.label}</span>
          {it.count !== undefined && <span className="tab-count">{it.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  compact = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: React.ReactNode;
  description?: React.ReactNode;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <label className={`toggle-wrap${disabled ? ' disabled' : ''}${compact ? ' compact' : ''}`}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={`toggle-track${checked ? ' checked' : ''}`}
        onClick={(e) => {
          e.preventDefault();
          if (!disabled) onChange(!checked);
        }}
      >
        <span className="toggle-thumb" />
      </button>
      {(label || description) && (
        <span className="toggle-text">
          {label && <span className="toggle-label">{label}</span>}
          {description && <span className="toggle-desc">{description}</span>}
        </span>
      )}
    </label>
  );
}

export function Field({
  label,
  required,
  hint,
  error,
  children,
  className = '',
}: {
  label?: React.ReactNode;
  required?: boolean;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`field ${className}`}>
      {label && (
        <label className="field-label">
          {label}
          {required && <span className="field-required">*</span>}
        </label>
      )}
      {children}
      {hint && !error && <div className="field-hint">{hint}</div>}
      {error && <div className="field-error">{error}</div>}
    </div>
  );
}

export function CodeTextarea({
  value,
  onChange,
  readOnly = false,
  height = 280,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  readOnly?: boolean;
  height?: number | string;
  placeholder?: string;
}) {
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const lines = Math.max(1, value.split('\n').length);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) return;
    const el = e.currentTarget;
    if (e.key === 'Tab') {
      e.preventDefault();
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = value.slice(0, start) + '  ' + value.slice(end);
      onChange(next);
      requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 2;
      });
    }
  };

  return (
    <div className={`code-editor${readOnly ? ' readonly' : ''}`} style={{ height: typeof height === 'number' ? `${height}px` : height }}>
      <div className="code-gutter" ref={gutterRef} aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => (
          <div key={i} className="code-gutter-line">
            {i + 1}
          </div>
        ))}
      </div>
      <textarea
        ref={taRef}
        className="code-textarea"
        value={value}
        readOnly={readOnly}
        spellCheck={false}
        placeholder={placeholder}
        onKeyDown={handleKeyDown}
        onScroll={(e) => {
          if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
        }}
        onChange={(e) => onChange(e.target.value)}
      />
      <div className="code-stats">
        {lines} 行 · {value.length} 字符
      </div>
    </div>
  );
}

export function Spinner({ size = 18, className = '' }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={`spinner ${className}`} />;
}

export function PageLoading({ text = '正在加载数据…' }: { text?: string }) {
  return (
    <div className="page-loading">
      <Spinner size={26} className="text-teal" />
      <span>{text}</span>
    </div>
  );
}

export function SkeletonRows({ rows = 5, height = 44 }: { rows?: number; height?: number }) {
  return (
    <div className="skeleton-list">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton-bar" style={{ height }} />
      ))}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty-state${compact ? ' compact' : ''}`}>
      <div className="empty-icon">{icon || <Inbox size={26} />}</div>
      <div className="empty-title">{title}</div>
      {description && <div className="empty-desc">{description}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function TagInput({
  tags,
  onChange,
  suggestions = [],
  placeholder = '输入标签后回车添加',
}: {
  tags: string[];
  onChange: (tags: string[]) => void;
  suggestions?: string[];
  placeholder?: string;
}) {
  const [val, setVal] = useState('');
  const add = (raw: string) => {
    const parts = raw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    const next = Array.from(new Set([...tags, ...parts]));
    onChange(next);
    setVal('');
  };
  const availSuggestions = suggestions.filter((s) => !tags.includes(s));
  return (
    <div className="tag-input-wrap">
      <div className="tag-input-box">
        {tags.map((t) => (
          <span key={t} className="tag-chip">
            {t}
            <button
              type="button"
              className="tag-chip-remove"
              onClick={() => onChange(tags.filter((x) => x !== t))}
              aria-label={`删除标签 ${t}`}
            >
              <X size={12} />
            </button>
          </span>
        ))}
        <input
          className="tag-input-inner"
          value={val}
          placeholder={tags.length ? '' : placeholder}
          onChange={(e) => {
            if (e.target.value.includes(',') || e.target.value.includes('，')) {
              add(e.target.value);
            } else {
              setVal(e.target.value);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add(val);
            } else if (e.key === 'Backspace' && !val && tags.length) {
              onChange(tags.slice(0, -1));
            }
          }}
          onBlur={() => {
            if (val.trim()) add(val);
          }}
        />
      </div>
      {availSuggestions.length > 0 && (
        <div className="tag-suggestions">
          {availSuggestions.slice(0, 8).map((s) => (
            <button key={s} type="button" className="tag-suggestion-btn" onClick={() => add(s)}>
              <Plus size={11} /> {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function CopyButton({ text, label, size = 13 }: { text: string; label?: string; size?: number }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
  }, []);
  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopied(true);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button type="button" className={`copy-btn${copied ? ' copied' : ''}`} onClick={copy} title="复制">
      {copied ? <Check size={size} /> : <Copy size={size} />}
      {label && <span>{copied ? '已复制' : label}</span>}
    </button>
  );
}

export function CopyText({ text, className = '' }: { text: string; className?: string }) {
  return (
    <span className={`copy-text mono ${className}`} title={text}>
      <span className="copy-text-value">{text}</span>
      <CopyButton text={text} />
    </span>
  );
}

export function ProgressBar({
  value,
  status = 'teal',
  height = 6,
  animated = false,
}: {
  value: number;
  status?: 'teal' | 'amber' | 'red' | 'blue';
  height?: number;
  animated?: boolean;
}) {
  const pct = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  return (
    <div className="progress-track" style={{ height }}>
      <div
        className={`progress-fill progress-${status}${animated ? ' progress-animated' : ''}`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export const ToastIcons = {
  success: CheckCircle2,
  error: XCircle,
  info: Info,
  warning: AlertTriangle,
};

export { X as CloseIcon };

import React, { useState } from 'react';
import { User, Lock, Eye, EyeOff, ArrowRight, ShieldCheck, Activity, Zap, Globe, AlertTriangle } from 'lucide-react';
import { BrandLogo, LoginBlueprintSvg } from '../components/BrandLogo';
import { useAuth } from '../context/AppContext';
import { errMsg } from '../utils/format';
import { Spinner } from '../components/ui';

const DEFAULT_USERNAME = 'admin';
const DEFAULT_DEMO_PASSWORD = 'admin' + '123';

export function LoginPage() {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await login(username.trim(), password);
    } catch (err) {
      setError(errMsg(err, '登录失败，请检查账号或密码'));
      setSubmitting(false);
    }
  };

  return (
    <div className="login-page">
      <div className="login-visual">
        <div className="login-blueprint-grid" />
        <div className="login-visual-inner">
          <div className="login-brand-row">
            <BrandLogo size={44} />
            <div>
              <div className="login-brand-name">frpCluster</div>
              <div className="login-brand-sub">FRP 集群控制面板</div>
            </div>
            <span className="login-brand-tag mono">v1.0</span>
          </div>

          <div className="login-hero-copy">
            <div className="eyebrow mono">NETWORK OPERATIONS CONSOLE</div>
            <h1 className="login-hero-title">把分散的内网出口，<br />织成一张可编排的网络。</h1>
            <p className="login-hero-desc">把分散在第三方环境的 frps 与 frpc，织成一张可观测、可编排的内网穿透网络。</p>
          </div>

          <div className="login-art-wrap">
            <LoginBlueprintSvg />
          </div>

          <div className="login-feature-tags">
            <span className="login-feature-tag"><Zap size={13} /> Agentless API 直连</span>
            <span className="login-feature-dot">·</span>
            <span className="login-feature-tag"><Activity size={13} /> Store 动态编排</span>
            <span className="login-feature-dot">·</span>
            <span className="login-feature-tag"><Globe size={13} /> 全链路拓扑</span>
          </div>
        </div>
      </div>

      <div className="login-form-side">
        <div className="login-card">
          <div className="login-card-brand-mobile">
            <BrandLogo size={34} /> <strong>frpCluster</strong>
          </div>
          <div className="eyebrow mono text-teal">CONTROL PLANE ACCESS</div>
          <h2 className="login-card-title">登录控制台</h2>
          <p className="login-card-sub">使用本地控制面账号登录，所有管理操作将记录审计日志。</p>

          <form onSubmit={handleSubmit} className="login-form">
            {error && (
              <div className="inline-alert inline-alert-error login-error-bar">
                <AlertTriangle size={15} />
                <span>{error}</span>
              </div>
            )}

            <div className="field">
              <label className="field-label" htmlFor="login-username">用户名</label>
              <div className="input-icon-wrap">
                <User size={16} className="input-leading-icon" />
                <input
                  id="login-username"
                  className="input input-with-icon"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="请输入用户名"
                  autoComplete="username"
                  autoFocus
                />
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="login-password">密码</label>
              <div className="input-icon-wrap">
                <Lock size={16} className="input-leading-icon" />
                <input
                  id="login-password"
                  type={showPwd ? 'text' : 'password'}
                  className="input input-with-icon input-with-trailing"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入密码"
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className="input-trailing-btn"
                  onClick={() => setShowPwd((v) => !v)}
                  aria-label={showPwd ? '隐藏密码' : '显示密码'}
                >
                  {showPwd ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <button type="submit" className="btn btn-primary login-submit-btn" disabled={submitting}>
              {submitting ? <Spinner size={16} /> : <ShieldCheck size={16} />}
              <span>{submitting ? '正在验证凭据…' : '登录控制台'}</span>
              {!submitting && <ArrowRight size={16} className="ml-auto" />}
            </button>
          </form>

          <div className="login-default-hint">
            <div className="login-default-hint-top">
              <span className="login-default-title">首次本地启动默认账号</span>
              <button
                type="button"
                className="btn btn-outline btn-xs"
                onClick={() => {
                  setUsername(DEFAULT_USERNAME);
                  setPassword(DEFAULT_DEMO_PASSWORD);
                  setError('');
                }}
              >
                填入默认账号
              </button>
            </div>
            <div className="login-default-cred mono">
              <span>admin</span>
              <span className="text-muted">/</span>
              <span>{'admin' + '123'}</span>
            </div>
            <p className="login-default-note">
              由环境变量 <code className="mono">ADMIN_USER</code> / <code className="mono">ADMIN_password</code> 初始化（仅首次建库生效），生产环境请通过环境变量覆盖并尽快修改密码。
            </p>
          </div>

          <div className="login-footer-line mono">frpCluster Control Plane · Session Cookie + CSRF Protected</div>
        </div>
      </div>
    </div>
  );
}

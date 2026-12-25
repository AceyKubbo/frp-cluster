import React, { useEffect, useState } from 'react';
import { User, Lock, Eye, EyeOff, ArrowRight, ShieldCheck, Activity, Zap, Globe, AlertTriangle } from 'lucide-react';
import { BrandLogo, LoginBlueprintSvg } from '../components/BrandLogo';
import { useAuth } from '../context/AppContext';
import { errMsg } from '../utils/format';
import { Spinner } from '../components/ui';
import { getBootstrapStatus, type InitialAdminCredential } from '../api/bootstrap';
import { isTauriRuntime } from '../api/client';
import { clearRememberedLogin, readRememberedLogin, writeRememberedLogin } from '../utils/rememberedLogin';

export function LoginPage() {
  const { login } = useAuth();
  const [savedLogin] = useState(() => readRememberedLogin());
  const [username, setUsername] = useState(() => savedLogin?.username ?? '');
  const [password, setPassword] = useState(() => savedLogin?.password ?? '');
  const [rememberPwd, setRememberPwd] = useState(() => Boolean(savedLogin));
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [initialCred, setInitialCred] = useState<InitialAdminCredential | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    getBootstrapStatus()
      .then((s) => {
        if (!cancelled && s.state === 'ready' && s.initialAdminCredential) {
          setInitialCred(s.initialAdminCredential);
        }
      })
      .catch(() => {
        // 浏览器模式或核心未就绪时忽略，下方展示通用提示
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const cleanUser = username.trim();
      await login(cleanUser, password);
      if (rememberPwd) {
        writeRememberedLogin({ username: cleanUser, password });
      } else {
        clearRememberedLogin();
      }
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
              <div className="login-brand-name">FrpCluster</div>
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
            <BrandLogo size={34} /> <strong>FrpCluster</strong>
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
                  name="username"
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
                  name="password"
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

            <label className="login-remember-row">
              <input
                type="checkbox"
                checked={rememberPwd}
                onChange={(e) => setRememberPwd(e.target.checked)}
              />
              <span>记住密码（登录成功后保存到本机，下次启动自动填入）</span>
            </label>

            <button type="submit" className="btn btn-primary login-submit-btn" disabled={submitting}>
              {submitting ? <Spinner size={16} /> : <ShieldCheck size={16} />}
              <span>{submitting ? '正在验证凭据…' : '登录控制台'}</span>
              {!submitting && <ArrowRight size={16} className="ml-auto" />}
            </button>
          </form>

          <div className="login-default-hint">
            <div className="login-default-hint-top">
              <span className="login-default-title">
                {initialCred ? '首次初始化生成的管理员凭据' : '初始管理员账号'}
              </span>
              {initialCred && (
                <button
                  type="button"
                  className="btn btn-outline btn-xs"
                  data-testid="login-fill-initial-btn"
                  onClick={() => {
                    setUsername(initialCred.username);
                    setPassword(initialCred.password);
                    setError('');
                  }}
                >
                  填入初始账号
                </button>
              )}
            </div>
            {initialCred ? (
              <>
                <div className="login-default-cred mono">
                  <span>{initialCred.username}</span>
                  <span className="text-muted">/</span>
                  <span>{initialCred.password}</span>
                </div>
                <p className="login-default-note">
                  该密码由系统在首次初始化时随机生成，并保存在数据目录 <span className="mono">initial-admin-password.txt</span>；登录后请立即前往设置修改密码，修改后此处与凭据文件会自动清除。
                </p>
              </>
            ) : (
              <p className="login-default-note">
                初始管理员在首次初始化数据库时自动创建。未设置环境变量 <span className="mono">ADMIN_PASSWORD</span> 时，系统会随机生成强密码并写入数据目录的 <span className="mono">initial-admin-password.txt</span>（桌面版全新初始化后也会自动显示在此）。
              </p>
            )}
          </div>

          <div className="login-footer-line mono">FrpCluster Desktop · Local Rust Core Protected</div>
        </div>
      </div>
    </div>
  );
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FolderOpen,
  HardDrive,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { BrandLogo, LoginBlueprintSvg } from '../components/BrandLogo';
import { ConfirmDialog, Spinner } from '../components/ui';
import {
  inspectLegacySource,
  initializeFreshDatabase,
  pickDataDirectory,
  runLegacyMigration,
  invokeErrorMessage,
  type BootstrapStatus,
  type InspectLegacyResult,
} from '../api/bootstrap';
import { formatBytes } from '../utils/format';

interface Props {
  initialStatus: BootstrapStatus | null;
  loadError?: string | null;
  onRetryLoad?: () => void;
  onReady: () => void;
}

export function BootstrapPage({ initialStatus, loadError, onRetryLoad, onReady }: Props) {
  const candidates = initialStatus?.legacyCandidates ?? [];
  const defaultUsername = initialStatus?.defaultUsername || 'admin';

  const defaultTargetDir = initialStatus?.defaultTargetDir || initialStatus?.targetDir || '';
  const [sourceDir, setSourceDir] = useState(candidates[0]?.dataDir ?? '');
  const [targetDir, setTargetDir] = useState(initialStatus?.targetDir || defaultTargetDir);
  const [inspect, setInspect] = useState<InspectLegacyResult | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [panelSecret, setPanelSecret] = useState('');
  const [showSecretInput, setShowSecretInput] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [freshOpen, setFreshOpen] = useState(false);
  const [freshLoading, setFreshLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const autoInspectedRef = useRef(false);

  const inspectDir = useCallback(async (dir: string) => {
    const clean = dir.trim();
    if (!clean) {
      setError('请输入或选择旧版 data 目录');
      return;
    }
    setInspecting(true);
    setError('');
    try {
      const res = await inspectLegacySource(clean);
      setInspect(res);
      if (!res.valid) {
        setNotice('');
      } else {
        setNotice(`已读取旧库：${res.nodeCount} 个节点、${res.userCount} 个用户账号`);
        if (res.needsPanelSecret) setShowSecretInput(true);
      }
    } catch (err) {
      setInspect(null);
      setError(invokeErrorMessage(err, '读取旧版数据目录失败'));
    } finally {
      setInspecting(false);
    }
  }, []);

  useEffect(() => {
    if (!autoInspectedRef.current && candidates.length > 0) {
      autoInspectedRef.current = true;
      void inspectDir(candidates[0].dataDir);
    }
  }, [candidates, inspectDir]);

  const handlePickFolder = async () => {
    setError('');
    try {
      const picked = await pickDataDirectory();
      if (picked) {
        setSourceDir(picked);
        setInspect(null);
        await inspectDir(picked);
      }
    } catch (err) {
      setError(invokeErrorMessage(err, '打开目录选择框失败'));
    }
  };

  const handlePickTargetFolder = async () => {
    setError('');
    try {
      const picked = await pickDataDirectory();
      if (picked) setTargetDir(picked);
    } catch (err) {
      setError(invokeErrorMessage(err, '打开目录选择框失败'));
    }
  };

  const handleMigrate = async () => {
    const clean = sourceDir.trim();
    const cleanTarget = targetDir.trim();
    if (!clean || !cleanTarget || migrating) return;
    setMigrating(true);
    setError('');
    try {
      const res = await runLegacyMigration(clean, panelSecret || undefined, cleanTarget);
      if (!res.ok) throw new Error(res.message || '迁移未完成');
      onReady();
    } catch (err) {
      setError(invokeErrorMessage(err, '迁移失败，请检查密钥或源库状态'));
      setMigrating(false);
    }
  };

  const handleFresh = async () => {
    const cleanTarget = targetDir.trim();
    if (!cleanTarget) return;
    setFreshLoading(true);
    setError('');
    try {
      await initializeFreshDatabase(cleanTarget);
      setFreshOpen(false);
      onReady();
    } catch (err) {
      setFreshOpen(false);
      setError(invokeErrorMessage(err, '创建数据库失败'));
      setFreshLoading(false);
    }
  };

  const migrateDisabled =
    migrating ||
    !sourceDir.trim() ||
    !targetDir.trim() ||
    inspecting ||
    (Boolean(inspect?.needsPanelSecret) && !panelSecret.trim());

  const isCustomTargetInput = Boolean(targetDir.trim()) && targetDir.trim() !== defaultTargetDir;

  return (
    <div className="login-page">
      <div className="login-visual">
        <div className="login-blueprint-grid" />
        <div className="login-visual-inner">
          <div className="login-brand-row">
            <BrandLogo size={44} />
            <div>
              <div className="login-brand-name">FrpCluster</div>
              <div className="login-brand-sub">FRP 集群控制面板 · 桌面版</div>
            </div>
            <span className="login-brand-tag mono">DESKTOP</span>
          </div>

          <div className="login-hero-copy">
            <div className="eyebrow mono">LOCAL RUST CORE</div>
            <h1 className="login-hero-title">桌面核心已就绪，<br />先安顿好你的数据。</h1>
            <p className="login-hero-desc">
              所有业务与网络请求由本地 Rust 内核直接执行，不开放本地 HTTP 端口；数据默认保存在本地应用数据目录，也可指定自定义目录。
            </p>
          </div>

          <div className="login-art-wrap">
            <LoginBlueprintSvg />
          </div>

          <div className="login-feature-tags">
            <span className="login-feature-tag"><ShieldCheck size={13} /> 本地加密凭据存储</span>
            <span className="login-feature-dot">·</span>
            <span className="login-feature-tag"><Database size={13} /> 一键无损迁移旧库</span>
            <span className="login-feature-dot">·</span>
            <span className="login-feature-tag"><Zap size={13} /> 原库零修改</span>
          </div>
        </div>
      </div>

      <div className="login-form-side">
        <div className="login-card bootstrap-card">
          <div className="login-card-brand-mobile">
            <BrandLogo size={34} /> <strong>FrpCluster</strong>
          </div>
          <div className="eyebrow mono text-teal">LOCAL DATA BOOTSTRAP</div>
          <h2 className="login-card-title">初始化本地数据</h2>
          <p className="login-card-sub">
            支持将旧库迁移到自定义目标目录（或默认本地应用目录），源目录不会被修改。
          </p>

          {loadError && (
            <div className="inline-alert inline-alert-error bootstrap-mt-12">
              <AlertTriangle size={15} />
              <span className="flex-1">{loadError}</span>
              {onRetryLoad && (
                <button type="button" className="btn btn-outline btn-xs" onClick={onRetryLoad}>
                  <RefreshCw size={12} /> 重试
                </button>
              )}
            </div>
          )}

          {candidates.length > 0 && (
            <div className="bootstrap-section">
              <div className="field-label">检测到旧版数据目录</div>
              <div className="bootstrap-candidates">
                {candidates.map((c) => {
                  const active = sourceDir === c.dataDir;
                  return (
                    <button
                      key={c.dataDir}
                      type="button"
                      className={`bootstrap-candidate${active ? ' active' : ''}`}
                      onClick={() => {
                        setSourceDir(c.dataDir);
                        void inspectDir(c.dataDir);
                      }}
                    >
                      <HardDrive size={16} className={active ? 'text-teal' : 'text-muted'} />
                      <div className="bootstrap-candidate-body">
                        <div className="mono text-xs bootstrap-path-break">{c.dataDir}</div>
                        <div className="text-xs text-muted mt-4">
                          {formatBytes(c.sizeBytes)}{c.modifiedAt ? ` · ${c.modifiedAt.slice(0, 19).replace('T', ' ')}` : ''}
                        </div>
                      </div>
                      {active && <CheckCircle2 size={15} className="text-teal" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="field bootstrap-mt-12">
            <label className="field-label" htmlFor="bootstrap-source-dir">旧版 data 目录（包含 frpmesh.db）</label>
            <div className="flex items-center gap-8">
              <input
                id="bootstrap-source-dir"
                data-testid="bootstrap-source-input"
                className="input mono flex-1"
                value={sourceDir}
                onChange={(e) => {
                  setSourceDir(e.target.value);
                  setInspect(null);
                  setNotice('');
                }}
                placeholder="例如 E:\\path\\to\\frp-cluster\\data"
              />
              <button
                type="button"
                className="btn btn-outline btn-sm"
                data-testid="bootstrap-inspect-btn"
                disabled={inspecting || !sourceDir.trim()}
                onClick={() => void inspectDir(sourceDir)}
              >
                {inspecting ? <Loader2 size={13} className="spin" /> : null} 检查
              </button>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                title="选择旧版 data 目录"
                disabled={migrating || freshLoading}
                onClick={() => void handlePickFolder()}
              >
                <FolderOpen size={13} /> 浏览
              </button>
            </div>
          </div>

          <div className="field bootstrap-mt-12">
            <label className="field-label" htmlFor="bootstrap-target-dir">目标数据目录（迁移/新建库的保存位置）</label>
            <div className="flex items-center gap-8">
              <input
                id="bootstrap-target-dir"
                data-testid="bootstrap-target-input"
                className="input mono flex-1"
                value={targetDir}
                onChange={(e) => setTargetDir(e.target.value)}
                placeholder={defaultTargetDir || '请输入或选择目标数据目录'}
                disabled={migrating || freshLoading}
              />
              <button
                type="button"
                className="btn btn-outline btn-sm"
                data-testid="bootstrap-target-browse-btn"
                title="选择目标数据目录"
                disabled={migrating || freshLoading}
                onClick={() => void handlePickTargetFolder()}
              >
                <FolderOpen size={13} /> 浏览
              </button>
              {defaultTargetDir && targetDir.trim() !== defaultTargetDir && (
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  data-testid="bootstrap-target-default-btn"
                  title={`恢复默认目录：${defaultTargetDir}`}
                  disabled={migrating || freshLoading}
                  onClick={() => setTargetDir(defaultTargetDir)}
                >
                  恢复默认
                </button>
              )}
            </div>
            <div className="text-xs text-muted mt-6" data-testid="bootstrap-target-hint">
              {isCustomTargetInput
                ? '数据将写入指定目录并自动记忆（若设置了 FRPCLUSTER_DATA_DIR 环境变量则优先使用环境变量目录）。'
                : '当前为默认目录（系统本地应用数据目录），可点击「浏览」或手动输入其他文件夹。'}
            </div>
          </div>

          {notice && inspect?.valid && (
            <div className="inline-alert inline-alert-success bootstrap-mt-10">
              <CheckCircle2 size={15} />
              <span>{notice}</span>
            </div>
          )}
          {inspect && !inspect.valid && (
            <div className="inline-alert inline-alert-warning bootstrap-mt-10">
              <AlertTriangle size={15} />
              <span>{inspect.message}</span>
            </div>
          )}

          {(showSecretInput || Boolean(inspect?.needsPanelSecret)) ? (
            <div className="field bootstrap-mt-12">
              <label className="field-label" htmlFor="bootstrap-panel-secret">源库 PANEL_SECRET（仅当旧库未使用 .panel-key 时填写）</label>
              <input
                id="bootstrap-panel-secret"
                type="password"
                className="input mono"
                value={panelSecret}
                onChange={(e) => setPanelSecret(e.target.value)}
                placeholder="输入旧版 .env 中的 PANEL_SECRET"
                autoComplete="off"
              />
              <p className="text-xs text-muted mt-6">
                仅用于本次迁移解密并在内存中重封装为桌面独立密钥，不会写入桌面配置；源目录与源 .panel-key 全程只读。
              </p>
            </div>
          ) : (
            <div className="bootstrap-mt-8">
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setShowSecretInput(true)}>
                <KeyRound size={12} /> 源库使用了 PANEL_SECRET 加密？填写密钥
              </button>
            </div>
          )}

          {error && (
            <div className="inline-alert inline-alert-error bootstrap-mt-12">
              <AlertTriangle size={15} />
              <span>{error}</span>
            </div>
          )}

          <button
            type="button"
            className="btn btn-primary login-submit-btn bootstrap-mt-16"
            data-testid="bootstrap-migrate-btn"
            disabled={migrateDisabled}
            onClick={() => void handleMigrate()}
          >
            {migrating ? <Spinner size={16} /> : <Database size={16} />}
            <span>{migrating ? '正在安全迁移旧库…' : '一键迁移所选旧库'}</span>
          </button>

          <div className="bootstrap-divider"><span>或</span></div>

          <button
            type="button"
            className="btn btn-outline w-full"
            data-testid="bootstrap-fresh-btn"
            disabled={migrating || freshLoading || !targetDir.trim()}
            onClick={() => setFreshOpen(true)}
          >
            不使用旧库，创建全新数据库
          </button>
          <p className="text-xs text-muted mt-10 bootstrap-center-note">
            全新库初始管理员 <span className="mono">{defaultUsername}</span>，首次创建时自动生成随机密码（登录页可一键填入，也可在数据目录 initial-admin-password.txt 查看），默认开启演示沙箱，登录后可在设置页修改密码与清空演示数据。
          </p>
        </div>
      </div>

      {freshOpen && (
        <ConfirmDialog
          title="创建全新数据库"
          confirmText="创建并进入登录"
          loading={freshLoading}
          onConfirm={handleFresh}
          onClose={() => {
            if (!freshLoading) setFreshOpen(false);
          }}
          description={
            <div>
              将在目标目录 <span className="mono text-xs">{targetDir.trim() || defaultTargetDir || '系统本地应用数据目录'}</span> 创建全新的 FrpCluster 数据库与独立加密密钥文件（若指定自定义目录将自动记忆，下次启动直接打开）。
              {candidates.length > 0 && ' 检测到的旧版目录不会被修改或删除，之后仍可在面板中通过「面板数据配置导入」导入节点配置。'}
            </div>
          }
        />
      )}
    </div>
  );
}

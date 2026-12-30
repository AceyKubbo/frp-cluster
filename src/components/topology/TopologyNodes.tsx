import React from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { Globe, Server, Monitor, Boxes, RefreshCw, Trash2 } from 'lucide-react';
import type { NodeStatus } from '../../../shared/types';
import { StatusDot } from '../ui';
import { formatBps, formatNumber } from '../../utils/format';

interface CardData {
  label: string;
  sublabel: string;
  status: NodeStatus;
  kind: string;
  badges: string[];
  ports: number[];
  metrics: {
    rateIn?: number;
    rateOut?: number;
    curConns?: number;
    proxyOnline?: number;
    proxyTotal?: number;
    clientCount?: number;
  };
  managed?: boolean;
  laneTitle?: string;
  laneSubtitle?: string;
  laneColor?: string;
  laneUnhealthy?: number;
  refId?: string;
  refreshing?: boolean;
  onRefreshNode?: (refId: string) => void;
  onRemoveNode?: (refId: string) => void;
}

function getData(props: NodeProps): CardData {
  return props.data as unknown as CardData;
}

function handles(showTarget = true, showSource = true) {
  return (
    <>
      {showTarget && <Handle type="target" position={Position.Left} className="topo-handle" />}
      {showSource && <Handle type="source" position={Position.Right} className="topo-handle" />}
    </>
  );
}

function NodeRefreshButton({ d }: { d: CardData }) {
  if (!d.refId || !d.onRefreshNode) return null;
  const refreshing = Boolean(d.refreshing);
  return (
    <button
      type="button"
      className="topo-node-refresh nodrag nopan"
      disabled={refreshing}
      title={refreshing ? '正在刷新节点数据…' : '刷新该节点数据'}
      aria-label={`刷新节点 ${d.label}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        d.onRefreshNode?.(String(d.refId));
      }}
    >
      <RefreshCw size={12} className={refreshing ? 'spin' : ''} />
    </button>
  );
}

function NodeRemoveButton({ d }: { d: CardData }) {
  if (!d.refId || !d.onRemoveNode) return null;
  return (
    <button
      type="button"
      className="topo-node-remove nodrag nopan"
      title={`移除节点 ${d.label}`}
      aria-label={`移除节点 ${d.label}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        d.onRemoveNode?.(String(d.refId));
      }}
    >
      <Trash2 size={12} />
    </button>
  );
}

export function LaneNode(props: NodeProps) {
  const d = getData(props);
  const color = d.laneColor || '#35d6c1';
  const unhealthy = d.laneUnhealthy || 0;
  return (
    <div className="topo-lane-card" style={{ ['--lane-color' as string]: color }}>
      <div className="topo-lane-header">
        <span className="topo-lane-color-bar" style={{ background: color }} />
        <span className="topo-lane-title">{d.laneTitle || d.label}</span>
        <span className="topo-lane-sub mono">{d.laneSubtitle}</span>
        <span className={`topo-lane-health ${unhealthy > 0 ? 'warn' : 'ok'}`}>
          {unhealthy > 0 ? `${unhealthy} 异常` : '运行正常'}
        </span>
      </div>
    </div>
  );
}

export function EntryNode(props: NodeProps) {
  const d = getData(props);
  const rate = (d.metrics.rateIn || 0) + (d.metrics.rateOut || 0);
  return (
    <div className={`topo-node-card topo-entry-card status-${d.status}`}>
      {handles(false, true)}
      <div className="topo-entry-top">
        <div className="topo-icon-box cyan"><Globe size={20} /></div>
        <div className="topo-title-col">
          <div className="topo-card-title">{d.label || '公网访问入口'}</div>
          <div className="topo-card-sub mono" title={d.sublabel}>{d.sublabel || '公网边界'}</div>
        </div>
        <StatusDot status={d.status} />
      </div>
      <div className="topo-entry-bar">
        <span className="topo-mini-label">入口流量</span>
        <span className="mono text-teal">{rate > 0 ? formatBps(rate) : 'Standby'}</span>
      </div>
    </div>
  );
}

export function FrpsNode(props: NodeProps) {
  const d = getData(props);
  const rateSum = (d.metrics.rateIn || 0) + (d.metrics.rateOut || 0);
  return (
    <div className={`topo-node-card topo-frps-card status-${d.status}`}>
      {handles(true, true)}
      <div className="topo-card-head">
        <div className="topo-icon-box cyan"><Server size={18} /></div>
        <div className="topo-title-col">
          <div className="topo-card-title" title={d.label}>{d.label}</div>
          <div className="topo-card-sub mono" title={d.sublabel}>{d.sublabel}</div>
        </div>
        <NodeRefreshButton d={d} />
        <NodeRemoveButton d={d} />
        <StatusDot status={d.status} />
      </div>
      <div className="topo-frps-metrics">
        <div className="tfm-cell">
          <span className="tfm-label">客户端</span>
          <span className="tfm-val mono">{formatNumber(d.metrics.clientCount)}</span>
        </div>
        <div className="tfm-cell">
          <span className="tfm-label">隧道</span>
          <span className="tfm-val mono">{formatNumber(d.metrics.proxyOnline)}<span className="text-muted">/{formatNumber(d.metrics.proxyTotal)}</span></span>
        </div>
        <div className="tfm-cell">
          <span className="tfm-label">速率</span>
          <span className="tfm-val mono" style={{ fontSize: 11 }}>{formatBps(rateSum).replace('/s', '')}</span>
        </div>
      </div>
    </div>
  );
}

export function FrpcNode(props: NodeProps) {
  const d = getData(props);
  const unmanaged = d.managed === false;
  return (
    <div className={`topo-node-card topo-frpc-card status-${d.status}${unmanaged ? ' unmanaged' : ''}`}>
      {handles(true, true)}
      <div className="topo-card-head">
        <div className={`topo-icon-box ${unmanaged ? 'amber' : 'blue'}`}><Monitor size={16} /></div>
        <div className="topo-title-col">
          <div className="topo-card-title" title={d.label}>{d.label}</div>
          <div className="topo-card-sub mono" title={d.sublabel}>{d.sublabel}</div>
        </div>
        <NodeRefreshButton d={d} />
        <NodeRemoveButton d={d} />
        {unmanaged ? <span className="topo-unmanaged-pill">未直管</span> : <StatusDot status={d.status} />}
      </div>
      <div className="topo-frpc-foot">
        <span className="topo-foot-stat mono">
          隧道 <strong className={d.metrics.proxyOnline !== d.metrics.proxyTotal ? 'text-amber' : 'text-teal'}>{formatNumber(d.metrics.proxyOnline)}</strong>
          <span className="text-muted">/{formatNumber(d.metrics.proxyTotal)}</span>
        </span>
        {d.ports && d.ports.length > 0 ? (
          <span className="topo-port-inline mono">:{d.ports.slice(0, 3).join(' :')}{d.ports.length > 3 ? '…' : ''}</span>
        ) : (
          <span className="topo-port-inline text-muted">{unmanaged ? 'frps 发现' : '已直管'}</span>
        )}
      </div>
    </div>
  );
}

export function ServiceNode(props: NodeProps) {
  const d = getData(props);
  const ports = d.ports || [];
  return (
    <div className={`topo-node-card topo-service-card status-${d.status}`}>
      {handles(true, false)}
      <div className="topo-service-top">
        <Boxes size={16} className="text-teal" />
        <span className="topo-service-title" title={d.label}>{d.label}</span>
      </div>
      <div className="topo-service-sub mono" title={d.sublabel}>{d.sublabel || '内网端口映射'}</div>
      {ports.length > 0 && (
        <div className="topo-service-chips">
          {ports.slice(0, 3).map((p) => <span key={p} className="topo-port-chip mono">:{p}</span>)}
          {ports.length > 3 && <span className="topo-port-more mono">+{ports.length - 3}</span>}
        </div>
      )}
    </div>
  );
}

export const nodeTypes = {
  lane: LaneNode,
  entry: EntryNode,
  frps: FrpsNode,
  frpc: FrpcNode,
  service: ServiceNode,
};

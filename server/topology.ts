import type { DatabaseSync } from 'node:sqlite';
import type {
  ClientInfoDto,
  NodeDto,
  NodeStatus,
  ProxyDto,
  VisitorDto,
  TopologyEdge,
  TopologyGraph,
  TopologyLane,
  TopologyNode,
} from '../shared/types.js';
import { allSql, getNodeStateRow, jsonParse, listClustersDto, listNodeDtos } from './db.js';
import { isProxyOnlineStatus } from './frp/adapter.js';
import { pick, toNumber } from './frp/httpClient.js';
import {
  matchClientProxies,
  resolveExclusiveCrossMatches,
  resolveFrpcAdminEndpoint,
} from '../shared/frpcAdmin.js';

interface NodeBundle {
  node: NodeDto;
  proxies: ProxyDto[];
  visitors: VisitorDto[];
  clients: ClientInfoDto[];
  serverInfo: Record<string, unknown> | null;
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return String(endpoint || '').replace(/^[^:]+:\/\//, '').split(':')[0].split('/')[0];
  }
}

function shortRate(bps: number): string {
  const n = Number(bps || 0);
  if (n <= 0) return '0 KB/s';
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB/s`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(n / 1024))} KB/s`;
}

function safeIdPart(value: string): string {
  return String(value || 'item').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 72) || 'item';
}

function worstStatus(a: NodeStatus, b: NodeStatus): NodeStatus {
  const rank: Record<NodeStatus, number> = { online: 0, unknown: 1, degraded: 2, offline: 3 };
  return rank[a] >= rank[b] ? a : b;
}

function clientStatus(c: ClientInfoDto, frpsStatus: NodeStatus): NodeStatus {
  if (!c.online) return 'offline';
  return frpsStatus === 'offline' ? 'offline' : 'online';
}

function portsOfProxies(proxies: ProxyDto[]): number[] {
  const set = new Set<number>();
  for (const p of proxies) {
    const rp = toNumber(p.remotePort, 0);
    if (rp > 0) set.add(rp);
    if (set.size >= 16) break;
  }
  return Array.from(set);
}

function uniqueStrings(items: string[], max = 6): string[] {
  return Array.from(new Set(items.filter(Boolean))).slice(0, max);
}

export function buildTopologyGraph(db: DatabaseSync): TopologyGraph {
  // 预热一次批量查询，避免节点逐个查询状态时产生 N+1 查询
  const stateRows = allSql<any>(db, 'SELECT * FROM node_states');
  const stateMap = new Map<string, any>();
  for (const r of stateRows) stateMap.set(r.node_id, r);

  const allNodes = listNodeDtos(db);
  const bundles = new Map<string, NodeBundle>();
  for (const n of allNodes) {
    const s = stateMap.get(n.id) || getNodeStateRow(db, n.id) || {};
    bundles.set(n.id, {
      node: n,
      proxies: jsonParse<ProxyDto[]>(s.proxies_json, []),
      visitors: jsonParse<VisitorDto[]>(s.visitors_json || '[]', []),
      clients: jsonParse<ClientInfoDto[]>(s.clients_json, []),
      serverInfo: s.server_info_json ? jsonParse<Record<string, unknown> | null>(s.server_info_json, null) : null,
    });
  }

  const allClusters = listClustersDto(db);
  const clusters = allClusters.filter((c) => allNodes.some((n) => n.clusterId === c.id));

  const frpsNodes = allNodes.filter((n) => n.kind === 'frps');
  const frpcNodes = allNodes.filter((n) => n.kind === 'frpc');

  const lanes: TopologyLane[] = [];
  const graphNodes: TopologyNode[] = [];
  const graphEdges: TopologyEdge[] = [];
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();

  const addNode = (n: TopologyNode) => {
    if (nodeIds.has(n.id)) return;
    nodeIds.add(n.id);
    graphNodes.push(n);
  };
  const addEdge = (e: TopologyEdge) => {
    if (edgeIds.has(e.id) || !nodeIds.has(e.source) || !nodeIds.has(e.target)) return;
    edgeIds.add(e.id);
    graphEdges.push(e);
  };

  // 计算每个纳管 frpc 的上游 frps
  const upstreamByFrpc = new Map<string, NodeDto | null>();
  const resolveUpstream = (frpc: NodeDto): NodeDto | null => {
    if (upstreamByFrpc.has(frpc.id)) return upstreamByFrpc.get(frpc.id)!;
    let found: NodeDto | null = null;

    if (frpc.upstreamNodeId) {
      found = frpsNodes.find((f) => f.id === frpc.upstreamNodeId) || null;
    }

    if (!found && frpc.serverAddr) {
      const port = frpc.serverPort || 7000;
      const candidates = frpsNodes.filter((f) => {
        const b = bundles.get(f.id);
        const fPort = toNumber(pick(b?.serverInfo, 'bindPort', 'bind_port'), f.serverPort || 7000);
        const fHost = endpointHost(f.endpoint);
        const addrMatch = f.serverAddr === frpc.serverAddr || fHost === frpc.serverAddr || (b?.serverInfo && pick(b.serverInfo, 'serverAddr') === frpc.serverAddr);
        return addrMatch && fPort === port;
      });
      if (candidates.length === 1) found = candidates[0];
      else if (candidates.length > 1) found = candidates.find((c) => c.clusterId === frpc.clusterId) || candidates[0];
    }

    if (!found && frpc.clientId) {
      const reporting = frpsNodes.filter((f) => {
        const b = bundles.get(f.id);
        return b?.clients.some((c) => c.clientID === frpc.clientId || c.key === frpc.clientId);
      });
      if (reporting.length === 1) found = reporting[0];
      else if (reporting.length > 1) found = reporting.find((r) => r.clusterId === frpc.clusterId) || reporting[0];
    }

    if (!found) {
      const sameCluster = frpsNodes.filter((f) => f.clusterId === frpc.clusterId);
      if (sameCluster.length === 1) found = sameCluster[0];
      else if (sameCluster.length > 1) {
        const port = frpc.serverPort || 7000;
        found =
          sameCluster.find((f) => toNumber(f.serverPort, 7000) === port) ||
          sameCluster.find((f) => f.status === 'online') ||
          sameCluster[0];
      }
    }

    upstreamByFrpc.set(frpc.id, found);
    return found;
  };

  for (const frpc of frpcNodes) resolveUpstream(frpc);

  // 每个有节点的分组（含默认资源池）形成一条拓扑泳道
  const graphIdByFrpcId = new Map<string, string>();

  for (const cluster of clusters) {
    const clusterFrps = frpsNodes.filter((f) => f.clusterId === cluster.id);
    const clusterManagedFrpc = frpcNodes.filter((f) => f.clusterId === cluster.id);
    if (clusterFrps.length === 0 && clusterManagedFrpc.length === 0 && !allNodes.some((n) => n.clusterId === cluster.id)) {
      continue;
    }

    const laneId = `lane-${cluster.id}`;
    lanes.push({
      id: laneId,
      clusterId: cluster.id,
      title: cluster.name,
      subtitle: cluster.isDefault ? '未分组节点统一资源池' : (cluster.description || '自定义分组'),
      environment: '',
      color: cluster.color,
      nodeCount: 0,
      unhealthyCount: 0,
    });

    // 泳道公网入口节点
    let entryStatus: NodeStatus = 'unknown';
    if (clusterFrps.length > 0) {
      entryStatus = clusterFrps.some((f) => f.status === 'online')
        ? 'online'
        : clusterFrps.some((f) => f.status === 'degraded')
          ? 'degraded'
          : 'offline';
    }
    const entryId = `entry-${cluster.id}`;
    const entryPorts = uniqueStrings(
      clusterFrps.map((f) => String(toNumber(pick(bundles.get(f.id)?.serverInfo, 'bindPort', 'bind_port'), f.serverPort || 7000))),
    ).map(Number).filter((p) => p > 0);
    addNode({
      id: entryId,
      kind: 'entry',
      laneId,
      clusterId: cluster.id,
      label: '公网访问入口',
      sublabel: '外部业务访问',
      status: entryStatus,
      managed: true,
      badges: [`${clusterFrps.length} frps`],
      ports: entryPorts.slice(0, 6),
      metrics: {
        rateIn: clusterFrps.reduce((s, f) => s + (f.summary.rateIn || 0), 0),
        rateOut: clusterFrps.reduce((s, f) => s + (f.summary.rateOut || 0), 0),
        curConns: clusterFrps.reduce((s, f) => s + (f.summary.curConns || 0), 0),
      },
    });

    // 纳管 frps 节点
    for (const f of clusterFrps) {
      const b = bundles.get(f.id)!;
      const bindPort = toNumber(pick(b.serverInfo, 'bindPort', 'bind_port'), f.serverPort || 7000);
      const ports = uniqueStrings(
        [
          bindPort,
          toNumber(pick(b.serverInfo, 'vhostHTTPPort', 'vhost_http_port'), 0),
          toNumber(pick(b.serverInfo, 'vhostHTTPSPort', 'vhost_https_port'), 0),
        ]
          .filter((p) => p > 0)
          .map(String),
      ).map(Number);
      const frpsGraphId = `node-${f.id}`;
      addNode({
        id: frpsGraphId,
        kind: 'frps',
        laneId,
        clusterId: cluster.id,
        label: f.name,
        sublabel: `${bindPort ? `bind :${bindPort}` : f.endpoint}${f.version ? ` · ${f.version.replace(/^v/, '')}` : ''}`,
        status: f.status,
        managed: true,
        refId: f.id,
        badges: uniqueStrings([...(f.capabilities.ssh ? ['SSH'] : []), ...f.tags]),
        ports,
        metrics: {
          rateIn: f.summary.rateIn,
          rateOut: f.summary.rateOut,
          curConns: f.summary.curConns,
          clientCount: f.summary.onlineClientCount || f.summary.clientCount,
          proxyOnline: f.summary.proxyOnline,
          proxyTotal: f.summary.proxyTotal,
        },
        proxies: b.proxies.slice(0, 50),
        metadata: { bindPort, endpoint: f.endpoint, isDemo: f.isDemo, sshEnabled: f.sshEnabled },
      });
      addEdge({
        id: `e-entry-${f.id}`,
        source: entryId,
        target: frpsGraphId,
        label: `${bindPort ? ':' + bindPort + ' · ' : ''}↓ ${shortRate(f.summary.rateIn)}`,
        status: f.status,
      });
    }
  }

  // 若某 frpc 的上游 frps 属于其他分组，则放入上游所在泳道，保证真实 frps→frpc 链路在同一泳道内呈现
  const laneClusterByFrpsId = new Map<string, string>();
  for (const f of frpsNodes) laneClusterByFrpsId.set(f.id, f.clusterId);

  const connectedPairs = new Set<string>();
  const linkedFrpcTargets = new Set<string>();
  const linkFrpsToFrpc = (frpsId: string, targetGraphNodeId: string, status: NodeStatus, label: string, proxyType?: string) => {
    const pairKey = `${frpsId}->${targetGraphNodeId}`;
    // 一个 frpc 只能有一个上游 frps：即使匹配结果异常也绝不画出两个 frps 指向同一个 frpc
    if (connectedPairs.has(pairKey) || linkedFrpcTargets.has(targetGraphNodeId)) return;
    connectedPairs.add(pairKey);
    linkedFrpcTargets.add(targetGraphNodeId);
    addEdge({
      id: `e-tun-${safeIdPart(frpsId)}-${safeIdPart(targetGraphNodeId)}`,
      source: `node-${frpsId}`,
      target: targetGraphNodeId,
      label,
      status,
      proxyType,
    });
  };

  // 1) 先基于各 frps 的 clients 列表创建未纳管发现的客户端，并连接已匹配的纳管 frpc
  const managedProxiesById: Record<string, ProxyDto[]> = {};
  for (const m of frpcNodes) managedProxiesById[m.id] = bundles.get(m.id)?.proxies || [];

  // 已纳管 frpc 的严格上游 frps：只看 upstreamNodeId 或精确 serverAddr(+serverPort) 命中，不含同分组兜底
  const frpsIdSet = new Set(frpsNodes.map((f) => f.id));
  const managedUpstreamFrpsById: Record<string, string> = {};
  for (const m of frpcNodes) {
    if (m.upstreamNodeId && frpsIdSet.has(m.upstreamNodeId)) {
      managedUpstreamFrpsById[m.id] = m.upstreamNodeId;
      continue;
    }
    if (m.serverAddr) {
      const port = m.serverPort || 7000;
      const cands = frpsNodes.filter((f) => {
        const b = bundles.get(f.id);
        const fPort = toNumber(pick(b?.serverInfo, 'bindPort', 'bind_port'), f.serverPort || 7000);
        const fHost = endpointHost(f.endpoint);
        const siAddr = pick(b?.serverInfo, 'serverAddr', 'server_addr');
        const addrMatch =
          f.serverAddr === m.serverAddr ||
          fHost === m.serverAddr ||
          (typeof siAddr === 'string' && siAddr === m.serverAddr);
        return addrMatch && fPort === port;
      });
      if (cands.length === 1) managedUpstreamFrpsById[m.id] = cands[0].id;
    }
  }

  // 批量解析每个 (frps, client) 的纳管匹配：规则 1–3 优先，规则 4 交叉匹配独占分配
  // （一个已纳管 frpc 至多对应一个 frps 客户端，避免同一 frps 上不同 frpc 或跨 frps 被合并）
  const crossMatchRequests: Array<{
    key: string;
    client: ClientInfoDto;
    opts: {
      frpsId: string;
      clusterId: string;
      candidateEndpoints: string[];
      matchedProxies: ProxyDto[];
      managedProxies: Record<string, ProxyDto[]>;
      frpsProxies: ProxyDto[];
      frpsHosts: string[];
      managedUpstreamFrps: Record<string, string>;
    };
  }> = [];
  for (let fi = 0; fi < frpsNodes.length; fi++) {
    const f = frpsNodes[fi];
    const fb = bundles.get(f.id)!;
    for (let ci = 0; ci < fb.clients.length; ci++) {
      const c = fb.clients[ci];
      const rel = matchClientProxies(fb.proxies, c);
      const admin = resolveFrpcAdminEndpoint({
        client: c,
        matchedProxies: rel,
        frpsEndpoint: f.endpoint,
        frpsServerAddr: f.serverAddr,
        serverInfo: fb.serverInfo,
        webServerPort: 7400,
      });
      crossMatchRequests.push({
        key: `${fi}:${ci}`,
        client: c,
        opts: {
          frpsId: f.id,
          clusterId: f.clusterId,
          candidateEndpoints: [...admin.adminCandidates.map((x) => x.endpoint), ...(admin.lanEndpoint ? [admin.lanEndpoint] : [])],
          matchedProxies: rel,
          managedProxies: managedProxiesById,
          frpsProxies: fb.proxies,
          frpsHosts: [f.serverAddr, f.endpoint, admin.frpsHost, fb.serverInfo?.serverAddr, fb.serverInfo?.server_addr].filter(Boolean) as string[],
          managedUpstreamFrps: managedUpstreamFrpsById,
        },
      });
    }
  }
  const crossMatchResults = resolveExclusiveCrossMatches(frpcNodes, crossMatchRequests);

  for (let fi = 0; fi < frpsNodes.length; fi++) {
    const f = frpsNodes[fi];
    const fb = bundles.get(f.id)!;
    const laneId = `lane-${f.clusterId}`;
    const matchedFrpcForClient = new Map<string, string>();

    for (let ci = 0; ci < fb.clients.length; ci++) {
      const c = fb.clients[ci];
      const rel = matchClientProxies(fb.proxies, c);
      const admin = resolveFrpcAdminEndpoint({
        client: c,
        matchedProxies: rel,
        frpsEndpoint: f.endpoint,
        frpsServerAddr: f.serverAddr,
        serverInfo: fb.serverInfo,
        webServerPort: 7400,
      });
      const matchedManaged = crossMatchResults[`${fi}:${ci}`] || null;

      if (matchedManaged) {
        matchedFrpcForClient.set(c.key || c.clientID, matchedManaged.id);
        const mBundle = bundles.get(matchedManaged.id)!;
        const frpcGraphId = `node-${matchedManaged.id}`;
        const clientMeta = {
          ...frpcGraphIdMetadata(mBundle, matchedManaged),
          clientID: c.clientID || matchedManaged.clientId,
          clientIP: c.clientIP,
          hostname: c.hostname || matchedManaged.name,
          user: c.user,
          wireProtocol: c.wireProtocol,
        };
        addNode({
          id: frpcGraphId,
          kind: 'frpc',
          laneId: laneId,
          clusterId: f.clusterId,
          label: matchedManaged.name,
          sublabel: c.clientID ? `${c.clientID}${c.clientIP ? ` · ${c.clientIP}` : ''}` : matchedManaged.endpoint,
          status: worstStatus(matchedManaged.status, clientStatus(c, f.status)),
          managed: true,
          refId: matchedManaged.id,
          badges: uniqueStrings([
            ...(matchedManaged.capabilities.store ? ['Store'] : []),
            ...(mBundle.visitors.length ? [`Visitor ${mBundle.visitors.length}`] : []),
            ...matchedManaged.tags,
          ]),
          ports: portsOfProxies(mBundle.proxies),
          metrics: {
            rateIn: matchedManaged.summary.rateIn,
            rateOut: matchedManaged.summary.rateOut,
            curConns: matchedManaged.summary.curConns,
            proxyOnline: matchedManaged.summary.proxyOnline,
            proxyTotal: matchedManaged.summary.proxyTotal,
          },
          proxies: mBundle.proxies.slice(0, 50),
          visitors: mBundle.visitors.slice(0, 50),
          metadata: { ...clientMeta, visitorCount: mBundle.visitors.length },
        });
        graphIdByFrpcId.set(matchedManaged.id, frpcGraphId);
        const rel = mBundle.proxies.length ? mBundle.proxies : matchClientProxies(fb.proxies, c);
        linkFrpsToFrpc(f.id, frpcGraphId, worstStatus(f.status, clientStatus(c, f.status)), `${rel.length} 条隧道`);
      } else {
        const discId = `disc-${f.id}-${safeIdPart(c.clientID || c.key || c.hostname || c.user || 'client')}`;
        const rports = portsOfProxies(rel);
        const st = clientStatus(c, f.status);
        addNode({
          id: discId,
          kind: 'frpc',
          laneId,
          clusterId: f.clusterId,
          label: c.clientID || c.hostname || c.user || '未命名客户端',
          sublabel: c.clientIP || c.hostname || '由 frps 客户端列表上报',
          status: st,
          managed: false,
          badges: uniqueStrings([
            ...(c.wireProtocol ? [String(c.wireProtocol).toUpperCase()] : []),
            '未直管',
            ...(admin.viaFrps ? ['隧道可直连'] : []),
            ...(admin.lanEndpoint ? ['局域网可试'] : []),
          ]),
          ports: rports,
          metrics: {
            proxyOnline: rel.filter((p) => isProxyOnlineStatus(p.status)).length,
            proxyTotal: rel.length || undefined,
            curConns: rel.reduce((s, p) => s + (p.curConns || 0), 0),
          },
          proxies: rel.slice(0, 50),
          metadata: {
            clientID: c.clientID,
            clientIP: c.clientIP,
            hostname: c.hostname,
            user: c.user,
            version: c.version,
            wireProtocol: c.wireProtocol,
            online: c.online,
            upstreamNodeId: f.id,
            upstreamName: f.name,
            suggestedEndpoint: admin.suggestedEndpoint,
            lanEndpoint: admin.lanEndpoint,
            viaFrps: admin.viaFrps,
            adoptNote: admin.adoptNote,
            adminCandidates: admin.adminCandidates,
          },
        });
        linkFrpsToFrpc(f.id, discId, st, `${rel.length} 条隧道`);
      }
    }

    // 若 frps 没有 /api/clients（老版本），从代理 clientId 字段补充发现的客户端
    const knownClientIds = new Set(fb.clients.map((c) => c.clientID || c.key));
    const proxyOnlyClientIds = uniqueStrings(
      fb.proxies.map((p) => p.clientId || '').filter((cid) => cid && !knownClientIds.has(cid)),
      200,
    );
    for (const cid of proxyOnlyClientIds) {
      const isManagedCid = frpcNodes.some((m) => m.clientId === cid);
      if (isManagedCid) continue;
      const discId = `disc-${f.id}-${safeIdPart(cid)}`;
      const rel = fb.proxies.filter((p) => p.clientId === cid);
      const st: NodeStatus = rel.some((p) => isProxyOnlineStatus(p.status)) ? 'online' : 'offline';
      const admin = resolveFrpcAdminEndpoint({
        client: { clientID: cid, key: cid, online: st !== 'offline' },
        matchedProxies: rel,
        frpsEndpoint: f.endpoint,
        frpsServerAddr: f.serverAddr,
        serverInfo: fb.serverInfo,
        webServerPort: 7400,
      });
      addNode({
        id: discId,
        kind: 'frpc',
        laneId,
        clusterId: f.clusterId,
        label: cid,
        sublabel: '由 frps 代理统计推导',
        status: st,
        managed: false,
        badges: uniqueStrings(['未直管', ...(admin.viaFrps ? ['隧道可直连'] : []), ...(admin.lanEndpoint ? ['局域网可试'] : [])]),
        ports: portsOfProxies(rel),
        metrics: { proxyOnline: rel.filter((p) => isProxyOnlineStatus(p.status)).length, proxyTotal: rel.length },
        proxies: rel.slice(0, 50),
        metadata: {
          clientID: cid,
          upstreamNodeId: f.id,
          upstreamName: f.name,
          suggestedEndpoint: admin.suggestedEndpoint,
          lanEndpoint: admin.lanEndpoint,
          viaFrps: admin.viaFrps,
          adoptNote: admin.adoptNote,
          adminCandidates: admin.adminCandidates,
        },
      });
      linkFrpsToFrpc(f.id, discId, st, `${rel.length} 条隧道`);
    }
  }

  // 2) 为尚未上图的纳管 frpc 补节点与上游连接（确保所有纳管 frpc 都在图中）
  for (const m of frpcNodes) {
    const b = bundles.get(m.id)!;
    const upstream = upstreamByFrpc.get(m.id) || null;
    const targetClusterId = upstream ? upstream.clusterId : m.clusterId;
    const laneId = `lane-${targetClusterId}`;
    // 若该 lane 不在 lanes（例如上游所在分组），补建 lane
    if (!lanes.some((l) => l.id === laneId)) {
      const owner = allClusters.find((c) => c.id === targetClusterId);
      lanes.push({
        id: laneId,
        clusterId: targetClusterId,
        title: owner?.name || m.clusterName || '关联分组',
        subtitle: owner?.isDefault ? '未分组节点统一资源池' : (owner?.description || ''),
        environment: '',
        color: owner?.color || m.clusterColor || '#35d6c1',
        nodeCount: 0,
        unhealthyCount: 0,
      });
    }
    const frpcGraphId = graphIdByFrpcId.get(m.id) || `node-${m.id}`;
    if (!nodeIds.has(frpcGraphId)) {
      addNode({
        id: frpcGraphId,
        kind: 'frpc',
        laneId,
        clusterId: targetClusterId,
        label: m.name,
        sublabel: m.clientId || m.serverAddr ? `${m.clientId || m.name} · ${m.serverAddr || m.serverPort || ''}` : m.endpoint,
        status: m.status,
        managed: true,
        refId: m.id,
        badges: uniqueStrings([
          ...(m.capabilities.store ? ['Store'] : []),
          ...(b.visitors.length ? [`Visitor ${b.visitors.length}`] : []),
          ...m.tags,
        ]),
        ports: portsOfProxies(b.proxies),
        metrics: {
          rateIn: m.summary.rateIn,
          rateOut: m.summary.rateOut,
          curConns: m.summary.curConns,
          proxyOnline: m.summary.proxyOnline,
          proxyTotal: m.summary.proxyTotal,
        },
        proxies: b.proxies.slice(0, 50),
        visitors: b.visitors.slice(0, 50),
        metadata: { ...frpcGraphIdMetadata(b, m), visitorCount: b.visitors.length },
      });
      graphIdByFrpcId.set(m.id, frpcGraphId);
    }

    const alreadyLinked = linkedFrpcTargets.has(frpcGraphId);
    if (!alreadyLinked && upstream) {
      const rel = b.proxies.length
        ? b.proxies
        : fbProxiesForManaged(bundles.get(upstream.id)?.proxies || [], m);
      linkFrpsToFrpc(upstream.id, frpcGraphId, worstStatus(upstream.status, m.status), `${rel.length} 条隧道`);
    }
  }

  // 3) 为每个 frpc 图节点挂载聚合内网服务节点
  const frpcGraphNodes = graphNodes.filter((n) => n.kind === 'frpc');
  for (const fn of frpcGraphNodes) {
    let serviceProxies: ProxyDto[] = fn.proxies || [];
    const laneFrpsIds = graphEdges
      .filter((e) => e.target === fn.id && fn.laneId && nodeIds.has(e.source))
      .map((e) => e.source.replace(/^node-/, ''));
    if (serviceProxies.length === 0 && laneFrpsIds.length > 0) {
      const frpsProxies = bundles.get(laneFrpsIds[0])?.proxies || [];
      const cid = String(fn.metadata?.clientID || fn.metadata?.clientId || '');
      if (cid) serviceProxies = frpsProxies.filter((p) => p.clientId === cid);
    }

    const portList = portsOfProxies(serviceProxies).slice(0, 8);
    const protoCounts: Record<string, number> = {};
    for (const p of serviceProxies) {
      const t = (p.type || 'tcp').toUpperCase();
      protoCounts[t] = (protoCounts[t] || 0) + 1;
    }
    const protoBadges = Object.entries(protoCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([t, c]) => `${t} ${c}`);
    const localPortList = Array.from(
      new Set(serviceProxies.map((p) => toNumber(p.localPort, 0)).filter((n) => n > 0)),
    ).slice(0, 4);

    const onlineCount = serviceProxies.filter((p) => isProxyOnlineStatus(p.status)).length;
    const hasErr = serviceProxies.some((p) => (p.err && p.err.trim()) || /error/i.test(p.status || ''));
    const svcStatus: NodeStatus =
      fn.status === 'offline'
        ? 'offline'
        : hasErr
          ? 'degraded'
          : fn.status === 'degraded' && serviceProxies.length === 0
            ? 'degraded'
            : serviceProxies.length > 0 && onlineCount === 0
              ? 'degraded'
              : 'online';

    const svcId = `svc-${fn.id}`;
    addNode({
      id: svcId,
      kind: 'service',
      laneId: fn.laneId,
      clusterId: fn.clusterId,
      label: `${serviceProxies.length} 个内网映射`,
      sublabel: portList.length
        ? portList.slice(0, 4).map((p) => `:${p}`).join(' · ')
        : serviceProxies[0]?.customDomains?.[0] ||
          (serviceProxies[0]?.remoteAddr && serviceProxies[0].remoteAddr !== `:${toNumber(serviceProxies[0]?.remotePort, 0)}`
            ? serviceProxies[0].remoteAddr
            : '') ||
          (localPortList.length ? `本地 :${localPortList.slice(0, 3).join(' · :')}（加密）` : '') ||
          (serviceProxies.length ? 'STCP/加密访问' : '无活跃端口映射'),
      status: svcStatus,
      managed: fn.managed,
      refId: fn.refId,
      badges: protoBadges,
      ports: portList,
      metrics: { proxyOnline: onlineCount, proxyTotal: serviceProxies.length },
      proxies: serviceProxies.slice(0, 50),
      metadata: { parentNodeId: fn.id },
    });
    addEdge({
      id: `e-svc-${safeIdPart(fn.id)}`,
      source: fn.id,
      target: svcId,
      label: `${serviceProxies.length} 隧道`,
      status: svcStatus,
    });
  }

  // 汇总每个泳道统计
  for (const lane of lanes) {
    const members = graphNodes.filter((n) => n.laneId === lane.id && (n.kind === 'frps' || n.kind === 'frpc'));
    lane.nodeCount = members.length;
    lane.unhealthyCount = members.filter((n) => n.status === 'offline' || n.status === 'degraded').length;
  }

  // 修正 lane 元数据 unhealthyCount 为全图准确值
  const summary = {
    clusters: lanes.length,
    frps: graphNodes.filter((n) => n.kind === 'frps').length,
    frpc: graphNodes.filter((n) => n.kind === 'frpc').length,
    discoveredOnly: graphNodes.filter((n) => n.kind === 'frpc' && !n.managed).length,
    tunnels: graphEdges.filter((e) => graphNodes.find((n) => n.id === e.source)?.kind === 'frps' && graphNodes.find((n) => n.id === e.target)?.kind === 'frpc').length,
    unhealthy: graphNodes.filter((n) => (n.kind === 'frps' || n.kind === 'frpc') && (n.status === 'offline' || n.status === 'degraded')).length,
  };

  return { generatedAt: new Date().toISOString(), lanes, nodes: graphNodes, edges: graphEdges, summary };
}

function fbProxiesForManaged(frpsProxies: ProxyDto[], frpc: NodeDto): ProxyDto[] {
  if (frpc.clientId) {
    const m = frpsProxies.filter((p) => p.clientId === frpc.clientId);
    if (m.length) return m;
  }
  return [];
}

function frpcGraphIdMetadata(b: { node: NodeDto; serverInfo: Record<string, unknown> | null }, m: NodeDto): Record<string, string | number | boolean | null> {
  return {
    clientID: m.clientId || '',
    clientId: m.clientId || '',
    serverAddr: m.serverAddr || '',
    serverPort: m.serverPort,
    endpoint: m.endpoint,
    upstreamNodeId: m.upstreamNodeId || '',
    isDemo: m.isDemo,
  };
}

import React from 'react';
import { getBezierPath, BaseEdge, EdgeLabelRenderer, type EdgeProps } from '@xyflow/react';

interface EdgeData {
  label?: string;
  status?: string;
  showLabel?: boolean;
  dimmed?: boolean;
  animatedFlow?: boolean;
  highlight?: boolean;
  proxyType?: string;
  rate?: number;
}

export function TopoEdge(props: EdgeProps) {
  const {
    id,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    selected,
  } = props;
  const data = (props.data || {}) as unknown as EdgeData;
  const status = data.status || 'online';
  const dimmed = Boolean(data.dimmed);
  const highlight = Boolean(selected || data.highlight);

  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.28,
  });

  let stroke = 'var(--edge-online)';
  let strokeWidth = 1.7;
  let dash: string | undefined = undefined;
  let opacity = 1;

  if (dimmed) {
    stroke = 'var(--edge-dim)';
    strokeWidth = 1.2;
    opacity = 0.22;
  } else if (highlight) {
    stroke = '#35d6c1';
    strokeWidth = 2.5;
    opacity = 1;
  } else if (status === 'offline') {
    stroke = 'rgba(255, 100, 124, 0.68)';
    strokeDash();
  } else if (status === 'degraded') {
    stroke = 'rgba(255, 180, 84, 0.72)';
    strokeWidth = 1.9;
  }

  function strokeDash() {
    dash = '6 5';
    strokeWidth = 1.6;
  }

  const flowActive = Boolean(data.animatedFlow) && status === 'online' && !dimmed;

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        interactionWidth={24}
        style={{
          stroke,
          strokeWidth,
          strokeDasharray: dash,
          opacity,
          transition: 'opacity 200ms ease, stroke 200ms ease',
        }}
      />
      {flowActive && (
        <path
          d={path}
          fill="none"
          className="topo-flow-line"
          style={{ stroke: highlight ? '#35d6c1' : 'var(--edge-flow)' }}
        />
      )}
      {data.showLabel && data.label && !dimmed && (
        <EdgeLabelRenderer>
          <div
            className={`topo-edge-label${status === 'offline' ? ' offline' : status === 'degraded' ? ' degraded' : ''}`}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            title={`${data.label}${data.proxyType ? ` (${data.proxyType})` : ''}`}
          >
            {data.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export const edgeTypes = {
  topo: TopoEdge,
};

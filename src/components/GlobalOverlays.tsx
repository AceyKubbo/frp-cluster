import React from 'react';
import { useUI } from '../context/AppContext';
import { NodeFormModal } from './nodes/NodeFormModal';
import { NodeDetailDrawer } from './nodes/NodeDetailDrawer';

export function GlobalOverlays() {
  const { nodeFormOptions, closeNodeForm, detailTarget, closeNodeDetail } = useUI();

  return (
    <>
      {nodeFormOptions && (
        <NodeFormModal
          key={nodeFormOptions.key}
          node={nodeFormOptions.node}
          initialValues={nodeFormOptions.initialValues}
          onClose={closeNodeForm}
          onSaved={(saved) => {
            nodeFormOptions.onSaved?.(saved);
          }}
        />
      )}
      {detailTarget && (
        <NodeDetailDrawer
          key={detailTarget.key}
          nodeId={detailTarget.id}
          initialNode={detailTarget.node || null}
          onClose={closeNodeDetail}
          onChanged={detailTarget.onChanged}
        />
      )}
    </>
  );
}

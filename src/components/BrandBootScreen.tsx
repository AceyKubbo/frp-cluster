import React from 'react';
import { BrandLogo } from './BrandLogo';

export const DEFAULT_BOOT_MESSAGE = '正在启动，请稍候…';

export function BrandBootScreen({ message = DEFAULT_BOOT_MESSAGE }: { message?: string }) {
  return (
    <div className="brand-boot-screen" role="status" aria-live="polite" data-testid="brand-boot-screen">
      <div className="brand-boot-grid" aria-hidden="true" />
      <div className="brand-boot-inner">
        <div className="brand-boot-emblem" aria-hidden="true">
          <span className="brand-boot-ring brand-boot-ring-outer" />
          <span className="brand-boot-ring brand-boot-ring-inner" />
          <div className="brand-boot-logo">
            <BrandLogo size={52} />
          </div>
        </div>
        <div className="brand-boot-name">FrpCluster</div>
        <div className="brand-boot-sub mono">FRP CLUSTER CONTROL PLANE</div>
        <div className="brand-boot-status">
          <svg
            className="brand-boot-spinner"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          </svg>
          <span className="brand-boot-message">{message}</span>
        </div>
        <div className="brand-boot-bar" aria-hidden="true">
          <span />
        </div>
      </div>
    </div>
  );
}

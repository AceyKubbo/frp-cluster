import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BrandBootScreen, DEFAULT_BOOT_MESSAGE } from './BrandBootScreen';

describe('BrandBootScreen', () => {
  it('renders an accessible live status with default message and brand mark', () => {
    render(<BrandBootScreen />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(DEFAULT_BOOT_MESSAGE);
    expect(status).toHaveTextContent('FrpCluster');
    expect(status.querySelector('.brand-boot-logo svg')).not.toBeNull();
  });

  it('supports a custom status message', () => {
    render(<BrandBootScreen message="正在初始化数据库…" />);
    expect(screen.getByRole('status')).toHaveTextContent('正在初始化数据库…');
  });
});

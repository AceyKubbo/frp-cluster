import React from 'react';

export function BrandLogo({ size = 34, className = '' }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`brand-logo ${className}`}
      aria-hidden="true"
    >
      <polygon
        points="15,5 28,5 34.5,16.5 28,28 15,28 8.5,16.5"
        stroke="#35d6c1"
        strokeWidth="2.4"
        strokeLinejoin="round"
        fill="rgba(53,214,193,0.09)"
      />
      <polygon
        points="20,20 33,20 39.5,31.5 33,43 20,43 13.5,31.5"
        stroke="#35d6c1"
        strokeWidth="2.4"
        strokeLinejoin="round"
        fill="rgba(53,214,193,0.13)"
      />
      <path d="M19.5 16.5H28.5L33 24.5" stroke="#35d6c1" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="33.5" cy="10.5" r="3" fill="#ffb454" />
      <circle cx="10" cy="36.5" r="2.4" fill="#35d6c1" />
    </svg>
  );
}

export function LoginBlueprintSvg() {
  return (
    <svg viewBox="0 0 820 460" className="login-blueprint-svg" fill="none" aria-hidden="true">
      <defs>
        <radialGradient id="lgGlow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#35d6c1" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#35d6c1" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="lgLine" x1="0" x2="1">
          <stop offset="0%" stopColor="#35d6c1" stopOpacity="0.15" />
          <stop offset="50%" stopColor="#35d6c1" stopOpacity="0.8" />
          <stop offset="100%" stopColor="#ffb454" stopOpacity="0.45" />
        </linearGradient>
      </defs>
      <ellipse cx="400" cy="230" rx="360" ry="200" fill="url(#lgGlow)" />

      <path className="bp-link" d="M150 230 C 230 230, 240 130, 330 130" stroke="url(#lgLine)" strokeWidth="1.6" />
      <path className="bp-link" d="M150 230 C 230 230, 240 330, 330 330" stroke="url(#lgLine)" strokeWidth="1.6" />
      <path className="bp-link delay-1" d="M435 130 C 520 130, 500 65, 595 65" stroke="url(#lgLine)" strokeWidth="1.5" />
      <path className="bp-link delay-2" d="M435 130 C 520 130, 505 155, 595 155" stroke="url(#lgLine)" strokeWidth="1.5" />
      <path className="bp-link delay-1" d="M435 130 C 520 130, 515 245, 595 245" stroke="url(#lgLine)" strokeWidth="1.5" />
      <path className="bp-link delay-2" d="M435 330 C 520 330, 505 245, 595 245" stroke="url(#lgLine)" strokeWidth="1.5" />
      <path className="bp-link delay-1" d="M435 330 C 520 330, 505 335, 595 335" stroke="url(#lgLine)" strokeWidth="1.5" />
      <path className="bp-link delay-3" d="M435 330 C 520 330, 515 425, 595 425" stroke="url(#lgLine)" strokeWidth="1.5" />

      <path className="bp-link-faint" d="M675 65 L 770 48" stroke="#35d6c1" strokeOpacity="0.35" />
      <path className="bp-link-faint" d="M675 65 L 770 82" stroke="#35d6c1" strokeOpacity="0.35" />
      <path className="bp-link-faint" d="M675 155 L 770 140" stroke="#35d6c1" strokeOpacity="0.35" />
      <path className="bp-link-faint" d="M675 155 L 770 174" stroke="#ffb454" strokeOpacity="0.4" />
      <path className="bp-link-faint" d="M675 245 L 770 228" stroke="#35d6c1" strokeOpacity="0.35" />
      <path className="bp-link-faint" d="M675 245 L 770 262" stroke="#35d6c1" strokeOpacity="0.35" />
      <path className="bp-link-faint" d="M675 335 L 770 320" stroke="#35d6c1" strokeOpacity="0.35" />
      <path className="bp-link-faint" d="M675 425 L 770 412" stroke="#35d6c1" strokeOpacity="0.35" />

      <g>
        <rect x="44" y="192" width="112" height="76" rx="12" fill="#121b27" stroke="#35d6c1" strokeOpacity="0.65" />
        <circle cx="72" cy="222" r="10" stroke="#35d6c1" strokeWidth="1.6" />
        <path d="M62 222h20M72 212c4 5 4 15 0 20-4-5-4-15 0-20z" stroke="#35d6c1" strokeWidth="1.2" />
        <text x="92" y="226" fill="#e7eef7" fontSize="12" fontFamily="IBM Plex Mono, monospace">PUBLIC</text>
        <text x="64" y="252" fill="#8fa2ba" fontSize="11">公网流量入口</text>
      </g>

      {[130, 330].map((y, i) => (
        <g key={y}>
          <rect x="330" y={y - 38} width="106" height="76" rx="10" fill="#172333" stroke="#35d6c1" strokeOpacity="0.8" strokeWidth="1.4" />
          {/* 左侧状态条：直边胶囊短条内缩于卡片内侧，避开圆角弧线且不遮挡边框，垂直居中对齐文字 */}
          <rect x="334" y={y - 22} width="4" height="44" rx="2" fill="#35d6c1" />
          <text x="348" y={y - 8} fill="#e7eef7" fontSize="13" fontWeight="600" fontFamily="IBM Plex Mono, monospace">frps-0{i + 1}</text>
          <text x="348" y={y + 14} fill="#35d6c1" fontSize="11" fontFamily="IBM Plex Mono, monospace">:{7000 + i} · HA</text>
          <circle cx="420" cy={y - 22} r="3.5" fill={i === 1 ? '#ffb454' : '#35d6c1'} />
        </g>
      ))}

      {[
        { y: 65, t: 'frpc · SH-01', s: ':22 :8080' },
        { y: 155, t: 'frpc · SH-02', s: ':80 :443' },
        { y: 245, t: 'frpc · BJ-01', s: ':3306' },
        { y: 335, t: 'frpc · GZ-01', s: ':6379' },
        { y: 425, t: '外部客户端', s: '未直管 · 发现', warn: true },
      ].map((n) => (
        <g key={n.y}>
          <rect x="595" y={n.y - 25} width="80" height="50" rx="8" fill="#121b27" stroke={n.warn ? '#ffb454' : '#30435c'} strokeOpacity={n.warn ? '0.85' : '1'} strokeDasharray={n.warn ? '4 3' : undefined} />
          <text x="604" y={n.y - 3} fill="#e7eef7" fontSize="9.5" fontFamily="IBM Plex Mono, monospace">{n.t}</text>
          <text x="604" y={n.y + 14} fill={n.warn ? '#ffb454' : '#8fa2ba'} fontSize="9" fontFamily="IBM Plex Mono, monospace">{n.s}</text>
        </g>
      ))}

      {[
        [770, 48, 'SSH'],
        [770, 82, 'WEB'],
        [770, 140, 'API'],
        [770, 174, 'RDP'],
        [770, 228, 'DB'],
        [770, 262, 'MQ'],
        [770, 320, 'NAS'],
        [770, 412, 'IPC'],
      ].map(([x, y, label]) => (
        <g key={String(label)}>
          <rect x={Number(x) - 4} y={Number(y) - 12} width="44" height="24" rx="5" fill="#0f1620" stroke="#223044" />
          <text x={Number(x) + 8} y={Number(y) + 4} fill="#8fa2ba" fontSize="9.5" fontFamily="IBM Plex Mono, monospace">{label}</text>
        </g>
      ))}
    </svg>
  );
}

import React, { useMemo } from 'react';
import { encodeQrMatrix } from '../utils/qrSvg.js';

export default function QrCodeBlock({ text, size = 188, label }) {
  const mat = useMemo(() => {
    if (!text) return null;
    try { return encodeQrMatrix(text); } catch { return null; }
  }, [text]);

  if (!mat) return null;
  const border = 3;
  const dim = mat.size + border * 2;
  const paths = [];
  for (let y = 0; y < mat.size; y++) {
    for (let x = 0; x < mat.size; x++) {
      if (mat.modules[y][x]) paths.push(`M${x + border},${y + border}h1v1h-1z`);
    }
  }

  return (
    <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: 6, background: '#fff', padding: 10, borderRadius: 10, border: '1px solid rgba(0,0,0,0.08)' }}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${dim} ${dim}`}
        shapeRendering="crispEdges"
        aria-label={label || '二维码'}
      >
        <rect width={dim} height={dim} fill="#ffffff" />
        <path d={paths.join('')} fill="#111111" />
      </svg>
      {label && <span style={{ fontSize: 11, color: '#555' }}>{label}</span>}
    </div>
  );
}

import { useMemo } from 'react';
import QRCode from 'qrcode';

interface QrCodeSvgProps {
  value: string;
  size?: number;
  bgColor?: string;
  fgColor?: string;
}

/**
 * 100% offline vector QR Code component (zero external CDN or API calls).
 * Renders crisp SVG modules directly from QRCode.create() without dangerouslySetInnerHTML.
 */
export function QrCodeSvg({
  value,
  size = 180,
  bgColor = '#FFFFFF',
  fgColor = '#0A0F1A',
}: QrCodeSvgProps) {
  const matrix = useMemo(() => {
    if (!value || !value.trim()) return null;
    try {
      const qr = QRCode.create(value.trim(), { errorCorrectionLevel: 'M' });
      const count = qr.modules.size;
      const cells: Array<{ x: number; y: number }> = [];
      for (let y = 0; y < count; y++) {
        for (let x = 0; x < count; x++) {
          if (qr.modules.get(x, y)) {
            cells.push({ x, y });
          }
        }
      }
      return { count, cells };
    } catch {
      return null;
    }
  }, [value]);

  if (!matrix) {
    return null;
  }

  const quietZone = 2;
  const total = matrix.count + quietZone * 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${total} ${total}`}
      role="img"
      aria-label={`QR Code for ${value}`}
      style={{
        display: 'block',
        borderRadius: '12px',
        background: bgColor,
        shapeRendering: 'crispEdges',
      }}
    >
      <rect width={total} height={total} fill={bgColor} />
      {matrix.cells.map((c) => (
        <rect
          key={`${c.x}-${c.y}`}
          x={c.x + quietZone}
          y={c.y + quietZone}
          width={1}
          height={1}
          fill={fgColor}
        />
      ))}
    </svg>
  );
}

import { Eraser, PenTool } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';

const VIEWBOX_WIDTH = 300;
const VIEWBOX_HEIGHT = 96;
export const MAX_SIGNATURE_LENGTH = 6000;

/**
 * Validates that a stored signature string contains ONLY safe SVG path commands (M/L + coordinates).
 */
export function isValidSvgSignaturePath(sig?: string | null): boolean {
  if (!sig || typeof sig !== 'string') return false;
  const trimmed = sig.trim();
  if (!trimmed || trimmed.length > MAX_SIGNATURE_LENGTH) return false;
  return /^[ML0-9\s.-]+$/.test(trimmed) && trimmed.startsWith('M');
}

interface Point {
  x: number;
  y: number;
}

function strokesToSvgPath(strokes: Point[][]): string {
  const parts: string[] = [];
  for (const stroke of strokes) {
    if (stroke.length === 0) continue;
    const first = stroke[0];
    parts.push(`M${Math.round(first.x)} ${Math.round(first.y)}`);
    if (stroke.length === 1) {
      parts.push(`L${Math.round(first.x) + 1} ${Math.round(first.y)}`);
    } else {
      for (let i = 1; i < stroke.length; i++) {
        parts.push(`L${Math.round(stroke[i].x)} ${Math.round(stroke[i].y)}`);
      }
    }
  }
  const joined = parts.join(' ');
  return joined.length <= MAX_SIGNATURE_LENGTH ? joined : joined.slice(0, MAX_SIGNATURE_LENGTH);
}

interface SignaturePadProps {
  value: string;
  onChange: (svgPath: string) => void;
  placeholder?: string;
}

/**
 * Lightweight, touch & S-Pen friendly signature canvas.
 * Serializes strokes into a compact SVG path (~400-1500 bytes) instead of a heavy bitmap.
 */
export const SignaturePad: React.FC<SignaturePadProps> = React.memo(
  ({ value, onChange, placeholder = '여기에 손가락 또는 S펜으로 서명해 주세요 (선택)' }) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const strokesRef = useRef<Point[][]>([]);
    const isDrawingRef = useRef(false);
    const [hasInk, setHasInk] = useState(Boolean(value));

    const redrawCanvas = useCallback(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 2.4;

      for (const stroke of strokesRef.current) {
        if (stroke.length === 0) continue;
        ctx.beginPath();
        ctx.moveTo(stroke[0].x, stroke[0].y);
        if (stroke.length === 1) {
          ctx.lineTo(stroke[0].x + 0.5, stroke[0].y + 0.5);
        } else {
          for (let i = 1; i < stroke.length; i++) {
            ctx.lineTo(stroke[i].x, stroke[i].y);
          }
        }
        ctx.stroke();
      }
    }, []);

    // Sync external clear (e.g., modal reset)
    useEffect(() => {
      if (!value && strokesRef.current.length > 0) {
        strokesRef.current = [];
        setHasInk(false);
        redrawCanvas();
      } else if (value) {
        setHasInk(true);
      }
    }, [value, redrawCanvas]);

    const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>): Point | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const x = ((e.clientX - rect.left) / rect.width) * VIEWBOX_WIDTH;
      const y = ((e.clientY - rect.top) / rect.height) * VIEWBOX_HEIGHT;
      return {
        x: Math.max(0, Math.min(VIEWBOX_WIDTH, x)),
        y: Math.max(0, Math.min(VIEWBOX_HEIGHT, y)),
      };
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      e.preventDefault();
      const pt = getCanvasPoint(e);
      if (!pt) return;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported
      }
      isDrawingRef.current = true;
      strokesRef.current.push([pt]);
      setHasInk(true);
      redrawCanvas();
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!isDrawingRef.current) return;
      e.preventDefault();
      const pt = getCanvasPoint(e);
      if (!pt) return;
      const currentStroke = strokesRef.current[strokesRef.current.length - 1];
      if (!currentStroke) return;

      // Simplify points closer than 2.5px to keep stored SVG path tiny
      const last = currentStroke[currentStroke.length - 1];
      const dx = pt.x - last.x;
      const dy = pt.y - last.y;
      if (dx * dx + dy * dy < 6.25) return;

      currentStroke.push(pt);
      redrawCanvas();
    };

    const finishStroke = () => {
      if (!isDrawingRef.current) return;
      isDrawingRef.current = false;
      const pathStr = strokesToSvgPath(strokesRef.current);
      onChange(pathStr);
    };

    const handleClear = () => {
      strokesRef.current = [];
      setHasInk(false);
      redrawCanvas();
      onChange('');
    };

    return (
      <div className="space-y-1.5">
        <div className="relative rounded-xl border-2 border-dashed border-slate-300 bg-white overflow-hidden select-none">
          <canvas
            ref={canvasRef}
            width={VIEWBOX_WIDTH}
            height={VIEWBOX_HEIGHT}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
            onPointerLeave={finishStroke}
            style={{ touchAction: 'none' }}
            className="w-full h-24 block cursor-crosshair"
          />

          {!hasInk && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 text-slate-400">
              <PenTool className="w-4 h-4 text-slate-300" />
              <span className="text-[11px] font-semibold">{placeholder}</span>
            </div>
          )}

          {hasInk && (
            <button
              type="button"
              onClick={handleClear}
              className="absolute top-1.5 right-1.5 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100/95 hover:bg-slate-200 text-slate-600 text-[11px] font-bold border border-slate-200 shadow-2xs transition cursor-pointer"
              title="서명 지우기"
            >
              <Eraser className="w-3 h-3" />
              <span>지우기</span>
            </button>
          )}
        </div>
      </div>
    );
  }
);
SignaturePad.displayName = 'SignaturePad';

interface SignaturePreviewProps {
  signature?: string | null;
  className?: string;
}

/**
 * Safely renders a stored lightweight SVG signature path.
 */
export const SignaturePreview: React.FC<SignaturePreviewProps> = React.memo(
  ({ signature, className = 'w-full h-20' }) => {
    if (!isValidSvgSignaturePath(signature)) return null;
    return (
      <svg
        viewBox={`0 0 ${VIEWBOX_WIDTH} ${VIEWBOX_HEIGHT}`}
        className={`${className} bg-white rounded-lg border border-slate-200`}
        role="img"
        aria-label="수령 학생 대표 서명"
      >
        <path
          d={signature!.trim()}
          fill="none"
          stroke="#0f172a"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
);
SignaturePreview.displayName = 'SignaturePreview';

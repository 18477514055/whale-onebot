import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiJson } from '../api.js';

/**
 * 双号零篡改模式共用虚拟屏交互画布（1280x800）：
 * - 原生 `{ passive: false }` wheel 监听器彻底阻止外层页面跟着滚；
 * - 90ms 滚轮增量累加防抖 + 严格串行发送队列，避免高频滚轮打爆 X11；
 * - 离屏 Image 预加载无缝换帧，彻底消灭自动刷新闪黑；
 * - 精准 `<img>` 真实边界映射 1280x800 坐标，支持全屏铺满自适应 0 像素误差；
 * - 点击 / 滚动瞬时视觉反馈气泡，方便确认交互位置与方向。
 */
export default function SplitGuiCanvas({
  baseUrl,
  tick,
  fullBleed = false,
  maxWidth = 860,
  busy = false,
  onTriggerRefresh,
  onNotify,
  onCursorMove,
  emptyHint = '发言号原版官方 QQ 尚未显示画面（可点击「↻ 清理残留并重启 QQ」或「↻ 立即刷新」）'
}) {
  const imgRef = useRef(null);
  const [displaySrc, setDisplaySrc] = useState('');
  const [imgErr, setImgErr] = useState(false);
  const [feedback, setFeedback] = useState(null); // { xPct, yPct, kind, label, id }
  const feedbackTimerRef = useRef(null);

  // 滚轮防抖累加 & 串行发送状态
  const wheelPendingRef = useRef({ dx: 0, dy: 0, x: 640, y: 400, xPct: 50, yPct: 50 });
  const wheelTimerRef = useRef(null);
  const wheelInFlightRef = useRef(false);
  const lastCoordsRef = useRef({ x: 640, y: 400 });

  const showFeedback = useCallback((xPct, yPct, kind, label = '') => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setFeedback({ xPct, yPct, kind, label, id: Date.now() });
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), 480);
  }, []);

  useEffect(() => () => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
  }, []);

  // 离屏预加载无缝换帧（避免 <img> 直接改 src 闪烁）
  useEffect(() => {
    if (!baseUrl) return undefined;
    let cancelled = false;
    const nextUrl = `${baseUrl}/screen.png?_ts=${tick}`;
    const loader = new Image();
    loader.onload = () => {
      if (cancelled) return;
      setDisplaySrc(nextUrl);
      setImgErr(false);
    };
    loader.onerror = () => {
      if (cancelled) return;
      setImgErr(true);
    };
    loader.src = nextUrl;
    return () => { cancelled = true; };
  }, [baseUrl, tick]);

  const toScreenCoords = useCallback((clientX, clientY) => {
    const el = imgRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const pt = {
      x: Math.round(rx * 1280),
      y: Math.round(ry * 800),
      xPct: rx * 100,
      yPct: ry * 100
    };
    lastCoordsRef.current = { x: pt.x, y: pt.y };
    if (onCursorMove) onCursorMove(pt);
    return pt;
  }, [onCursorMove]);

  const flushWheel = useCallback(async () => {
    if (wheelInFlightRef.current) return;
    const pending = wheelPendingRef.current;
    if (!pending.dx && !pending.dy) return;

    const payload = {
      x: pending.x,
      y: pending.y,
      deltaX: pending.dx,
      deltaY: pending.dy
    };
    const xPct = pending.xPct;
    const yPct = pending.yPct;
    wheelPendingRef.current = { dx: 0, dy: 0, x: pending.x, y: pending.y, xPct, yPct };
    wheelInFlightRef.current = true;

    const dirLabel = Math.abs(payload.deltaY) >= Math.abs(payload.deltaX)
      ? (payload.deltaY < 0 ? '▲ 上滚' : '▼ 下滚')
      : (payload.deltaX < 0 ? '◀ 左滚' : '▶ 右滚');
    showFeedback(xPct, yPct, 'scroll', dirLabel);

    try {
      await apiJson(`${baseUrl}/scroll`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      if (onTriggerRefresh) setTimeout(() => onTriggerRefresh(), 160);
    } catch (err) {
      if (onNotify) onNotify(`虚拟屏滚动失败：${err.message}`);
    } finally {
      wheelInFlightRef.current = false;
      // 如果在发请求期间又累加了新滚动，继续串行派发
      if (wheelPendingRef.current.dx || wheelPendingRef.current.dy) {
        wheelTimerRef.current = setTimeout(() => { void flushWheel(); }, 30);
      }
    }
  }, [baseUrl, onTriggerRefresh, onNotify, showFeedback]);

  // 关键修复：必须使用原生 { passive: false } 监听 wheel，才能真正 preventDefault 阻止外层页面跟着滚
  useEffect(() => {
    const el = imgRef.current;
    if (!el) return undefined;

    const onNativeWheel = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pt = toScreenCoords(e.clientX, e.clientY);
      if (!pt) return;

      // 规范化不同设备/浏览器的 deltaMode（0=pixel, 1=line, 2=page）
      const scale = e.deltaMode === 1 ? 40 : (e.deltaMode === 2 ? 360 : 1);
      const dy = (Number(e.deltaY) || 0) * scale;
      const dx = (Number(e.deltaX) || 0) * scale;
      if (!dy && !dx) return;

      wheelPendingRef.current = {
        dx: wheelPendingRef.current.dx + dx,
        dy: wheelPendingRef.current.dy + dy,
        x: pt.x,
        y: pt.y,
        xPct: pt.xPct,
        yPct: pt.yPct
      };

      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = setTimeout(() => {
        wheelTimerRef.current = null;
        void flushWheel();
      }, 75);
    };

    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onNativeWheel, { passive: false });
    };
  }, [toScreenCoords, flushWheel, displaySrc, imgErr]);

  const handleMouseClick = async (e, { button = 1, doubleClick = false } = {}) => {
    if (busy) return;
    const pt = toScreenCoords(e.clientX, e.clientY);
    if (!pt) return;
    showFeedback(pt.xPct, pt.yPct, 'click', button === 3 ? '右键' : (doubleClick ? '双击' : ''));
    try {
      await apiJson(`${baseUrl}/click`, {
        method: 'POST',
        body: JSON.stringify({ x: pt.x, y: pt.y, button, doubleClick })
      });
      if (onTriggerRefresh) setTimeout(() => onTriggerRefresh(), 260);
    } catch (err) {
      if (onNotify) onNotify(`虚拟屏点击失败：${err.message}`);
    }
  };

  if (imgErr && !displaySrc) {
    return (
      <div
        className="caption"
        style={{
          padding: fullBleed ? 48 : 36,
          textAlign: 'center',
          color: fullBleed ? '#cbd5e1' : undefined
        }}
      >
        {emptyHint}
      </div>
    );
  }

  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: fullBleed ? '100%' : '100%',
        height: fullBleed ? '100%' : 'auto',
        maxWidth: fullBleed ? 'none' : maxWidth,
        margin: fullBleed ? 0 : '0 auto',
        borderRadius: fullBleed ? 0 : 10,
        overflow: 'hidden',
        border: fullBleed ? 'none' : '1px solid var(--colorNeutralStroke1)',
        background: '#0f172a',
        userSelect: 'none'
      }}
    >
      <div
        style={{
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          maxWidth: '100%',
          maxHeight: '100%'
        }}
      >
        <img
          ref={imgRef}
          alt="原版官方 QQ 后台虚拟桌面（支持左键/双击/右键/滚轮）"
          src={displaySrc || `${baseUrl}/screen.png?_ts=${tick}`}
          draggable={false}
          onMouseMove={(e) => { toScreenCoords(e.clientX, e.clientY); }}
          onClick={(e) => handleMouseClick(e, { button: 1 })}
          onDoubleClick={(e) => handleMouseClick(e, { button: 1, doubleClick: true })}
          onContextMenu={(e) => { e.preventDefault(); handleMouseClick(e, { button: 3 }); }}
          onMouseDown={(e) => {
            if (e.button === 1) {
              e.preventDefault();
              handleMouseClick(e, { button: 2 });
            }
          }}
          style={{
            display: 'block',
            width: fullBleed ? 'auto' : '100%',
            height: fullBleed ? 'auto' : 'auto',
            maxWidth: '100%',
            maxHeight: fullBleed ? '100%' : 'none',
            objectFit: 'contain',
            cursor: 'crosshair',
            userSelect: 'none',
            boxShadow: fullBleed ? '0 12px 40px rgba(0,0,0,0.45)' : 'none',
            borderRadius: fullBleed ? 6 : 0
          }}
        />
        {feedback && (
          <div
            key={feedback.id}
            style={{
              position: 'absolute',
              left: `${feedback.xPct}%`,
              top: `${feedback.yPct}%`,
              transform: 'translate(-50%, -50%)',
              pointerEvents: 'none',
              zIndex: 4,
              display: 'flex',
              alignItems: 'center',
              gap: 4
            }}
          >
            <span
              style={{
                width: feedback.kind === 'scroll' ? 14 : 18,
                height: feedback.kind === 'scroll' ? 14 : 18,
                borderRadius: '50%',
                border: `2px solid ${feedback.kind === 'scroll' ? '#38bdf8' : '#34d399'}`,
                background: feedback.kind === 'scroll' ? 'rgba(56,189,248,0.22)' : 'rgba(52,211,153,0.22)',
                boxShadow: '0 0 0 4px rgba(15,23,42,0.25)'
              }}
            />
            {feedback.label && (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: '#fff',
                  background: 'rgba(15,23,42,0.82)',
                  padding: '2px 6px',
                  borderRadius: 6,
                  whiteSpace: 'nowrap'
                }}
              >
                {feedback.label}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Player, PlayerRef } from '@remotion/player';
import { ClipMotionComposition } from './ClipMotionComposition';
import { MotionGraphicItem } from '../types';
import { drawMotionGraphicsOnCanvas } from './motionCanvasRenderer';
import { initClipaPwaInstall, registerClipaServiceWorker } from '../lib/pwa';

initClipaPwaInstall();
registerClipaServiceWorker();

interface StageSyncPayload {
  items: MotionGraphicItem[];
  currentTimeSec: number;
  durationSec: number;
  width: number;
  height: number;
}

interface StageBridgeHandle {
  update: (payload: StageSyncPayload) => void;
}

const RemotionStageOverlayHost: React.FC<{
  bridgeRef: React.RefObject<StageBridgeHandle | null>;
}> = ({ bridgeRef }) => {
  const playerRef = useRef<PlayerRef | null>(null);
  const lastItemsSigRef = useRef<string>('');
  const latestTimeRef = useRef<number>(0);
  const [state, setState] = useState<StageSyncPayload>({
    items: [],
    currentTimeSec: 0,
    durationSec: 30,
    width: 1080,
    height: 1920,
  });

  useImperativeHandle(bridgeRef, () => ({
    update(payload: StageSyncPayload) {
      const nextItems = Array.isArray(payload.items) ? payload.items : [];
      const nextSig = nextItems
        .map((m) =>
          [
            m.id,
            m.type,
            m.title,
            m.subtitle,
            m.startValue || '',
            m.endValue || '',
            m.accentColor,
            m.startTime,
            m.duration,
          ].join('|')
        )
        .join(';;');

      latestTimeRef.current = Number(payload.currentTimeSec) || 0;

      setState((prev) => {
        if (
          lastItemsSigRef.current === nextSig &&
          Math.abs(prev.durationSec - payload.durationSec) < 0.05 &&
          prev.width === payload.width &&
          prev.height === payload.height
        ) {
          return prev;
        }
        lastItemsSigRef.current = nextSig;
        return {
          ...payload,
          items: nextItems.map((m) => ({ ...m })),
        };
      });

      const targetFrame = Math.max(0, Math.round((Number(payload.currentTimeSec) || 0) * 30));
      try {
        playerRef.current?.seekTo(targetFrame);
      } catch {
        // ignore if player is mounting
      }
    },
  }));

  useEffect(() => {
    const targetFrame = Math.max(0, Math.round((Number(latestTimeRef.current) || 0) * 30));
    try {
      playerRef.current?.seekTo(targetFrame);
    } catch {
      // ignore initial seek timing
    }
  }, [state.items, state.durationSec, state.width, state.height]);

  if (!state.items || state.items.length === 0) {
    return null;
  }

  const compWidth = Math.max(360, Math.round(state.width || 1080));
  const compHeight = Math.max(360, Math.round(state.height || 1920));
  const durationInFrames = Math.max(30, Math.round((Number(state.durationSec) || 30) * 30));

  return (
    <Player
      ref={playerRef}
      component={ClipMotionComposition}
      inputProps={{ items: state.items }}
      durationInFrames={durationInFrames}
      fps={30}
      compositionWidth={compWidth}
      compositionHeight={compHeight}
      controls={false}
      autoPlay={false}
      loop={false}
      style={{
        width: '100%',
        height: '100%',
        backgroundColor: 'transparent',
        pointerEvents: 'none',
      }}
    />
  );
};

const bridgeHandleRef: React.RefObject<StageBridgeHandle | null> = { current: null };
let mountedRoot: ReturnType<typeof createRoot> | null = null;
let mountedContainer: HTMLElement | null = null;

function ensureMounted() {
  const container = document.getElementById('editorRemotionStageMount');
  if (!container) return false;
  if (mountedContainer !== container) {
    mountedRoot = createRoot(container);
    mountedContainer = container;
    mountedRoot.render(<RemotionStageOverlayHost bridgeRef={bridgeHandleRef} />);
  }
  return true;
}

(window as any).__clipaRemotionBridge = {
  syncStage(payload: StageSyncPayload) {
    if (!ensureMounted()) return;
    bridgeHandleRef.current?.update(payload);
  },
  drawToCanvas(
    ctx: CanvasRenderingContext2D,
    items: MotionGraphicItem[] | undefined,
    currentTimeSec: number,
    width: number,
    height: number
  ) {
    drawMotionGraphicsOnCanvas(ctx, items, currentTimeSec, width, height);
  },
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    ensureMounted();
  });
} else {
  ensureMounted();
}

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { ClipItem, CaptionItem, MotionGraphicItem } from '../types';
import {
  Play,
  Pause,
  RotateCcw,
  Scissors,
  Volume2,
  VolumeX,
  MessageSquareText,
  Film,
  Music,
  ZoomIn,
  ZoomOut,
  Lock,
  Eye,
  EyeOff,
  Plus,
  Trash2,
  GripHorizontal,
  Sparkles,
} from 'lucide-react';
import { isDirectPlayableMediaUrl } from '../utils/youtubeTranscript';

interface CachedThumbEntry {
  time: number;
  url: string;
}

const filmstripTimeCache = new Map<string, CachedThumbEntry[]>();

const measureCanvasBrightness = (
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): number => {
  try {
    const data = ctx.getImageData(0, 0, w, h).data;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 16) {
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      count++;
    }
    return count > 0 ? sum / count : 255;
  } catch {
    return 255;
  }
};

const captureVideoFrameSample = (
  video: HTMLVideoElement
): { url: string; brightness: number } | null => {
  try {
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return null;
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 135;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const scale = Math.max(canvas.width / vw, canvas.height / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const drawY = dh > canvas.height ? (canvas.height - dh) * 0.2 : (canvas.height - dh) / 2;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(video, (canvas.width - dw) / 2, drawY, dw, dh);
    const brightness = measureCanvasBrightness(ctx, canvas.width, canvas.height);
    return {
      url: canvas.toDataURL('image/jpeg', 0.85),
      brightness,
    };
  } catch {
    return null;
  }
};

const getCachedFramesInRange = (
  urlKey: string,
  startSec: number,
  endSec: number
): string[] => {
  const entries = filmstripTimeCache.get(urlKey);
  if (!entries || entries.length === 0) return [];
  const minT = Math.max(0.35, startSec - 0.25);
  return entries
    .filter((entry) => entry.time >= minT && entry.time <= endSec + 0.45)
    .sort((a, b) => a.time - b.time)
    .map((entry) => entry.url);
};

const upsertCacheEntry = (urlKey: string, time: number, url: string) => {
  const existing = filmstripTimeCache.get(urlKey) || [];
  const filtered = existing.filter((e) => Math.abs(e.time - time) > 0.15);
  filtered.push({ time, url });
  filtered.sort((a, b) => a.time - b.time);
  filmstripTimeCache.set(urlKey, filtered.slice(0, 48));
};

const seekVideoWithTimeout = (
  video: HTMLVideoElement,
  targetTime: number,
  timeoutMs = 500
): Promise<boolean> => {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      resolve(ok);
    };
    const onSeeked = () => finish(true);
    const timer = window.setTimeout(() => finish(video.readyState >= 2), timeoutMs);
    video.addEventListener('seeked', onSeeked, { once: true });
    try {
      video.currentTime = targetTime;
    } catch {
      finish(false);
    }
  });
};

interface TimelineEditorProps {
  clip: ClipItem;
  currentTime: number;
  setCurrentTime: React.Dispatch<React.SetStateAction<number>>;
  isPlaying: boolean;
  setIsPlaying: React.Dispatch<React.SetStateAction<boolean>>;
  onUpdateCaptions?: (updatedCaptions: CaptionItem[]) => void;
  onUpdateMotionGraphics?: (updatedMotionGraphics: MotionGraphicItem[]) => void;
  onExplicitSeek?: (seconds: number) => void;
  onTogglePlay?: () => void;
  instantFrameThumb?: string | null;
  sourceDurationSeconds?: number;
  onScrubSourceTime?: (sourceSeconds: number) => void;
  onTrimClip?: (patch: Partial<ClipItem>, resetPlayheadSeconds?: number) => void;
  selectedCaptionId?: string | null;
  onSelectCaption?: (captionId: string | null) => void;
  onQuickAddTrack?: (kind: 'audio' | 'captions' | 'overlay') => void;
}

export const TimelineEditor: React.FC<TimelineEditorProps> = ({
  clip,
  currentTime,
  setCurrentTime,
  isPlaying,
  setIsPlaying,
  onUpdateCaptions,
  onUpdateMotionGraphics,
  onExplicitSeek,
  onTogglePlay,
  instantFrameThumb,
  sourceDurationSeconds,
  onScrubSourceTime,
  onTrimClip,
  selectedCaptionId: controlledSelectedCaptionId,
  onSelectCaption,
  onQuickAddTrack,
}) => {
  const [zoomLevel, setZoomLevel] = useState(1);
  const [desktopTrackWidthPx, setDesktopTrackWidthPx] = useState(640);
  const [isAudioMuted, setIsAudioMuted] = useState(false);
  const [showCaptionsTrack, setShowCaptionsTrack] = useState(true);
  const [isVideoSelected, setIsVideoSelected] = useState(true);
  const [internalSelectedCaptionId, setInternalSelectedCaptionId] = useState<string | null>(null);
  const selectedCaptionId =
    controlledSelectedCaptionId !== undefined
      ? controlledSelectedCaptionId
      : internalSelectedCaptionId;
  const setSelectedCaptionId = useCallback(
    (nextId: string | null) => {
      setInternalSelectedCaptionId(nextId);
      onSelectCaption?.(nextId);
    },
    [onSelectCaption]
  );
  const [selectedMotionId, setSelectedMotionId] = useState<string | null>(null);
  void onQuickAddTrack;

  const hasAudioItems =
    (clip.audioTracks?.length || 0) > 0 ||
    (clip.sfxEvents?.length || 0) > 0 ||
    Boolean(clip.applySfx);
  const hasCaptionItems =
    (clip.captions?.length || 0) > 0 ||
    Boolean(clip.hook?.trim());
  const hasOverlayItems = (clip.motionGraphics?.length || 0) > 0;

  const timelineTrackContainerRef = useRef<HTMLDivElement | null>(null);
  const mobileScrollerRef = useRef<HTMLDivElement | null>(null);
  const mobileInnerTrackRef = useRef<HTMLDivElement | null>(null);
  const addVideoInputRef = useRef<HTMLInputElement | null>(null);
  const isProgrammaticScrollRef = useRef(false);
  const isTrimmingRef = useRef(false);
  const isUserMobileScrollingRef = useRef(false);
  const mobileScrollEndTimerRef = useRef<number | null>(null);
  const mobileScrubRafRef = useRef<number | null>(null);
  const pendingMobileScrubTimeRef = useRef<number | null>(null);

  const [dragState, setDragState] = useState<{
    type: 'scrub-playhead' | 'move-subtitle' | 'trim-left' | 'trim-right';
    captionId?: string;
    startX: number;
    initialStart?: number;
    initialEnd?: number;
    initialCurrentTime?: number;
  } | null>(null);

  const [videoTrimPreview, setVideoTrimPreview] = useState<{
    side: 'left' | 'right';
    previewStartTime: number;
    previewEndTime: number;
  } | null>(null);
  const latestVideoTrimRef = useRef<{
    side: 'left' | 'right';
    origStart: number;
    origEnd: number;
    previewStartTime: number;
    previewEndTime: number;
  } | null>(null);
  const videoTrimDragRef = useRef<{
    side: 'left' | 'right';
    startX: number;
    origStart: number;
    origEnd: number;
    origDur: number;
    maxEnd: number;
    moved: boolean;
  } | null>(null);

  const [filmstripFrames, setFilmstripFrames] = useState<string[]>([]);

  const totalDurationSeconds = Math.max(0.5, clip.endTime - clip.startTime || 30);
  const effectiveSourceEndLimit = Math.max(
    clip.endTime || 30,
    sourceDurationSeconds || clip.sourceDuration || clip.endTime || 30
  );

  // Instant 0ms frame fallback + cached trim reuse + background 10%–90% 6-frame extraction (max 500ms/frame)
  useEffect(() => {
    const directUrl = clip.mp4Url || clip.videoSrc || '';
    if (!directUrl || !isDirectPlayableMediaUrl(directUrl)) {
      const fallback = instantFrameThumb || clip.thumbnailUrl || '';
      setFilmstripFrames(fallback ? [fallback] : []);
      return;
    }

    let cancelled = false;
    const trimStart = Math.max(0, Number(clip.startTime) || 0);
    const trimEnd = Math.max(trimStart + 1, Number(clip.endTime) || trimStart + 30);
    const clipDur = Math.max(1, trimEnd - trimStart);

    // 1. Gunakan kembali cache thumbnail pada rentang baru terlebih dahulu (hindari kotak hitam)
    const cachedInRange = getCachedFramesInRange(directUrl, trimStart, trimEnd);
    if (cachedInRange.length > 0) {
      setFilmstripFrames(cachedInRange);
    } else if (instantFrameThumb) {
      upsertCacheEntry(directUrl, trimStart, instantFrameThumb);
      setFilmstripFrames([instantFrameThumb]);
    } else if (clip.thumbnailUrl) {
      setFilmstripFrames([clip.thumbnailUrl]);
    }

    // Jika sudah ada >= 6 frame di cache dalam rentang ini, tidak perlu ekstraksi ulang
    if (cachedInRange.length >= 6) {
      return;
    }

    // 2. Ekstraksi latar belakang cepat 240x135 (JPEG 0.85): lewati frame hitam 0.0s & geser +0.5s bila terlalu gelap
    const maxSeekLimit = Math.max(
      0.5,
      (sourceDurationSeconds && sourceDurationSeconds > 0 ? sourceDurationSeconds : trimEnd) - 0.08
    );
    const rangeStart = Math.min(maxSeekLimit, Math.max(0.4, trimStart + clipDur * 0.08));
    const rangeEnd = Math.min(maxSeekLimit, Math.max(rangeStart + 0.2, trimEnd - clipDur * 0.08));
    const frameCount = 6;
    const sampleTimes = Array.from({ length: frameCount }, (_, i) => {
      const ratio = i / Math.max(1, frameCount - 1);
      return Math.round((rangeStart + (rangeEnd - rangeStart) * ratio) * 100) / 100;
    });

    const extractor = document.createElement('video');
    extractor.muted = true;
    extractor.playsInline = true;
    extractor.preload = 'auto';
    if (!directUrl.startsWith('blob:') && !directUrl.startsWith('data:')) {
      extractor.crossOrigin = 'anonymous';
    }
    extractor.src = directUrl;

    const runBackgroundExtraction = async () => {
      await new Promise<void>((resolve) => {
        if (extractor.readyState >= 2) {
          resolve();
          return;
        }
        const timer = window.setTimeout(resolve, 750);
        extractor.addEventListener(
          'loadeddata',
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
        extractor.addEventListener(
          'error',
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });

      if (cancelled || extractor.readyState < 2) return;

      const vidDur =
        Number.isFinite(extractor.duration) && extractor.duration > 0
          ? extractor.duration
          : maxSeekLimit + 0.08;
      const safeCap = Math.max(0.45, vidDur - 0.08);
      const progressive: string[] = [...cachedInRange];
      for (const baseTarget of sampleTimes) {
        if (cancelled) break;
        let seekT = Math.min(safeCap, Math.max(0.4, baseTarget));
        await seekVideoWithTimeout(extractor, seekT, 550);
        if (cancelled) break;
        let sample = captureVideoFrameSample(extractor);
        let darkRetries = 0;
        while (sample && sample.brightness < 12 && darkRetries < 2 && seekT + 0.5 <= safeCap) {
          darkRetries++;
          seekT = Math.min(safeCap, seekT + 0.5);
          await seekVideoWithTimeout(extractor, seekT, 500);
          if (cancelled) break;
          const retry = captureVideoFrameSample(extractor);
          if (retry) sample = retry;
        }
        if (sample?.url) {
          upsertCacheEntry(directUrl, seekT, sample.url);
          progressive.push(sample.url);
          if (!cancelled) {
            setFilmstripFrames([...progressive]);
          }
        }
      }
    };

    void runBackgroundExtraction();

    return () => {
      cancelled = true;
      try {
        extractor.pause();
        extractor.removeAttribute('src');
        extractor.load();
      } catch {
        // ignore cleanup error
      }
    };
  }, [clip.id, clip.mp4Url, clip.videoSrc, clip.startTime, clip.endTime, clip.thumbnailUrl]);

  // Saat instantFrameThumb tiba (0ms dari videoRef.current), isi segera jika barisan thumbnail masih kosong/1 placeholder
  useEffect(() => {
    if (!instantFrameThumb) return;
    const directUrl = clip.mp4Url || clip.videoSrc || '';
    if (directUrl && isDirectPlayableMediaUrl(directUrl)) {
      upsertCacheEntry(directUrl, Math.max(0, Number(clip.startTime) || 0), instantFrameThumb);
    }
    setFilmstripFrames((prev) => (prev.length === 0 ? [instantFrameThumb] : prev));
  }, [instantFrameThumb, clip.mp4Url, clip.videoSrc, clip.startTime]);

  const formatTime = (secs: number) => {
    const tenthsTotal = Math.round(Math.max(0, Number(secs) || 0) * 10);
    const m = Math.floor(tenthsTotal / 600);
    const s = Math.floor((tenthsTotal % 600) / 10);
    const ms = tenthsTotal % 10;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${ms}`;
  };

  const getSecondsFromClientX = useCallback(
    (clientX: number): number => {
      if (!timelineTrackContainerRef.current) return 0;
      const rect = timelineTrackContainerRef.current.getBoundingClientRect();
      const offsetX = Math.max(0, Math.min(rect.width, clientX - rect.left));
      const ratio = offsetX / rect.width;
      return Math.max(0, Math.min(totalDurationSeconds, ratio * totalDurationSeconds));
    },
    [totalDurationSeconds]
  );

  const handleRulerMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const newSeconds = getSecondsFromClientX(e.clientX);
    if (onExplicitSeek) onExplicitSeek(newSeconds);
    else setCurrentTime(newSeconds);
    setDragState({
      type: 'scrub-playhead',
      startX: e.clientX,
      initialCurrentTime: newSeconds,
    });
  };

  const handleSubtitleMouseDown = (
    e: React.MouseEvent,
    caption: CaptionItem,
    action: 'move-subtitle' | 'trim-left' | 'trim-right'
  ) => {
    e.stopPropagation();
    setIsVideoSelected(false);
    setSelectedMotionId(null);
    setSelectedCaptionId(caption.id);

    setDragState({
      type: action,
      captionId: caption.id,
      startX: e.clientX,
      initialStart: caption.start,
      initialEnd: caption.end,
    });
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!dragState || !timelineTrackContainerRef.current) return;

      const rect = timelineTrackContainerRef.current.getBoundingClientRect();
      const deltaPixels = e.clientX - dragState.startX;
      const deltaTimeSeconds = (deltaPixels / rect.width) * totalDurationSeconds;

      if (dragState.type === 'scrub-playhead') {
        const newTime = getSecondsFromClientX(e.clientX);
        if (onExplicitSeek) onExplicitSeek(newTime);
        else setCurrentTime(newTime);
        return;
      }

      if (!dragState.captionId || !clip.captions) return;
      const targetCaption = clip.captions.find((c) => c.id === dragState.captionId);
      if (!targetCaption || dragState.initialStart === undefined || dragState.initialEnd === undefined)
        return;

      const currentDuration = dragState.initialEnd - dragState.initialStart;
      let newStart = targetCaption.start;
      let newEnd = targetCaption.end;

      if (dragState.type === 'move-subtitle') {
        newStart = Math.max(
          0,
          Math.min(totalDurationSeconds - currentDuration, dragState.initialStart + deltaTimeSeconds)
        );
        newEnd = newStart + currentDuration;
      } else if (dragState.type === 'trim-left') {
        newStart = Math.max(0, Math.min(dragState.initialEnd - 0.3, dragState.initialStart + deltaTimeSeconds));
      } else if (dragState.type === 'trim-right') {
        newEnd = Math.min(
          totalDurationSeconds,
          Math.max(dragState.initialStart + 0.3, dragState.initialEnd + deltaTimeSeconds)
        );
      }

      newStart = Math.round(newStart * 10) / 10;
      newEnd = Math.round(newEnd * 10) / 10;

      const updatedCaptions = clip.captions.map((c) =>
        c.id === dragState.captionId ? { ...c, start: newStart, end: newEnd } : c
      );

      if (onUpdateCaptions) {
        onUpdateCaptions(updatedCaptions);
      }
    };

    const handleMouseUp = () => {
      if (dragState) {
        setDragState(null);
      }
    };

    if (dragState) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [dragState, clip.captions, totalDurationSeconds, getSecondsFromClientX, setCurrentTime, onExplicitSeek, onUpdateCaptions]);

  useEffect(() => {
    const el = timelineTrackContainerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const nextW = Math.round(el.getBoundingClientRect().width || el.clientWidth || 0);
      if (nextW > 40) setDesktopTrackWidthPx(nextW);
    };
    updateWidth();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, [zoomLevel]);

  const mobileTrackWidthPx = Math.max(480, Math.round(totalDurationSeconds * 24)) * zoomLevel;
  const mobilePixelsPerSecond = mobileTrackWidthPx / Math.max(0.5, totalDurationSeconds);

  const handleMobileTimelineScroll = useCallback(() => {
    if (isProgrammaticScrollRef.current || isTrimmingRef.current) return;
    const scroller = mobileScrollerRef.current;
    if (!scroller || scroller.clientWidth === 0) return;

    isUserMobileScrollingRef.current = true;
    if (mobileScrollEndTimerRef.current) {
      window.clearTimeout(mobileScrollEndTimerRef.current);
    }
    mobileScrollEndTimerRef.current = window.setTimeout(() => {
      isUserMobileScrollingRef.current = false;
    }, 150);

    if (isPlaying) {
      if (onTogglePlay) onTogglePlay();
      else setIsPlaying(false);
    }

    const nextTime = Math.max(
      0,
      Math.min(totalDurationSeconds, scroller.scrollLeft / Math.max(1, mobilePixelsPerSecond))
    );
    pendingMobileScrubTimeRef.current = Math.round(nextTime * 100) / 100;

    if (mobileScrubRafRef.current === null) {
      mobileScrubRafRef.current = requestAnimationFrame(() => {
        mobileScrubRafRef.current = null;
        const target = pendingMobileScrubTimeRef.current;
        if (target === null) return;
        pendingMobileScrubTimeRef.current = null;
        if (onExplicitSeek) onExplicitSeek(target);
        else setCurrentTime(target);
      });
    }
  }, [isPlaying, mobilePixelsPerSecond, onExplicitSeek, onTogglePlay, setCurrentTime, setIsPlaying, totalDurationSeconds]);

  useEffect(() => {
    if (isUserMobileScrollingRef.current || isTrimmingRef.current) return;
    const scroller = mobileScrollerRef.current;
    if (!scroller || scroller.clientWidth === 0) return;

    const clamped = Math.max(0, Math.min(totalDurationSeconds, Number(currentTime) || 0));
    const targetLeft = Math.round(clamped * mobilePixelsPerSecond);
    if (Math.abs(scroller.scrollLeft - targetLeft) < 1.5) return;

    isProgrammaticScrollRef.current = true;
    scroller.scrollLeft = targetLeft;
    requestAnimationFrame(() => {
      isProgrammaticScrollRef.current = false;
    });
  }, [currentTime, mobilePixelsPerSecond, totalDurationSeconds]);

  useEffect(() => {
    return () => {
      if (mobileScrollEndTimerRef.current) window.clearTimeout(mobileScrollEndTimerRef.current);
      if (mobileScrubRafRef.current !== null) cancelAnimationFrame(mobileScrubRafRef.current);
    };
  }, []);

  const handleVideoTrimPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    side: 'left' | 'right'
  ) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unsupported
    }
    isTrimmingRef.current = true;
    if (mobileScrollerRef.current) {
      mobileScrollerRef.current.style.overflowX = 'hidden';
      mobileScrollerRef.current.style.touchAction = 'none';
    }
    setIsVideoSelected(true);
    setSelectedCaptionId(null);
    setSelectedMotionId(null);
    const origStart = Math.max(0, Number(clip.startTime) || 0);
    const origEnd = Math.max(origStart + 0.5, Number(clip.endTime) || origStart + 30);
    const origDur = Math.max(0.5, origEnd - origStart);
    videoTrimDragRef.current = {
      side,
      startX: e.clientX,
      origStart,
      origEnd,
      origDur,
      maxEnd: Math.max(origEnd, effectiveSourceEndLimit),
      moved: false,
    };
    const initPreview = {
      side,
      origStart,
      origEnd,
      previewStartTime: origStart,
      previewEndTime: origEnd,
    };
    latestVideoTrimRef.current = initPreview;
    setVideoTrimPreview({
      side,
      previewStartTime: origStart,
      previewEndTime: origEnd,
    });
  };

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const drag = videoTrimDragRef.current;
      if (!drag) return;
      const desktopRect = timelineTrackContainerRef.current?.getBoundingClientRect();
      const mobileRect = mobileInnerTrackRef.current?.getBoundingClientRect();
      const activeWidth =
        desktopRect && desktopRect.width > 10
          ? desktopRect.width
          : mobileRect && mobileRect.width > 10
          ? mobileRect.width
          : 0;
      if (activeWidth <= 0) return;

      const deltaPx = e.clientX - drag.startX;
      if (Math.abs(deltaPx) >= 3) {
        drag.moved = true;
      }
      if (!drag.moved) return;

      const deltaSec = (deltaPx / activeWidth) * drag.origDur;

      let nextStart = drag.origStart;
      let nextEnd = drag.origEnd;
      if (drag.side === 'left') {
        nextStart = Math.round(Math.max(0, Math.min(drag.origEnd - 0.5, drag.origStart + deltaSec)) * 10) / 10;
      } else {
        nextEnd = Math.round(Math.max(drag.origStart + 0.5, Math.min(drag.maxEnd, drag.origEnd + deltaSec)) * 10) / 10;
      }

      latestVideoTrimRef.current = {
        side: drag.side,
        origStart: drag.origStart,
        origEnd: drag.origEnd,
        previewStartTime: nextStart,
        previewEndTime: nextEnd,
      };
      setVideoTrimPreview({
        side: drag.side,
        previewStartTime: nextStart,
        previewEndTime: nextEnd,
      });
      onScrubSourceTime?.(drag.side === 'left' ? nextStart : nextEnd);
    };

    const handlePointerUp = () => {
      isTrimmingRef.current = false;
      if (mobileScrollerRef.current) {
        mobileScrollerRef.current.style.overflowX = '';
        mobileScrollerRef.current.style.touchAction = '';
      }
      const drag = videoTrimDragRef.current;
      const latest = latestVideoTrimRef.current;
      if (!drag || !latest) return;

      videoTrimDragRef.current = null;
      latestVideoTrimRef.current = null;
      setVideoTrimPreview(null);

      if (!drag.moved) {
        return;
      }

      const finalStart = Math.max(0, latest.previewStartTime);
      const finalEnd = Math.max(finalStart + 0.5, latest.previewEndTime);
      const newDur = Math.round(Math.max(0.5, finalEnd - finalStart) * 10) / 10;
      const cutDelta = Math.round((finalStart - drag.origStart) * 100) / 100;

      if (Math.abs(finalStart - drag.origStart) < 0.05 && Math.abs(finalEnd - drag.origEnd) < 0.05) {
        return;
      }

      const shiftedCaptions = (clip.captions || [])
        .map((c) => ({
          ...c,
          start: Math.round(Math.max(0, c.start - cutDelta) * 10) / 10,
          end: Math.round(Math.min(newDur, c.end - cutDelta) * 10) / 10,
        }))
        .filter((c) => c.end - c.start >= 0.15);

      const shiftedMgs = (clip.motionGraphics || [])
        .map((mg) => {
          const s = Math.max(0, mg.startTime - cutDelta);
          const e = Math.min(newDur, mg.startTime + mg.duration - cutDelta);
          return {
            ...mg,
            startTime: Math.round(s * 10) / 10,
            duration: Math.round(Math.max(0.5, e - s) * 10) / 10,
            __keep: e - s >= 0.25,
          };
        })
        .filter((m) => m.__keep)
        .map(({ __keep, ...rest }) => rest);

      const durMins = Math.floor(newDur / 60).toString().padStart(2, '0');
      const durSecs = Math.floor(newDur % 60).toString().padStart(2, '0');

      if (onTrimClip) {
        onTrimClip(
          {
            startTime: finalStart,
            endTime: finalEnd,
            duration: `${durMins}:${durSecs}`,
            captions: shiftedCaptions,
            motionGraphics: shiftedMgs,
          },
          0
        );
      } else {
        onUpdateCaptions?.(shiftedCaptions);
        onUpdateMotionGraphics?.(shiftedMgs);
        onExplicitSeek?.(0);
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [clip.captions, clip.motionGraphics, onExplicitSeek, onScrubSourceTime, onTrimClip, onUpdateCaptions, onUpdateMotionGraphics]);

  const handleAddSubtitleAtPlayhead = () => {
    if (!onUpdateCaptions) return;
    const playheadTime = Math.round(currentTime * 10) / 10;
    const newCap: CaptionItem = {
      id: `c-new-${Date.now()}`,
      start: playheadTime,
      end: Math.min(totalDurationSeconds, Math.round((playheadTime + 2.5) * 10) / 10),
      text: 'TEKS SUBTITLE BARU',
      highlight: 'SUBTITLE BARU',
    };

    const updated = [...(clip.captions || []), newCap].sort((a, b) => a.start - b.start);
    onUpdateCaptions(updated);
    setSelectedCaptionId(newCap.id);
  };

  const handleSplitSubtitleAtPlayhead = () => {
    if (!onUpdateCaptions || !clip.captions) return;
    const activeSub = clip.captions.find(
      (c) => currentTime > c.start + 0.3 && currentTime < c.end - 0.3
    );
    if (!activeSub) return;

    const splitTime = Math.round(currentTime * 10) / 10;
    const firstHalf: CaptionItem = { ...activeSub, end: splitTime };
    const secondHalf: CaptionItem = {
      id: `c-split-${Date.now()}`,
      start: splitTime,
      end: activeSub.end,
      text: activeSub.text + ' (Lanjutan)',
      highlight: activeSub.highlight,
    };

    const updated = clip.captions
      .filter((c) => c.id !== activeSub.id)
      .concat([firstHalf, secondHalf])
      .sort((a, b) => a.start - b.start);

    onUpdateCaptions(updated);
    setSelectedCaptionId(secondHalf.id);
  };

  const handleDeleteSelectedCaption = () => {
    if (!selectedCaptionId || !onUpdateCaptions || !clip.captions) return;
    const updated = clip.captions.filter((c) => c.id !== selectedCaptionId);
    onUpdateCaptions(updated);
    setSelectedCaptionId(null);
  };

  const playheadPercentage = Math.min(100, Math.max(0, (currentTime / totalDurationSeconds) * 100));

  return (
    <div className="w-full bg-gray-950 border border-gray-800 rounded-2xl p-4 sm:p-5 flex flex-col gap-3.5 select-none">
      {/* Top Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-gray-800">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => (onExplicitSeek ? onExplicitSeek(0) : setCurrentTime(0))}
            className="p-2 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 cursor-pointer"
            title="Reset ke awal klip"
          >
            <RotateCcw className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => (onTogglePlay ? onTogglePlay() : setIsPlaying(!isPlaying))}
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-gray-950 font-extrabold text-xs cursor-pointer whitespace-nowrap"
          >
            {isPlaying ? (
              <>
                <Pause className="w-4 h-4 fill-current" /> Jeda
              </>
            ) : (
              <>
                <Play className="w-4 h-4 fill-current ml-0.5" /> Putar Pratinjau
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleAddSubtitleAtPlayhead}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-gray-900 hover:bg-gray-800 border border-gray-800 text-white text-xs font-bold cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5 text-emerald-400" />
            <span>Tambah Teks</span>
          </button>

          <button
            type="button"
            onClick={handleSplitSubtitleAtPlayhead}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-gray-900 hover:bg-gray-800 border border-gray-800 text-white text-xs font-bold cursor-pointer whitespace-nowrap"
          >
            <Scissors className="w-3.5 h-3.5 text-emerald-400" />
            <span className="hidden sm:inline">Split Teks</span>
          </button>

          {selectedCaptionId && (
            <button
              type="button"
              onClick={handleDeleteSelectedCaption}
              className="flex items-center gap-1 px-2.5 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Hapus</span>
            </button>
          )}
        </div>

        <div className="px-3.5 py-1.5 rounded-xl bg-gray-900 border border-gray-800 font-mono tabular-nums text-xs text-white font-bold flex items-center gap-2">
          <span className="text-emerald-400">{formatTime(currentTime)}</span>
          <span className="text-gray-600">/</span>
          <span className="text-gray-400">
            {formatTime(
              videoTrimPreview
                ? Math.max(0.5, videoTrimPreview.previewEndTime - videoTrimPreview.previewStartTime)
                : totalDurationSeconds
            )}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setIsAudioMuted(!isAudioMuted)}
            className={`p-2 rounded-lg text-xs border border-gray-800 cursor-pointer ${
              isAudioMuted ? 'bg-rose-500/15 text-rose-400' : 'bg-gray-900 text-gray-300 hover:text-white'
            }`}
          >
            {isAudioMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>

          <div className="flex items-center gap-1 bg-gray-900 border border-gray-800 p-1 rounded-lg">
            <button
              type="button"
              onClick={() => setZoomLevel(Math.max(0.8, Math.round((zoomLevel - 0.2) * 10) / 10))}
              className="p-1 text-gray-400 hover:text-white cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] text-white px-1 font-mono font-bold tabular-nums">
              {Math.round(zoomLevel * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoomLevel(Math.min(2.5, Math.round((zoomLevel + 0.2) * 10) / 10))}
              className="p-1 text-gray-400 hover:text-white cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Mobile CapCut Center-Needle & 1-Finger Filmstrip Scrubbing Timeline */}
      <div className="md:hidden relative w-full bg-gray-900 border border-gray-800 rounded-xl py-2.5 overflow-hidden">
        {/* Fixed Center Vertical Playhead Needle */}
        <div
          className="absolute top-1 bottom-1 left-1/2 -translate-x-1/2 w-0.5 bg-gradient-to-b from-white to-[#2563EB] pointer-events-none z-30 shadow-[0_0_8px_rgba(37,99,235,0.75)]"
          aria-hidden="true"
        >
          <div className="w-2.5 h-2.5 -ml-[4px] -top-1 absolute bg-white rotate-45 rounded-xs shadow-sm" />
        </div>

        <div
          ref={mobileScrollerRef}
          onScroll={handleMobileTimelineScroll}
          className="w-full overflow-x-auto touch-pan-x flex items-stretch"
        >
          <div className="w-[50%] shrink-0 pointer-events-none" />

          <div
            ref={mobileInnerTrackRef}
            className="shrink-0 flex flex-col gap-2"
            style={{ width: `${mobileTrackWidthPx}px` }}
          >
            {/* Mobile Ruler (Scroll-Driven, No Tap-Seek) */}
            <div className="h-7 bg-gray-950 border border-gray-800 rounded-lg px-2 flex items-center justify-between text-[10px] text-gray-400 font-mono tabular-nums pointer-events-none select-none">
              <span>00:00.0</span>
              <span>{formatTime(totalDurationSeconds * 0.25)}</span>
              <span>{formatTime(totalDurationSeconds * 0.5)}</span>
              <span>{formatTime(totalDurationSeconds * 0.75)}</span>
              <span>{formatTime(totalDurationSeconds)}</span>
            </div>

            {/* Mobile Track Video (h-16 / 64px, w-5 Touch Trim Handles, Tap Selects Only) */}
            {(() => {
              const origStart = Math.max(0, Number(clip.startTime) || 0);
              const origDur = Math.max(0.5, totalDurationSeconds);
              const trimLeftPct = videoTrimPreview
                ? Math.max(0, Math.min(92, ((videoTrimPreview.previewStartTime - origStart) / origDur) * 100))
                : 0;
              const trimWidthPct = videoTrimPreview
                ? Math.max(
                    6,
                    Math.min(
                      100 - trimLeftPct,
                      ((videoTrimPreview.previewEndTime - videoTrimPreview.previewStartTime) / origDur) * 100
                    )
                  )
                : 100;
              const previewDur = videoTrimPreview
                ? Math.max(0.5, videoTrimPreview.previewEndTime - videoTrimPreview.previewStartTime)
                : origDur;
              const mobileSegmentWidthPx = Math.max(24, (trimWidthPct / 100) * mobileTrackWidthPx);
              const mobileThumbCount = Math.max(1, Math.ceil(mobileSegmentWidthPx / 48));
              const activeSelection = isVideoSelected || Boolean(videoTrimPreview);

              return (
                <div className="relative h-16 w-full flex items-center">
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsVideoSelected(true);
                      setSelectedCaptionId(null);
                      setSelectedMotionId(null);
                    }}
                    className={`relative h-16 bg-gray-900 rounded-xl overflow-hidden ${
                      activeSelection
                        ? 'border-2 border-white ring-2 ring-[#2563EB] z-20'
                        : 'border border-white/20'
                    }`}
                    style={{
                      marginLeft: `${trimLeftPct}%`,
                      width: `${trimWidthPct}%`,
                      transition: videoTrimPreview ? 'none' : 'margin-left 140ms ease, width 140ms ease',
                    }}
                  >
                    <div
                      role="slider"
                      aria-label="Potong Awal Klip Video"
                      onPointerDown={(e) => handleVideoTrimPointerDown(e, 'left')}
                      style={{ touchAction: 'none' }}
                      className={`absolute left-0 top-0 bottom-0 w-5 h-full touch-none bg-white text-[#0A192F] z-30 flex items-center justify-center cursor-ew-resize select-none shadow-md transition-opacity ${
                        activeSelection ? 'opacity-100' : 'opacity-80'
                      }`}
                    >
                      <span className="w-1 h-7 rounded-full bg-[#0A192F]/85" />
                    </div>

                    <div className="w-full h-full flex flex-nowrap overflow-hidden pointer-events-none">
                      {Array.from({ length: mobileThumbCount }).map((_, idx) => {
                        const frameSrc =
                          filmstripFrames.length > 0
                            ? filmstripFrames[
                                Math.min(
                                  filmstripFrames.length - 1,
                                  Math.floor((idx / Math.max(1, mobileThumbCount)) * filmstripFrames.length)
                                )
                              ]
                            : instantFrameThumb || clip.thumbnailUrl || '';
                        return frameSrc ? (
                          <img
                            key={idx}
                            src={frameSrc}
                            alt=""
                            className="w-12 h-full shrink-0 object-cover object-[center_18%] brightness-105 contrast-105 border-r border-white/15 last:border-r-0 pointer-events-none"
                          />
                        ) : (
                          <div
                            key={idx}
                            className="w-12 h-full shrink-0 bg-slate-800/80 border-r border-white/10 last:border-r-0 pointer-events-none"
                          />
                        );
                      })}
                    </div>

                    <div
                      role="slider"
                      aria-label="Potong Akhir Klip Video"
                      onPointerDown={(e) => handleVideoTrimPointerDown(e, 'right')}
                      style={{ touchAction: 'none' }}
                      className={`absolute right-0 top-0 bottom-0 w-5 h-full touch-none bg-white text-[#0A192F] z-30 flex items-center justify-center cursor-ew-resize select-none shadow-md transition-opacity ${
                        activeSelection ? 'opacity-100' : 'opacity-80'
                      }`}
                    >
                      <span className="w-1 h-7 rounded-full bg-[#0A192F]/85" />
                    </div>

                    <span className="absolute top-1 left-6 px-1.5 py-0.5 rounded-md bg-[#0A192F]/85 text-white text-[10px] font-mono font-bold leading-none pointer-events-none z-20">
                      {videoTrimPreview
                        ? `${formatTime(previewDur)} (${videoTrimPreview.side === 'left' ? 'Awal' : 'Akhir'})`
                        : `${previewDur.toFixed(1)}s`}
                    </span>
                  </div>
                </div>
              );
            })()}

            {/* Mobile Track Audio (Shown Only When Non-Empty) */}
            {hasAudioItems && (
              <div
                className={`h-8 w-full rounded-lg flex items-center px-2 bg-gray-950 border border-gray-800 ${
                  isAudioMuted ? 'opacity-40' : ''
                }`}
              >
                <div className="w-full flex items-center gap-0.5 h-4 overflow-hidden">
                  {Array.from({ length: 48 }).map((_, i) => {
                    const height = Math.floor(Math.sin(i * 0.45) * 45 + 50);
                    return (
                      <div
                        key={i}
                        className={`flex-1 rounded-full ${
                          isAudioMuted ? 'bg-gray-600' : 'bg-emerald-500/50'
                        }`}
                        style={{ height: `${height}%` }}
                      />
                    );
                  })}
                </div>
              </div>
            )}

            {/* Mobile Track Subtitle (Shown Only When Non-Empty) */}
            {hasCaptionItems && showCaptionsTrack && (
              <div className="relative h-8 w-full bg-gray-950 border border-gray-800 rounded-lg overflow-hidden">
                {(clip.captions || []).map((cap) => {
                  const startPct = Math.max(0, Math.min(100, (cap.start / totalDurationSeconds) * 100));
                  const endPct = Math.max(0, Math.min(100, (cap.end / totalDurationSeconds) * 100));
                  const widthPct = Math.max(4, endPct - startPct);
                  const isSelected = selectedCaptionId === cap.id;
                  return (
                    <button
                      key={cap.id}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsVideoSelected(false);
                        setSelectedMotionId(null);
                        setSelectedCaptionId(cap.id);
                      }}
                      className={`absolute top-1 bottom-1 rounded-md text-[10px] font-bold px-1.5 truncate text-left ${
                        isSelected ? 'bg-emerald-500 text-gray-950 ring-1 ring-white z-20' : 'bg-gray-800 text-white z-10'
                      }`}
                      style={{ left: `${startPct}%`, width: `${widthPct}%` }}
                    >
                      {cap.text}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Mobile Track Overlay & Efek (Shown Only When Non-Empty) */}
            {hasOverlayItems && (
              <div className="relative h-8 w-full bg-gray-950 border border-gray-800 rounded-lg overflow-hidden">
                {(clip.motionGraphics || []).map((mg) => {
                  const startPct = Math.max(0, Math.min(100, (mg.startTime / totalDurationSeconds) * 100));
                  const widthPct = Math.max(5, Math.min(100 - startPct, (mg.duration / totalDurationSeconds) * 100));
                  const isSelected = selectedMotionId === mg.id;
                  return (
                    <button
                      key={mg.id}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsVideoSelected(false);
                        setSelectedCaptionId(null);
                        setSelectedMotionId(mg.id);
                      }}
                      className={`absolute top-1 bottom-1 rounded-md text-[10px] font-bold px-1.5 truncate text-left ${
                        isSelected ? 'bg-[#2563EB] text-white ring-1 ring-white z-20' : 'bg-indigo-600/90 text-white z-10'
                      }`}
                      style={{ left: `${startPct}%`, width: `${widthPct}%` }}
                    >
                      {mg.title || mg.type}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="w-[50%] shrink-0 pointer-events-none" />
        </div>
      </div>

      {/* Desktop Multi-Track Timeline Surface */}
      <div
        className="hidden md:flex relative w-full overflow-x-auto bg-gray-900 border border-gray-800 rounded-xl p-3 flex-col gap-2.5"
        style={{ minWidth: `${zoomLevel * 100}%` }}
      >
        {/* Ruler & Playhead */}
        <div className="flex items-center gap-2">
          <div className="w-20 sm:w-36 shrink-0 text-[11px] font-mono text-gray-400 font-bold px-1.5 sm:px-2 flex items-center justify-between">
            <span>Waktu</span>
            <span className="hidden sm:inline text-[10px] text-gray-500">Geser</span>
          </div>

          <div
            ref={timelineTrackContainerRef}
            onMouseDown={handleRulerMouseDown}
            className="relative flex-1 h-8 bg-gray-950 border border-gray-800 rounded-lg px-3 flex items-center justify-between text-[11px] text-gray-400 font-mono tabular-nums cursor-pointer select-none"
          >
            <span>00:00.0</span>
            <span>{formatTime(totalDurationSeconds * 0.2)}</span>
            <span>{formatTime(totalDurationSeconds * 0.4)}</span>
            <span>{formatTime(totalDurationSeconds * 0.6)}</span>
            <span>{formatTime(totalDurationSeconds * 0.8)}</span>
            <span>{formatTime(totalDurationSeconds)}</span>

            <div
              className="absolute top-0 bottom-0 w-0.5 bg-emerald-400 z-40 pointer-events-auto cursor-ew-resize group/playhead"
              style={{ left: `${playheadPercentage}%` }}
              onMouseDown={handleRulerMouseDown}
            >
              <div className="w-3.5 h-3.5 -ml-[6px] -top-1.5 absolute bg-emerald-400 rotate-45 rounded-xs shadow-md" />
            </div>
          </div>
        </div>

        {/* Track 1: Video Filmstrip (CapCut Magnetic Primary Track with Capsule Handles & + Button) */}
        <div className="flex items-center gap-2">
          <div className="w-20 sm:w-36 h-[62px] md:h-[76px] shrink-0 flex items-center justify-between bg-gray-950 border border-gray-800 px-1.5 sm:px-2 rounded-lg text-[11px] sm:text-xs font-bold text-white">
            <span className="flex items-center gap-1 truncate">
              <Film className="w-3.5 h-3.5 text-[#3B82F6] shrink-0" /> <span className="truncate">Video</span>
            </span>
            <Lock className="hidden sm:block w-3 h-3 text-gray-500 shrink-0" />
          </div>

          <div
            onClick={() => {
              setIsVideoSelected(true);
              setSelectedCaptionId(null);
              setSelectedMotionId(null);
            }}
            className="relative flex-1 h-[66px] md:h-[78px] bg-gray-950 border border-gray-800 rounded-xl p-1 flex items-center gap-1.5 overflow-visible cursor-pointer"
          >
            {(() => {
              const origStart = Math.max(0, Number(clip.startTime) || 0);
              const origDur = Math.max(0.5, totalDurationSeconds);
              const trimLeftPct = videoTrimPreview
                ? Math.max(0, Math.min(92, ((videoTrimPreview.previewStartTime - origStart) / origDur) * 100))
                : 0;
              const trimWidthPct = videoTrimPreview
                ? Math.max(
                    6,
                    Math.min(
                      100 - trimLeftPct,
                      ((videoTrimPreview.previewEndTime - videoTrimPreview.previewStartTime) / origDur) * 100
                    )
                  )
                : 100;
              const previewDur = videoTrimPreview
                ? Math.max(0.5, videoTrimPreview.previewEndTime - videoTrimPreview.previewStartTime)
                : origDur;
              const desktopSegmentWidthPx = Math.max(24, (trimWidthPct / 100) * desktopTrackWidthPx);
              const desktopThumbCount = Math.max(1, Math.ceil(desktopSegmentWidthPx / 48));
              const activeSelection = isVideoSelected || Boolean(videoTrimPreview);

              return (
                <div className="relative flex-1 h-full flex items-center min-w-0">
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsVideoSelected(true);
                      setSelectedCaptionId(null);
                      setSelectedMotionId(null);
                    }}
                    className={`relative h-full bg-gray-900 rounded-xl overflow-hidden ${
                      activeSelection
                        ? 'border-2 border-white ring-2 ring-[#2563EB] z-20'
                        : 'border border-white/20'
                    }`}
                    style={{
                      marginLeft: `${trimLeftPct}%`,
                      width: `${trimWidthPct}%`,
                      transition: videoTrimPreview ? 'none' : 'margin-left 140ms ease, width 140ms ease',
                    }}
                  >
                    {/* Left Vertical Capsule Handle */}
                    <div
                      role="slider"
                      aria-label="Potong Awal Klip Video"
                      onPointerDown={(e) => handleVideoTrimPointerDown(e, 'left')}
                      onMouseDown={(e) => e.stopPropagation()}
                      style={{ touchAction: 'none' }}
                      title="Geser untuk potong awal video (otomatis merapat ke 00:00)"
                      className={`absolute left-0 top-0 bottom-0 w-3.5 bg-white hover:bg-blue-50 text-[#0A192F] z-30 flex items-center justify-center cursor-ew-resize select-none shadow-md transition-opacity ${
                        activeSelection ? 'opacity-100' : 'opacity-0 hover:opacity-100'
                      }`}
                    >
                      <span className="w-1 h-6 rounded-full bg-[#0A192F]/85" />
                    </div>

                    <div className="w-full h-full flex flex-nowrap overflow-hidden">
                      {Array.from({ length: desktopThumbCount }).map((_, idx) => {
                        const frameSrc =
                          filmstripFrames.length > 0
                            ? filmstripFrames[
                                Math.min(
                                  filmstripFrames.length - 1,
                                  Math.floor((idx / Math.max(1, desktopThumbCount)) * filmstripFrames.length)
                                )
                              ]
                            : instantFrameThumb || clip.thumbnailUrl || '';
                        return frameSrc ? (
                          <img
                            key={idx}
                            src={frameSrc}
                            alt=""
                            className="w-12 h-full shrink-0 object-cover object-[center_18%] brightness-105 contrast-105 border-r border-white/15 last:border-r-0 pointer-events-none"
                          />
                        ) : (
                          <div
                            key={idx}
                            className="w-12 h-full shrink-0 bg-slate-800/80 border-r border-white/10 last:border-r-0 pointer-events-none"
                          />
                        );
                      })}
                    </div>

                    {/* Right Vertical Capsule Handle */}
                    <div
                      role="slider"
                      aria-label="Potong Akhir Klip Video"
                      onPointerDown={(e) => handleVideoTrimPointerDown(e, 'right')}
                      onMouseDown={(e) => e.stopPropagation()}
                      style={{ touchAction: 'none' }}
                      title="Geser untuk potong akhir video"
                      className={`absolute right-0 top-0 bottom-0 w-3.5 bg-white hover:bg-blue-50 text-[#0A192F] z-30 flex items-center justify-center cursor-ew-resize select-none shadow-md transition-opacity ${
                        activeSelection ? 'opacity-100' : 'opacity-0 hover:opacity-100'
                      }`}
                    >
                      <span className="w-1 h-6 rounded-full bg-[#0A192F]/85" />
                    </div>

                    <span className="absolute top-1.5 left-5 px-1.5 py-0.5 rounded-md bg-[#0A192F]/85 text-white text-[10px] font-mono font-bold leading-none pointer-events-none z-20">
                      {videoTrimPreview
                        ? `${formatTime(previewDur)} (Potong ${videoTrimPreview.side === 'left' ? 'Awal' : 'Akhir'})`
                        : `${previewDur.toFixed(1)}s`}
                    </span>
                  </div>

                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-[#3B82F6] z-30 pointer-events-none"
                    style={{ left: `${playheadPercentage}%` }}
                  />
                </div>
              );
            })()}

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                addVideoInputRef.current?.click();
              }}
              title="Ganti / Tambah Klip Video (.MP4)"
              aria-label="Tambah atau Ganti Klip Video"
              className="w-8 h-9 sm:w-9 sm:h-10 shrink-0 rounded-xl bg-white hover:bg-blue-50 text-[#0A192F] border border-slate-200 shadow-sm flex items-center justify-center cursor-pointer transition-colors"
            >
              <Plus className="w-4 h-4 stroke-[2.5]" />
            </button>
            <input
              ref={addVideoInputRef}
              type="file"
              accept="video/mp4,video/webm,video/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file || !onTrimClip) return;
                const url = URL.createObjectURL(file);
                onTrimClip({ mp4Url: url, videoSrc: url, startTime: 0 }, 0);
                e.target.value = '';
              }}
            />
          </div>
        </div>

        {/* Track 2: Audio (Only shown when audio/SFX items exist) */}
        {hasAudioItems && (
          <div className="flex items-center gap-2">
            <div className="w-20 sm:w-36 h-[34px] md:h-[36px] shrink-0 flex items-center justify-between bg-gray-950 border border-gray-800 px-1.5 sm:px-2 rounded-lg text-[11px] sm:text-xs font-bold text-gray-300">
              <span className="flex items-center gap-1 truncate">
                <Music className="w-3.5 h-3.5 text-gray-400 shrink-0" /> <span className="truncate">Audio</span>
              </span>
              <button
                type="button"
                onClick={() => setIsAudioMuted(!isAudioMuted)}
                className="text-gray-400 hover:text-white cursor-pointer"
              >
                {isAudioMuted ? <VolumeX className="w-3 h-3 text-rose-400" /> : <Volume2 className="w-3 h-3" />}
              </button>
            </div>

            <div
              onMouseDown={handleRulerMouseDown}
              className="relative flex-1 h-[34px] md:h-[36px] bg-gray-950 border border-gray-800 rounded-lg p-1 flex items-center overflow-hidden cursor-pointer"
            >
              <div
                className={`w-full h-full rounded-md flex items-center px-2 bg-gray-900 ${
                  isAudioMuted ? 'opacity-40' : ''
                }`}
              >
                <div className="w-full flex items-center gap-0.5 h-5 overflow-hidden">
                  {Array.from({ length: 64 }).map((_, i) => {
                    const height = Math.floor(Math.sin(i * 0.4) * 45 + 50);
                    return (
                      <div
                        key={i}
                        className={`flex-1 rounded-full ${
                          isAudioMuted ? 'bg-gray-600' : 'bg-emerald-500/50'
                        }`}
                        style={{ height: `${height}%` }}
                      />
                    );
                  })}
                </div>
              </div>

              <div
                className="absolute top-0 bottom-0 w-0.5 bg-emerald-400 z-30 pointer-events-none"
                style={{ left: `${playheadPercentage}%` }}
              />
            </div>
          </div>
        )}

        {/* Track 3: Interactive Subtitle Blocks (Only shown when text/subtitle items exist) */}
        {hasCaptionItems && (
          <div className="flex items-center gap-2">
            <div className="w-20 sm:w-36 h-[34px] md:h-[36px] shrink-0 flex items-center justify-between bg-gray-950 border border-gray-800 px-1.5 sm:px-2 rounded-lg text-[11px] sm:text-xs font-bold text-white">
              <span className="flex items-center gap-1 truncate">
                <MessageSquareText className="w-3.5 h-3.5 text-emerald-400 shrink-0" /> <span className="truncate">Subtitle</span>
              </span>
              <button
                type="button"
                onClick={() => setShowCaptionsTrack(!showCaptionsTrack)}
                className="text-gray-400 hover:text-white cursor-pointer"
              >
                {showCaptionsTrack ? (
                  <Eye className="w-3 h-3 text-emerald-400" />
                ) : (
                  <EyeOff className="w-3 h-3 text-gray-500" />
                )}
              </button>
            </div>

            <div
              onMouseDown={handleRulerMouseDown}
              className="relative flex-1 h-[34px] md:h-[36px] bg-gray-950 border border-gray-800 rounded-lg p-1 flex items-center overflow-hidden cursor-crosshair"
            >
              {showCaptionsTrack &&
                clip.captions &&
                clip.captions.map((cap) => {
                  const startPct = Math.max(0, Math.min(100, (cap.start / totalDurationSeconds) * 100));
                  const endPct = Math.max(0, Math.min(100, (cap.end / totalDurationSeconds) * 100));
                  const widthPct = Math.max(2.5, endPct - startPct);
                  const isSelected = selectedCaptionId === cap.id;
                  const isPlayheadOver = currentTime >= cap.start && currentTime <= cap.end;

                  return (
                    <div
                      key={cap.id}
                      onMouseDown={(e) => handleSubtitleMouseDown(e, cap, 'move-subtitle')}
                      className={`absolute h-[26px] md:h-[28px] rounded-md text-[11px] font-bold flex items-center justify-between px-1.5 transition-colors select-none cursor-grab active:cursor-grabbing ${
                        isSelected
                          ? 'bg-emerald-500 text-gray-950 ring-2 ring-white z-20'
                          : isPlayheadOver
                          ? 'bg-emerald-500/80 text-gray-950 z-15'
                          : 'bg-gray-800 text-white hover:bg-gray-700 z-10'
                      }`}
                      style={{
                        left: `${startPct}%`,
                        width: `${widthPct}%`,
                      }}
                      title={`Geser untuk atur waktu: ${cap.start}s - ${cap.end}s`}
                    >
                      <div
                        onMouseDown={(e) => handleSubtitleMouseDown(e, cap, 'trim-left')}
                        className="w-1.5 h-6 rounded-sm bg-current opacity-40 hover:opacity-100 cursor-ew-resize shrink-0 mr-1"
                      />
                      <div className="flex-1 min-w-0 flex items-center gap-1 overflow-hidden pointer-events-none">
                        <GripHorizontal className="w-3 h-3 opacity-60 shrink-0" />
                        <span className="truncate font-bold text-[10px] sm:text-[11px] uppercase">
                          {cap.text}
                        </span>
                      </div>
                      <div
                        onMouseDown={(e) => handleSubtitleMouseDown(e, cap, 'trim-right')}
                        className="w-1.5 h-6 rounded-sm bg-current opacity-40 hover:opacity-100 cursor-ew-resize shrink-0 ml-1"
                      />
                    </div>
                  );
                })}

              <div
                className="absolute top-0 bottom-0 w-0.5 bg-emerald-400 z-30 pointer-events-none"
                style={{ left: `${playheadPercentage}%` }}
              />
            </div>
          </div>
        )}

        {/* Track 4: Overlay & Efek (Only shown when motion/overlay items exist) */}
        {hasOverlayItems && (
          <div className="flex items-center gap-2">
            <div className="w-20 sm:w-36 h-[34px] md:h-[36px] shrink-0 flex items-center justify-between bg-gray-950 border border-gray-800 px-1.5 sm:px-2 rounded-lg text-[11px] sm:text-xs font-bold text-white">
              <span className="flex items-center gap-1 truncate">
                <Sparkles className="w-3.5 h-3.5 text-blue-400 shrink-0" /> <span className="truncate">Efek</span>
              </span>
            </div>

            <div
              onMouseDown={handleRulerMouseDown}
              className="relative flex-1 h-[34px] md:h-[36px] bg-gray-950 border border-gray-800 rounded-lg p-1 flex items-center overflow-hidden cursor-pointer"
            >
              {(clip.motionGraphics || []).map((mg) => {
                const startPct = Math.max(0, Math.min(100, (mg.startTime / totalDurationSeconds) * 100));
                const widthPct = Math.max(4, Math.min(100 - startPct, (mg.duration / totalDurationSeconds) * 100));
                const isSelected = selectedMotionId === mg.id;
                return (
                  <div
                    key={mg.id}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setIsVideoSelected(false);
                      setSelectedCaptionId(null);
                      setSelectedMotionId(mg.id);
                      if (onExplicitSeek) onExplicitSeek(mg.startTime);
                      else setCurrentTime(mg.startTime);
                    }}
                    className={`absolute h-[26px] md:h-[28px] rounded-md text-[10px] font-bold flex items-center justify-between gap-1 px-2 cursor-pointer select-none ${
                      isSelected
                        ? 'bg-[#2563EB] text-white ring-2 ring-white z-20'
                        : 'bg-indigo-600/90 text-white hover:bg-[#2563EB] z-10'
                    }`}
                    style={{ left: `${startPct}%`, width: `${widthPct}%` }}
                    title={`${mg.title} (${mg.startTime.toFixed(1)}s, ${mg.duration}s)`}
                  >
                    <span className="truncate">{mg.title || mg.type}</span>
                  </div>
                );
              })}

              <div
                className="absolute top-0 bottom-0 w-0.5 bg-emerald-400 z-30 pointer-events-none"
                style={{ left: `${playheadPercentage}%` }}
              />
            </div>
          </div>
        )}

        {/* Quick Edit Bar for Selected Remotion Motion Graphic */}
        {selectedMotionId &&
          (() => {
            const activeMg = (clip.motionGraphics || []).find((m) => m.id === selectedMotionId);
            if (!activeMg || !onUpdateMotionGraphics) return null;
            const updateField = (patch: Partial<MotionGraphicItem>) => {
              onUpdateMotionGraphics(
                (clip.motionGraphics || []).map((m) =>
                  m.id === activeMg.id ? { ...m, ...patch } : m
                )
              );
            };
            return (
              <div className="mt-1 p-2.5 rounded-xl bg-gray-950 border border-blue-500/40 flex flex-wrap items-center gap-2 text-xs text-white">
                <span className="text-[11px] font-bold text-blue-400 whitespace-nowrap">
                  Remotion ({activeMg.type}):
                </span>
                <input
                  type="text"
                  value={activeMg.title}
                  onChange={(e) => updateField({ title: e.target.value })}
                  placeholder="Judul"
                  className="bg-gray-900 border border-gray-800 rounded-lg px-2 py-1 text-xs text-white w-36"
                />
                <input
                  type="text"
                  value={activeMg.subtitle}
                  onChange={(e) => updateField({ subtitle: e.target.value })}
                  placeholder="Subjudul"
                  className="bg-gray-900 border border-gray-800 rounded-lg px-2 py-1 text-xs text-white w-40"
                />
                <input
                  type="color"
                  value={activeMg.accentColor || '#2563EB'}
                  onChange={(e) => updateField({ accentColor: e.target.value })}
                  title="Warna Aksen"
                  className="w-7 h-7 rounded border border-gray-700 bg-transparent cursor-pointer"
                />
                <label className="flex items-center gap-1 text-[11px] text-gray-300 font-mono">
                  <span>Mulai</span>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    max={Math.max(0, totalDurationSeconds - 0.5)}
                    value={activeMg.startTime}
                    onChange={(e) =>
                      updateField({
                        startTime: Math.max(
                          0,
                          Math.min(
                            totalDurationSeconds - 0.5,
                            Math.round((Number(e.target.value) || 0) * 10) / 10
                          )
                        ),
                      })
                    }
                    className="bg-gray-900 border border-gray-800 rounded-lg px-1.5 py-1 text-xs text-white w-14"
                  />
                </label>
                <label className="flex items-center gap-1 text-[11px] text-gray-300 font-mono">
                  <span>Durasi</span>
                  <input
                    type="number"
                    step="0.5"
                    min={0.5}
                    max={Math.max(0.5, totalDurationSeconds - activeMg.startTime)}
                    value={activeMg.duration}
                    onChange={(e) =>
                      updateField({
                        duration: Math.max(
                          0.5,
                          Math.min(
                            totalDurationSeconds - activeMg.startTime,
                            Math.round((Number(e.target.value) || 4) * 10) / 10
                          )
                        ),
                      })
                    }
                    className="bg-gray-900 border border-gray-800 rounded-lg px-1.5 py-1 text-xs text-white w-14"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => {
                    onUpdateMotionGraphics(
                      (clip.motionGraphics || []).filter((m) => m.id !== activeMg.id)
                    );
                    setSelectedMotionId(null);
                  }}
                  className="ml-auto inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/35 text-rose-300 font-bold cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Hapus
                </button>
              </div>
            );
          })()}
      </div>
    </div>
  );
};
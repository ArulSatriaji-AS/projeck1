import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Player, PlayerRef } from '@remotion/player';
import { ClipMotionComposition } from '../remotion/ClipMotionComposition';
import { ClipItem, AspectRatioType, CaptionStyleType, AutoReframeKeyframe, CaptionItem } from '../types';
import { SAMPLE_VIDEO_STREAM, CLIP_THUMBNAILS } from '../data/sampleData';
import { extractYouTubeVideoId, isDirectPlayableMediaUrl } from '../utils/youtubeTranscript';
import { evaluateAutoReframeCropRectAtTime } from '../utils/autoReframe';
import {
  extractLocalAudioWavBase64,
  uploadMediaBlobToGeminiFiles,
  deleteGeminiTempFile,
  snapSegmentsToSpeechOnsets,
} from '../utils/audioExtractor';
import {
  getSubtitleTemplateById,
  resolveEffectiveSubtitleStudioConfig,
} from '../utils/subtitleStudioCatalog';
import {
  findKeywordTokenIndex,
  getSubtitleWordTimingState,
  isBlueFillSubtitleConfig,
  splitGoldActiveTwoRows,
  splitLongCaptionsIntoShortPhrases,
  splitStackedKineticRows,
} from '../utils/subtitleHelpers';
import {
  SubtitlePanelView,
  SubtitlePhase,
  SubtitleStudioPanel,
} from './SubtitleStudioPanel';
import {
  buildClipCssFilter,
  buildFilterCssForPreset,
  VIDEO_FILTER_CATEGORIES,
  VIDEO_FILTERS_CATALOG,
  VideoFilterCategoryId,
} from '../utils/videoFilters';
import {
  formatSubtitleTextByCase,
  getAspectRatioTailwindClass,
  resolveClipFraming,
  resolveClipSubtitleRenderSpec,
} from '../utils/subtitleStyleMatcher';
import { parseQuoteWhiteWords } from '../utils/quoteWhiteCard';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  Download,
  Edit3,
  Crop,
  Maximize2,
  Sliders,
  Music,
  Type,
  MessageSquareText,
  Image as ImageIcon,
  X,
  Check,
  Sparkles,
  Loader2,
  Ban,
  ChevronDown,
  Film,
  Clock,
} from 'lucide-react';

type CropPresetType =
  | 'free'
  | 'original'
  | '9:16'
  | '16:9'
  | '1:1'
  | '4:3'
  | '3:4'
  | '5:8'
  | '2:1'
  | '2.35:1'
  | '1.85:1';

type MobileDockTab = 'edit' | 'audio' | 'teks' | 'subtitle' | 'latar' | 'rasio' | 'filter' | null;

interface CropRectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const DEFAULT_CROP_RECT: CropRectBox = { x: 0, y: 0, width: 100, height: 100 };

const CROP_PRESET_OPTIONS: {
  id: CropPresetType;
  label: string;
  ratio: number | 'original' | null;
  glyphW: number;
  glyphH: number;
  dashed?: boolean;
}[] = [
  { id: 'free', label: 'Bebas', ratio: null, glyphW: 14, glyphH: 14, dashed: true },
  { id: 'original', label: 'Asli', ratio: 'original', glyphW: 14, glyphH: 14, dashed: true },
  { id: '9:16', label: '9:16', ratio: 9 / 16, glyphW: 9, glyphH: 16 },
  { id: '16:9', label: '16:9', ratio: 16 / 9, glyphW: 18, glyphH: 10 },
  { id: '1:1', label: '1:1', ratio: 1, glyphW: 14, glyphH: 14 },
  { id: '4:3', label: '4:3', ratio: 4 / 3, glyphW: 16, glyphH: 12 },
  { id: '3:4', label: '3:4', ratio: 3 / 4, glyphW: 12, glyphH: 16 },
  { id: '5:8', label: '5:8', ratio: 5 / 8, glyphW: 10, glyphH: 16 },
  { id: '2:1', label: '2:1', ratio: 2, glyphW: 20, glyphH: 10 },
  { id: '2.35:1', label: '2.35:1', ratio: 2.35, glyphW: 22, glyphH: 9 },
  { id: '1.85:1', label: '1.85:1', ratio: 1.85, glyphW: 19, glyphH: 10 },
];

const ASPECT_OPTIONS: {
  value: AspectRatioType;
  label: string;
  glyphW: number;
  glyphH: number;
  dashed?: boolean;
}[] = [
  { value: 'original', label: 'Asli', glyphW: 14, glyphH: 14, dashed: true },
  { value: '9:16', label: '9:16', glyphW: 9, glyphH: 16 },
  { value: '16:9', label: '16:9', glyphW: 18, glyphH: 10 },
  { value: '1:1', label: '1:1', glyphW: 14, glyphH: 14 },
  { value: '4:3', label: '4:3', glyphW: 16, glyphH: 12 },
  { value: '3:4', label: '3:4', glyphW: 12, glyphH: 16 },
  { value: '5:8', label: '5:8', glyphW: 10, glyphH: 16 },
  { value: '2:1', label: '2:1', glyphW: 20, glyphH: 10 },
  { value: '2.35:1', label: '2.35:1', glyphW: 22, glyphH: 9 },
  { value: '1.85:1', label: '1.85:1', glyphW: 19, glyphH: 10 },
];

const captureSmallFrameThumbnail = (video: HTMLVideoElement | null): string | null => {
  if (!video) return null;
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
    if ((Number(video.currentTime) || 0) < 0.25) {
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let sum = 0;
      let count = 0;
      for (let i = 0; i < data.length; i += 16) {
        sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        count++;
      }
      if (count > 0 && sum / count < 12) return null;
    }
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch {
    return null;
  }
};

interface VideoPlayerVerticalProps {
  clip: ClipItem;
  videoId: string;
  videoSrc?: string;
  thumbnailUrl?: string;
  captionStyle: CaptionStyleType;
  setCaptionStyle: (style: CaptionStyleType) => void;
  aspectRatio: AspectRatioType;
  setAspectRatio: (ratio: AspectRatioType) => void;
  currentTime: number;
  setCurrentTime: React.Dispatch<React.SetStateAction<number>>;
  isPlaying: boolean;
  setIsPlaying: React.Dispatch<React.SetStateAction<boolean>>;
  onOpenCaptionEditor: () => void;
  onOpenExportModal: () => void;
  onUpdateClipTransform?: (patch: Partial<ClipItem>) => void;
  onVideoFrameReady?: (dataUrl: string) => void;
  instantFrameThumb?: string | null;
  exportResolution?: '720p' | '1080p' | '4K';
  onChangeExportResolution?: (res: '720p' | '1080p' | '4K') => void;
  videoRef?: React.MutableRefObject<HTMLVideoElement | null>;
  seekSignal?: { time: number; seq: number } | null;
  onExplicitSeek?: (seconds: number) => void;
  togglePlayRef?: React.MutableRefObject<(() => void) | null>;
  selectedCaptionId?: string | null;
  onSelectCaption?: (captionId: string | null) => void;
  sourceFile?: File | null;
}

export const VideoPlayerVertical: React.FC<VideoPlayerVerticalProps> = ({
  clip,
  videoId,
  videoSrc,
  thumbnailUrl,
  captionStyle,
  setCaptionStyle,
  aspectRatio,
  setAspectRatio,
  currentTime,
  setCurrentTime,
  isPlaying,
  setIsPlaying,
  onOpenCaptionEditor,
  onOpenExportModal,
  onUpdateClipTransform,
  onVideoFrameReady,
  instantFrameThumb,
  exportResolution = '1080p',
  onChangeExportResolution,
  videoRef: externalVideoRef,
  seekSignal,
  onExplicitSeek,
  togglePlayRef,
  selectedCaptionId: controlledSelectedCaptionId,
  onSelectCaption: onSelectCaptionProp,
  sourceFile,
}) => {
  const [isMuted, setIsMuted] = useState(false);
  const [isAutoMutedByPolicy, setIsAutoMutedByPolicy] = useState(false);
  const userExplicitlyMutedRef = useRef(false);
  const [isSyncBarOpen, setIsSyncBarOpen] = useState(false);
  const [localSyncOffset, setLocalSyncOffset] = useState<number>(clip.subtitleSyncOffset || 0);
  const [isPangkasOpen, setIsPangkasOpen] = useState(false);
  const [isAutoReframeOpen, setIsAutoReframeOpen] = useState(false);
  const [isRasioPanelOpen, setIsRasioPanelOpen] = useState(false);
  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState(false);
  const [filterPanelSubTab, setFilterPanelSubTab] = useState<'filter' | 'adjust'>('filter');
  const [filterCategory, setFilterCategory] = useState<VideoFilterCategoryId>('unggulan');
  const [mobileDockTab, setMobileDockTab] = useState<MobileDockTab>(null);
  const [pinchBadgeText, setPinchBadgeText] = useState<string | null>(null);
  const [liveSubScale, setLiveSubScale] = useState<number | null>(null);
  const [liveHookScale, setLiveHookScale] = useState<number | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 1280, h: 720 });
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 320, h: 568 });
  const [cropModalSize, setCropModalSize] = useState<{ w: number; h: number }>({ w: 320, h: 480 });
  const [cropDraft, setCropDraft] = useState<CropRectBox | null>(null);
  const [isCropModalPlaying, setIsCropModalPlaying] = useState(false);
  const [selectedStageOverlay, setSelectedStageOverlay] = useState<'video' | 'subtitle' | 'hook' | null>(null);
  const [liveSubPos, setLiveSubPos] = useState<{ x: number; y: number } | null>(null);
  const [liveHookPos, setLiveHookPos] = useState<{ x: number; y: number } | null>(null);
  const [liveVideoTransform, setLiveVideoTransform] = useState<{
    scale: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const [videoSnapGuides, setVideoSnapGuides] = useState<{ x: boolean; y: boolean }>({
    x: false,
    y: false,
  });
  const [reframeProcessState, setReframeProcessState] = useState<'idle' | 'processing' | 'done'>('idle');
  const [reframeProgressPct, setReframeProgressPct] = useState<number>(0);
  const [internalSelectedCaptionId, setInternalSelectedCaptionId] = useState<string | null>(null);
  const activeSelectedCaptionId =
    controlledSelectedCaptionId !== undefined ? controlledSelectedCaptionId : internalSelectedCaptionId;
  const handleSelectCaption = (id: string | null) => {
    setInternalSelectedCaptionId(id);
    onSelectCaptionProp?.(id);
  };
  const [isDesktopSubtitleOpen, setIsDesktopSubtitleOpen] = useState(false);
  const [subtitlePhase, setSubtitlePhase] = useState<SubtitlePhase>('create');
  const [subtitlePanelView, setSubtitlePanelView] = useState<SubtitlePanelView>('home');
  const [autoSubState, setAutoSubState] = useState<'idle' | 'processing' | 'done'>('idle');
  const [autoSubPct, setAutoSubPct] = useState<number>(0);
  const [autoSubError, setAutoSubError] = useState<string | null>(null);

  const stageFrameRef = useRef<HTMLDivElement | null>(null);
  const cropStageRef = useRef<HTMLDivElement | null>(null);
  const cropVideoRef = useRef<HTMLVideoElement | null>(null);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const bgVideoElementRef = useRef<HTMLVideoElement | null>(null);
  const splitBottomVideoRef = useRef<HTMLVideoElement | null>(null);
  const ytIframeRef = useRef<HTMLIFrameElement | null>(null);
  const remotionPlayerRef = useRef<PlayerRef | null>(null);
  const reframeJobTokenRef = useRef(0);
  const reframeDoneTimerRef = useRef<number | null>(null);
  const reframeRollbackRef = useRef<Partial<ClipItem> | null>(null);
  const autoSubAbortRef = useRef<AbortController | null>(null);
  const autoSubTimerRef = useRef<number | null>(null);
  const autoSubDoneTimerRef = useRef<number | null>(null);
  const cropSnapshotRef = useRef<{
    cropRect?: ClipItem['cropRect'];
    cropPreset?: ClipItem['cropPreset'];
    cropRotation?: number;
    clipCropZoom?: number;
    clipCropPanX?: number;
    clipCropPanY?: number;
    framingLayout?: ClipItem['framingLayout'];
  } | null>(null);
  const cropDragRef = useRef<{
    handle: 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e';
    startX: number;
    startY: number;
    startRect: CropRectBox;
    fitW: number;
    fitH: number;
    lockedAspect: number | null;
  } | null>(null);
  const pinchStateRef = useRef<{
    target: 'subtitle' | 'hook';
    startDist: number;
    startScale: number;
  } | null>(null);
  const overlayDragRef = useRef<{
    target: 'subtitle' | 'hook';
    mode: 'move' | 'resize';
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origScale: number;
    stageW: number;
    stageH: number;
    moved: boolean;
  } | null>(null);
  const videoPinchRef = useRef<{
    startDist: number;
    startScale: number;
    moved: boolean;
  } | null>(null);
  const videoDragRef = useRef<{
    mode: 'move' | 'resize';
    corner?: 'nw' | 'ne' | 'sw' | 'se';
    startX: number;
    startY: number;
    origScale: number;
    origOffsetX: number;
    origOffsetY: number;
    stageW: number;
    stageH: number;
    moved: boolean;
  } | null>(null);
  const pinchBadgeTimerRef = useRef<number | null>(null);
  const justPinchedUntilRef = useRef<number>(0);

  useEffect(() => {
    if (externalVideoRef) {
      externalVideoRef.current = videoElementRef.current;
    }
  });

  useEffect(() => {
    reframeJobTokenRef.current += 1;
    if (reframeDoneTimerRef.current) {
      window.clearTimeout(reframeDoneTimerRef.current);
      reframeDoneTimerRef.current = null;
    }
    if (autoSubAbortRef.current) {
      autoSubAbortRef.current.abort();
      autoSubAbortRef.current = null;
    }
    if (autoSubTimerRef.current) {
      window.clearInterval(autoSubTimerRef.current);
      autoSubTimerRef.current = null;
    }
    if (autoSubDoneTimerRef.current) {
      window.clearTimeout(autoSubDoneTimerRef.current);
      autoSubDoneTimerRef.current = null;
    }
    setAutoSubState('idle');
    setAutoSubPct(0);
    setAutoSubError(null);
    setIsDesktopSubtitleOpen(false);
    setSubtitlePhase('create');
    setSubtitlePanelView('home');
    setReframeProcessState('idle');
    setLiveSubScale(null);
    setLocalSyncOffset(clip.subtitleSyncOffset || 0);
    setLiveHookScale(null);
    setLiveSubPos(null);
    setLiveHookPos(null);
    setSelectedStageOverlay(null);
    setCropDraft(null);
    setIsCropModalPlaying(false);
  }, [clip.id]);

  useEffect(() => {
    if (controlledSelectedCaptionId) {
      setSubtitlePhase('edit');
      setIsDesktopSubtitleOpen(true);
      setMobileDockTab('subtitle');
    }
  }, [controlledSelectedCaptionId]);

  // Capture instant 0ms thumbnail whenever trimStart / trimEnd changes
  useEffect(() => {
    const thumb = captureSmallFrameThumbnail(videoElementRef.current);
    if (thumb) {
      onVideoFrameReady?.(thumb);
    }
  }, [clip.startTime, clip.endTime, onVideoFrameReady]);

  useEffect(() => {
    const el = stageFrameRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) {
        setStageSize({ w: rect.width, h: rect.height });
      }
    };
    updateSize();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateSize);
      return () => window.removeEventListener('resize', updateSize);
    }
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [aspectRatio, naturalSize.w, naturalSize.h, isPangkasOpen]);

  useEffect(() => {
    if (!isPangkasOpen) return;
    const el = cropStageRef.current;
    if (!el) return;
    const updateCropModalSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) {
        setCropModalSize({ w: rect.width, h: rect.height });
      }
    };
    updateCropModalSize();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateCropModalSize);
      return () => window.removeEventListener('resize', updateCropModalSize);
    }
    const ro = new ResizeObserver(updateCropModalSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isPangkasOpen, naturalSize.w, naturalSize.h]);

  const { framingLayout } = resolveClipFraming({
    ...clip,
    aspectRatio: aspectRatio === 'original' ? '16:9' : aspectRatio,
  });
  const subSpec = resolveClipSubtitleRenderSpec(clip.styleRecipe, captionStyle);
  const canvasBgMode = clip.canvasBgMode || 'blur';
  const canvasBgColor = clip.canvasBgColor || '#FFFFFF';
  const persistedVideoScale = Math.max(
    0.25,
    Math.min(
      3.0,
      Number.isFinite(Number(clip.scale)) && Number(clip.scale) > 0
        ? Number(clip.scale)
        : (Number(clip.clipCropZoom) || 100) / 100
    )
  );
  const persistedVideoOffsetX = Math.max(
    -65,
    Math.min(65, Number(clip.offsetX ?? clip.clipCropPanX ?? 0) || 0)
  );
  const persistedVideoOffsetY = Math.max(
    -65,
    Math.min(65, Number(clip.offsetY ?? clip.clipCropPanY ?? 0) || 0)
  );
  const activeVideoScale = Math.max(
    0.25,
    Math.min(3.0, liveVideoTransform ? liveVideoTransform.scale : persistedVideoScale)
  );
  const activeVideoOffsetX = Math.max(
    -65,
    Math.min(65, liveVideoTransform ? liveVideoTransform.offsetX : persistedVideoOffsetX)
  );
  const activeVideoOffsetY = Math.max(
    -65,
    Math.min(65, liveVideoTransform ? liveVideoTransform.offsetY : persistedVideoOffsetY)
  );
  const clipCropZoom = Math.round(activeVideoScale * 100);
  const clipCropPanX = activeVideoOffsetX;
  const clipCropPanY = activeVideoOffsetY;

  const normalizeCropRect = (raw?: Partial<CropRectBox> | null): CropRectBox => {
    if (!raw) return DEFAULT_CROP_RECT;
    const width = Math.max(10, Math.min(100, Number(raw.width ?? 100)));
    const height = Math.max(10, Math.min(100, Number(raw.height ?? 100)));
    const x = Math.max(0, Math.min(100 - width, Number(raw.x ?? 0)));
    const y = Math.max(0, Math.min(100 - height, Number(raw.y ?? 0)));
    return {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100,
    };
  };

  const vw = Math.max(1, naturalSize.w || 1280);
  const vh = Math.max(1, naturalSize.h || 720);
  const sourceAspectRatio = vw / vh;
  const stageW = Math.max(40, stageSize.w || 320);
  const stageH = Math.max(40, stageSize.h || 568);
  const stageAspect = stageW / stageH;

  const rawCropRect = normalizeCropRect(cropDraft || clip.cropRect);
  const activeCropRect =
    !isPangkasOpen && !cropDraft && clip.autoReframeEnabled && clip.autoReframeKeyframes?.length
      ? evaluateAutoReframeCropRectAtTime(clip, currentTime)
      : rawCropRect;
  const activeCropPreset: CropPresetType = (clip.cropPreset as CropPresetType) || 'free';
  const selectedPresetOpt = CROP_PRESET_OPTIONS.find((p) => p.id === activeCropPreset);
  const activePresetRatio: number | null =
    selectedPresetOpt?.ratio === 'original'
      ? sourceAspectRatio
      : typeof selectedPresetOpt?.ratio === 'number'
      ? selectedPresetOpt.ratio
      : null;

  const effectiveSubScale = Math.max(
    35,
    Math.min(250, Math.round(liveSubScale ?? Number(clip.subtitleScale ?? 85)))
  );
  const effectiveHookScale = Math.max(
    35,
    Math.min(250, Math.round(liveHookScale ?? Number(clip.hookScale ?? 100)))
  );
  const activeTplDefaultY = getSubtitleTemplateById(clip.subtitleStudioConfig?.templateId).defaultPosY;
  const activeSubPosX = Math.max(5, Math.min(95, Math.round(liveSubPos?.x ?? clip.subtitlePosX ?? 50)));
  const activeSubPosY = Math.max(
    5,
    Math.min(95, Math.round(liveSubPos?.y ?? clip.subtitlePosY ?? activeTplDefaultY ?? subSpec.subtitleY))
  );
  const activeHookPosX = Math.max(5, Math.min(95, Math.round(liveHookPos?.x ?? clip.hookPosX ?? 50)));
  const activeHookPosY = Math.max(
    5,
    Math.min(95, Math.round(liveHookPos?.y ?? clip.hookPosY ?? (clip.hookPosition === 'top' ? 16 : 76)))
  );
  const cropRotation = Math.max(-180, Math.min(180, Math.round(Number(clip.cropRotation) || 0)));

  const clipCssFilter = buildClipCssFilter(clip);
  const clipTransformStyle: React.CSSProperties = {
    transform: `translate(${clipCropPanX}%, ${clipCropPanY}%) scale(${activeVideoScale.toFixed(3)}) rotate(${cropRotation}deg)`,
    transformOrigin: 'center center',
    filter: clipCssFilter !== 'none' ? clipCssFilter : undefined,
  };

  // Source video fitted strictly (contain) inside full-screen Pangkas canvas
  const modalW = Math.max(60, cropModalSize.w || 320);
  const modalH = Math.max(60, cropModalSize.h || 480);
  const modalAspect = modalW / modalH;
  const modalSourceFitBox =
    sourceAspectRatio > modalAspect
      ? { w: modalW, h: modalW / sourceAspectRatio }
      : { w: modalH * sourceAspectRatio, h: modalH };

  // Cropped video viewport inside main stage
  const croppedAspectRatio =
    (vw * (activeCropRect.width / 100)) / Math.max(1, vh * (activeCropRect.height / 100));
  const isContainFraming = framingLayout === 'blur-backdrop-center';
  const croppedBox = isContainFraming
    ? croppedAspectRatio > stageAspect
      ? { w: stageW, h: stageW / croppedAspectRatio }
      : { w: stageH * croppedAspectRatio, h: stageH }
    : croppedAspectRatio > stageAspect
      ? { w: stageH * croppedAspectRatio, h: stageH }
      : { w: stageW, h: stageW / croppedAspectRatio };

  const applyCropPreset = (preset: CropPresetType) => {
    const presetOpt = CROP_PRESET_OPTIONS.find((p) => p.id === preset);
    if (!presetOpt || presetOpt.ratio === null) {
      onUpdateClipTransform?.({ cropPreset: 'free' });
      return;
    }
    if (presetOpt.ratio === 'original') {
      setCropDraft(null);
      onUpdateClipTransform?.({
        cropRect: DEFAULT_CROP_RECT,
        cropPreset: 'original',
      });
      return;
    }
    const targetRatio = presetOpt.ratio;
    let wPct = 100;
    let hPct = 100;
    if (targetRatio < sourceAspectRatio) {
      hPct = 100;
      wPct = Math.max(12, Math.min(100, (targetRatio / sourceAspectRatio) * 100));
    } else {
      wPct = 100;
      hPct = Math.max(12, Math.min(100, (sourceAspectRatio / targetRatio) * 100));
    }
    const nextRect = normalizeCropRect({
      x: (100 - wPct) / 2,
      y: (100 - hPct) / 2,
      width: wPct,
      height: hPct,
    });
    setCropDraft(null);
    onUpdateClipTransform?.({ cropRect: nextRect, cropPreset: preset });
  };

  const getAspectRatioNumericValue = (ratioKey: AspectRatioType): number => {
    switch (ratioKey) {
      case '16:9':
        return 16 / 9;
      case '1:1':
        return 1;
      case '4:5':
        return 4 / 5;
      case '3:4':
        return 3 / 4;
      case '4:3':
        return 4 / 3;
      case '5:8':
        return 5 / 8;
      case '2:1':
        return 2;
      case '2.35:1':
        return 2.35;
      case '1.85:1':
        return 1.85;
      case '9:16':
        return 9 / 16;
      case 'original':
      default:
        return sourceAspectRatio;
    }
  };

  const handleCancelAutoReframe = () => {
    reframeJobTokenRef.current += 1;
    if (reframeDoneTimerRef.current) {
      window.clearTimeout(reframeDoneTimerRef.current);
      reframeDoneTimerRef.current = null;
    }
    setReframeProcessState('idle');
    if (reframeRollbackRef.current) {
      onUpdateClipTransform?.(reframeRollbackRef.current);
      reframeRollbackRef.current = null;
    }
  };

  const detectAndApplySpeakerAutoCrop = async (
    targetAspectKey: AspectRatioType,
    enableReframe = true
  ) => {
    const myToken = ++reframeJobTokenRef.current;
    if (reframeDoneTimerRef.current) {
      window.clearTimeout(reframeDoneTimerRef.current);
      reframeDoneTimerRef.current = null;
    }
    reframeRollbackRef.current = {
      autoReframeEnabled: clip.autoReframeEnabled,
      autoReframeTargetAspect: clip.autoReframeTargetAspect,
      autoReframeSpeed: clip.autoReframeSpeed,
      autoReframeKeyframes: clip.autoReframeKeyframes,
      cropRect: clip.cropRect ? { ...clip.cropRect } : { ...DEFAULT_CROP_RECT },
      cropPreset: clip.cropPreset || 'free',
      clipCropPanX: clip.clipCropPanX ?? 0,
      clipCropPanY: clip.clipCropPanY ?? 0,
    };

    setReframeProgressPct(0);
    setReframeProcessState('processing');
    const collectedKeyframes: AutoReframeKeyframe[] = [];

    const vid = videoElementRef.current;
    const directUrl = clip.mp4Url || clip.videoSrc || videoSrc;
    const canOffscreenScan =
      !isYoutubeMode &&
      Boolean(directUrl) &&
      isDirectPlayableMediaUrl(directUrl || '') &&
      vid &&
      vid.videoWidth > 0;

    if (canOffscreenScan && directUrl) {
      try {
        const offVid = document.createElement('video');
        if (!directUrl.startsWith('blob:') && !directUrl.startsWith('data:')) {
          offVid.crossOrigin = 'anonymous';
        }
        offVid.muted = true;
        offVid.playsInline = true;
        offVid.preload = 'auto';
        offVid.src = directUrl;

        const ready = await new Promise<boolean>((resolve) => {
          const timer = window.setTimeout(() => resolve(false), 2600);
          offVid.onloadedmetadata = () => {
            window.clearTimeout(timer);
            resolve(true);
          };
          offVid.onerror = () => {
            window.clearTimeout(timer);
            resolve(false);
          };
        });

        if (reframeJobTokenRef.current !== myToken) {
          try {
            offVid.removeAttribute('src');
            offVid.load();
          } catch {
            // ignore
          }
          return;
        }

        if (ready && offVid.videoWidth > 0 && offVid.videoHeight > 0) {
          const sw = 160;
          const sh = 90;
          const scanCanvas = document.createElement('canvas');
          scanCanvas.width = sw;
          scanCanvas.height = sh;
          const ctx = scanCanvas.getContext('2d', { willReadFrequently: true });
          const FaceDetectorCtor = (
            window as unknown as {
              FaceDetector?: new (opts?: { fastMode?: boolean; maxDetectedFaces?: number }) => {
                detect: (src: HTMLCanvasElement) => Promise<Array<{ boundingBox: DOMRectReadOnly }>>;
              };
            }
          ).FaceDetector;
          const fd =
            typeof FaceDetectorCtor === 'function'
              ? (() => {
                  try {
                    return new FaceDetectorCtor({ fastMode: true, maxDetectedFaces: 4 });
                  } catch {
                    return null;
                  }
                })()
              : null;

          const segStart = Math.max(0, Number(clip.startTime) || 0);
          const segDur = Math.max(1.5, (Number(clip.endTime) || segStart + 10) - segStart);
          const steps = Math.min(8, Math.max(4, Math.round(segDur / 2)));

          for (let i = 0; i < steps; i++) {
            if (reframeJobTokenRef.current !== myToken) {
              try {
                offVid.pause();
                offVid.removeAttribute('src');
                offVid.load();
              } catch {
                // ignore
              }
              return;
            }
            const relT = (i / Math.max(1, steps - 1)) * Math.max(0.5, segDur - 0.15);
            const absT = Math.min(Math.max(0, (offVid.duration || segStart + segDur) - 0.05), segStart + relT);
            await new Promise<void>((resolve) => {
              let done = false;
              const finish = () => {
                if (!done) {
                  done = true;
                  offVid.removeEventListener('seeked', finish);
                  resolve();
                }
              };
              window.setTimeout(finish, 750);
              offVid.addEventListener('seeked', finish);
              try {
                offVid.currentTime = absT;
              } catch {
                finish();
              }
            });
            if (reframeJobTokenRef.current !== myToken) {
              try {
                offVid.pause();
                offVid.removeAttribute('src');
                offVid.load();
              } catch {
                // ignore
              }
              return;
            }

            let fx = 0.5;
            let fy = 0.38;
            let fw = 0.24;
            let fh = 0.34;
            if (ctx) {
              try {
                ctx.drawImage(offVid, 0, 0, sw, sh);
                let detected = false;
                if (fd) {
                  try {
                    const faces = await fd.detect(scanCanvas);
                    if (Array.isArray(faces) && faces.length > 0) {
                      const best = faces
                        .slice()
                        .sort(
                          (a, b) =>
                            b.boundingBox.width * b.boundingBox.height -
                            a.boundingBox.width * a.boundingBox.height
                        )[0];
                      const bb = best.boundingBox;
                      fx = Math.max(0.1, Math.min(0.9, (bb.x + bb.width / 2) / sw));
                      fy = Math.max(0.14, Math.min(0.82, (bb.y + bb.height / 2) / sh));
                      fw = Math.max(0.14, Math.min(0.55, bb.width / sw));
                      fh = Math.max(0.18, Math.min(0.6, bb.height / sh));
                      detected = true;
                    }
                  } catch {
                    // fallback
                  }
                }
                if (!detected) {
                  const imgData = ctx.getImageData(0, 0, sw, sh).data;
                  let sumX = 0;
                  let sumY = 0;
                  let wt = 0;
                  const minY = Math.floor(sh * 0.08);
                  const maxY = Math.floor(sh * 0.78);
                  for (let yy = minY; yy < maxY; yy++) {
                    for (let xx = Math.floor(sw * 0.06); xx < Math.floor(sw * 0.94); xx++) {
                      const idx = (yy * sw + xx) * 4;
                      const r = imgData[idx];
                      const g = imgData[idx + 1];
                      const b = imgData[idx + 2];
                      if (r > 90 && g > 38 && b > 18 && r > g && r > b && r - Math.min(g, b) > 14) {
                        sumX += xx;
                        sumY += yy;
                        wt += 1;
                      }
                    }
                  }
                  if (wt > 18) {
                    fx = Math.max(0.12, Math.min(0.88, sumX / wt / sw));
                    fy = Math.max(0.18, Math.min(0.72, sumY / wt / sh));
                  }
                }
              } catch {
                // cross-origin fallback
              }
            }
            collectedKeyframes.push({ time: relT, focusX: fx, focusY: fy, boxW: fw, boxH: fh });
            setReframeProgressPct(Math.max(8, Math.min(96, Math.round(((i + 1) / steps) * 95))));
          }

          try {
            offVid.pause();
            offVid.removeAttribute('src');
            offVid.load();
          } catch {
            // ignore
          }
        }
      } catch {
        // fallback to current frame below
      }
    }

    if (collectedKeyframes.length === 0) {
      setReframeProgressPct(25);
      await new Promise((resolve) => window.setTimeout(resolve, 120));
      if (reframeJobTokenRef.current !== myToken) return;
      setReframeProgressPct(65);
      await new Promise((resolve) => window.setTimeout(resolve, 120));
      if (reframeJobTokenRef.current !== myToken) return;
      setReframeProgressPct(92);
      await new Promise((resolve) => window.setTimeout(resolve, 110));
      if (reframeJobTokenRef.current !== myToken) return;

      let focusX = 0.5;
      let focusY = 0.36;
      let boxH = 0.34;
      if (vid && vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0) {
        try {
          const sw = 160;
          const sh = 90;
          const scanCanvas = document.createElement('canvas');
          scanCanvas.width = sw;
          scanCanvas.height = sh;
          const ctx = scanCanvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(vid, 0, 0, sw, sh);
            const imgData = ctx.getImageData(0, 0, sw, sh).data;
            let sumX = 0;
            let sumY = 0;
            let wt = 0;
            const minY = Math.floor(sh * 0.08);
            const maxY = Math.floor(sh * 0.78);
            for (let yy = minY; yy < maxY; yy++) {
              for (let xx = Math.floor(sw * 0.06); xx < Math.floor(sw * 0.94); xx++) {
                const idx = (yy * sw + xx) * 4;
                const r = imgData[idx];
                const g = imgData[idx + 1];
                const b = imgData[idx + 2];
                if (r > 90 && g > 38 && b > 18 && r > g && r > b && r - Math.min(g, b) > 14) {
                  sumX += xx;
                  sumY += yy;
                  wt += 1;
                }
              }
            }
            if (wt > 18) {
              focusX = Math.max(0.12, Math.min(0.88, sumX / wt / sw));
              focusY = Math.max(0.18, Math.min(0.72, sumY / wt / sh));
            }
          }
        } catch {
          // ignore
        }
      }
      collectedKeyframes.push({ time: 0, focusX, focusY, boxW: 0.24, boxH });
    }

    if (reframeJobTokenRef.current !== myToken) return;

    const sortedXs = collectedKeyframes.map((k) => k.focusX).sort((a, b) => a - b);
    const sortedYs = collectedKeyframes.map((k) => k.focusY).sort((a, b) => a - b);
    const sortedHs = collectedKeyframes.map((k) => k.boxH).sort((a, b) => a - b);
    const mid = Math.floor(collectedKeyframes.length / 2);
    const medX = sortedXs[mid] ?? 0.5;
    const medY = sortedYs[mid] ?? 0.36;
    const medH = sortedHs[mid] ?? 0.34;

    const effectiveTargetRatio =
      targetAspectKey === 'original'
        ? aspectRatio === 'original'
          ? sourceAspectRatio
          : getAspectRatioNumericValue(aspectRatio)
        : getAspectRatioNumericValue(targetAspectKey);

    let maxW = 100;
    let maxH = 100;
    if (effectiveTargetRatio < sourceAspectRatio) {
      maxH = 100;
      maxW = Math.max(15, Math.min(100, (effectiveTargetRatio / sourceAspectRatio) * 100));
    } else {
      maxW = 100;
      maxH = Math.max(15, Math.min(100, (sourceAspectRatio / effectiveTargetRatio) * 100));
    }

    const tightenScale = maxW >= 88 && maxH >= 88 ? 0.78 : 1;
    const wPct = Math.max(15, Math.min(100, maxW * tightenScale));
    const hPct = Math.max(15, Math.min(100, maxH * tightenScale));
    const targetCenterY = Math.max(0.18, Math.min(0.78, medY + medH * 0.22));
    const xPct = Math.max(0, Math.min(100 - wPct, medX * 100 - wPct / 2));
    const yPct = Math.max(0, Math.min(100 - hPct, targetCenterY * 100 - hPct / 2));

    const nextRect = normalizeCropRect({
      x: xPct,
      y: yPct,
      width: wPct,
      height: hPct,
    });
    const matchedPreset = CROP_PRESET_OPTIONS.some((p) => p.id === targetAspectKey)
      ? (targetAspectKey as CropPresetType)
      : CROP_PRESET_OPTIONS.some((p) => p.id === aspectRatio)
      ? (aspectRatio as CropPresetType)
      : 'free';

    reframeRollbackRef.current = null;
    setCropDraft(null);
    onUpdateClipTransform?.({
      autoReframeEnabled: enableReframe,
      autoReframeTargetAspect: targetAspectKey,
      autoReframeSpeed: clip.autoReframeSpeed || 'normal',
      autoReframeKeyframes: collectedKeyframes,
      cropRect: nextRect,
      cropPreset: matchedPreset,
      clipCropPanX: 0,
      clipCropPanY: 0,
      offsetX: 0,
      offsetY: 0,
    });

    setReframeProgressPct(100);
    setReframeProcessState('done');
    reframeDoneTimerRef.current = window.setTimeout(() => {
      setReframeProcessState('idle');
      reframeDoneTimerRef.current = null;
    }, 2000);
  };

  const openFullScreenPangkas = () => {
    if (videoElementRef.current && !videoElementRef.current.paused) {
      videoElementRef.current.pause();
    }
    bgVideoElementRef.current?.pause();
    splitBottomVideoRef.current?.pause();
    if (isYoutubeMode && isPlaying) {
      sendYtCommand('pauseVideo');
    }
    setIsPlaying(false);
    setIsCropModalPlaying(false);
    setIsRasioPanelOpen(false);
    setIsAutoReframeOpen(false);
    cropSnapshotRef.current = {
      cropRect: clip.cropRect ? { ...clip.cropRect } : { ...DEFAULT_CROP_RECT },
      cropPreset: clip.cropPreset || 'free',
      cropRotation: Number(clip.cropRotation) || 0,
      clipCropZoom: clip.clipCropZoom ?? 100,
      clipCropPanX: clip.clipCropPanX ?? 0,
      clipCropPanY: clip.clipCropPanY ?? 0,
      scale: activeVideoScale,
      offsetX: activeVideoOffsetX,
      offsetY: activeVideoOffsetY,
      framingLayout: clip.framingLayout,
    };
    setCropDraft(null);
    setIsPangkasOpen(true);
  };

  const handleCancelPangkas = () => {
    if (cropVideoRef.current && !cropVideoRef.current.paused) {
      cropVideoRef.current.pause();
    }
    setIsCropModalPlaying(false);
    setCropDraft(null);
    if (cropSnapshotRef.current) {
      onUpdateClipTransform?.(cropSnapshotRef.current);
      cropSnapshotRef.current = null;
    }
    setIsPangkasOpen(false);
  };

  const handleResetPangkas = () => {
    setCropDraft(null);
    onUpdateClipTransform?.({
      cropRect: DEFAULT_CROP_RECT,
      cropPreset: 'free',
      cropRotation: 0,
      clipCropZoom: 100,
      clipCropPanX: 0,
      clipCropPanY: 0,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
    });
  };

  const handleConfirmPangkas = () => {
    if (cropVideoRef.current && !cropVideoRef.current.paused) {
      cropVideoRef.current.pause();
    }
    setIsCropModalPlaying(false);
    if (cropDraft) {
      onUpdateClipTransform?.({ cropRect: cropDraft });
      setCropDraft(null);
    }
    cropSnapshotRef.current = null;
    setIsPangkasOpen(false);
  };

  const handleCropPointerDown = (
    handle: 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e',
    e: React.PointerEvent<HTMLElement>
  ) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    cropDragRef.current = {
      handle,
      startX: e.clientX,
      startY: e.clientY,
      startRect: activeCropRect,
      fitW: Math.max(40, modalSourceFitBox.w),
      fitH: Math.max(40, modalSourceFitBox.h),
      lockedAspect: handle === 'move' ? null : activePresetRatio,
    };
  };

  useEffect(() => {
    if (!isPangkasOpen) {
      cropDragRef.current = null;
      return;
    }
    const handlePointerMove = (e: PointerEvent) => {
      const drag = cropDragRef.current;
      if (!drag) return;
      const { handle, startX, startY, startRect, fitW, fitH, lockedAspect } = drag;
      const dxPx = e.clientX - startX;
      const dyPx = e.clientY - startY;
      const minW = Math.max(24, fitW * 0.12);
      const minH = Math.max(24, fitH * 0.12);

      let px = (startRect.x / 100) * fitW;
      let py = (startRect.y / 100) * fitH;
      let pw = (startRect.width / 100) * fitW;
      let ph = (startRect.height / 100) * fitH;
      const right0 = px + pw;
      const bottom0 = py + ph;

      if (handle === 'move') {
        px = Math.max(0, Math.min(fitW - pw, px + dxPx));
        py = Math.max(0, Math.min(fitH - ph, py + dyPx));
      } else {
        let nextLeft = px;
        let nextTop = py;
        let nextRight = right0;
        let nextBottom = bottom0;

        if (handle.includes('w')) {
          nextLeft = Math.max(0, Math.min(right0 - minW, px + dxPx));
        }
        if (handle.includes('e')) {
          nextRight = Math.min(fitW, Math.max(px + minW, right0 + dxPx));
        }
        if (handle.includes('n')) {
          nextTop = Math.max(0, Math.min(bottom0 - minH, py + dyPx));
        }
        if (handle.includes('s')) {
          nextBottom = Math.min(fitH, Math.max(py + minH, bottom0 + dyPx));
        }

        pw = nextRight - nextLeft;
        ph = nextBottom - nextTop;
        px = nextLeft;
        py = nextTop;

        if (lockedAspect && lockedAspect > 0) {
          if (handle === 'n' || handle === 's') {
            const targetW = Math.max(minW, ph * lockedAspect);
            const cx = nextLeft + pw / 2;
            const clampedW = Math.min(fitW, targetW);
            const clampedH = clampedW / lockedAspect;
            px = Math.max(0, Math.min(fitW - clampedW, cx - clampedW / 2));
            pw = clampedW;
            ph = Math.min(fitH, clampedH);
            py = handle === 'n' ? Math.max(0, bottom0 - ph) : Math.min(fitH - ph, nextTop);
          } else {
            let targetH = Math.max(minH, pw / lockedAspect);
            if (handle.includes('n')) {
              const maxAvailH = bottom0;
              if (targetH > maxAvailH) {
                targetH = maxAvailH;
                pw = targetH * lockedAspect;
                px = handle.includes('w') ? right0 - pw : nextLeft;
              }
              ph = targetH;
              py = bottom0 - ph;
            } else {
              const maxAvailH = fitH - nextTop;
              if (targetH > maxAvailH) {
                targetH = maxAvailH;
                pw = targetH * lockedAspect;
                px = handle.includes('w') ? right0 - pw : nextLeft;
              }
              ph = targetH;
              py = nextTop;
            }
          }
        }
      }

      const nextRect = normalizeCropRect({
        x: (px / fitW) * 100,
        y: (py / fitH) * 100,
        width: (pw / fitW) * 100,
        height: (ph / fitH) * 100,
      });
      setCropDraft(nextRect);
    };

    const handlePointerUp = () => {
      const drag = cropDragRef.current;
      if (!drag) return;
      cropDragRef.current = null;
      setCropDraft((current) => {
        if (current) {
          onUpdateClipTransform?.({ cropRect: current });
        }
        return null;
      });
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [isPangkasOpen, onUpdateClipTransform]);

  const getTouchDistance = (touches: React.TouchList) => {
    const t0 = touches[0];
    const t1 = touches[1];
    return Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
  };

  const showPinchPercentageBadge = (pct: number) => {
    setPinchBadgeText(`${pct}%`);
    if (pinchBadgeTimerRef.current) {
      window.clearTimeout(pinchBadgeTimerRef.current);
    }
    pinchBadgeTimerRef.current = window.setTimeout(() => {
      setPinchBadgeText(null);
    }, 900);
  };

  const handleOverlayPinchStart = (
    target: 'subtitle' | 'hook',
    e: React.TouchEvent<HTMLDivElement>
  ) => {
    if (e.touches.length !== 2) return;
    e.stopPropagation();
    e.preventDefault();
    overlayDragRef.current = null;
    setSelectedStageOverlay(target);
    const startDist = Math.max(12, getTouchDistance(e.touches));
    const startScale = target === 'subtitle' ? effectiveSubScale : effectiveHookScale;
    pinchStateRef.current = { target, startDist, startScale };
    justPinchedUntilRef.current = Date.now() + 450;
    showPinchPercentageBadge(startScale);
  };

  const handleOverlayPinchMove = (
    target: 'subtitle' | 'hook',
    e: React.TouchEvent<HTMLDivElement>
  ) => {
    if (e.touches.length !== 2 || !pinchStateRef.current || pinchStateRef.current.target !== target) {
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    const dist = Math.max(12, getTouchDistance(e.touches));
    const nextPct = Math.max(
      35,
      Math.min(250, Math.round(pinchStateRef.current.startScale * (dist / pinchStateRef.current.startDist)))
    );
    justPinchedUntilRef.current = Date.now() + 450;
    if (target === 'subtitle') {
      setLiveSubScale(nextPct);
      onUpdateClipTransform?.({ subtitleScale: nextPct });
    } else {
      setLiveHookScale(nextPct);
      onUpdateClipTransform?.({ hookScale: nextPct });
    }
    showPinchPercentageBadge(nextPct);
  };

  const handleOverlayPinchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (pinchStateRef.current && e.touches.length < 2) {
      e.stopPropagation();
      justPinchedUntilRef.current = Date.now() + 350;
      pinchStateRef.current = null;
    }
  };

  const startOverlayPointer = (
    target: 'subtitle' | 'hook',
    mode: 'move' | 'resize',
    e: React.PointerEvent<HTMLElement>
  ) => {
    if (pinchStateRef.current) return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedStageOverlay(target);
    const rect = stageFrameRef.current?.getBoundingClientRect();
    overlayDragRef.current = {
      target,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origX: target === 'subtitle' ? activeSubPosX : activeHookPosX,
      origY: target === 'subtitle' ? activeSubPosY : activeHookPosY,
      origScale: target === 'subtitle' ? effectiveSubScale : effectiveHookScale,
      stageW: Math.max(80, rect?.width || stageW),
      stageH: Math.max(80, rect?.height || stageH),
      moved: false,
    };
  };

  useEffect(() => {
    const onMove = (ev: PointerEvent) => {
      const drag = overlayDragRef.current;
      if (!drag || pinchStateRef.current) return;
      const dx = ev.clientX - drag.startX;
      const dy = ev.clientY - drag.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;

      if (drag.mode === 'resize') {
        const deltaPct = ((dx * 1.4 + dy * 0.7) / Math.max(120, drag.stageW)) * 120;
        const nextPct = Math.max(35, Math.min(250, Math.round(drag.origScale + deltaPct)));
        if (drag.target === 'subtitle') {
          setLiveSubScale(nextPct);
          onUpdateClipTransform?.({ subtitleScale: nextPct });
        } else {
          setLiveHookScale(nextPct);
          onUpdateClipTransform?.({ hookScale: nextPct });
        }
        showPinchPercentageBadge(nextPct);
      } else {
        let nextX = Math.max(5, Math.min(95, Math.round(drag.origX + (dx / drag.stageW) * 100)));
        let nextY = Math.max(5, Math.min(95, Math.round(drag.origY + (dy / drag.stageH) * 100)));
        if (Math.abs(nextX - 50) <= 2) nextX = 50;
        if (Math.abs(nextY - 50) <= 2) nextY = 50;
        if (drag.target === 'subtitle') {
          setLiveSubPos({ x: nextX, y: nextY });
          onUpdateClipTransform?.({ subtitlePosX: nextX, subtitlePosY: nextY });
        } else {
          setLiveHookPos({ x: nextX, y: nextY });
          onUpdateClipTransform?.({ hookPosX: nextX, hookPosY: nextY });
        }
      }
    };

    const onUp = () => {
      const drag = overlayDragRef.current;
      if (!drag) return;
      overlayDragRef.current = null;
      if (!drag.moved && drag.mode === 'move' && Date.now() > justPinchedUntilRef.current) {
        // Plain tap selects overlay; second tap can toggle playback without blocking selection
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [onUpdateClipTransform, stageW, stageH]);

  const commitVideoTransform = useCallback(
    (scale: number, offsetX: number, offsetY: number) => {
      const safeScale = Math.max(0.25, Math.min(3.0, Math.round(scale * 100) / 100));
      const safeX = Math.max(-65, Math.min(65, Math.round(offsetX * 10) / 10));
      const safeY = Math.max(-65, Math.min(65, Math.round(offsetY * 10) / 10));
      onUpdateClipTransform?.({
        scale: safeScale,
        offsetX: safeX,
        offsetY: safeY,
        clipCropZoom: Math.round(safeScale * 100),
        clipCropPanX: safeX,
        clipCropPanY: safeY,
      });
    },
    [onUpdateClipTransform]
  );

  const startVideoTransformPointer = (
    mode: 'move' | 'resize',
    e: React.PointerEvent<HTMLElement>,
    corner?: 'nw' | 'ne' | 'sw' | 'se'
  ) => {
    if (isPangkasOpen || videoPinchRef.current) return;
    e.stopPropagation();
    if (mode === 'resize') {
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore if unsupported
      }
    }
    setSelectedStageOverlay('video');
    const rect = stageFrameRef.current?.getBoundingClientRect();
    videoDragRef.current = {
      mode,
      corner,
      startX: e.clientX,
      startY: e.clientY,
      origScale: activeVideoScale,
      origOffsetX: activeVideoOffsetX,
      origOffsetY: activeVideoOffsetY,
      stageW: Math.max(80, rect?.width || stageW),
      stageH: Math.max(80, rect?.height || stageH),
      moved: false,
    };
  };

  const handleVideoStageTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isPangkasOpen) return;
    if (e.touches.length === 2) {
      e.stopPropagation();
      e.preventDefault();
      videoDragRef.current = null;
      setSelectedStageOverlay('video');
      const startDist = Math.max(12, getTouchDistance(e.touches));
      videoPinchRef.current = {
        startDist,
        startScale: activeVideoScale,
        moved: false,
      };
      justPinchedUntilRef.current = Date.now() + 450;
      showPinchPercentageBadge(Math.round(activeVideoScale * 100));
    }
  };

  const handleVideoStageTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const pinch = videoPinchRef.current;
    if (!pinch || e.touches.length !== 2) return;
    e.stopPropagation();
    e.preventDefault();
    const dist = Math.max(12, getTouchDistance(e.touches));
    const nextScale = Math.max(
      0.25,
      Math.min(3.0, Math.round(pinch.startScale * (dist / Math.max(12, pinch.startDist)) * 100) / 100)
    );
    pinch.moved = true;
    justPinchedUntilRef.current = Date.now() + 450;
    setLiveVideoTransform({
      scale: nextScale,
      offsetX: activeVideoOffsetX,
      offsetY: activeVideoOffsetY,
    });
    showPinchPercentageBadge(Math.round(nextScale * 100));
  };

  const handleVideoStageTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const pinch = videoPinchRef.current;
    if (pinch && e.touches.length < 2) {
      videoPinchRef.current = null;
      justPinchedUntilRef.current = Date.now() + 350;
      if (pinch.moved) {
        setLiveVideoTransform((cur) => {
          if (cur) commitVideoTransform(cur.scale, cur.offsetX, cur.offsetY);
          return null;
        });
      }
    }
  };

  useEffect(() => {
    const onMove = (ev: PointerEvent) => {
      const drag = videoDragRef.current;
      if (!drag || videoPinchRef.current) return;
      const dx = ev.clientX - drag.startX;
      const dy = ev.clientY - drag.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
      if (!drag.moved) return;

      if (drag.mode === 'resize') {
        const corner = drag.corner || 'se';
        const sx = corner.includes('w') ? -1 : 1;
        const sy = corner.includes('n') ? -1 : 1;
        const baseRadius = Math.max(60, Math.hypot(drag.stageW, drag.stageH) * 0.42);
        const diagDelta = (dx * sx + dy * sy) * 0.72;
        const nextScale = Math.max(
          0.25,
          Math.min(3.0, Math.round(drag.origScale * (1 + diagDelta / baseRadius) * 100) / 100)
        );
        setLiveVideoTransform({
          scale: nextScale,
          offsetX: drag.origOffsetX,
          offsetY: drag.origOffsetY,
        });
        showPinchPercentageBadge(Math.round(nextScale * 100));
      } else {
        let nextX = Math.max(-65, Math.min(65, Math.round((drag.origOffsetX + (dx / drag.stageW) * 100) * 10) / 10));
        let nextY = Math.max(-65, Math.min(65, Math.round((drag.origOffsetY + (dy / drag.stageH) * 100) * 10) / 10));
        const snapX = Math.abs(nextX) <= 2;
        const snapY = Math.abs(nextY) <= 2;
        if (snapX) nextX = 0;
        if (snapY) nextY = 0;
        setVideoSnapGuides({ x: snapX, y: snapY });
        setLiveVideoTransform({
          scale: drag.origScale,
          offsetX: nextX,
          offsetY: nextY,
        });
      }
    };

    const onUp = () => {
      const drag = videoDragRef.current;
      if (!drag) return;
      videoDragRef.current = null;
      setVideoSnapGuides({ x: false, y: false });
      if (drag.moved) {
        setLiveVideoTransform((cur) => {
          if (cur) commitVideoTransform(cur.scale, cur.offsetX, cur.offsetY);
          return null;
        });
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [commitVideoTransform]);

  const directCandidate = clip.mp4Url || clip.videoSrc || videoSrc || '';
  const hasDirectVideo = isDirectPlayableMediaUrl(directCandidate);
  const ytId = !hasDirectVideo
    ? extractYouTubeVideoId(clip.youtubeVideoId || videoId || clip.thumbnailUrl || '')
    : null;
  const isYoutubeMode = Boolean(ytId && !hasDirectVideo);

  const effectiveDirectSrc = hasDirectVideo ? directCandidate : SAMPLE_VIDEO_STREAM;
  const effectivePoster =
    clip.thumbnailUrl ||
    thumbnailUrl ||
    (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : CLIP_THUMBNAILS[0]);

  const ytLiveTimeRef = useRef<number>(0);
  const ytHoldUntilRef = useRef<number>(0);
  const playSeekHoldUntilRef = useRef<number>(0);
  const expectedResumeSrcRef = useRef<number>(0);

  const sendYtCommand = useCallback((func: string, args: any[] = []) => {
    const win = ytIframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
    } catch {
      // ignore cross-origin postMessage startup timing
    }
  }, []);

  useEffect(() => {
    if (!isYoutubeMode) return;
    const handleMessage = (ev: MessageEvent) => {
      if (typeof ev.origin !== 'string' || !ev.origin.includes('youtube')) return;
      try {
        const msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
        if (msg?.event === 'onReady') {
          sendYtCommand('unloadModule', ['captions']);
          sendYtCommand('unloadModule', ['cc']);
          sendYtCommand('seekTo', [Math.max(0, clip.startTime + ytLiveTimeRef.current), true]);
          sendYtCommand(isMuted ? 'mute' : 'unMute');
          if (isPlaying) sendYtCommand('playVideo');
        } else if (msg?.event === 'onStateChange' && typeof msg.info === 'number') {
          if (msg.info === 1) setIsPlaying(true);
          else if (msg.info === 2 || msg.info === 0) setIsPlaying(false);
        } else if (msg?.event === 'infoDelivery' && msg?.info) {
          if (typeof msg.info.playerState === 'number') {
            if (msg.info.playerState === 1) setIsPlaying(true);
            else if (msg.info.playerState === 2 || msg.info.playerState === 0) setIsPlaying(false);
          }
          if (typeof msg.info.currentTime === 'number') {
            const clipDurationSeconds = Math.max(1, clip.endTime - clip.startTime || 30);
            const rawAbs = msg.info.currentTime;
            if (clip.startTime > 2.0 && rawAbs < clip.startTime - 0.8) {
              return;
            }
            if (performance.now() < ytHoldUntilRef.current) {
              return;
            }
            const rel = rawAbs - clip.startTime;
            if (isPlaying && rel >= clipDurationSeconds - 0.05) {
              ytHoldUntilRef.current = performance.now() + 400;
              ytLiveTimeRef.current = 0;
              sendYtCommand('seekTo', [Math.max(0, clip.startTime), true]);
              setCurrentTime(0);
            } else if (rel >= -0.05) {
              const clampedRel = Math.max(0, Math.min(clipDurationSeconds, rel));
              ytLiveTimeRef.current = clampedRel;
              if (Math.abs(clampedRel - currentTime) > 0.025) {
                setCurrentTime(clampedRel);
              }
            }
          }
        }
      } catch {
        // ignore non-JSON messages
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [isYoutubeMode, clip.startTime, clip.endTime, isPlaying, isMuted, sendYtCommand, currentTime, setCurrentTime, setIsPlaying]);

  const handleTogglePlayGesture = async () => {
    if (isYoutubeMode) {
      if (isPlaying) {
        sendYtCommand('pauseVideo');
        setIsPlaying(false);
      } else {
        const clipDur = Math.max(1, clip.endTime - clip.startTime || 30);
        const resumeRel = currentTime >= clipDur - 0.08 ? 0 : currentTime;
        if (resumeRel !== currentTime) setCurrentTime(0);
        ytHoldUntilRef.current = performance.now() + 300;
        ytLiveTimeRef.current = resumeRel;
        sendYtCommand('seekTo', [Math.max(0, clip.startTime + resumeRel), true]);
        sendYtCommand('playVideo');
        setIsPlaying(true);
      }
      return;
    }

    const video = videoElementRef.current;
    if (!video) return;

    const clipStartSeconds = Math.max(0, Number(clip.startTime) || 0);
    const clipDurationSeconds = Math.max(1, clip.endTime - clip.startTime || 30);
    const clipEndSeconds = clipStartSeconds + clipDurationSeconds;

    if (!video.paused && !video.ended) {
      video.pause();
      bgVideoElementRef.current?.pause();
      splitBottomVideoRef.current?.pause();
      setIsPlaying(false);
      return;
    }

    const shouldRewind = currentTime >= clipDurationSeconds - 0.08;
    const targetSrcTime = shouldRewind
      ? clipStartSeconds
      : Math.max(clipStartSeconds, Math.min(clipEndSeconds - 0.05, clipStartSeconds + currentTime));

    if (shouldRewind) {
      setCurrentTime(0);
    }
    try {
      if (Math.abs(video.currentTime - targetSrcTime) > 0.12) {
        playSeekHoldUntilRef.current = performance.now() + 450;
        expectedResumeSrcRef.current = targetSrcTime;
        video.currentTime = targetSrcTime;
      } else {
        playSeekHoldUntilRef.current = 0;
      }
      if (bgVideoElementRef.current) bgVideoElementRef.current.currentTime = targetSrcTime;
      if (splitBottomVideoRef.current) splitBottomVideoRef.current.currentTime = targetSrcTime;
    } catch {
      // ignore seek if metadata still loading
    }

    try {
      const shouldBeMuted = userExplicitlyMutedRef.current;
      if (!shouldBeMuted) {
        setIsMuted(false);
        setIsAutoMutedByPolicy(false);
      }
      video.muted = shouldBeMuted;
      video.volume = shouldBeMuted ? 0 : 1;
      await video.play();
      if (!shouldBeMuted) setIsAutoMutedByPolicy(false);
      setIsPlaying(true);
      bgVideoElementRef.current?.play().catch(() => {});
      splitBottomVideoRef.current?.play().catch(() => {});
    } catch {
      try {
        video.muted = true;
        setIsMuted(true);
        setIsAutoMutedByPolicy(true);
        await video.play();
        setIsPlaying(true);
        bgVideoElementRef.current?.play().catch(() => {});
        splitBottomVideoRef.current?.play().catch(() => {});
      } catch {
        setIsPlaying(false);
      }
    }
  };

  useEffect(() => {
    if (togglePlayRef) {
      togglePlayRef.current = () => {
        void handleTogglePlayGesture();
      };
    }
  });

  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    let lastStamp = performance.now();
    let lastYtPoll = 0;
    const clipDurationSeconds = Math.max(1, clip.endTime - clip.startTime || 30);
    const clipStartSeconds = Math.max(0, Number(clip.startTime) || 0);
    const clipEndSeconds = clipStartSeconds + clipDurationSeconds;

    const step = (now: number) => {
      if (isYoutubeMode) {
        if (!lastYtPoll || now - lastYtPoll >= 60) {
          lastYtPoll = now;
          sendYtCommand('getCurrentTime');
        }
        const dt = Math.min(0.1, Math.max(0, (now - lastStamp) / 1000));
        lastStamp = now;
        if (dt > 0) {
          const next = ytLiveTimeRef.current + dt;
          if (next >= clipDurationSeconds) {
            ytLiveTimeRef.current = clipDurationSeconds;
            sendYtCommand('pauseVideo');
            setIsPlaying(false);
            setCurrentTime(clipDurationSeconds);
            return;
          }
          ytLiveTimeRef.current = next;
          setCurrentTime(next);
        }
        rafId = requestAnimationFrame(step);
        return;
      }

      const video = videoElementRef.current;
      if (video && !video.paused && !video.seeking) {
        if (
          now < playSeekHoldUntilRef.current &&
          Math.abs(video.currentTime - expectedResumeSrcRef.current) > 0.35
        ) {
          rafId = requestAnimationFrame(step);
          return;
        }
        if (video.readyState >= 2) {
          const live = Math.max(0, video.currentTime - clipStartSeconds);
          if (video.currentTime >= clipEndSeconds || live >= clipDurationSeconds) {
            video.pause();
            bgVideoElementRef.current?.pause();
            splitBottomVideoRef.current?.pause();
            try {
              video.currentTime = clipEndSeconds;
            } catch {
              // ignore
            }
            setCurrentTime(clipDurationSeconds);
            setIsPlaying(false);
            return;
          }
          setCurrentTime(live);
        }
        lastStamp = now;
      } else if (video && video.paused) {
        setIsPlaying(false);
        return;
      }
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, isYoutubeMode, clip.startTime, clip.endTime, setCurrentTime, setIsPlaying]);

  useEffect(() => {
    if (!isCropModalPlaying) return;
    let rafId = 0;
    const clipStart = Math.max(0, Number(clip.startTime) || 0);
    const clipDurationSeconds = Math.max(1, clip.endTime - clip.startTime || 30);
    const stepCrop = () => {
      const v = cropVideoRef.current;
      if (v && !v.paused && !v.seeking && v.readyState >= 2) {
        const rel = Math.max(0, v.currentTime - clipStart);
        if (rel >= clipDurationSeconds) {
          v.pause();
          setIsCropModalPlaying(false);
          setCurrentTime(clipDurationSeconds);
          return;
        }
        setCurrentTime(rel);
      }
      rafId = requestAnimationFrame(stepCrop);
    };
    rafId = requestAnimationFrame(stepCrop);
    return () => cancelAnimationFrame(rafId);
  }, [isCropModalPlaying, clip.startTime, clip.endTime, setCurrentTime]);

  const effectiveSyncOffset = clip.subtitleSyncOffset ?? localSyncOffset;

  const nudgeSyncOffset = useCallback(
    (delta: number) => {
      const next = Math.max(-2, Math.min(2, Math.round((effectiveSyncOffset + delta) * 20) / 20));
      setLocalSyncOffset(next);
      onUpdateClipTransform?.({ subtitleSyncOffset: next });
    },
    [effectiveSyncOffset, onUpdateClipTransform]
  );

  const resetSyncOffset = useCallback(() => {
    setLocalSyncOffset(0);
    onUpdateClipTransform?.({ subtitleSyncOffset: 0 });
  }, [onUpdateClipTransform]);

  useEffect(() => {
    if (isYoutubeMode) {
      sendYtCommand(isMuted ? 'mute' : 'unMute');
      return;
    }
    if (videoElementRef.current) {
      videoElementRef.current.muted = isMuted;
    }
    if (!isMuted) {
      setIsAutoMutedByPolicy(false);
    }
  }, [isMuted, isYoutubeMode]);

  useEffect(() => {
    if (!seekSignal) return;
    const clipStartSeconds = Math.max(0, Number(clip.startTime) || 0);
    const clipDurationSeconds = Math.max(1, clip.endTime - clip.startTime || 30);
    const clampedRel = Math.max(0, Math.min(clipDurationSeconds, seekSignal.time));
    const targetSrcTime = clipStartSeconds + clampedRel;
    if (isYoutubeMode) {
      ytHoldUntilRef.current = performance.now() + 350;
      ytLiveTimeRef.current = clampedRel;
      sendYtCommand('seekTo', [targetSrcTime, true]);
      return;
    }
    [videoElementRef.current, bgVideoElementRef.current, splitBottomVideoRef.current].forEach((v) => {
      if (!v) return;
      try {
        v.currentTime = targetSrcTime;
      } catch {
        // ignore seek before metadata ready
      }
    });
  }, [seekSignal?.seq, isYoutubeMode, clip.startTime, clip.endTime]);

  const activeCaptionIndex = useMemo(() => {
    const caps = clip.captions;
    if (!caps || caps.length === 0) return -1;
    const adjTime = currentTime - effectiveSyncOffset;
    for (let i = 0; i < caps.length; i++) {
      const c = caps[i];
      const effStart = Math.max(0, c.start - 0.02);
      const next = caps[i + 1];
      let effEnd = c.end;
      if (next) {
        const nextEffStart = Math.max(0, next.start - 0.02);
        if (nextEffStart < effEnd) effEnd = Math.max(effStart + 0.08, nextEffStart - 0.001);
      }
      if (adjTime >= effStart && adjTime <= effEnd) return i;
    }
    return -1;
  }, [currentTime, clip.captions, effectiveSyncOffset]);

  useEffect(() => {
    const targetFrame = Math.max(0, Math.round((Number(currentTime) || 0) * 30));
    try {
      remotionPlayerRef.current?.seekTo(targetFrame);
    } catch {
      // ignore if player has not mounted yet
    }
  }, [currentTime, isPlaying, clip.motionGraphics]);

  const currentCaption = activeCaptionIndex >= 0 ? clip.captions[activeCaptionIndex] : undefined;

  const renderStyledCaption = (text: string, subStart: number, subEnd: number) => {
    const studioCfg = resolveEffectiveSubtitleStudioConfig(clip, currentCaption, captionStyle);
    const hasRecipe = Boolean(clip.styleRecipe);
    const useTransform = hasRecipe
      ? subSpec.textTransform
      : studioCfg.uppercase
      ? 'uppercase'
      : 'none';
    const formatted = formatSubtitleTextByCase(
      text,
      useTransform,
      hasRecipe ? subSpec.wordsPerCue : undefined
    );
    const words = formatted.split(/\s+/).filter(Boolean);
    if (words.length === 0) return null;

    const dur = Math.max(0.15, subEnd - subStart);
    const elapsed = Math.max(0, currentTime - subStart);
    const progress = Math.max(0, Math.min(1, elapsed / dur));
    const wordTiming = getSubtitleWordTimingState(
      {
        text: formatted,
        start: subStart,
        end: subEnd,
        words: currentCaption?.words,
      },
      currentTime
    );
    const activeWordIndex = wordTiming.activeWordIdx;
    const anim = studioCfg.animation || 'none';
    const isSingleLineBlue =
      !hasRecipe &&
      anim !== 'single_word_pop' &&
      anim !== 'gold_active_word' &&
      anim !== 'stacked_kinetic_pop' &&
      anim !== 'mixed_editorial_stack' &&
      isBlueFillSubtitleConfig(studioCfg);
    const isRoyalHighlight =
      !hasRecipe &&
      (studioCfg.templateId === 'royal_highlight' ||
        studioCfg.templateId === 'blue_pill_highlight');

    const effectiveTextColor = hasRecipe ? subSpec.primaryTextColor : studioCfg.textColor;
    const effectiveHighlightColor = hasRecipe ? subSpec.highlightWordColor : studioCfg.highlightColor;
    const effectiveStrokeColor = hasRecipe ? subSpec.strokeColor : studioCfg.strokeColor;
    const effectiveStrokeWidth = hasRecipe ? subSpec.strokeWidth : studioCfg.strokeWidth;
    const effectiveFontFamily = hasRecipe ? subSpec.fontFamily : studioCfg.fontFamily;
    const effectiveFontWeight = hasRecipe ? subSpec.fontWeight : studioCfg.fontWeight || 800;
    const effectiveBgColor = hasRecipe
      ? subSpec.backgroundShape === 'none'
        ? 'transparent'
        : subSpec.backgroundColor
      : studioCfg.bgColor;
    const effectiveBgGradient = !hasRecipe ? studioCfg.bgGradient : undefined;
    const effectiveBgRadius = hasRecipe
      ? subSpec.backgroundShape === 'pill'
        ? 9999
        : subSpec.backgroundShape === 'box'
        ? 10
        : 0
      : studioCfg.bgRadius;
    const effectiveBgPad = hasRecipe
      ? subSpec.backgroundShape === 'none'
        ? '2px 6px'
        : '6px 14px'
      : effectiveBgColor !== 'transparent' || effectiveBgGradient
      ? `${Math.max(4, Math.round(studioCfg.bgPadding * 0.6))}px ${Math.max(10, Math.round(studioCfg.bgPadding * 1.45))}px`
      : '2px 6px';

    const hasDistinctHighlight =
      effectiveHighlightColor.toUpperCase() !== effectiveTextColor.toUpperCase();
    const kineticAccentColor = hasDistinctHighlight ? effectiveHighlightColor : '#FACC15';

    // Auto-scale font size when locked to 1 single line so blue fill pills never break or overflow
    const charLen = Math.max(1, formatted.length);
    const basePx = isSingleLineBlue
      ? Math.max(10.5, Math.min(18, Math.round((240 / Math.max(12, charLen + 4)) * 13.5) / 10))
      : undefined;

    // Kinetic Animations evaluated smoothly against clip time
    let containerScale = 1;
    let containerTranslateY = 0;
    let containerOpacity = Math.max(0.15, Math.min(1, (studioCfg.opacity ?? 100) / 100));
    let containerBlurPx = 0;

    if (anim === 'pop_bounce' || anim === 'pop') {
      const t = Math.min(1, elapsed / 0.22);
      const c1 = 1.70158;
      const c3 = c1 + 1;
      const u = t - 1;
      containerScale = t < 1 ? 0.72 + 0.28 * (1 + c3 * u * u * u + c1 * u * u) : 1;
    } else if (anim === 'slide_up' || anim === 'slide' || anim === 'dark_pill_phrase') {
      const t = Math.min(1, elapsed / (anim === 'dark_pill_phrase' ? 0.24 : 0.22));
      const ease = 1 - Math.pow(1 - t, 3);
      containerTranslateY = (1 - ease) * (anim === 'dark_pill_phrase' ? 14 : 16);
      containerOpacity *= anim === 'dark_pill_phrase' ? 0.25 + 0.75 * ease : Math.max(0.1, ease);
    } else if (anim === 'fade_smooth' || anim === 'fade') {
      const t = Math.min(1, elapsed / 0.28);
      containerOpacity *= 0.1 + 0.9 * (1 - Math.pow(1 - t, 2));
    } else if (anim === 'zoom_in') {
      const t = Math.min(1, elapsed / 0.28);
      const ease = 1 - Math.pow(1 - t, 2);
      containerScale = 0.82 + 0.18 * ease;
      containerOpacity *= Math.min(1, t * 2);
    } else if (anim === 'blur_reveal') {
      const t = Math.min(1, elapsed / 0.34);
      const ease = 1 - Math.pow(1 - t, 2);
      containerBlurPx = (1 - ease) * 8;
      containerOpacity *= 0.18 + 0.82 * ease;
    }

    const containerStyle: React.CSSProperties = {
      fontFamily: effectiveFontFamily,
      fontWeight: effectiveFontWeight,
      fontSize: basePx ? `${basePx}px` : 'clamp(14px, 3.8vw, 20px)',
      opacity: containerOpacity,
      transform: `translateY(${containerTranslateY.toFixed(1)}px) scale(${containerScale.toFixed(3)})`,
      filter: containerBlurPx > 0.2 ? `blur(${containerBlurPx.toFixed(1)}px)` : undefined,
      background: effectiveBgGradient
        ? effectiveBgGradient
        : effectiveBgColor === 'transparent'
        ? 'transparent'
        : effectiveBgColor,
      borderRadius:
        effectiveBgColor === 'transparent' && !effectiveBgGradient
          ? undefined
          : `${effectiveBgRadius}px`,
      border: studioCfg.bgBorderColor ? `1px solid ${studioCfg.bgBorderColor}` : undefined,
      backdropFilter: studioCfg.glassBlur ? 'blur(12px)' : undefined,
      padding: effectiveBgPad,
      textShadow:
        hasRecipe && subSpec.hasDropShadow
          ? '0 3px 10px rgba(0, 0, 0, 0.95)'
          : studioCfg.shadowBlur > 0
          ? `0 2px ${studioCfg.shadowBlur}px ${studioCfg.shadowColor || 'rgba(0,0,0,0.9)'}`
          : undefined,
      WebkitTextStroke:
        effectiveStrokeWidth > 0 && !isRoyalHighlight
          ? `${Math.max(1, effectiveStrokeWidth)}px ${effectiveStrokeColor}`
          : undefined,
      paintOrder: 'stroke fill',
    };

    if (anim === 'typewriter') {
      const chars = Array.from(formatted);
      const showCount = Math.max(1, Math.ceil(chars.length * Math.min(1, progress / 0.78)));
      return (
        <div
          style={containerStyle}
          className={`inline-flex items-center justify-center max-w-full mx-auto text-center leading-tight ${
            isSingleLineBlue ? 'whitespace-nowrap' : 'whitespace-pre-wrap break-words'
          }`}
        >
          {currentCaption?.emoji && <span className="mr-1">{currentCaption.emoji}</span>}
          <span>
            {chars.map((ch, idx) => (
              <span
                key={idx}
                style={{
                  color: effectiveTextColor,
                  opacity: idx < showCount ? 1 : 0,
                }}
              >
                {ch}
              </span>
            ))}
          </span>
        </div>
      );
    }

    if (anim === 'single_word_pop') {
      const singleWord = String(words[activeWordIndex] ?? words[0] ?? '').toUpperCase();
      return (
        <div
          style={{
            ...containerStyle,
            background: 'transparent',
            border: undefined,
            padding: '2px 6px',
            fontWeight: 900,
            fontSize: 'clamp(18px, 5.2vw, 28px)',
            WebkitTextStroke: `${Math.max(2, effectiveStrokeWidth || 3.5)}px ${effectiveStrokeColor || '#000000'}`,
          }}
          className="inline-flex items-center justify-center max-w-full mx-auto text-center leading-none uppercase"
        >
          <span
            key={`${currentCaption?.id || 'sw'}-${activeWordIndex}-${singleWord}`}
            style={{ color: effectiveTextColor || '#FFFFFF' }}
            className="clipa-anim-word-pop font-black uppercase"
          >
            {singleWord}
          </span>
        </div>
      );
    }

    if (anim === 'gold_active_word') {
      const rows = splitGoldActiveTwoRows(words);
      return (
        <div
          style={{
            ...containerStyle,
            background: 'transparent',
            border: undefined,
            padding: '2px 6px',
            fontWeight: 900,
            fontSize:
              charLen > 32
                ? 'clamp(12px, 3.1vw, 17px)'
                : 'clamp(14px, 3.8vw, 21px)',
          }}
          className="flex flex-col items-center justify-center gap-0.5 max-w-full mx-auto text-center leading-[1.16]"
        >
          {rows.map((row, rIdx) => (
            <div
              key={rIdx}
              className="inline-flex flex-nowrap items-baseline justify-center gap-x-[0.32em] whitespace-nowrap max-w-full"
            >
              {row.map((it) => {
                const isAct = it.idx === activeWordIndex;
                return (
                  <span
                    key={it.idx}
                    style={{
                      color: isAct ? kineticAccentColor : effectiveTextColor || '#FFFFFF',
                      transform: isAct ? 'scale(1.05)' : 'scale(1)',
                      transformOrigin: 'center center',
                    }}
                    className="inline-block transition-transform duration-75"
                  >
                    {it.w}
                  </span>
                );
              })}
            </div>
          ))}
        </div>
      );
    }

    if (anim === 'stacked_kinetic_pop') {
      const rows = splitStackedKineticRows(words);
      const showAllPaused = !isPlaying && elapsed < 0.08;
      return (
        <div
          style={{
            ...containerStyle,
            background: 'transparent',
            border: undefined,
            padding: '2px 6px',
            fontWeight: 900,
            fontSize: 'clamp(15px, 4.2vw, 23px)',
          }}
          className="flex flex-col items-center justify-center gap-0.5 max-w-full mx-auto text-center leading-[1.04]"
        >
          {rows.map((row, rIdx) => (
            <div
              key={rIdx}
              className="inline-flex flex-wrap items-baseline justify-center gap-x-[0.34em]"
            >
              {row.map((it) => {
                const isHidden = !showAllPaused && it.idx > activeWordIndex;
                const isAct = it.idx === activeWordIndex;
                return (
                  <span
                    key={`${it.idx}-${isAct ? 'act' : 'idle'}`}
                    style={{
                      color: isAct ? kineticAccentColor : effectiveTextColor || '#FFFFFF',
                      opacity: isHidden ? 0 : 1,
                      fontSize: isAct ? '1.12em' : '1em',
                    }}
                    className={isAct ? 'clipa-anim-stacked-pop font-black' : 'inline-block'}
                  >
                    {it.w}
                  </span>
                );
              })}
            </div>
          ))}
        </div>
      );
    }

    if (anim === 'mixed_editorial_stack') {
      const kwIdx = findKeywordTokenIndex(words, currentCaption?.highlightWord || currentCaption?.highlight);
      const topWords = words.slice(0, kwIdx);
      const heroWord = words[kwIdx] || words[0];
      const botWords = words.slice(kwIdx + 1);
      const heroShouldPop = activeWordIndex === kwIdx || elapsed < 0.24;
      return (
        <div
          style={{
            ...containerStyle,
            background: 'transparent',
            border: undefined,
            padding: '2px 6px',
            fontWeight: 900,
            fontSize: 'clamp(15px, 4.1vw, 22px)',
          }}
          className="flex flex-col items-center justify-center gap-0.5 max-w-full mx-auto text-center leading-[1.02]"
        >
          {topWords.length > 0 && (
            <div className="inline-flex flex-wrap items-baseline justify-center gap-x-[0.32em] text-[0.68em] font-bold tracking-[0.05em]">
              {topWords.map((w, idx) => (
                <span key={idx} style={{ color: effectiveTextColor || '#FFFFFF' }}>
                  {w}
                </span>
              ))}
            </div>
          )}
          <div
            key={`${currentCaption?.id || 'me'}-hero-${heroShouldPop ? 'pop' : 'idle'}`}
            style={{ color: kineticAccentColor }}
            className={`text-[1.45em] font-black leading-none ${heroShouldPop ? 'clipa-anim-word-pop' : ''}`}
          >
            {heroWord}
          </div>
          {botWords.length > 0 && (
            <div className="inline-flex flex-wrap items-baseline justify-center gap-x-[0.32em] text-[0.68em] font-bold tracking-[0.05em]">
              {botWords.map((w, idx) => (
                <span key={idx} style={{ color: effectiveTextColor || '#FFFFFF' }}>
                  {w}
                </span>
              ))}
            </div>
          )}
        </div>
      );
    }

    const visibleWords =
      !hasRecipe && anim === 'word_reveal' ? words.slice(0, activeWordIndex + 1) : words;

    return (
      <div
        style={containerStyle}
        className={`inline-flex justify-center items-center gap-x-[0.28em] max-w-full mx-auto text-center leading-tight ${
          isSingleLineBlue
            ? 'flex-nowrap whitespace-nowrap'
            : 'flex-wrap gap-y-0.5 break-words'
        }`}
      >
        {currentCaption?.emoji && <span className="mr-1">{currentCaption.emoji}</span>}
        {visibleWords.map((word, wIdx) => {
          const isCurrent = wIdx === activeWordIndex;
          const isKaraokeLit = anim === 'karaoke_fill' && wIdx <= activeWordIndex;
          const isHighlight =
            (hasDistinctHighlight && (isCurrent || isKaraokeLit)) || isRoyalHighlight && isCurrent;
          const waveOffsetY =
            anim === 'wave_pulse'
              ? Math.sin(elapsed * 6.5 - wIdx * 0.85) * 3.5
              : 0;
          const wordScale =
            anim === 'word_scale' || anim === 'kinetic_scale'
              ? isCurrent
                ? 1.18
                : 1
              : anim === 'wave_pulse'
              ? 1 + 0.08 * Math.max(0, Math.cos(elapsed * 6.5 - wIdx * 0.85))
              : isCurrent && (anim === 'pop_bounce' || anim === 'pop' || subSpec.animationStyle === 'pop')
              ? 1.07
              : 1;

          return (
            <span
              key={wIdx}
              style={{
                color:
                  isRoyalHighlight && isCurrent
                    ? '#FFFFFF'
                    : isHighlight
                    ? effectiveHighlightColor
                    : effectiveTextColor,
                backgroundColor: isRoyalHighlight && isCurrent ? '#2563EB' : undefined,
                borderRadius: isRoyalHighlight && isCurrent ? '999px' : undefined,
                padding: isRoyalHighlight && isCurrent ? '0.05em 0.36em' : undefined,
                transform: `translateY(${waveOffsetY.toFixed(1)}px) scale(${wordScale.toFixed(3)})`,
                WebkitTextStroke:
                  isRoyalHighlight && !isCurrent && effectiveStrokeWidth > 0
                    ? `${Math.max(1, effectiveStrokeWidth)}px ${effectiveStrokeColor}`
                    : isRoyalHighlight && isCurrent
                    ? '0px transparent'
                    : undefined,
              }}
              className={`inline-block transition-transform duration-75 ${
                isSingleLineBlue ? 'whitespace-nowrap' : 'max-w-full break-words'
              }`}
            >
              {word}
            </span>
          );
        })}
      </div>
    );
  };

  const getAspectRatioDimensions = () => {
    if (aspectRatio === 'original') {
      return vw >= vh ? 'w-full max-w-[620px] h-auto max-h-[52vh]' : 'h-full max-h-[54vh] w-auto';
    }
    const cls = getAspectRatioTailwindClass(aspectRatio);
    switch (aspectRatio) {
      case '16:9':
      case '4:3':
      case '2:1':
      case '2.35:1':
      case '1.85:1':
        return `${cls} w-full max-w-[620px] h-auto max-h-[52vh]`;
      case '1:1':
      case '4:5':
      case '3:4':
      case '5:8':
        return `${cls} h-full max-h-[54vh] w-auto`;
      case '9:16':
      default:
        return `${cls} h-full max-h-[56vh] w-auto`;
    }
  };

  const totalClipSeconds = Math.max(1, clip.endTime - clip.startTime || 30);

  const getRemotionCompositionSize = (): { w: number; h: number } => {
    if (aspectRatio === 'original') {
      return vw >= vh
        ? { w: 1920, h: Math.max(360, Math.round((1920 * vh) / vw)) }
        : { w: 1080, h: Math.max(360, Math.round((1080 * vh) / vw)) };
    }
    switch (aspectRatio) {
      case '16:9':
        return { w: 1920, h: 1080 };
      case '1:1':
        return { w: 1080, h: 1080 };
      case '4:5':
        return { w: 1080, h: 1350 };
      case '3:4':
        return { w: 1080, h: 1440 };
      case '4:3':
        return { w: 1440, h: 1080 };
      case '5:8':
        return { w: 1000, h: 1600 };
      case '2:1':
        return { w: 1920, h: 960 };
      case '2.35:1':
        return { w: 1920, h: 816 };
      case '1.85:1':
        return { w: 1920, h: 1038 };
      case '9:16':
      default:
        return { w: 1080, h: 1920 };
    }
  };

  const remotionSize = getRemotionCompositionSize();
  const motionItems = clip.motionGraphics || [];
  const activeRatioLabel = ASPECT_OPTIONS.find((opt) => opt.value === aspectRatio)?.label || '9:16';

  const handleVideoLoadedData = (video: HTMLVideoElement) => {
    const thumb = captureSmallFrameThumbnail(video);
    if (thumb) onVideoFrameReady?.(thumb);
  };

  const renderRasioPanelContent = (onClosePanel?: () => void) => (
    <div className="w-full px-3 py-2.5 rounded-xl bg-[#0A192F] border border-[#2563EB]/40 flex flex-col gap-2.5 text-xs z-30 shadow-xl">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-extrabold text-sky-300 flex items-center gap-1.5">
          <Maximize2 className="w-3.5 h-3.5 text-[#2563EB]" />
          Ukuran Lembar Kerja (Kanvas)
        </span>
        {onClosePanel && (
          <button
            type="button"
            onClick={onClosePanel}
            className="p-1 rounded-lg text-slate-400 hover:text-white cursor-pointer"
            aria-label="Tutup Menu Rasio Aspek"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <div className="grid grid-cols-5 gap-1.5">
        {ASPECT_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => {
              setAspectRatio(opt.value);
              onUpdateClipTransform?.({ aspectRatio: opt.value });
            }}
            className={`px-1.5 py-1.5 rounded-lg text-[10px] font-bold transition-colors cursor-pointer whitespace-nowrap font-mono flex flex-col items-center justify-center gap-1 ${
              aspectRatio === opt.value
                ? 'bg-[#2563EB] text-white shadow-sm'
                : 'bg-slate-900 text-slate-300 hover:text-white border border-slate-800'
            }`}
          >
            <span
              className={`inline-block rounded-[2px] border-[1.5px] ${
                opt.dashed ? 'border-dashed' : 'border-solid'
              } ${aspectRatio === opt.value ? 'border-white' : 'border-slate-400'}`}
              style={{ width: `${opt.glyphW}px`, height: `${opt.glyphH}px` }}
            />
            <span>{opt.label}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
          Pengisi Latar Kanvas:
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onUpdateClipTransform?.({ framingLayout: 'full-bleed' })}
            className={`px-2.5 py-1 rounded-lg text-[10px] font-bold cursor-pointer whitespace-nowrap ${
              framingLayout === 'full-bleed'
                ? 'bg-[#2563EB] text-white'
                : 'bg-slate-900 text-slate-300 hover:text-white border border-slate-800'
            }`}
          >
            Isi Bingkai
          </button>
          <button
            type="button"
            onClick={() =>
              onUpdateClipTransform?.({
                framingLayout: 'blur-backdrop-center',
                canvasBgMode: 'black',
              })
            }
            className={`px-2.5 py-1 rounded-lg text-[10px] font-bold cursor-pointer whitespace-nowrap ${
              framingLayout === 'blur-backdrop-center' && canvasBgMode === 'black'
                ? 'bg-[#2563EB] text-white'
                : 'bg-slate-900 text-slate-300 hover:text-white border border-slate-800'
            }`}
          >
            Hitam
          </button>
          <button
            type="button"
            onClick={() =>
              onUpdateClipTransform?.({
                framingLayout: 'blur-backdrop-center',
                canvasBgMode: 'blur',
              })
            }
            className={`px-2.5 py-1 rounded-lg text-[10px] font-bold cursor-pointer whitespace-nowrap ${
              framingLayout === 'blur-backdrop-center' && canvasBgMode === 'blur'
                ? 'bg-[#2563EB] text-white'
                : 'bg-slate-900 text-slate-300 hover:text-white border border-slate-800'
            }`}
          >
            Blur Latar
          </button>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() =>
                onUpdateClipTransform?.({
                  framingLayout: 'blur-backdrop-center',
                  canvasBgMode: 'white',
                })
              }
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold cursor-pointer whitespace-nowrap ${
                framingLayout === 'blur-backdrop-center' && canvasBgMode === 'white'
                  ? 'bg-[#2563EB] text-white'
                  : 'bg-slate-900 text-slate-300 hover:text-white border border-slate-800'
              }`}
            >
              Putih/Warna
            </button>
            <input
              type="color"
              value={canvasBgColor}
              onChange={(e) =>
                onUpdateClipTransform?.({
                  framingLayout: 'blur-backdrop-center',
                  canvasBgMode: 'white',
                  canvasBgColor: e.target.value,
                })
              }
              title="Pilih Warna Latar Kanvas"
              className="w-6 h-6 rounded border border-slate-700 bg-transparent cursor-pointer"
            />
          </div>
        </div>
      </div>
    </div>
  );

  const stageInlineStyle: React.CSSProperties = {
    ...(aspectRatio === 'original' ? { aspectRatio: `${vw} / ${vh}` } : undefined),
    ...(framingLayout === 'blur-backdrop-center' && canvasBgMode === 'white'
      ? { backgroundColor: canvasBgColor }
      : undefined),
  };

  return (
    <div className="flex flex-col items-center justify-between h-full w-full bg-[#0A192F] rounded-2xl p-3 sm:p-4 relative overflow-visible">
      {/* Desktop Top Toolbar */}
      <div className="hidden md:flex w-full shrink-0 flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800 mb-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setIsRasioPanelOpen((prev) => !prev);
              setIsPangkasOpen(false);
              setIsAutoReframeOpen(false);
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
              isRasioPanelOpen
                ? 'bg-[#2563EB] border-[#2563EB] text-white'
                : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-white'
            }`}
            title="Atur Ukuran Lembar Kerja (Rasio Aspek Kanvas)"
          >
            <Maximize2 className="w-3.5 h-3.5 text-sky-400" />
            <span>Rasio Aspek</span>
            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-sky-300 font-mono text-[10px]">
              {activeRatioLabel}
            </span>
          </button>

          <button
            type="button"
            onClick={openFullScreenPangkas}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
              isPangkasOpen
                ? 'bg-[#2563EB] border-[#2563EB] text-white'
                : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-white'
            }`}
            title="Pangkas (Crop) Bingkai Video"
          >
            <Crop className="w-3.5 h-3.5 text-[#3B82F6]" />
            <span>Pangkas (Crop)</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setIsAutoReframeOpen((prev) => !prev);
              setIsPangkasOpen(false);
              setIsRasioPanelOpen(false);
              setIsFilterPanelOpen(false);
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
              isAutoReframeOpen
                ? 'bg-[#2563EB] border-[#2563EB] text-white'
                : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-white'
            }`}
            title="Ubah Bingkai Otomatis (Fokus Pembicara)"
          >
            <Sparkles className="w-3.5 h-3.5 text-sky-400" />
            <span>Ubah Bingkai</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setIsFilterPanelOpen((prev) => !prev);
              setIsPangkasOpen(false);
              setIsAutoReframeOpen(false);
              setIsRasioPanelOpen(false);
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
              isFilterPanelOpen
                ? 'bg-[#2563EB] border-[#2563EB] text-white'
                : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-white'
            }`}
            title="Filter &amp; Sesuaikan Warna Video"
          >
            <Sliders className="w-3.5 h-3.5 text-sky-400" />
            <span>Filter</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              const nextOpen = !isDesktopSubtitleOpen;
              setIsRasioPanelOpen(false);
              setIsPangkasOpen(false);
              setIsAutoReframeOpen(false);
              setIsFilterPanelOpen(false);
              setIsDesktopSubtitleOpen(nextOpen);
              setMobileDockTab(nextOpen ? 'subtitle' : null);
              if (nextOpen) {
                setSubtitlePhase('create');
                setSubtitlePanelView('home');
              }
            }}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
              isDesktopSubtitleOpen
                ? 'bg-[#2563EB] border-[#2563EB] text-white'
                : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-white'
            }`}
          >
            <Edit3 className="w-3.5 h-3.5 text-emerald-400" />
            <span>Subtitle</span>
          </button>
          <button
            type="button"
            onClick={onOpenExportModal}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#2563EB] hover:bg-blue-500 text-white text-xs font-extrabold transition-colors cursor-pointer whitespace-nowrap shadow-md"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Ekspor</span>
          </button>
        </div>
      </div>

      {/* Mobile Compact Header */}
      <div className="flex md:hidden w-full shrink-0 items-center justify-between gap-2 pb-2 border-b border-slate-800 mb-1.5">
        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#2563EB] text-white text-[11px] font-extrabold whitespace-nowrap">
          <Film className="w-3 h-3" />
          <span>Edit Video</span>
        </span>
        <div className="flex items-center justify-end gap-2">
          {onChangeExportResolution && (
            <div className="relative inline-flex items-center">
              <select
                value={exportResolution}
                onChange={(e) =>
                  onChangeExportResolution(e.target.value as '720p' | '1080p' | '4K')
                }
                aria-label="Resolusi Ekspor Mobile"
                className="appearance-none bg-slate-900 border border-slate-700 text-white text-[11px] font-bold rounded-lg pl-2 pr-6 py-1 focus:outline-none cursor-pointer"
              >
                <option value="720p">720p</option>
                <option value="1080p">1080p</option>
                <option value="4K">4K</option>
              </select>
              <ChevronDown className="w-3 h-3 text-slate-300 pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2" />
            </div>
          )}
          <button
            type="button"
            onClick={onOpenExportModal}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#2563EB] text-white text-[11px] font-extrabold cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3 h-3" />
            <span>Ekspor</span>
          </button>
        </div>
      </div>

      {/* Rasio Aspek Drawer */}
      {(isRasioPanelOpen || mobileDockTab === 'rasio') && (
        <div className="w-full mb-2">
          {renderRasioPanelContent(() => {
            setIsRasioPanelOpen(false);
            if (mobileDockTab === 'rasio') setMobileDockTab(null);
          })}
        </div>
      )}

      {/* Filter / Sesuaikan 4-Column Visual Studio Panel */}
      {(isFilterPanelOpen || mobileDockTab === 'filter') && (() => {
        const activeFilterId = clip.videoFilterId || 'asli';
        const filterIntensity = clip.videoFilterIntensity ?? 85;
        const activePresetObj = VIDEO_FILTERS_CATALOG.find((p) => p.id === activeFilterId);
        const previewThumb = instantFrameThumb || effectivePoster;
        const filteredPresets = VIDEO_FILTERS_CATALOG.filter(
          (f) => f.id === 'asli' || f.categories.includes(filterCategory)
        );
        return (
          <div className="w-full mb-2 px-3.5 py-3 rounded-2xl bg-[#E6ECF5] border border-[#2563EB]/30 flex flex-col gap-2.5 text-xs z-30 shadow-xl text-[#0A192F]">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1 p-0.5 rounded-xl bg-[#DCE4F0] border border-white/80">
                <button
                  type="button"
                  onClick={() => setFilterPanelSubTab('filter')}
                  className={`px-3 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer transition-colors ${
                    filterPanelSubTab === 'filter'
                      ? 'bg-[#0A192F] text-white shadow-sm'
                      : 'text-slate-600 hover:text-[#0A192F]'
                  }`}
                >
                  Filter
                </button>
                <button
                  type="button"
                  onClick={() => setFilterPanelSubTab('adjust')}
                  className={`px-3 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer transition-colors ${
                    filterPanelSubTab === 'adjust'
                      ? 'bg-[#0A192F] text-white shadow-sm'
                      : 'text-slate-600 hover:text-[#0A192F]'
                  }`}
                >
                  Sesuaikan
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsFilterPanelOpen(false);
                  if (mobileDockTab === 'filter') setMobileDockTab(null);
                }}
                className="w-7 h-7 rounded-lg bg-[#2563EB] hover:bg-blue-700 text-white flex items-center justify-center shadow-sm cursor-pointer"
                aria-label="Terapkan Filter"
                title="Terapkan Filter"
              >
                <Check className="w-4 h-4 stroke-[2.5]" />
              </button>
            </div>

            {filterPanelSubTab === 'filter' ? (
              <>
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                  {VIDEO_FILTER_CATEGORIES.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setFilterCategory(cat.id)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold whitespace-nowrap shrink-0 cursor-pointer transition-colors border ${
                        filterCategory === cat.id
                          ? 'bg-[#2563EB] text-white border-[#2563EB] shadow-sm'
                          : 'bg-white/85 text-[#0A192F] border-white hover:text-[#2563EB]'
                      }`}
                    >
                      {cat.label}
                    </button>
                  ))}
                </div>

                {activePresetObj && activePresetObj.id !== 'asli' && (
                  <div className="p-2 rounded-xl bg-white/75 border border-[#2563EB]/20 flex flex-col gap-1">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-[#0A192F]">
                        Intensitas Filter{' '}
                        <span className="text-[#2563EB]">({activePresetObj.label})</span>
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-[#2563EB] text-white text-[10px] font-extrabold font-mono">
                        {Math.round(filterIntensity)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={filterIntensity}
                      onChange={(e) =>
                        onUpdateClipTransform?.({
                          videoFilterIntensity: Number(e.target.value),
                        })
                      }
                      aria-label="Intensitas Filter"
                      className="w-full accent-[#2563EB] cursor-pointer"
                    />
                  </div>
                )}

                <div className="grid grid-cols-4 gap-2 max-h-[190px] overflow-y-auto pr-0.5">
                  {filteredPresets.map((preset) => {
                    const isSelected = activeFilterId === preset.id;
                    const cardCssFilter = buildFilterCssForPreset(preset, 88);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() =>
                          onUpdateClipTransform?.({
                            videoFilterId: preset.id,
                            videoFilterIntensity: clip.videoFilterIntensity ?? 85,
                          })
                        }
                        className={`p-1 rounded-xl flex flex-col items-center gap-1 cursor-pointer transition-all min-w-0 ${
                          isSelected
                            ? 'bg-[#EFF6FF] border-2 border-[#2563EB] ring-2 ring-[#2563EB]/20'
                            : 'bg-white/85 border-2 border-white hover:border-[#2563EB]/40'
                        }`}
                      >
                        <div className="w-full aspect-[4/3] rounded-lg overflow-hidden bg-[#0A192F] flex items-center justify-center">
                          {preset.id === 'asli' ? (
                            <Ban className="w-5 h-5 text-white/90" />
                          ) : previewThumb ? (
                            <img
                              src={previewThumb}
                              alt=""
                              style={{ filter: cardCssFilter }}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div
                              className="w-full h-full bg-gradient-to-br from-blue-900 via-sky-500 to-amber-400"
                              style={{ filter: cardCssFilter }}
                            />
                          )}
                        </div>
                        <span
                          className={`w-full text-center text-[10px] truncate ${
                            isSelected ? 'font-extrabold text-[#2563EB]' : 'font-bold text-[#0A192F]'
                          }`}
                        >
                          {preset.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-[#0A192F]">Penyesuaian Warna Manual</span>
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateClipTransform?.({
                        videoFilterId: 'asli',
                        videoFilterIntensity: 85,
                        brightness: 100,
                        contrast: 100,
                        saturation: 100,
                      })
                    }
                    className="px-2 py-0.5 rounded-lg bg-white text-[#0A192F] hover:text-[#2563EB] border border-slate-200 text-[10px] font-bold cursor-pointer"
                  >
                    Reset Warna
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <label className="flex flex-col gap-1 bg-white/75 p-2 rounded-xl border border-white">
                    <div className="flex items-center justify-between text-[10px] font-bold">
                      <span>Kecerahan</span>
                      <span className="text-[#2563EB] font-mono">{clip.brightness ?? 100}%</span>
                    </div>
                    <input
                      type="range"
                      min={60}
                      max={150}
                      step={2}
                      value={clip.brightness ?? 100}
                      onChange={(e) =>
                        onUpdateClipTransform?.({ brightness: Number(e.target.value) })
                      }
                      className="w-full accent-[#2563EB] cursor-pointer"
                    />
                  </label>

                  <label className="flex flex-col gap-1 bg-white/75 p-2 rounded-xl border border-white">
                    <div className="flex items-center justify-between text-[10px] font-bold">
                      <span>Kontras</span>
                      <span className="text-[#2563EB] font-mono">{clip.contrast ?? 100}%</span>
                    </div>
                    <input
                      type="range"
                      min={60}
                      max={150}
                      step={2}
                      value={clip.contrast ?? 100}
                      onChange={(e) =>
                        onUpdateClipTransform?.({ contrast: Number(e.target.value) })
                      }
                      className="w-full accent-[#2563EB] cursor-pointer"
                    />
                  </label>

                  <label className="flex flex-col gap-1 bg-white/75 p-2 rounded-xl border border-white">
                    <div className="flex items-center justify-between text-[10px] font-bold">
                      <span>Saturasi</span>
                      <span className="text-[#2563EB] font-mono">{clip.saturation ?? 100}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={200}
                      step={2}
                      value={clip.saturation ?? 100}
                      onChange={(e) =>
                        onUpdateClipTransform?.({ saturation: Number(e.target.value) })
                      }
                      className="w-full accent-[#2563EB] cursor-pointer"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* Mobile Dock Sub-Panels */}
      {mobileDockTab === 'edit' && !isPangkasOpen && !isAutoReframeOpen && (
        <div className="w-full mb-2 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs md:hidden">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={openFullScreenPangkas}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#2563EB] text-white font-bold cursor-pointer whitespace-nowrap"
            >
              <Crop className="w-3.5 h-3.5" />
              <span>Pangkas (Crop)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsAutoReframeOpen(true);
                setIsPangkasOpen(false);
                setIsRasioPanelOpen(false);
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-300 font-bold cursor-pointer whitespace-nowrap"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Ubah Bingkai Otomatis</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              if (onExplicitSeek) onExplicitSeek(0);
              else setCurrentTime(0);
            }}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 text-slate-200 font-bold cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Awal Klip</span>
          </button>
        </div>
      )}

      {/* Ubah Bingkai Otomatis (Auto-Crop Objek Utama tanpa Mengubah Lembar Kerja) */}
      {isAutoReframeOpen && (
        <div className="w-full mb-2 px-3.5 py-3 rounded-2xl bg-[#E6ECF5] border border-[#2563EB]/30 flex flex-col gap-2.5 text-xs z-30 shadow-xl text-[#0A192F]">
          <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#0A192F]/10">
            <span className="text-xs font-extrabold text-[#0A192F] flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-[#2563EB]" />
              <span>Ubah Bingkai Otomatis</span>
            </span>
            <button
              type="button"
              onClick={() => setIsAutoReframeOpen(false)}
              className="w-7 h-7 rounded-lg bg-[#2563EB] hover:bg-blue-700 text-white flex items-center justify-center shadow-sm cursor-pointer"
              aria-label="Konfirmasi Ubah Bingkai Otomatis"
              title="Konfirmasi Ubah Bingkai Otomatis"
            >
              <Check className="w-4 h-4 stroke-[2.5]" />
            </button>
          </div>

          <p className="text-[11px] font-medium text-slate-600 leading-snug -mt-1">
            Ubah rasio aspek video dan pastikan objek utama tetap berada dalam bingkai.
          </p>

          <div className="grid grid-cols-5 gap-1.5">
            {ASPECT_OPTIONS.map((opt) => {
              const activeTarget = clip.autoReframeTargetAspect || 'original';
              const isSelected = activeTarget === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    void detectAndApplySpeakerAutoCrop(opt.value, true);
                  }}
                  className={`px-1.5 py-1.5 rounded-xl text-[10px] font-bold transition-all cursor-pointer whitespace-nowrap font-mono flex flex-col items-center justify-center gap-1 ${
                    isSelected
                      ? 'bg-[#2563EB] text-white border border-[#2563EB] shadow-md'
                      : 'bg-white/85 text-[#0A192F] hover:text-[#2563EB] border border-white shadow-sm'
                  }`}
                >
                  <span
                    className={`inline-block rounded-[2px] border-[1.5px] ${
                      opt.dashed ? 'border-dashed' : 'border-solid'
                    } ${isSelected ? 'border-white' : 'border-[#0A192F]/70'}`}
                    style={{ width: `${opt.glyphW}px`, height: `${opt.glyphH}px` }}
                  />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-col gap-1.5 pt-2 border-t border-[#0A192F]/10">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-extrabold text-[#0A192F]">Kecepatan Gerak Kamera</span>
              <span className="px-2 py-0.5 rounded-md bg-[#2563EB] text-white text-[10px] font-extrabold">
                {(clip.autoReframeSpeed || 'normal') === 'slow'
                  ? 'Lambat'
                  : (clip.autoReframeSpeed || 'normal') === 'fast'
                  ? 'Cepat'
                  : 'Normal'}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={2}
              step={1}
              value={
                (clip.autoReframeSpeed || 'normal') === 'slow'
                  ? 0
                  : (clip.autoReframeSpeed || 'normal') === 'fast'
                  ? 2
                  : 1
              }
              onChange={(e) => {
                const idx = Number(e.target.value);
                const spd = idx === 0 ? 'slow' : idx === 2 ? 'fast' : 'normal';
                onUpdateClipTransform?.({ autoReframeSpeed: spd });
              }}
              aria-label="Kecepatan Gerak Kamera"
              className="w-full accent-[#2563EB] cursor-pointer"
            />
            <div className="flex items-center justify-between text-[10px] font-bold text-slate-600">
              <button
                type="button"
                onClick={() => onUpdateClipTransform?.({ autoReframeSpeed: 'slow' })}
                className="hover:text-[#2563EB] cursor-pointer"
              >
                Lambat
              </button>
              <button
                type="button"
                onClick={() => onUpdateClipTransform?.({ autoReframeSpeed: 'normal' })}
                className="hover:text-[#2563EB] cursor-pointer"
              >
                Normal
              </button>
              <button
                type="button"
                onClick={() => onUpdateClipTransform?.({ autoReframeSpeed: 'fast' })}
                className="hover:text-[#2563EB] cursor-pointer"
              >
                Cepat
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            {clip.autoReframeEnabled ? (
              <button
                type="button"
                onClick={() => {
                  setCropDraft(null);
                  onUpdateClipTransform?.({
                    autoReframeEnabled: false,
                    autoReframeKeyframes: undefined,
                    cropRect: DEFAULT_CROP_RECT,
                    cropPreset: 'free',
                    clipCropPanX: 0,
                    clipCropPanY: 0,
                    offsetX: 0,
                    offsetY: 0,
                  });
                }}
                className="px-2.5 py-1 rounded-lg bg-white/90 hover:bg-rose-50 text-rose-600 border border-rose-200 text-[10px] font-bold cursor-pointer"
              >
                Nonaktifkan
              </button>
            ) : (
              <span className="text-[10px] text-slate-500 font-semibold">
                Lembar Kerja ({activeRatioLabel}) tetap utuh
              </span>
            )}
            <button
              type="button"
              onClick={() => void detectAndApplySpeakerAutoCrop(clip.autoReframeTargetAspect || 'original', true)}
              className="px-3 py-1.5 rounded-xl bg-[#2563EB] hover:bg-blue-700 text-white text-[11px] font-extrabold cursor-pointer whitespace-nowrap shadow-sm"
            >
              {clip.autoReframeEnabled ? 'Pindai Ulang Pembicara' : 'Aktifkan Fokus Pembicara'}
            </button>
          </div>
        </div>
      )}

      {(isDesktopSubtitleOpen || mobileDockTab === 'subtitle') && (
        <SubtitleStudioPanel
          clip={clip}
          captionStyle={captionStyle}
          setCaptionStyle={setCaptionStyle}
          currentTime={currentTime}
          selectedCaptionId={activeSelectedCaptionId}
          onSelectCaption={handleSelectCaption}
          onExplicitSeek={onExplicitSeek}
          onUpdateClipTransform={onUpdateClipTransform}
          subtitlePhase={subtitlePhase}
          setSubtitlePhase={setSubtitlePhase}
          panelView={subtitlePanelView}
          setPanelView={setSubtitlePanelView}
          isGeneratingAutoSub={autoSubState === 'processing'}
          autoSubError={autoSubError}
          onClosePanel={() => {
            setIsDesktopSubtitleOpen(false);
            if (mobileDockTab === 'subtitle') setMobileDockTab(null);
          }}
          onStartAutoGenerate={({ sourceMode, sourceLanguage, initialTemplateId }) => {
            if (autoSubAbortRef.current) {
              autoSubAbortRef.current.abort();
            }
            if (autoSubTimerRef.current) {
              window.clearInterval(autoSubTimerRef.current);
            }
            if (autoSubDoneTimerRef.current) {
              window.clearTimeout(autoSubDoneTimerRef.current);
            }

            const controller = new AbortController();
            autoSubAbortRef.current = controller;
            setAutoSubError(null);
            setAutoSubPct(8);
            setAutoSubState('processing');

            autoSubTimerRef.current = window.setInterval(() => {
              setAutoSubPct((prev) => (prev < 88 ? prev + 4 : prev));
            }, 350);

            void (async () => {
              let uploadedGeminiFileName = '';
              try {
                let audioBase64 = '';
                let audioMimeType = '';
                let audioOffsetSeconds = 0;
                let isCapturedClipMedia = false;
                let isRawMediaFallback = false;
                let fileUri = '';
                let fileMimeType = '';

                const clipStart = Math.max(0, Number(clip.startTime) || 0);
                const clipEnd = Math.max(clipStart + 1, Number(clip.endTime) || clipStart + totalClipSeconds);
                const resolvedYtId =
                  ytId ||
                  clip.youtubeVideoId ||
                  ((clip.videoSrc || '').match(/(?:v=|youtu\.be\/|shorts\/)([A-Za-z0-9_-]{11})/)?.[1] || '');

                let speechEnvelope: Awaited<ReturnType<typeof extractLocalAudioWavBase64>> extends infer R
                  ? R extends { speechEnvelope?: infer E }
                    ? E
                    : undefined
                  : undefined = undefined;

                if (hasDirectVideo || sourceFile) {
                  const extracted = await extractLocalAudioWavBase64(
                    {
                      file: sourceFile || null,
                      url: hasDirectVideo ? effectiveDirectSrc : null,
                      fallbackDuration: totalClipSeconds,
                    },
                    clipStart,
                    {
                      maxDurationSeconds: Math.max(1, clipEnd - clipStart),
                      fallbackDuration: totalClipSeconds,
                    }
                  );
                  if (controller.signal.aborted) return;
                  if (extracted && extracted.hasAudioTrack) {
                    speechEnvelope = extracted.speechEnvelope;
                    if (extracted.isLargeFileFallback && extracted.fallbackBlob) {
                      setAutoSubPct((prev) => Math.max(prev, 28));
                      const uploaded = await uploadMediaBlobToGeminiFiles(
                        extracted.fallbackBlob,
                        clip.title || 'clipa_media.mp4',
                        controller.signal
                      );
                      if (controller.signal.aborted) {
                        if (uploaded.geminiFileName) void deleteGeminiTempFile(uploaded.geminiFileName);
                        return;
                      }
                      fileUri = uploaded.fileUri;
                      uploadedGeminiFileName = uploaded.geminiFileName;
                      fileMimeType = uploaded.mimeType;
                    } else if (extracted.audioBase64) {
                      audioBase64 = extracted.audioBase64;
                      audioMimeType = extracted.audioMimeType;
                      audioOffsetSeconds = extracted.audioOffsetSeconds;
                      isCapturedClipMedia = Boolean(extracted.isCapturedClipMedia);
                      isRawMediaFallback = Boolean(extracted.isRawMediaFallback);
                    }
                  }
                }

                if (!audioBase64 && !fileUri && !resolvedYtId) {
                  throw new Error(
                    'Unggah file video bersuara atau gunakan tautan YouTube untuk membuat subtitle otomatis.'
                  );
                }

                setAutoSubPct((prev) => Math.max(prev, 55));

                const reqStartSec =
                  audioBase64 && !isCapturedClipMedia && !isRawMediaFallback && audioOffsetSeconds > 0
                    ? Math.max(0, clipStart - audioOffsetSeconds)
                    : clipStart;
                const reqEndSec =
                  audioBase64 && !isCapturedClipMedia && !isRawMediaFallback && audioOffsetSeconds > 0
                    ? Math.max(reqStartSec + 1, clipEnd - audioOffsetSeconds)
                    : clipEnd;

                const resp = await fetch('/api/generate-subtitles', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  signal: controller.signal,
                  body: JSON.stringify({
                    videoUrl: hasDirectVideo ? effectiveDirectSrc : '',
                    youtubeVideoId: resolvedYtId || '',
                    audioBase64: audioBase64 || undefined,
                    audioMimeType: audioMimeType || undefined,
                    fileUri: fileUri || undefined,
                    geminiFileName: uploadedGeminiFileName || undefined,
                    fileMimeType: fileMimeType || undefined,
                    audioOffsetSeconds,
                    isCapturedClipMedia,
                    isRawMediaFallback,
                    startSec: reqStartSec,
                    endSec: reqEndSec,
                    clipStartTime: reqStartSec,
                    clipEndTime: reqEndSec,
                    clipDuration: totalClipSeconds,
                    fileName: clip.title || 'Clip Video',
                    sourceMode,
                    sourceLanguage,
                  }),
                });
                uploadedGeminiFileName = '';

                const json = await resp.json().catch(() => ({}));
                if (controller.signal.aborted) return;

                const rawSubsArr =
                  Array.isArray(json?.segments) && json.segments.length > 0
                    ? json.segments
                    : Array.isArray(json?.captions) && json.captions.length > 0
                    ? json.captions
                    : Array.isArray(json?.subtitles)
                    ? json.subtitles
                    : null;

                if (!resp.ok || !rawSubsArr) {
                  const msg =
                    json?.error ||
                    'Gagal menghasilkan subtitle dari audio/video. Silakan coba lagi.';
                  throw new Error(msg);
                }

                const rawList: Array<{
                  id?: string;
                  start?: number;
                  end?: number;
                  start_sec?: number;
                  end_sec?: number;
                  text?: string;
                  highlight?: string;
                  words?: { word: string; start: number; end: number }[];
                }> = rawSubsArr;

                const normalizedCaps: CaptionItem[] = rawList
                  .map((seg, idx) => {
                    const hasRelativeFields = seg.start !== undefined;
                    const rawS = Number(seg.start ?? seg.start_sec ?? 0);
                    const rawE = Number(seg.end ?? seg.end_sec ?? rawS + 1.5);
                    const shiftedS = hasRelativeFields
                      ? rawS
                      : isCapturedClipMedia
                      ? rawS
                      : isRawMediaFallback || Boolean(fileUri) || !audioBase64
                      ? rawS - clipStart
                      : rawS - (audioOffsetSeconds > 0 ? clipStart - audioOffsetSeconds : 0);
                    const shiftedE = hasRelativeFields
                      ? rawE
                      : isCapturedClipMedia
                      ? rawE
                      : isRawMediaFallback || Boolean(fileUri) || !audioBase64
                      ? rawE - clipStart
                      : rawE - (audioOffsetSeconds > 0 ? clipStart - audioOffsetSeconds : 0);
                    if (shiftedE <= 0 || shiftedS >= totalClipSeconds) return null;
                    const start = Math.max(0, Math.round(shiftedS * 100) / 100);
                    const end = Math.min(
                      totalClipSeconds,
                      Math.max(start + 0.25, Math.round(shiftedE * 100) / 100)
                    );
                    const text = String(seg.text || '').trim();
                    if (!text || start >= totalClipSeconds) return null;
                    return {
                      id: seg.id || `sub-ai-${Date.now()}-${idx}`,
                      start,
                      end,
                      text,
                      highlight: seg.highlight || text.split(/\s+/)[0] || '',
                      words: Array.isArray(seg.words) ? seg.words : undefined,
                    } as CaptionItem;
                  })
                  .filter((x): x is CaptionItem => Boolean(x));

                if (normalizedCaps.length === 0) {
                  throw new Error('Tidak ada ucapan yang terdeteksi pada klip ini.');
                }

                // Web Audio Speech-Onset Snapping (-0.5s .. +0.2s) per 20ms AudioBuffer energy frame
                const onsetCalibratedCaps = snapSegmentsToSpeechOnsets(
                  normalizedCaps,
                  speechEnvelope,
                  clipStart
                );

                const chosenTpl = getSubtitleTemplateById(initialTemplateId);
                const finalCaps = splitLongCaptionsIntoShortPhrases(onsetCalibratedCaps, 4);
                setCaptionStyle(chosenTpl.legacyStyle);
                onUpdateClipTransform?.({
                  captions: finalCaps,
                  subtitleStudioConfig: chosenTpl.config,
                  applySubtitleStyleToAll: true,
                  ...(chosenTpl.defaultPosY !== undefined
                    ? { subtitlePosX: 50, subtitlePosY: chosenTpl.defaultPosY }
                    : {}),
                });
                handleSelectCaption(finalCaps[0].id);
                setSubtitlePhase('edit');
                setSubtitlePanelView('home');

                if (autoSubTimerRef.current) {
                  window.clearInterval(autoSubTimerRef.current);
                  autoSubTimerRef.current = null;
                }
                setAutoSubPct(100);
                setAutoSubState('done');
                autoSubDoneTimerRef.current = window.setTimeout(() => {
                  setAutoSubState('idle');
                  autoSubDoneTimerRef.current = null;
                }, 1600);
              } catch (err) {
                if (uploadedGeminiFileName) {
                  void deleteGeminiTempFile(uploadedGeminiFileName);
                  uploadedGeminiFileName = '';
                }
                if (autoSubTimerRef.current) {
                  window.clearInterval(autoSubTimerRef.current);
                  autoSubTimerRef.current = null;
                }
                if (controller.signal.aborted) {
                  setAutoSubState('idle');
                  return;
                }
                setAutoSubError(
                  err instanceof Error ? err.message : 'Gagal menghasilkan subtitle otomatis.'
                );
                setAutoSubState('idle');
              }
            })();
          }}
        />
      )}

      {mobileDockTab === 'latar' && (
        <div className="w-full mb-2 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 flex flex-wrap items-center gap-1.5 text-xs md:hidden">
          <button
            type="button"
            onClick={() =>
              onUpdateClipTransform?.({ framingLayout: 'blur-backdrop-center', canvasBgMode: 'black' })
            }
            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
              framingLayout === 'blur-backdrop-center' && canvasBgMode === 'black'
                ? 'bg-[#2563EB] text-white'
                : 'bg-slate-800 text-slate-300'
            }`}
          >
            Hitam
          </button>
          <button
            type="button"
            onClick={() =>
              onUpdateClipTransform?.({ framingLayout: 'blur-backdrop-center', canvasBgMode: 'blur' })
            }
            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
              framingLayout === 'blur-backdrop-center' && canvasBgMode === 'blur'
                ? 'bg-[#2563EB] text-white'
                : 'bg-slate-800 text-slate-300'
            }`}
          >
            Blur Latar
          </button>
          <button
            type="button"
            onClick={() =>
              onUpdateClipTransform?.({ framingLayout: 'blur-backdrop-center', canvasBgMode: 'white' })
            }
            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
              framingLayout === 'blur-backdrop-center' && canvasBgMode === 'white'
                ? 'bg-[#2563EB] text-white'
                : 'bg-slate-800 text-slate-300'
            }`}
          >
            Putih/Warna
          </button>
          <input
            type="color"
            value={canvasBgColor}
            onChange={(e) =>
              onUpdateClipTransform?.({
                framingLayout: 'blur-backdrop-center',
                canvasBgMode: 'white',
                canvasBgColor: e.target.value,
              })
            }
            className="w-6 h-6 rounded border border-slate-700 bg-transparent cursor-pointer"
          />
        </div>
      )}

      {/* Dedicated CapCut-Style Full-Screen Pangkas (Crop) Mode with X (Cancel/Revert) & Check (Apply) */}
      {isPangkasOpen && (
        <div className="fixed inset-0 z-[90] bg-[#0A192F] flex flex-col justify-between select-none text-white">
          {/* Top Confirmation Bar: X (Cancel/Revert) | Pangkas | Check (Apply) */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-blue-500/25 bg-[#0A192F] shrink-0">
            <button
              type="button"
              onClick={handleCancelPangkas}
              aria-label="Batalkan Pangkas"
              className="w-10 h-10 rounded-full bg-[#112240] hover:bg-[#1a2f52] border border-slate-700 flex items-center justify-center text-white cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex flex-col items-center">
              <span className="text-sm font-extrabold tracking-tight text-white">Pangkas</span>
              <span className="text-[10px] font-mono font-bold text-[#3B82F6]">
                {Math.round(activeCropRect.width)}% × {Math.round(activeCropRect.height)}%
                {cropRotation !== 0 ? ` · ${cropRotation > 0 ? '+' : ''}${cropRotation}°` : ''}
              </span>
            </div>

            <button
              type="button"
              onClick={handleConfirmPangkas}
              aria-label="Konfirmasi Pangkas"
              className="w-10 h-10 rounded-full bg-[#2563EB] hover:bg-[#3B82F6] border border-[#3B82F6] flex items-center justify-center text-white font-black shadow-lg cursor-pointer"
            >
              <Check className="w-5 h-5 stroke-[2.75]" />
            </button>
          </div>

          {/* Center Full Uncropped Source Video + Draggable 3x3 Dashed Crop Box */}
          <div
            ref={cropStageRef}
            className="flex-1 min-h-0 relative flex items-center justify-center p-4 bg-black overflow-hidden"
          >
            <div
              className="relative shrink-0 overflow-hidden bg-black"
              style={{
                width: `${modalSourceFitBox.w}px`,
                height: `${modalSourceFitBox.h}px`,
              }}
            >
              {isYoutubeMode ? (
                <img
                  src={effectivePoster}
                  alt={clip.title}
                  className="w-full h-full object-contain block pointer-events-none"
                  style={{
                    transform: cropRotation !== 0 ? `rotate(${cropRotation}deg)` : undefined,
                  }}
                />
              ) : (
                <video
                  ref={cropVideoRef}
                  src={effectiveDirectSrc}
                  poster={effectivePoster}
                  playsInline
                  muted
                  preload="auto"
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth > 0 && v.videoHeight > 0) {
                      setNaturalSize({ w: v.videoWidth, h: v.videoHeight });
                    }
                    try {
                      v.currentTime = (Number(clip.startTime) || 0) + Math.max(0, currentTime);
                    } catch {
                      // ignore seek timing
                    }
                  }}
                  onPlay={() => setIsCropModalPlaying(true)}
                  onPause={() => setIsCropModalPlaying(false)}
                  onEnded={() => setIsCropModalPlaying(false)}
                  className="w-full h-full object-fill block pointer-events-none"
                  style={{
                    transform: cropRotation !== 0 ? `rotate(${cropRotation}deg)` : undefined,
                  }}
                />
              )}

              {/* 4-Region Dim Mask Outside Crop Box */}
              <div
                className="absolute inset-x-0 top-0 bg-black/60 pointer-events-none z-[22]"
                style={{ height: `${activeCropRect.y}%` }}
              />
              <div
                className="absolute inset-x-0 bottom-0 bg-black/60 pointer-events-none z-[22]"
                style={{ height: `${Math.max(0, 100 - activeCropRect.y - activeCropRect.height)}%` }}
              />
              <div
                className="absolute left-0 bg-black/60 pointer-events-none z-[22]"
                style={{
                  top: `${activeCropRect.y}%`,
                  height: `${activeCropRect.height}%`,
                  width: `${activeCropRect.x}%`,
                }}
              />
              <div
                className="absolute right-0 bg-black/60 pointer-events-none z-[22]"
                style={{
                  top: `${activeCropRect.y}%`,
                  height: `${activeCropRect.height}%`,
                  width: `${Math.max(0, 100 - activeCropRect.x - activeCropRect.width)}%`,
                }}
              />

              {/* Interactive Draggable 3x3 Dashed Crop Frame */}
              <div
                role="presentation"
                onPointerDown={(e) => handleCropPointerDown('move', e)}
                style={{
                  left: `${activeCropRect.x}%`,
                  top: `${activeCropRect.y}%`,
                  width: `${activeCropRect.width}%`,
                  height: `${activeCropRect.height}%`,
                  touchAction: 'none',
                }}
                className="absolute z-[25] border-2 border-dashed border-white cursor-move select-none"
              >
                <div className="absolute inset-0 pointer-events-none">
                  <div className="absolute top-0 bottom-0 left-1/3 border-l border-dashed border-white/60" />
                  <div className="absolute top-0 bottom-0 left-2/3 border-l border-dashed border-white/60" />
                  <div className="absolute left-0 right-0 top-1/3 border-t border-dashed border-white/60" />
                  <div className="absolute left-0 right-0 top-2/3 border-t border-dashed border-white/60" />
                </div>

                {/* 4 Corner Handles */}
                <div
                  onPointerDown={(e) => handleCropPointerDown('nw', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute -top-3 -left-3 w-7 h-7 flex items-center justify-center cursor-nwse-resize"
                >
                  <div className="w-3.5 h-3.5 border-t-[3px] border-l-[3px] border-[#3B82F6] rounded-tl-sm" />
                </div>
                <div
                  onPointerDown={(e) => handleCropPointerDown('ne', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute -top-3 -right-3 w-7 h-7 flex items-center justify-center cursor-nesw-resize"
                >
                  <div className="w-3.5 h-3.5 border-t-[3px] border-r-[3px] border-[#3B82F6] rounded-tr-sm" />
                </div>
                <div
                  onPointerDown={(e) => handleCropPointerDown('sw', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute -bottom-3 -left-3 w-7 h-7 flex items-center justify-center cursor-nesw-resize"
                >
                  <div className="w-3.5 h-3.5 border-b-[3px] border-l-[3px] border-[#3B82F6] rounded-bl-sm" />
                </div>
                <div
                  onPointerDown={(e) => handleCropPointerDown('se', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute -bottom-3 -right-3 w-7 h-7 flex items-center justify-center cursor-nwse-resize"
                >
                  <div className="w-3.5 h-3.5 border-b-[3px] border-r-[3px] border-[#3B82F6] rounded-br-sm" />
                </div>

                {/* 4 Edge Handles */}
                <div
                  onPointerDown={(e) => handleCropPointerDown('n', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute -top-2.5 left-1/2 -translate-x-1/2 w-10 h-5 flex items-center justify-center cursor-ns-resize"
                >
                  <div className="w-6 h-1 rounded-full bg-white shadow" />
                </div>
                <div
                  onPointerDown={(e) => handleCropPointerDown('s', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute -bottom-2.5 left-1/2 -translate-x-1/2 w-10 h-5 flex items-center justify-center cursor-ns-resize"
                >
                  <div className="w-6 h-1 rounded-full bg-white shadow" />
                </div>
                <div
                  onPointerDown={(e) => handleCropPointerDown('w', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute top-1/2 -translate-y-1/2 -left-2.5 w-5 h-10 flex items-center justify-center cursor-ew-resize"
                >
                  <div className="w-1 h-6 rounded-full bg-white shadow" />
                </div>
                <div
                  onPointerDown={(e) => handleCropPointerDown('e', e)}
                  style={{ touchAction: 'none' }}
                  className="absolute top-1/2 -translate-y-1/2 -right-2.5 w-5 h-10 flex items-center justify-center cursor-ew-resize"
                >
                  <div className="w-1 h-6 rounded-full bg-white shadow" />
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Crop Controls: Scrubber, Rotation Slider + Reset, and Crop Ratio Presets */}
          <div className="px-4 py-3 bg-[#0A192F] border-t border-blue-500/25 flex flex-col gap-2.5 shrink-0">
            {/* Short Preview Scrubber */}
            <div className="flex items-center gap-2.5">
              {!isYoutubeMode && (
                <button
                  type="button"
                  onClick={() => {
                    const cv = cropVideoRef.current;
                    if (!cv) return;
                    if (cv.paused) {
                      const clipStart = Math.max(0, Number(clip.startTime) || 0);
                      const rel = currentTime >= totalClipSeconds - 0.08 ? 0 : currentTime;
                      try {
                        cv.currentTime = clipStart + rel;
                      } catch {
                        // ignore
                      }
                      cv.play().catch(() => {});
                    } else {
                      cv.pause();
                    }
                  }}
                  className="w-8 h-8 rounded-full bg-[#112240] hover:bg-[#1a2f52] border border-slate-700 flex items-center justify-center text-white shrink-0 cursor-pointer"
                  aria-label={isCropModalPlaying ? 'Jeda pratinjau' : 'Putar pratinjau'}
                >
                  {isCropModalPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
                </button>
              )}
              <input
                type="range"
                min={0}
                max={totalClipSeconds}
                step={0.05}
                value={Math.max(0, Math.min(totalClipSeconds, currentTime))}
                onChange={(e) => {
                  const nextRel = Number(e.target.value);
                  setCurrentTime(nextRel);
                  const targetAbs = (Number(clip.startTime) || 0) + nextRel;
                  if (cropVideoRef.current) {
                    try {
                      cropVideoRef.current.currentTime = targetAbs;
                    } catch {
                      // ignore
                    }
                  }
                  if (videoElementRef.current) {
                    try {
                      videoElementRef.current.currentTime = targetAbs;
                    } catch {
                      // ignore
                    }
                  }
                  if (onExplicitSeek) onExplicitSeek(nextRel);
                }}
                className="flex-1 accent-[#2563EB] cursor-pointer"
                aria-label="Scrubber Pratinjau Video"
              />
              <span className="text-[11px] font-mono tabular-nums text-slate-300 shrink-0">
                {currentTime.toFixed(1)}s / {totalClipSeconds.toFixed(1)}s
              </span>
            </div>

            {/* Rotation Slider + Reset Button */}
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 flex-1 min-w-0">
                <span className="text-[11px] font-bold text-slate-300 whitespace-nowrap">Rotasi</span>
                <input
                  type="range"
                  min={-45}
                  max={45}
                  step={1}
                  value={cropRotation}
                  onChange={(e) => onUpdateClipTransform?.({ cropRotation: Number(e.target.value) })}
                  className="flex-1 max-w-[220px] accent-[#2563EB] cursor-pointer"
                  aria-label="Slider Rotasi Video"
                />
                <span className="text-[11px] font-mono font-bold text-[#3B82F6] w-9 text-right shrink-0">
                  {cropRotation}°
                </span>
              </div>

              <button
                type="button"
                onClick={handleResetPangkas}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#112240] hover:bg-[#1a2f52] border border-slate-700 text-xs font-bold text-white cursor-pointer shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset</span>
              </button>
            </div>

            {/* Crop Ratio Presets Strip */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {CROP_PRESET_OPTIONS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyCropPreset(preset.id)}
                  className={`px-2.5 py-1.5 rounded-lg text-[10px] font-bold cursor-pointer whitespace-nowrap font-mono transition-colors flex flex-col items-center justify-center gap-1 shrink-0 min-w-[54px] ${
                    activeCropPreset === preset.id
                      ? 'bg-[#2563EB] text-white border border-[#3B82F6] shadow-sm'
                      : 'bg-[#112240] text-slate-300 hover:text-white border border-slate-700/80'
                  }`}
                >
                  <span
                    className={`inline-block rounded-[2px] border-[1.5px] ${
                      preset.dashed ? 'border-dashed' : 'border-solid'
                    } ${activeCropPreset === preset.id ? 'border-white' : 'border-slate-400'}`}
                    style={{ width: `${preset.glyphW}px`, height: `${preset.glyphH}px` }}
                  />
                  <span>{preset.label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Center Player Frame Container */}
      <div className="flex-1 min-h-[42vh] w-full flex items-center justify-center my-1 relative">
        <div
          ref={stageFrameRef}
          style={stageInlineStyle}
          onPointerDown={(e) => {
            if (isPangkasOpen) return;
            const target = e.target as HTMLElement;
            if (target.closest('[data-stage-overlay="true"]') || target.closest('button[data-play-btn="true"]')) return;
            startVideoTransformPointer('move', e);
          }}
          onTouchStart={handleVideoStageTouchStart}
          onTouchMove={handleVideoStageTouchMove}
          onTouchEnd={handleVideoStageTouchEnd}
          onTouchCancel={handleVideoStageTouchEnd}
          onWheel={(e) => {
            if (isPangkasOpen) return;
            if (!e.ctrlKey && !e.metaKey && selectedStageOverlay !== 'video') return;
            e.preventDefault();
            const step = e.deltaY < 0 ? 0.05 : -0.05;
            const nextScale = Math.max(0.25, Math.min(3.0, Math.round((activeVideoScale + step) * 100) / 100));
            setSelectedStageOverlay('video');
            commitVideoTransform(nextScale, activeVideoOffsetX, activeVideoOffsetY);
            showPinchPercentageBadge(Math.round(nextScale * 100));
          }}
          className={`relative ${getAspectRatioDimensions()} rounded-2xl overflow-hidden border border-slate-800 shadow-lg flex flex-col items-center justify-center group touch-none ${
            framingLayout === 'blur-backdrop-center' && canvasBgMode === 'white'
              ? 'bg-white'
              : 'bg-black'
          }`}
        >
          {isYoutubeMode && ytId ? (
            <div
              style={
                framingLayout === 'blur-backdrop-center' && canvasBgMode === 'white'
                  ? { backgroundColor: canvasBgColor }
                  : undefined
              }
              className={`absolute inset-0 overflow-hidden ${
                framingLayout === 'blur-backdrop-center' && canvasBgMode === 'white'
                  ? 'bg-white'
                  : 'bg-black'
              }`}
            >
              {framingLayout === 'blur-backdrop-center' && canvasBgMode === 'blur' && (
                <img
                  src={effectivePoster}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover blur-xl scale-110 brightness-50 pointer-events-none"
                />
              )}
              <div className="relative z-[1] w-full h-full" style={clipTransformStyle}>
                <iframe
                  ref={ytIframeRef}
                  onLoad={() => {
                    try {
                      ytIframeRef.current?.contentWindow?.postMessage(
                        JSON.stringify({ event: 'listening', id: 'clipa-yt-player' }),
                        '*'
                      );
                      sendYtCommand('unloadModule', ['captions']);
                      sendYtCommand('unloadModule', ['cc']);
                    } catch {
                      // ignore
                    }
                  }}
                  src={`https://www.youtube.com/embed/${encodeURIComponent(ytId)}?start=${Math.max(0, Math.floor(clip.startTime))}&enablejsapi=1&rel=0&modestbranding=1&iv_load_policy=3&controls=0&disablekb=1&fs=0&playsinline=1&cc_load_policy=0&mute=${isMuted ? 1 : 0}`}
                  title={clip.title}
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  className={`w-full h-full border-0 pointer-events-none ${
                    framingLayout === 'blur-backdrop-center'
                      ? 'scale-100'
                      : aspectRatio === '9:16'
                      ? 'scale-[1.85]'
                      : aspectRatio === '4:5' || aspectRatio === '3:4'
                      ? 'scale-[1.55]'
                      : aspectRatio === '1:1'
                      ? 'scale-[1.35]'
                      : 'scale-100'
                  }`}
                />
                {!isPangkasOpen && isAutoReframeOpen && (
                  <div
                    aria-hidden="true"
                    className="absolute inset-0 z-[5] pointer-events-none border-2 border-[#2563EB] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.38)]"
                  />
                )}
              </div>
            </div>
          ) : framingLayout === 'split-screen' ? (
            <div className="absolute inset-0 flex flex-col" style={clipTransformStyle}>
              <div className="relative h-1/2 w-full overflow-hidden border-b border-white/15">
                <video
                  ref={videoElementRef}
                  src={effectiveDirectSrc}
                  poster={effectivePoster}
                  playsInline
                  preload="auto"
                  muted={isMuted}
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth > 0 && v.videoHeight > 0) {
                      setNaturalSize({ w: v.videoWidth, h: v.videoHeight });
                    }
                  }}
                  onLoadedData={(e) => handleVideoLoadedData(e.currentTarget)}
                  onSeeked={(e) => handleVideoLoadedData(e.currentTarget)}
                  onPlay={() => {
                    setIsPlaying(true);
                    splitBottomVideoRef.current?.play().catch(() => {});
                  }}
                  onPause={() => {
                    setIsPlaying(false);
                    splitBottomVideoRef.current?.pause();
                  }}
                  onEnded={() => {
                    setIsPlaying(false);
                    splitBottomVideoRef.current?.pause();
                  }}
                  className="w-full h-full object-cover object-top"
                />
              </div>
              <div className="relative h-1/2 w-full overflow-hidden">
                <video
                  ref={splitBottomVideoRef}
                  src={effectiveDirectSrc}
                  poster={effectivePoster}
                  playsInline
                  preload="auto"
                  muted
                  className="w-full h-full object-cover object-bottom"
                />
              </div>
            </div>
          ) : (
            /* Cropped-Only Live Playback Preview (Matches Canvas MP4 Export 1:1) */
            <>
              {framingLayout === 'blur-backdrop-center' && canvasBgMode === 'blur' && (
                <video
                  ref={bgVideoElementRef}
                  src={effectiveDirectSrc}
                  poster={effectivePoster}
                  playsInline
                  preload="auto"
                  muted
                  className="absolute inset-0 w-full h-full object-cover blur-xl scale-110 brightness-50 pointer-events-none"
                />
              )}
              <div className="relative z-[1] w-full h-full flex items-center justify-center overflow-hidden">
                <div
                  className="relative overflow-hidden shrink-0"
                  style={{
                    width: `${croppedBox.w}px`,
                    height: `${croppedBox.h}px`,
                    ...clipTransformStyle,
                  }}
                >
                  <video
                    ref={videoElementRef}
                    src={effectiveDirectSrc}
                    poster={effectivePoster}
                    playsInline
                    preload="auto"
                    muted={isMuted}
                    onLoadedMetadata={(e) => {
                      const v = e.currentTarget;
                      if (v.videoWidth > 0 && v.videoHeight > 0) {
                        setNaturalSize({ w: v.videoWidth, h: v.videoHeight });
                      }
                    }}
                    onLoadedData={(e) => handleVideoLoadedData(e.currentTarget)}
                    onSeeked={(e) => handleVideoLoadedData(e.currentTarget)}
                    onPlay={() => {
                      setIsPlaying(true);
                      bgVideoElementRef.current?.play().catch(() => {});
                    }}
                    onPause={() => {
                      setIsPlaying(false);
                      bgVideoElementRef.current?.pause();
                    }}
                    onEnded={() => {
                      setIsPlaying(false);
                      bgVideoElementRef.current?.pause();
                    }}
                    style={{
                      position: 'absolute',
                      left: `${-(activeCropRect.x / Math.max(1, activeCropRect.width)) * croppedBox.w}px`,
                      top: `${-(activeCropRect.y / Math.max(1, activeCropRect.height)) * croppedBox.h}px`,
                      width: `${(100 / Math.max(1, activeCropRect.width)) * croppedBox.w}px`,
                      height: `${(100 / Math.max(1, activeCropRect.height)) * croppedBox.h}px`,
                      maxWidth: 'none',
                      maxHeight: 'none',
                      objectFit: 'fill',
                    }}
                  />
                  {!isPangkasOpen && isAutoReframeOpen && (
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 z-[5] pointer-events-none border-2 border-[#2563EB] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.38)]"
                    />
                  )}
                </div>
              </div>
            </>
          )}

          {/* Interactive Video Selection Frame with 4 Corner Resize Handles (Desktop & Mobile) */}
          {!isPangkasOpen && selectedStageOverlay === 'video' && (
            <div
              data-stage-overlay="true"
              className="pointer-events-none absolute z-[16] flex items-center justify-center"
              style={{
                left: '50%',
                top: '50%',
                width: `${Math.max(40, croppedBox.w)}px`,
                height: `${Math.max(40, croppedBox.h)}px`,
                transform: `translate(calc(-50% + ${clipCropPanX}%), calc(-50% + ${clipCropPanY}%)) scale(${activeVideoScale.toFixed(3)}) rotate(${cropRotation}deg)`,
                transformOrigin: 'center center',
              }}
            >
              <div className="relative w-full h-full border-[1.5px] border-blue-400/95 shadow-[0_0_0_1px_rgba(255,255,255,0.45)]">
                {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => {
                  const posCls =
                    corner === 'nw'
                      ? 'top-0 left-0 cursor-nwse-resize'
                      : corner === 'ne'
                      ? 'top-0 right-0 cursor-nesw-resize'
                      : corner === 'sw'
                      ? 'bottom-0 left-0 cursor-nesw-resize'
                      : 'bottom-0 right-0 cursor-nwse-resize';
                  const translateCls =
                    corner === 'nw'
                      ? '-translate-x-1/2 -translate-y-1/2'
                      : corner === 'ne'
                      ? 'translate-x-1/2 -translate-y-1/2'
                      : corner === 'sw'
                      ? '-translate-x-1/2 translate-y-1/2'
                      : 'translate-x-1/2 translate-y-1/2';
                  const invScale = 1 / Math.max(0.25, activeVideoScale);
                  return (
                    <button
                      key={corner}
                      type="button"
                      data-stage-overlay="true"
                      aria-label={`Ubah skala video sudut ${corner.toUpperCase()}`}
                      title="Tarik sudut untuk ubah ukuran video (0.25x–3.0x)"
                      onPointerDown={(e) => startVideoTransformPointer('resize', e, corner)}
                      style={{
                        touchAction: 'none',
                        transform: `scale(${invScale.toFixed(3)})`,
                      }}
                      className={`pointer-events-auto absolute ${posCls} ${translateCls} w-7 h-7 rounded-full flex items-center justify-center z-30 bg-transparent`}
                    >
                      <span className="w-3.5 h-3.5 rounded-[4px] bg-white border-2 border-[#2563EB] shadow-md block" />
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Center Snap Guides for Video Dragging */}
          {videoSnapGuides.x && (
            <div className="pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 w-[1.5px] bg-blue-400 z-[25] shadow-[0_0_8px_rgba(59,130,246,0.9)]" />
          )}
          {videoSnapGuides.y && (
            <div className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-[1.5px] bg-blue-400 z-[25] shadow-[0_0_8px_rgba(59,130,246,0.9)]" />
          )}

          {pinchBadgeText && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-40 pointer-events-none px-3 py-1 rounded-full bg-slate-950/90 border border-blue-400/60 text-white text-xs font-extrabold tabular-nums shadow-lg">
              {pinchBadgeText}
            </div>
          )}

          <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-black/20 pointer-events-none z-[2]" />

          {clip.styleRecipe?.cornerBadge?.enabled && (
            <div
              className={`absolute top-3 z-20 pointer-events-none ${
                clip.styleRecipe.cornerBadge.position === 'top-right' ? 'right-3' : 'left-3'
              }`}
            >
              <div
                className="flex items-center gap-1.5 px-2.5 py-1 bg-[#0A192F]/85 backdrop-blur-sm"
                style={{
                  borderLeft: clip.styleRecipe.cornerBadge.hasLeftBracket
                    ? `3px solid ${clip.styleRecipe.cornerBadge.accentColor || '#DC2626'}`
                    : undefined,
                  borderTop: clip.styleRecipe.cornerBadge.hasLeftBracket
                    ? `2px solid ${clip.styleRecipe.cornerBadge.accentColor || '#DC2626'}`
                    : undefined,
                  borderBottom: clip.styleRecipe.cornerBadge.hasLeftBracket
                    ? `2px solid ${clip.styleRecipe.cornerBadge.accentColor || '#DC2626'}`
                    : undefined,
                }}
              >
                <span className="text-[10px] font-black tracking-wider uppercase text-white">
                  {clip.styleRecipe.cornerBadge.text}
                </span>
              </div>
            </div>
          )}

          {motionItems.length > 0 && (
            <div className="absolute inset-0 z-[18] pointer-events-none">
              <Player
                ref={remotionPlayerRef}
                component={ClipMotionComposition}
                inputProps={{ items: motionItems }}
                durationInFrames={Math.max(30, Math.round(totalClipSeconds * 30))}
                fps={30}
                compositionWidth={remotionSize.w}
                compositionHeight={remotionSize.h}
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
            </div>
          )}

          {currentCaption && (
            <div
              style={{
                left: `${activeSubPosX}%`,
                top: `${activeSubPosY}%`,
                transform: `translate(-50%, -50%) scale(${(effectiveSubScale / 100).toFixed(3)})`,
                transformOrigin: 'center center',
                touchAction: 'none',
              }}
              onPointerDown={(e) => startOverlayPointer('subtitle', 'move', e)}
              onTouchStart={(e) => handleOverlayPinchStart('subtitle', e)}
              onTouchMove={(e) => handleOverlayPinchMove('subtitle', e)}
              onTouchEnd={handleOverlayPinchEnd}
              onTouchCancel={handleOverlayPinchEnd}
              className={`group/subbox absolute max-w-[88%] w-max z-20 flex flex-col items-center justify-center pointer-events-auto touch-none select-none cursor-move p-1 rounded-xl ${
                selectedStageOverlay === 'subtitle'
                  ? 'border-2 border-dashed border-blue-500 bg-blue-500/10'
                  : 'border-2 border-dashed border-transparent hover:border-blue-400/70'
              }`}
            >
              {renderStyledCaption(
                currentCaption.text,
                currentCaption.start,
                currentCaption.end
              )}
              <button
                type="button"
                aria-label="Ubah ukuran subtitle"
                title="Tarik sudut untuk ubah ukuran subtitle"
                onPointerDown={(e) => startOverlayPointer('subtitle', 'resize', e)}
                style={{ touchAction: 'none' }}
                className={`absolute -bottom-2.5 -right-2.5 w-6 h-6 rounded-full bg-[#2563EB] text-white border-2 border-white shadow-md items-center justify-center cursor-nwse-resize z-30 ${
                  selectedStageOverlay === 'subtitle' ? 'flex' : 'hidden group-hover/subbox:flex'
                }`}
              >
                <Maximize2 className="w-3 h-3" />
              </button>
            </div>
          )}

          {clip.styleRecipe?.hasEditorialCard && clip.styleRecipe.editorialCard ? (
            <div className="absolute bottom-3 inset-x-3 z-20 pointer-events-none">
              <div className="relative pt-2.5">
                <span
                  className="absolute top-0 left-2.5 px-2 py-0.5 rounded-md text-[10px] font-extrabold text-white shadow-sm"
                  style={{ backgroundColor: clip.styleRecipe.editorialCard.badgeBgColor || '#991B1B' }}
                >
                  {clip.styleRecipe.editorialCard.channelBadge || '@Insight_Cuan'}
                </span>
                <div
                  className="rounded-xl px-3 pt-3.5 pb-2.5 shadow-xl"
                  style={{
                    backgroundColor: clip.styleRecipe.editorialCard.cardBgColor || '#FFFFFF',
                    color: clip.styleRecipe.editorialCard.textColor || '#0A192F',
                  }}
                >
                  <p className="text-xs font-extrabold leading-snug line-clamp-2">
                    {clip.editorialHeadline || clip.title}
                  </p>
                </div>
              </div>
            </div>
          ) : (
            clip.hook &&
            clip.hook.trim().length > 0 &&
            (!clip.hookDuration || currentTime <= clip.hookDuration) && (() => {
              const isWhiteQuoteCard =
                clip.hookPosition === 'top' || clip.hookTemplate === 'quote_white';
              const quoteSegments = isWhiteQuoteCard
                ? parseQuoteWhiteWords(clip.hook, clip.hookTextSpans)
                : [];
              const topLabelText = String(clip.hookSubLabel || '').trim().toUpperCase();
              return (
                <div
                  data-stage-overlay="true"
                  style={{
                    left: `${activeHookPosX}%`,
                    top: `${activeHookPosY}%`,
                    transform: `translate(-50%, -50%) scale(${(effectiveHookScale / 100).toFixed(3)})`,
                    transformOrigin: 'center center',
                    touchAction: 'none',
                  }}
                  onPointerDown={(e) => startOverlayPointer('hook', 'move', e)}
                  onTouchStart={(e) => handleOverlayPinchStart('hook', e)}
                  onTouchMove={(e) => handleOverlayPinchMove('hook', e)}
                  onTouchEnd={handleOverlayPinchEnd}
                  onTouchCancel={handleOverlayPinchEnd}
                  className={`group/hookbox absolute z-20 pointer-events-auto touch-none select-none text-center cursor-move p-0.5 rounded-2xl ${
                    isWhiteQuoteCard ? 'w-[90%] max-w-[92%]' : 'max-w-[88%] w-max'
                  } ${
                    selectedStageOverlay === 'hook'
                      ? 'border-2 border-dashed border-blue-500 bg-blue-500/10'
                      : 'border-2 border-dashed border-transparent hover:border-blue-400/70'
                  }`}
                >
                  {isWhiteQuoteCard ? (
                    <div className="relative w-full flex flex-col items-center overflow-visible">
                      {topLabelText && (
                        <div
                          className="mb-3.5 px-2 text-white text-[12px] sm:text-[13px] font-black uppercase tracking-wide leading-tight text-center pointer-events-none"
                          style={{
                            WebkitTextStroke: '3px #0A192F',
                            paintOrder: 'stroke fill',
                            textShadow: '0 2px 6px rgba(0, 0, 0, 0.55)',
                          }}
                        >
                          {topLabelText}
                        </div>
                      )}
                      <div className="relative w-full bg-white rounded-2xl shadow-lg px-4 pt-5 pb-3.5 border border-slate-200/90 overflow-visible">
                        <span
                          aria-hidden="true"
                          className="absolute left-1/2 top-0 -translate-x-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-black border-2 border-white shadow-md flex items-center justify-center text-white font-serif text-[26px] font-black leading-none pt-2.5 select-none pointer-events-none"
                        >
                          ”
                        </span>
                        <p className="text-black font-extrabold text-[13px] sm:text-[14px] leading-snug text-center whitespace-normal break-words">
                          {clip.hookTextSpans && clip.hookTextSpans.length > 0
                            ? clip.hookTextSpans.map((sp, idx) => (
                                <span
                                  key={idx}
                                  style={{
                                    color: sp.color || '#000000',
                                    fontFamily: sp.fontFamily || undefined,
                                    fontWeight: sp.fontWeight || undefined,
                                  }}
                                >
                                  {sp.text}
                                </span>
                              ))
                            : quoteSegments.map((seg, idx) => (
                                <React.Fragment key={idx}>
                                  {idx > 0 ? ' ' : ''}
                                  <span style={{ color: seg.color || '#000000' }}>{seg.text}</span>
                                </React.Fragment>
                              ))}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="bg-black/80 text-white font-extrabold text-[11px] px-3.5 py-2.5 rounded-xl shadow-lg border border-white/15 leading-snug line-clamp-3 text-center whitespace-normal break-words overflow-hidden">
                      {clip.hook}
                    </div>
                  )}
                  <button
                    type="button"
                    data-stage-overlay="true"
                    aria-label="Ubah ukuran teks overlay"
                    title="Tarik sudut untuk ubah ukuran teks"
                    onPointerDown={(e) => startOverlayPointer('hook', 'resize', e)}
                    style={{ touchAction: 'none' }}
                    className={`absolute -bottom-2.5 -right-2.5 w-6 h-6 rounded-full bg-[#2563EB] text-white border-2 border-white shadow-md items-center justify-center cursor-nwse-resize z-30 ${
                      selectedStageOverlay === 'hook' ? 'flex' : 'hidden group-hover/hookbox:flex'
                    }`}
                  >
                    <Maximize2 className="w-3 h-3" />
                  </button>
                </div>
              );
            })()
          )}

          {(isAutoMutedByPolicy || isMuted) && (
            <button
              type="button"
              onClick={() => {
                userExplicitlyMutedRef.current = false;
                setIsMuted(false);
                setIsAutoMutedByPolicy(false);
                if (videoElementRef.current) {
                  videoElementRef.current.muted = false;
                  videoElementRef.current.volume = 1;
                }
              }}
              className="absolute top-3 right-3 z-30 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full bg-amber-500 hover:bg-amber-400 text-gray-950 text-[11px] font-extrabold shadow-lg cursor-pointer"
              title="Aktifkan Suara Video"
            >
              <VolumeX className="w-3.5 h-3.5" />
              <span>Suara</span>
            </button>
          )}

          {!isPangkasOpen && (
            <button
              type="button"
              data-play-btn="true"
              onClick={() => {
                if (Date.now() < justPinchedUntilRef.current) return;
                setSelectedStageOverlay('video');
                void handleTogglePlayGesture();
              }}
              aria-label={isPlaying ? 'Jeda video' : 'Putar video'}
              className={`absolute inset-0 z-10 pointer-events-none flex items-center justify-center transition-opacity ${
                isYoutubeMode && !isPlaying
                  ? 'bg-black/35 opacity-100'
                  : 'bg-black/15 opacity-0 group-hover:opacity-100'
              }`}
            >
              <div
                data-play-btn="true"
                className="pointer-events-auto cursor-pointer w-14 h-14 rounded-full bg-white text-gray-950 flex items-center justify-center shadow-xl"
              >
                {isPlaying ? (
                  <Pause className="w-6 h-6 fill-current" />
                ) : (
                  <Play className="w-6 h-6 fill-current ml-0.5" />
                )}
              </div>
            </button>
          )}
        </div>

        {/* Compact Progress Capsule outside stageFrameRef overflow-hidden so never clipped inside 9:16 */}
        {reframeProcessState !== 'idle' && (
          <div
            role="status"
            aria-live="polite"
            className={`absolute bottom-2 left-1/2 -translate-x-1/2 z-40 inline-flex items-center gap-2 max-w-[calc(100%-1rem)] px-3 py-1.5 rounded-full text-[11px] font-bold shadow-xl backdrop-blur-md whitespace-nowrap tabular-nums ${
              reframeProcessState === 'done'
                ? 'bg-[#2563EB] border border-blue-300 text-white'
                : 'bg-[#0A192F]/95 border border-[#2563EB] text-white'
            }`}
          >
            {reframeProcessState === 'processing' ? (
              <>
                <Loader2 className="w-3.5 h-3.5 text-[#3B82F6] animate-spin shrink-0" />
                <span>Bingkai Otomatis • {reframeProgressPct}%</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCancelAutoReframe();
                  }}
                  className="w-5 h-5 rounded-full bg-white/15 hover:bg-rose-600 border border-white/25 flex items-center justify-center shrink-0 cursor-pointer"
                  aria-label="Batalkan perubahan bingkai otomatis"
                  title="Batalkan"
                >
                  <X className="w-3 h-3" />
                </button>
              </>
            ) : (
              <>
                <Check className="w-3.5 h-3.5 text-white shrink-0 stroke-[2.5]" />
                <span>100% Selesai</span>
              </>
            )}
          </div>
        )}

        {/* Compact Auto Subtitle Generation Floating Progress Pill */}
        {autoSubState !== 'idle' && (
          <div
            role="status"
            aria-live="polite"
            className={`absolute bottom-3 left-1/2 -translate-x-1/2 z-40 inline-flex items-center justify-center gap-2 max-w-[90%] px-3.5 py-1.5 rounded-2xl text-[11px] font-bold shadow-xl backdrop-blur-md whitespace-normal break-words text-center tabular-nums ${
              autoSubState === 'done'
                ? 'bg-[#2563EB] border border-blue-300 text-white'
                : 'bg-[#0A192F]/95 border border-[#2563EB] text-white'
            }`}
          >
            {autoSubState === 'processing' ? (
              <>
                <Loader2 className="w-3.5 h-3.5 text-[#3B82F6] animate-spin shrink-0" />
                <span>Menghasilkan subtitle... {autoSubPct}%</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    autoSubAbortRef.current?.abort();
                    if (autoSubTimerRef.current) {
                      window.clearInterval(autoSubTimerRef.current);
                      autoSubTimerRef.current = null;
                    }
                    setAutoSubState('idle');
                  }}
                  className="w-5 h-5 rounded-full bg-white/15 hover:bg-rose-600 border border-white/25 flex items-center justify-center shrink-0 cursor-pointer"
                  aria-label="Batalkan pembuatan subtitle"
                  title="Batalkan"
                >
                  <X className="w-3 h-3" />
                </button>
              </>
            ) : (
              <>
                <Check className="w-3.5 h-3.5 text-white shrink-0 stroke-[2.5]" />
                <span>Subtitle selesai (100%)</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Desktop Bottom Transport & Caption Style Bar */}
      <div className="hidden md:flex w-full shrink-0 pt-3 border-t border-slate-800 flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              if (onExplicitSeek) {
                onExplicitSeek(0);
              } else {
                setCurrentTime(0);
                if (videoElementRef.current) {
                  try {
                    videoElementRef.current.currentTime = Math.max(0, Number(clip.startTime) || 0);
                  } catch {
                    // ignore
                  }
                }
                if (isYoutubeMode) sendYtCommand('seekTo', [Math.max(0, clip.startTime), true]);
              }
            }}
            className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 cursor-pointer"
            title="Ulang dari awal"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleTogglePlayGesture}
            className="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-gray-950 font-extrabold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            {isPlaying ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current" />
            )}
            <span>{isPlaying ? 'Jeda' : 'Putar'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const nextMuted = !isMuted;
              userExplicitlyMutedRef.current = nextMuted;
              setIsMuted(nextMuted);
              if (!nextMuted) setIsAutoMutedByPolicy(false);
              if (videoElementRef.current) {
                videoElementRef.current.muted = nextMuted;
                if (!nextMuted) videoElementRef.current.volume = 1;
              }
            }}
            className={`p-2 rounded-lg border cursor-pointer ${
              isAutoMutedByPolicy && isMuted
                ? 'bg-amber-500/20 border-amber-400 text-amber-300 animate-pulse'
                : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-slate-300'
            }`}
            title={isMuted ? 'Aktifkan Suara' : 'Bisukan'}
          >
            {isMuted ? (
              <VolumeX className={`w-3.5 h-3.5 ${isAutoMutedByPolicy ? 'text-amber-300' : 'text-rose-400'}`} />
            ) : (
              <Volume2 className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              const nextDeg = (((Number(clip.cropRotation) || 0) + 90) % 360);
              onUpdateClipTransform?.({ cropRotation: nextDeg > 180 ? nextDeg - 360 : nextDeg });
            }}
            className="px-2 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 text-[11px] font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap"
            title="Putar Video 90°"
          >
            <RotateCw className="w-3.5 h-3.5 text-sky-400" />
            <span>{cropRotation}°</span>
          </button>
        </div>

        <div className="flex items-center gap-1 bg-slate-900 border border-slate-800 p-1 rounded-xl">
          {(['hormozi', 'neon', 'karaoke', 'minimal'] as CaptionStyleType[]).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setCaptionStyle(st)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold capitalize transition-colors cursor-pointer whitespace-nowrap ${
                captionStyle === st
                  ? 'bg-[#2563EB] text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {st}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setIsSyncBarOpen((prev) => !prev)}
            className={`px-2 py-1 rounded-lg border text-[11px] font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap ${
              isSyncBarOpen || Math.abs(effectiveSyncOffset) > 0.01
                ? 'bg-[#2563EB] border-[#2563EB] text-white'
                : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-slate-200'
            }`}
            title="Geser cepat sinkronisasi subtitle (-0.2s / +0.2s)"
          >
            <Clock className="w-3 h-3" />
            <span>Sync{Math.abs(effectiveSyncOffset) > 0.01 ? ` (${effectiveSyncOffset > 0 ? '+' : ''}${effectiveSyncOffset.toFixed(1)}s)` : ''}</span>
          </button>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-300" title="Ukuran Subtitle">
            <span className="font-mono text-[10px]">{effectiveSubScale}%</span>
            <input
              type="range"
              min={35}
              max={250}
              step={2}
              value={effectiveSubScale}
              onChange={(e) => {
                const nextPct = Number(e.target.value);
                setLiveSubScale(nextPct);
                onUpdateClipTransform?.({ subtitleScale: nextPct });
              }}
              className="w-16 accent-emerald-400 cursor-pointer"
            />
          </label>
          <span className="font-mono tabular-nums text-xs font-bold text-slate-300">
            {currentTime.toFixed(1)}s / {totalClipSeconds.toFixed(1)}s
          </span>
        </div>
      </div>

      {/* Sync Quick Shift Bar (-0.2s / +0.2s) for Desktop & Mobile */}
      {isSyncBarOpen && (
        <div className="w-full shrink-0 mt-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900 border border-blue-500/40 flex items-center justify-between gap-2 text-xs">
          <span className="text-[11px] font-bold text-slate-200 flex items-center gap-1 whitespace-nowrap">
            <Clock className="w-3.5 h-3.5 text-[#3B82F6]" /> Sync Subtitle
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => nudgeSyncOffset(-0.2)}
              className="px-2 py-1 rounded-lg bg-[#112240] hover:bg-[#2563EB] text-white font-mono text-[11px] font-bold cursor-pointer"
            >
              -0.2s
            </button>
            <span className="px-2 py-0.5 rounded-md bg-[#2563EB] text-white font-mono text-[11px] font-bold min-w-[54px] text-center">
              {effectiveSyncOffset > 0 ? `+${effectiveSyncOffset.toFixed(2)}s` : `${effectiveSyncOffset.toFixed(2)}s`}
            </span>
            <button
              type="button"
              onClick={() => nudgeSyncOffset(0.2)}
              className="px-2 py-1 rounded-lg bg-[#112240] hover:bg-[#2563EB] text-white font-mono text-[11px] font-bold cursor-pointer"
            >
              +0.2s
            </button>
            {Math.abs(effectiveSyncOffset) > 0.01 && (
              <button
                type="button"
                onClick={resetSyncOffset}
                className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] font-bold cursor-pointer"
              >
                Reset
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsSyncBarOpen(false)}
              className="p-1 text-slate-400 hover:text-white cursor-pointer"
              aria-label="Tutup Sync"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Mobile Bottom Dock: Edit, Audio, Teks, Subtitle, Sync, Latar, Rasio Aspek */}
      <div className="flex md:hidden w-full shrink-0 pt-2 border-t border-slate-800 items-center justify-between gap-1 overflow-x-auto">
        <button
          type="button"
          onClick={() => {
            setIsPangkasOpen(false);
            setIsAutoReframeOpen(false);
            setMobileDockTab((prev) => (prev === 'edit' ? null : 'edit'));
          }}
          className={`flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold shrink-0 cursor-pointer ${
            mobileDockTab === 'edit' || isPangkasOpen || isAutoReframeOpen
              ? 'bg-[#2563EB] text-white'
              : 'text-slate-300 hover:bg-slate-900'
          }`}
        >
          <Sliders className="w-4 h-4" />
          <span>Edit</span>
        </button>

        <button
          type="button"
          onClick={() => {
            const nextMuted = !isMuted;
            userExplicitlyMutedRef.current = nextMuted;
            setIsMuted(nextMuted);
            if (!nextMuted) setIsAutoMutedByPolicy(false);
            if (videoElementRef.current) {
              videoElementRef.current.muted = nextMuted;
              if (!nextMuted) videoElementRef.current.volume = 1;
            }
          }}
          className={`flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold shrink-0 cursor-pointer ${
            isMuted ? 'bg-rose-500/20 text-rose-300' : 'text-slate-300 hover:bg-slate-900'
          }`}
        >
          <Music className="w-4 h-4" />
          <span>Audio</span>
        </button>

        <button
          type="button"
          onClick={onOpenCaptionEditor}
          className="flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold text-slate-300 hover:bg-slate-900 shrink-0 cursor-pointer"
        >
          <Type className="w-4 h-4" />
          <span>Teks</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setIsPangkasOpen(false);
            setIsAutoReframeOpen(false);
            const nextTab = mobileDockTab === 'subtitle' ? null : 'subtitle';
            setMobileDockTab(nextTab);
            setIsDesktopSubtitleOpen(nextTab === 'subtitle');
            if (nextTab === 'subtitle') {
              setSubtitlePhase('create');
              setSubtitlePanelView('home');
            }
          }}
          className={`flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold shrink-0 cursor-pointer ${
            mobileDockTab === 'subtitle' ? 'bg-[#2563EB] text-white' : 'text-slate-300 hover:bg-slate-900'
          }`}
        >
          <MessageSquareText className="w-4 h-4" />
          <span>Subtitle</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setIsPangkasOpen(false);
            setIsAutoReframeOpen(false);
            setMobileDockTab((prev) => (prev === 'latar' ? null : 'latar'));
          }}
          className={`flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold shrink-0 cursor-pointer ${
            mobileDockTab === 'latar' ? 'bg-[#2563EB] text-white' : 'text-slate-300 hover:bg-slate-900'
          }`}
        >
          <ImageIcon className="w-4 h-4" />
          <span>Latar</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setIsPangkasOpen(false);
            setIsAutoReframeOpen(false);
            setMobileDockTab((prev) => (prev === 'filter' ? null : 'filter'));
          }}
          className={`flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold shrink-0 cursor-pointer ${
            mobileDockTab === 'filter' ? 'bg-[#2563EB] text-white' : 'text-slate-300 hover:bg-slate-900'
          }`}
        >
          <Sparkles className="w-4 h-4" />
          <span>Filter</span>
        </button>

        <button
          type="button"
          onClick={() => setIsSyncBarOpen((prev) => !prev)}
          className={`flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold shrink-0 cursor-pointer ${
            isSyncBarOpen || Math.abs(effectiveSyncOffset) > 0.01 ? 'bg-[#2563EB] text-white' : 'text-slate-300 hover:bg-slate-900'
          }`}
        >
          <Clock className="w-4 h-4" />
          <span>Sync</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setIsPangkasOpen(false);
            setIsAutoReframeOpen(false);
            setMobileDockTab((prev) => (prev === 'rasio' ? null : 'rasio'));
          }}
          className={`flex flex-col items-center justify-center gap-0.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold shrink-0 cursor-pointer ${
            mobileDockTab === 'rasio' ? 'bg-[#2563EB] text-white' : 'text-slate-300 hover:bg-slate-900'
          }`}
        >
          <Maximize2 className="w-4 h-4" />
          <span>Rasio Aspek</span>
        </button>
      </div>
    </div>
  );
};
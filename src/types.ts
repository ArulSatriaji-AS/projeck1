export type AspectRatioType =
  | 'original'
  | '9:16'
  | '16:9'
  | '1:1'
  | '4:5'
  | '3:4'
  | '4:3'
  | '5:8'
  | '2:1'
  | '2.35:1'
  | '1.85:1';

export type FramingLayoutType = 'full-bleed' | 'blur-backdrop-center' | 'split-screen';

export type CaptionStyleType = 'hormozi' | 'neon' | 'karaoke' | 'minimal' | 'cyberpunk';

export interface SubtitleStudioStyleConfig {
  templateId: string;
  fontFamily: string;
  fontWeight?: number;
  textColor: string;
  highlightColor: string;
  strokeColor: string;
  strokeWidth: number;
  bgColor: string;
  bgGradient?: string;
  bgBorderColor?: string;
  bgRadius: number;
  bgPadding: number;
  shadowColor: string;
  shadowBlur: number;
  textEffect: string;
  animation: string;
  uppercase: boolean;
  opacity: number;
  singleLine?: boolean;
  glassBlur?: boolean;
}

export interface CaptionItem {
  id: string;
  start: number;
  end: number;
  text: string;
  highlight?: string;
  highlightWord?: string;
  emoji?: string;
  words?: TranscriptWord[];
  styleOverride?: Partial<SubtitleStudioStyleConfig>;
}

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  words: TranscriptWord[];
}

export interface CornerBadgeConfig {
  enabled: boolean;
  text: string;
  position: 'top-left' | 'top-right';
  accentColor: string;
  hasLeftBracket: boolean;
}

export interface EditorialCardConfig {
  channelBadge: string;
  badgeBgColor: string;
  cardBgColor: string;
  textColor: string;
  highlightColor: string;
}

export interface ReferenceStyleRecipe {
  aspectRatio?: AspectRatioType;
  framingLayout?: FramingLayoutType;
  sourceWidth?: number;
  sourceHeight?: number;
  cornerBadge: CornerBadgeConfig;
  hasEditorialCard: boolean;
  editorialCard?: EditorialCardConfig;
  matchesExistingPreset?: string | null;
  subtitleMode: 'single-word' | 'multi-word';
  wordsPerCue?: number;
  fontFamily?: string;
  fontWeight?: number;
  textTransform?: 'uppercase' | 'capitalize' | 'none';
  subtitleColor: string;
  primaryTextColor?: string;
  highlightWordColor?: string;
  subtitleStrokeColor: string;
  strokeColor?: string;
  strokeWidth?: number;
  hasDropShadow?: boolean;
  backgroundShape?: 'none' | 'pill' | 'box';
  backgroundColor?: string;
  animationStyle?: 'pop' | 'slide-up' | 'fade' | 'karaoke' | 'none';
  subtitleY?: number;
  hasSfx: boolean;
  hasZoomTransitions: boolean;
  detectedSfxNotes?: string;
}

export type MotionGraphicType = 'growth-chart' | 'lower-third' | 'callout-card' | 'counter-badge';

export interface MotionGraphicItem {
  id: string;
  type: MotionGraphicType;
  title: string;
  subtitle: string;
  startValue?: string;
  endValue?: string;
  accentColor: string;
  startTime: number;
  duration: number;
}

export interface AutoReframeKeyframe {
  time: number;
  focusX: number;
  focusY: number;
  boxW: number;
  boxH: number;
}

export interface ClipItem {
  id: string;
  title: string;
  hook: string;
  startTime: number;
  endTime: number;
  duration: string;
  viralScore: number;
  scoreReason: string;
  aspectRatio: AspectRatioType;
  framingLayout?: FramingLayoutType;
  category: string;
  captions: CaptionItem[];
  viewsEstimate?: string;
  engagementRating?: 'Extremely High' | 'Very High' | 'High' | 'Moderate';
  videoSrc?: string;
  mp4Url?: string;
  thumbnailUrl?: string;
  youtubeVideoId?: string;
  sourceMode?: 'local' | 'youtube';
  styleRecipe?: ReferenceStyleRecipe;
  editorialHeadline?: string;
  editorialHighlightWord?: string;
  applySfx?: boolean;
  applyZoomTransitions?: boolean;
  motionGraphics?: MotionGraphicItem[];
  audioTracks?: Array<{ id: string; name: string; start: number; end: number; muted?: boolean }>;
  sfxEvents?: Array<{ id: string; label?: string; type?: string; start: number; end: number; muted?: boolean }>;
  sourceDuration?: number;
  hookPosition?: 'top' | 'bottom';
  hookDuration?: number;
  hookTemplate?: string;
  hookSubLabel?: string;
  canvasBgMode?: 'black' | 'blur' | 'white';
  canvasBgColor?: string;
  clipCropZoom?: number;
  clipCropPanX?: number;
  clipCropPanY?: number;
  scale?: number;
  offsetX?: number;
  offsetY?: number;
  hookTextSpans?: Array<{
    text: string;
    color?: string;
    fontFamily?: string;
    fontWeight?: number | string;
  }>;
  cropRect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  cropPreset?:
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
  cropRotation?: number;
  subtitleScale?: number;
  subtitlePosX?: number;
  subtitlePosY?: number;
  hookScale?: number;
  hookPosX?: number;
  hookPosY?: number;
  autoReframeEnabled?: boolean;
  autoReframeSpeed?: 'slow' | 'normal' | 'fast';
  autoReframeTargetAspect?: AspectRatioType;
  autoReframeKeyframes?: AutoReframeKeyframe[];
  videoFilterId?: string;
  videoFilterIntensity?: number;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  subtitleStudioConfig?: SubtitleStudioStyleConfig;
  applySubtitleStyleToAll?: boolean;
  subtitleSyncOffset?: number;
}

export interface VideoData {
  videoId: string;
  videoTitle: string;
  channelName: string;
  totalDuration: string;
  thumbnailUrl: string;
  fullTranscript?: TranscriptSegment[];
  clips: ClipItem[];
}

export interface TimelineTrack {
  id: string;
  name: string;
  type: 'video' | 'audio' | 'captions';
  muted?: boolean;
  locked?: boolean;
}

export type MediaType = 'video' | 'image' | 'document' | 'url';

export interface ReferenceItem {
  id: string;
  title: string;
  mediaType: MediaType;
  url?: string;
  fileData?: {
    name: string;
    size: string;
    type: string;
    previewUrl?: string;
  };
  platform?: 'tiktok' | 'instagram' | 'youtube' | 'lainnya';
  category: string;
  notes: string;
  createdAt: string;
  styleRecipe?: ReferenceStyleRecipe;
}

export interface RecipeStyleConfig {
  layout: AspectRatioType;
  framingLayout?: FramingLayoutType;
  autoHook: boolean;
  subtitleTemplateId: string;
  subtitleTemplateName: string;
  customInstructions: string;
}

export interface ProjectItem {
  id: string;
  title: string;
  sourceUrl: string;
  sourceType: 'youtube' | 'local';
  createdAt: string;
  aspectRatio: AspectRatioType;
  framingLayout?: FramingLayoutType;
  clipsCount: number;
  topScore: number;
  thumbnailUrl: string;
  status?: 'processing' | 'done' | 'error';
  errorMessage?: string;
  fullTranscript?: TranscriptSegment[];
  videoData: VideoData;
}

export type SubtitleAnimationType = 'pop' | 'karaoke' | 'fade' | 'none';

export interface ManualSubtitleItem {
  id: string;
  start: number;
  end: number;
  text: string;
  highlight?: string;
  highlightWord?: string;
  fontFamily: string;
  fontSize: number;
  color: string;
  highlightColor?: string;
  strokeColor: string;
  strokeWidth: number;
  shadowBlur: number;
  animation: SubtitleAnimationType;
  yOffsetPercent: number;
}

export interface ManualBlueprint {
  clip_title: string;
  start_time: number;
  end_time: number;
  duration: number;
  videoSrc: string;
  aspectRatio: AspectRatioType;
  subtitles: ManualSubtitleItem[];
}
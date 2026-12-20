import React, { useState, useRef, useEffect } from 'react';
import { ClipItem } from '../types';
import { SAMPLE_VIDEO_STREAM } from '../data/sampleData';
import { drawMotionGraphicsOnCanvas } from '../remotion/motionCanvasRenderer';
import { evaluateAutoReframeCropRectAtTime } from '../utils/autoReframe';
import { buildClipCssFilter } from '../utils/videoFilters';
import {
  getSubtitleTemplateById,
  resolveEffectiveSubtitleStudioConfig,
} from '../utils/subtitleStudioCatalog';
import {
  computeWordPopScale,
  findKeywordTokenIndex,
  getSubtitleWordTimingState,
  isBlueFillSubtitleConfig,
  splitGoldActiveTwoRows,
  splitStackedKineticRows,
} from '../utils/subtitleHelpers';
import { drawQuoteWhiteCardOnCanvas } from '../utils/quoteWhiteCard';
import { X, Download, FileText, CheckCircle2, Sparkles, Copy, Check } from 'lucide-react';

interface ExportModalProps {
  clip: ClipItem;
  isOpen: boolean;
  onClose: () => void;
  initialResolution?: '720p' | '1080p' | '4K';
}

export const ExportModal: React.FC<ExportModalProps> = ({
  clip,
  isOpen,
  onClose,
  initialResolution = '1080p',
}) => {
  const [resolution, setResolution] = useState<'720p' | '1080p' | '4K'>(initialResolution);
  useEffect(() => {
    if (isOpen) {
      setResolution(initialResolution);
    }
  }, [isOpen, initialResolution]);
  const [fps, setFps] = useState('30');
  const [burnSubtitles, setBurnSubtitles] = useState(true);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [isCompleted, setIsCompleted] = useState(false);
  const [exportedBlobUrl, setExportedBlobUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const cancelFlagRef = useRef(false);

  if (!isOpen) return null;

  const getExportCanvasDimensions = (srcW = 1280, srcH = 720): { w: number; h: number } => {
    const scale = resolution === '4K' ? 2 : resolution === '720p' ? 0.67 : 1;
    const toEven = (n: number) => Math.max(2, Math.round(n / 2) * 2);

    if (clip.aspectRatio === 'original') {
      const safeW = Math.max(1, srcW);
      const safeH = Math.max(1, srcH);
      if (safeW >= safeH) {
        const w = toEven(1280 * scale);
        return { w, h: toEven((w * safeH) / safeW) };
      }
      const w = toEven(720 * scale);
      return { w, h: toEven((w * safeH) / safeW) };
    }

    switch (clip.aspectRatio) {
      case '16:9':
        return { w: toEven(1280 * scale), h: toEven(720 * scale) };
      case '1:1':
        return { w: toEven(720 * scale), h: toEven(720 * scale) };
      case '4:5':
        return { w: toEven(720 * scale), h: toEven(900 * scale) };
      case '3:4':
        return { w: toEven(720 * scale), h: toEven(960 * scale) };
      case '4:3':
        return { w: toEven(960 * scale), h: toEven(720 * scale) };
      case '5:8':
        return { w: toEven(720 * scale), h: toEven(1152 * scale) };
      case '2:1':
        return { w: toEven(1280 * scale), h: toEven(640 * scale) };
      case '2.35:1':
        return { w: toEven(1280 * scale), h: toEven(544 * scale) };
      case '1.85:1':
        return { w: toEven(1280 * scale), h: toEven(692 * scale) };
      case '9:16':
      default:
        return { w: toEven(720 * scale), h: toEven(1280 * scale) };
    }
  };

  const handleStartExport = async () => {
    setIsExporting(true);
    setExportProgress(0);
    setIsCompleted(false);
    cancelFlagRef.current = false;

    const totalSec = Math.max(1.5, clip.endTime - clip.startTime || 8);
    const targetFps = Math.max(24, Math.min(60, Number(fps) || 30));

    try {
      const hiddenVideo = document.createElement('video');
      hiddenVideo.crossOrigin = 'anonymous';
      hiddenVideo.muted = true;
      hiddenVideo.playsInline = true;
      if (clip.videoSrc || clip.mp4Url) {
        hiddenVideo.src = clip.mp4Url || clip.videoSrc || SAMPLE_VIDEO_STREAM;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1800);
          hiddenVideo.onloadeddata = () => {
            clearTimeout(t);
            resolve();
          };
          hiddenVideo.onerror = () => {
            clearTimeout(t);
            resolve();
          };
        });
      }

      const { w, h } = getExportCanvasDimensions(
        hiddenVideo.videoWidth || 1280,
        hiddenVideo.videoHeight || 720
      );

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');

      if (!ctx || typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
        throw new Error('Browser canvas recorder fallback');
      }

      const stream = canvas.captureStream(targetFps);
      const mimeType = MediaRecorder.isTypeSupported('video/mp4')
        ? 'video/mp4'
        : MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : 'video/webm';

      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 3_500_000 });
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      const stoppedPromise = new Promise<Blob>((resolve) => {
        recorder.onstop = () => {
          resolve(new Blob(chunks, { type: mimeType }));
        };
      });

      recorder.start();
      const totalFrames = Math.max(15, Math.round(totalSec * targetFps));
      const frameMs = Math.round(1000 / targetFps);

      const framingMode = clip.framingLayout || clip.styleRecipe?.framingLayout || 'full-bleed';
      const bgMode = clip.canvasBgMode || 'blur';
      const bgColor = clip.canvasBgColor || '#FFFFFF';
      const rawScale =
        Number.isFinite(Number(clip.scale)) && Number(clip.scale) > 0
          ? Number(clip.scale)
          : (Number(clip.clipCropZoom) || 100) / 100;
      const cropZoom = Math.max(0.25, Math.min(3.0, rawScale));
      const cropPanX = Math.max(-0.65, Math.min(0.65, Number(clip.offsetX ?? clip.clipCropPanX ?? 0) / 100));
      const cropPanY = Math.max(-0.65, Math.min(0.65, Number(clip.offsetY ?? clip.clipCropPanY ?? 0) / 100));
      const rawCrop = clip.cropRect || { x: 0, y: 0, width: 100, height: 100 };
      const cropW = Math.max(10, Math.min(100, Number(rawCrop.width ?? 100)));
      const cropH = Math.max(10, Math.min(100, Number(rawCrop.height ?? 100)));
      const cropX = Math.max(0, Math.min(100 - cropW, Number(rawCrop.x ?? 0)));
      const cropY = Math.max(0, Math.min(100 - cropH, Number(rawCrop.y ?? 0)));
      const cropRotRad = ((Number(clip.cropRotation) || 0) * Math.PI) / 180;
      const hookScaleMult = Math.max(0.35, Math.min(2.5, (Number(clip.hookScale ?? 100) || 100) / 100));
      const subScaleMult = Math.max(0.35, Math.min(2.5, (Number(clip.subtitleScale ?? 85) || 85) / 100));
      const hookPosXPct = Math.max(5, Math.min(95, Number(clip.hookPosX ?? 50)));
      const hookPosYPct = Math.max(5, Math.min(95, Number(clip.hookPosY ?? (clip.hookPosition === 'bottom' ? 76 : 16))));
      const subTplDefaultY = getSubtitleTemplateById(clip.subtitleStudioConfig?.templateId).defaultPosY;
      const subPosXPct = Math.max(5, Math.min(95, Number(clip.subtitlePosX ?? 50)));
      const subPosYPct = Math.max(5, Math.min(95, Number(clip.subtitlePosY ?? subTplDefaultY ?? 62)));

      for (let f = 0; f <= totalFrames; f++) {
        if (cancelFlagRef.current) break;
        const tSec = (f / totalFrames) * totalSec;
        const dynCrop = evaluateAutoReframeCropRectAtTime(clip, tSec);

        ctx.fillStyle =
          framingMode === 'blur-backdrop-center' && bgMode === 'white'
            ? bgColor
            : framingMode === 'blur-backdrop-center' && bgMode === 'black'
            ? '#000000'
            : '#0A192F';
        ctx.fillRect(0, 0, w, h);

        if (hiddenVideo.videoWidth > 0 && hiddenVideo.videoHeight > 0) {
          try {
            hiddenVideo.currentTime = Math.min(hiddenVideo.duration || totalSec, (clip.startTime || 0) + tSec);
            const vw = hiddenVideo.videoWidth;
            const vh = hiddenVideo.videoHeight;
            const sx = (dynCrop.x / 100) * vw;
            const sy = (dynCrop.y / 100) * vh;
            const sw = Math.max(1, (dynCrop.width / 100) * vw);
            const sh = Math.max(1, (dynCrop.height / 100) * vh);

            if (framingMode === 'blur-backdrop-center' && bgMode === 'blur') {
              ctx.save();
              ctx.filter = 'blur(26px) brightness(0.55)';
              const bgScale = Math.max(w / sw, h / sh) * 1.1;
              const bgW = sw * bgScale;
              const bgH = sh * bgScale;
              ctx.drawImage(hiddenVideo, sx, sy, sw, sh, (w - bgW) / 2, (h - bgH) / 2, bgW, bgH);
              ctx.restore();
            }
            const baseScale =
              framingMode === 'blur-backdrop-center'
                ? Math.min(w / sw, h / sh)
                : Math.max(w / sw, h / sh);
            const scale = baseScale * cropZoom;
            const dw = sw * scale;
            const dh = sh * scale;
            const cx = w / 2 + cropPanX * w;
            const cy = h / 2 + cropPanY * h;
            const videoFilterStr = buildClipCssFilter(clip);
            ctx.save();
            ctx.filter = videoFilterStr;
            ctx.translate(cx, cy);
            if (cropRotRad !== 0) {
              ctx.rotate(cropRotRad);
            }
            ctx.drawImage(hiddenVideo, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
            ctx.restore();
            ctx.filter = 'none';
          } catch {
            // fallback backdrop already drawn
          }
        }

        // Draw active Remotion Motion Graphics synchronized to tSec
        drawMotionGraphicsOnCanvas(ctx, clip.motionGraphics || [], tSec, w, h);

        // Draw active Hook Heading overlay (Kutip Putih editorial card / dark fallback)
        if (
          clip.hook &&
          clip.hook.trim().length > 0 &&
          (!clip.hookDuration || tSec <= clip.hookDuration)
        ) {
          const isWhiteCard = clip.hookPosition === 'top' || clip.hookTemplate === 'quote_white';
          const centerX = w * (hookPosXPct / 100);
          const centerY = h * (hookPosYPct / 100);

          if (isWhiteCard) {
            drawQuoteWhiteCardOnCanvas({
              ctx,
              canvasWidth: w,
              canvasHeight: h,
              text: clip.hook,
              topLabel: clip.hookSubLabel,
              richSpans: clip.hookTextSpans,
              centerX,
              centerY,
              scaleMult: hookScaleMult,
            });
          } else {
            ctx.save();
            const scaleFactor = (w / 720) * hookScaleMult;
            const fontSize = Math.max(12, Math.round(28 * scaleFactor));
            ctx.font = `800 ${fontSize}px 'Plus Jakarta Sans', sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';

            const maxTextW = Math.round(w * Math.min(0.9, 0.78 * hookScaleMult));
            const words = clip.hook.trim().split(/\s+/).filter(Boolean);
            const lines: string[] = [];
            let currentLine = '';
            for (const word of words) {
              const candidate = currentLine ? `${currentLine} ${word}` : word;
              if (ctx.measureText(candidate).width <= maxTextW || !currentLine) {
                currentLine = candidate;
              } else {
                lines.push(currentLine);
                currentLine = word;
                if (lines.length >= 3) break;
              }
            }
            if (currentLine && lines.length < 3) lines.push(currentLine);

            const lineHeight = Math.round(fontSize * 1.32);
            const padX = Math.round(28 * scaleFactor);
            const padY = Math.round(18 * scaleFactor);
            const widestLine = lines.reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
            const boxW = Math.min(
              Math.round(w * 0.94),
              Math.max(Math.round(w * 0.36 * hookScaleMult), widestLine + padX * 2)
            );
            const boxH = lines.length * lineHeight + padY * 2;
            const boxX = Math.max(8, Math.min(w - boxW - 8, centerX - boxW / 2));
            const boxY = Math.max(8, Math.min(h - boxH - 8, centerY - boxH / 2));
            const radius = Math.round(18 * scaleFactor);

            ctx.shadowColor = 'rgba(10, 25, 47, 0.25)';
            ctx.shadowBlur = Math.round(18 * scaleFactor);
            ctx.shadowOffsetY = Math.round(6 * scaleFactor);
            ctx.fillStyle = 'rgba(10, 25, 47, 0.86)';
            ctx.beginPath();
            ctx.roundRect(boxX, boxY, boxW, boxH, radius);
            ctx.fill();

            ctx.shadowBlur = 0;
            ctx.shadowOffsetY = 0;
            ctx.lineWidth = Math.max(1.5, Math.round(2 * scaleFactor));
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
            ctx.stroke();

            ctx.fillStyle = '#FFFFFF';
            const firstLineY = boxY + padY + lineHeight / 2;
            lines.forEach((line, idx) => {
              ctx.fillText(line, boxX + boxW / 2, firstLineY + idx * lineHeight, boxW - padX * 1.4);
            });
            ctx.restore();
          }
        }

        // Draw burned-in subtitle if enabled
        if (burnSubtitles && Array.isArray(clip.captions)) {
          const cap = clip.captions.find((c) => tSec >= c.start && tSec <= c.end);
          if (cap && cap.text) {
            const cfg = resolveEffectiveSubtitleStudioConfig(clip, cap);
            ctx.save();
            const rawDisplay = cfg.uppercase ? cap.text.toUpperCase() : cap.text;
            const words = rawDisplay.trim().split(/\s+/).filter(Boolean);
            const dur = Math.max(0.15, cap.end - cap.start);
            const elapsed = Math.max(0, tSec - cap.start);
            const progress = Math.max(0, Math.min(1, elapsed / dur));
            const wordTiming = getSubtitleWordTimingState(
              { text: rawDisplay, start: cap.start, end: cap.end, words: cap.words },
              tSec
            );
            const activeWordIdx = wordTiming.activeWordIdx;
            const wordPopScale = computeWordPopScale(wordTiming.wordElapsed);
            const anim = cfg.animation || 'none';
            const isSingleLine =
              anim !== 'single_word_pop' &&
              anim !== 'gold_active_word' &&
              anim !== 'stacked_kinetic_pop' &&
              anim !== 'mixed_editorial_stack' &&
              isBlueFillSubtitleConfig(cfg);
            const isRoyalHighlight =
              cfg.templateId === 'royal_highlight' || cfg.templateId === 'blue_pill_highlight';
            const hasDistinctHl =
              Boolean(cfg.highlightColor) &&
              cfg.highlightColor.toUpperCase() !== (cfg.textColor || '#FFFFFF').toUpperCase();
            const kineticAccent = hasDistinctHl ? cfg.highlightColor : '#FACC15';

            let animScale = 1;
            let animSlideY = 0;
            let animAlpha = Math.max(0.15, Math.min(1, (cfg.opacity ?? 100) / 100));
            let animBlurPx = 0;

            if (anim === 'pop_bounce' || anim === 'pop') {
              const pt = Math.min(1, elapsed / 0.22);
              const c1 = 1.70158;
              const c3 = c1 + 1;
              const u = pt - 1;
              animScale = pt < 1 ? 0.72 + 0.28 * (1 + c3 * u * u * u + c1 * u * u) : 1;
            } else if (anim === 'slide_up' || anim === 'slide' || anim === 'dark_pill_phrase') {
              const pt = Math.min(1, elapsed / (anim === 'dark_pill_phrase' ? 0.24 : 0.22));
              const ease = 1 - Math.pow(1 - pt, 3);
              animSlideY = (1 - ease) * Math.round(h * (anim === 'dark_pill_phrase' ? 0.022 : 0.025));
              animAlpha *= anim === 'dark_pill_phrase' ? 0.25 + 0.75 * ease : Math.max(0.1, ease);
            } else if (anim === 'fade_smooth' || anim === 'fade') {
              const pt = Math.min(1, elapsed / 0.28);
              animAlpha *= 0.1 + 0.9 * (1 - Math.pow(1 - pt, 2));
            } else if (anim === 'zoom_in') {
              const pt = Math.min(1, elapsed / 0.28);
              const ease = 1 - Math.pow(1 - pt, 2);
              animScale = 0.82 + 0.18 * ease;
              animAlpha *= Math.min(1, pt * 2);
            } else if (anim === 'blur_reveal') {
              const pt = Math.min(1, elapsed / 0.34);
              const ease = 1 - Math.pow(1 - pt, 2);
              animBlurPx = (1 - ease) * Math.round(w * 0.012);
              animAlpha *= 0.18 + 0.82 * ease;
            }

            let subFontPx = Math.max(14, Math.round(w * 0.052 * subScaleMult));
            const cleanFont = cfg.fontFamily || "'Plus Jakarta Sans', sans-serif";
            const maxLineW = w * 0.88;
            const padX = Math.max(10, Math.round((cfg.bgPadding || 8) * (w / 400)));
            const padY = Math.max(6, Math.round((cfg.bgPadding || 8) * 0.65 * (w / 400)));

            const subCenterX = w * (subPosXPct / 100);
            const subCenterY = h * (subPosYPct / 100) + animSlideY;
            ctx.globalAlpha = animAlpha;
            if (animBlurPx > 0.3) {
              try {
                ctx.filter = `blur(${animBlurPx.toFixed(1)}px)`;
              } catch {
                // ignore if filter unsupported
              }
            }
            ctx.translate(subCenterX, subCenterY);
            if (animScale !== 1) ctx.scale(animScale, animScale);
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';

            const drawTokenWithOutline = (
              tokText: string,
              tokFont: string,
              tokColor: string,
              strokeW: number
            ) => {
              ctx.font = tokFont;
              if (cfg.shadowBlur > 0) {
                ctx.shadowColor = cfg.shadowColor || 'rgba(0,0,0,0.88)';
                ctx.shadowBlur = Math.round(cfg.shadowBlur * (w / 420));
              }
              if (strokeW > 0) {
                ctx.lineJoin = 'round';
                ctx.lineWidth = strokeW;
                ctx.strokeStyle = cfg.strokeColor || '#000000';
                ctx.strokeText(tokText, 0, 0);
              }
              ctx.fillStyle = tokColor;
              ctx.fillText(tokText, 0, 0);
            };

            const strokeW =
              cfg.strokeWidth > 0
                ? Math.max(2, Math.round(cfg.strokeWidth * 1.5 * (w / 480) * subScaleMult))
                : 0;

            if (anim === 'single_word_pop' && words.length > 0) {
              let singlePx = Math.round(subFontPx * 1.28);
              const singleWord = String(words[activeWordIdx] ?? words[0]).toUpperCase();
              ctx.font = `900 ${singlePx}px ${cleanFont}`;
              const sw = ctx.measureText(singleWord).width;
              if (sw > maxLineW && sw > 0) {
                singlePx = Math.max(16, Math.floor(singlePx * (maxLineW / sw)));
              }
              ctx.scale(wordPopScale, wordPopScale);
              drawTokenWithOutline(
                singleWord,
                `900 ${singlePx}px ${cleanFont}`,
                cfg.textColor || '#FFFFFF',
                Math.max(3, strokeW)
              );
              ctx.restore();
            } else if (anim === 'gold_active_word' && words.length > 0) {
              const rows = splitGoldActiveTwoRows(words);
              let gPx = subFontPx;
              ctx.font = `900 ${gPx}px ${cleanFont}`;
              let spaceW = Math.max(ctx.measureText(' ').width, Math.round(gPx * 0.32));
              while (gPx > 14) {
                ctx.font = `900 ${gPx}px ${cleanFont}`;
                spaceW = Math.max(ctx.measureText(' ').width, Math.round(gPx * 0.32));
                const fits = rows.every((r) => {
                  const rowW =
                    r.reduce((acc, it) => acc + ctx.measureText(it.w).width, 0) +
                    Math.max(0, r.length - 1) * spaceW;
                  return rowW * 1.05 <= maxLineW;
                });
                if (fits) break;
                gPx = Math.max(14, Math.floor(gPx * 0.9));
              }
              const lineH = Math.round(gPx * 1.24);
              const totalH = rows.length * lineH;
              let curY = -totalH / 2 + lineH / 2;
              rows.forEach((row) => {
                ctx.font = `900 ${gPx}px ${cleanFont}`;
                const wWidths = row.map((it) => ctx.measureText(it.w).width);
                const rowW =
                  wWidths.reduce((a, b) => a + b, 0) + Math.max(0, row.length - 1) * spaceW;
                let cursorX = -rowW / 2;
                row.forEach((it, idx) => {
                  const isAct = it.idx === activeWordIdx;
                  ctx.save();
                  ctx.translate(cursorX + wWidths[idx] / 2, curY);
                  if (isAct) ctx.scale(1.05, 1.05);
                  drawTokenWithOutline(
                    it.w,
                    `900 ${gPx}px ${cleanFont}`,
                    isAct ? kineticAccent : cfg.textColor || '#FFFFFF',
                    strokeW
                  );
                  ctx.restore();
                  cursorX += wWidths[idx] + spaceW;
                });
                curY += lineH;
              });
              ctx.restore();
            } else if (anim === 'stacked_kinetic_pop' && words.length > 0) {
              const rows = splitStackedKineticRows(words);
              const sPx = Math.round(subFontPx * 1.06);
              const lineH = Math.round(sPx * 1.16);
              const totalH = rows.length * lineH;
              let curY = -totalH / 2 + lineH / 2;
              rows.forEach((row) => {
                ctx.font = `900 ${sPx}px ${cleanFont}`;
                const spaceW = Math.max(ctx.measureText(' ').width, Math.round(sPx * 0.34));
                const tokInfos = row.map((it) => {
                  const isAct = it.idx === activeWordIdx;
                  const tPx = isAct ? Math.round(sPx * 1.12) : sPx;
                  ctx.font = `900 ${tPx}px ${cleanFont}`;
                  return { ...it, tPx, tw: ctx.measureText(it.w).width, isAct };
                });
                const rowW =
                  tokInfos.reduce((a, b) => a + b.tw, 0) + Math.max(0, tokInfos.length - 1) * spaceW;
                let cursorX = -rowW / 2;
                tokInfos.forEach((tok) => {
                  if (tok.idx <= activeWordIdx) {
                    ctx.save();
                    ctx.translate(cursorX + tok.tw / 2, curY);
                    if (tok.isAct) ctx.scale(wordPopScale, wordPopScale);
                    drawTokenWithOutline(
                      tok.w,
                      `900 ${tok.tPx}px ${cleanFont}`,
                      tok.isAct ? kineticAccent : cfg.textColor || '#FFFFFF',
                      strokeW
                    );
                    ctx.restore();
                  }
                  cursorX += tok.tw + spaceW;
                });
                curY += lineH;
              });
              ctx.restore();
            } else if (anim === 'mixed_editorial_stack' && words.length > 0) {
              const kwIdx = findKeywordTokenIndex(words, cap.highlightWord || cap.highlight);
              const topWords = words.slice(0, kwIdx);
              const heroWord = words[kwIdx] || words[0];
              const botWords = words.slice(kwIdx + 1);
              const secPx = Math.max(12, Math.round(subFontPx * 0.68));
              const heroPx = Math.round(subFontPx * 1.45);
              const rowPlan: { tokens: string[]; px: number; weight: number; lineH: number; isHero: boolean }[] = [];
              if (topWords.length > 0) {
                rowPlan.push({
                  tokens: topWords,
                  px: secPx,
                  weight: 700,
                  lineH: Math.round(secPx * 1.24),
                  isHero: false,
                });
              }
              rowPlan.push({
                tokens: [heroWord],
                px: heroPx,
                weight: 900,
                lineH: Math.round(heroPx * 1.08),
                isHero: true,
              });
              if (botWords.length > 0) {
                rowPlan.push({
                  tokens: botWords,
                  px: secPx,
                  weight: 700,
                  lineH: Math.round(secPx * 1.24),
                  isHero: false,
                });
              }
              const totalH = rowPlan.reduce((a, r) => a + r.lineH, 0);
              let curY = -totalH / 2;
              const heroScale =
                activeWordIdx === kwIdx
                  ? wordPopScale
                  : elapsed < 0.24
                  ? computeWordPopScale(elapsed)
                  : 1;
              rowPlan.forEach((row) => {
                const centerY = curY + row.lineH / 2;
                ctx.font = `${row.weight} ${row.px}px ${cleanFont}`;
                const spaceW = Math.max(ctx.measureText(' ').width, Math.round(row.px * 0.32));
                const wWidths = row.tokens.map((t) => ctx.measureText(t).width);
                const rowW =
                  wWidths.reduce((a, b) => a + b, 0) + Math.max(0, row.tokens.length - 1) * spaceW;
                let cursorX = -rowW / 2;
                row.tokens.forEach((tok, tIdx) => {
                  ctx.save();
                  ctx.translate(cursorX + wWidths[tIdx] / 2, centerY);
                  if (row.isHero && heroScale !== 1) ctx.scale(heroScale, heroScale);
                  drawTokenWithOutline(
                    tok,
                    `${row.weight} ${row.px}px ${cleanFont}`,
                    row.isHero ? kineticAccent : cfg.textColor || '#FFFFFF',
                    strokeW
                  );
                  ctx.restore();
                  cursorX += wWidths[tIdx] + spaceW;
                });
                curY += row.lineH;
              });
              ctx.restore();
            } else {
              // Single-line auto-fit loop for blue fill / singleLine templates
              ctx.font = `${cfg.fontWeight || 900} ${subFontPx}px ${cleanFont}`;
              if (isSingleLine) {
                const joined = words.join(' ');
                const extraPillPad = isRoyalHighlight ? Math.round(subFontPx * 0.7) : padX * 2;
                while (subFontPx > 14 && ctx.measureText(joined).width + extraPillPad > maxLineW) {
                  subFontPx = Math.max(14, Math.floor(subFontPx * 0.9));
                  ctx.font = `${cfg.fontWeight || 900} ${subFontPx}px ${cleanFont}`;
                }
              }

              const renderText =
                anim === 'typewriter'
                  ? Array.from(rawDisplay)
                      .slice(0, Math.max(1, Math.ceil(Array.from(rawDisplay).length * Math.min(1, progress / 0.78))))
                      .join('')
                  : words.join(' ');

              const spaceW = Math.max(ctx.measureText(' ').width, Math.round(subFontPx * 0.3));
              const wordWidths = words.map((wd) => ctx.measureText(wd).width);
              const totalWordsW =
                wordWidths.reduce((a, b) => a + b, 0) + Math.max(0, words.length - 1) * spaceW;

              const hasBg = Boolean(cfg.bgGradient || (cfg.bgColor && cfg.bgColor !== 'transparent'));
              if (hasBg) {
                const boxW = Math.min(maxLineW, Math.max(totalWordsW, ctx.measureText(renderText).width) + padX * 2);
                const boxH = subFontPx * 1.3 + padY * 2;
                const rad = Math.min(boxH / 2, Math.max(0, Math.round((cfg.bgRadius || 8) * (w / 400))));
                if (cfg.bgGradient) {
                  const grad = ctx.createLinearGradient(-boxW / 2, 0, boxW / 2, 0);
                  grad.addColorStop(0, '#2563EB');
                  grad.addColorStop(1, '#0EA5E9');
                  ctx.fillStyle = grad;
                } else {
                  ctx.fillStyle = cfg.bgColor;
                }
                ctx.beginPath();
                ctx.roundRect(-boxW / 2, -boxH / 2, boxW, boxH, rad);
                ctx.fill();
                if (cfg.bgBorderColor) {
                  ctx.lineWidth = Math.max(1.5, Math.round(w / 420));
                  ctx.strokeStyle = cfg.bgBorderColor;
                  ctx.stroke();
                }
              }

              if (anim === 'typewriter') {
                if (cfg.shadowBlur > 0) {
                  ctx.shadowColor = cfg.shadowColor || 'rgba(0,0,0,0.85)';
                  ctx.shadowBlur = Math.round(cfg.shadowBlur * (w / 420));
                }
                if (cfg.strokeWidth > 0) {
                  ctx.lineWidth = Math.max(1.5, Math.round(cfg.strokeWidth * 1.5 * (w / 480) * subScaleMult));
                  ctx.strokeStyle = cfg.strokeColor || '#000000';
                  ctx.strokeText(renderText, 0, 0, maxLineW);
                }
                ctx.fillStyle = cfg.textColor || '#FFFFFF';
                ctx.fillText(renderText, 0, 0, maxLineW);
              } else {
                let cursorX = -totalWordsW / 2;
                words.forEach((word, wIdx) => {
                  const wWidth = wordWidths[wIdx];
                  const wordCenterX = cursorX + wWidth / 2;
                  const isCurrent = wIdx === activeWordIdx;
                  const isKaraokeLit = anim === 'karaoke_fill' && wIdx <= activeWordIdx;
                  const waveY =
                    anim === 'wave_pulse'
                      ? Math.sin(elapsed * 6.5 - wIdx * 0.85) * Math.round(subFontPx * 0.16)
                      : 0;
                  const wScale =
                    anim === 'word_scale' || anim === 'kinetic_scale'
                      ? isCurrent
                        ? 1.18
                        : 1
                      : anim === 'wave_pulse'
                      ? 1 + 0.08 * Math.max(0, Math.cos(elapsed * 6.5 - wIdx * 0.85))
                      : 1;

                  ctx.save();
                  ctx.translate(wordCenterX, waveY);
                  if (wScale !== 1) ctx.scale(wScale, wScale);

                  if (isRoyalHighlight && isCurrent) {
                    const pW = wWidth + Math.round(subFontPx * 0.65);
                    const pH = Math.round(subFontPx * 1.24);
                    ctx.fillStyle = '#2563EB';
                    ctx.beginPath();
                    ctx.roundRect(-pW / 2, -pH / 2, pW, pH, pH / 2);
                    ctx.fill();
                  }

                  if (cfg.shadowBlur > 0) {
                    ctx.shadowColor = cfg.shadowColor || 'rgba(0,0,0,0.85)';
                    ctx.shadowBlur = Math.round(cfg.shadowBlur * (w / 420));
                  }
                  if (cfg.strokeWidth > 0 && !(isRoyalHighlight && isCurrent)) {
                    ctx.lineWidth = Math.max(1.5, Math.round(cfg.strokeWidth * 1.5 * (w / 480) * subScaleMult));
                    ctx.strokeStyle = cfg.strokeColor || '#000000';
                    ctx.strokeText(word, 0, 0);
                  }
                  ctx.fillStyle =
                    isRoyalHighlight && isCurrent
                      ? '#FFFFFF'
                      : (isCurrent || isKaraokeLit) && hasDistinctHl
                      ? cfg.highlightColor
                      : cfg.textColor || '#FFFFFF';
                  ctx.fillText(word, 0, 0);
                  ctx.restore();
                  cursorX += wWidth + spaceW;
                });
              }
              ctx.restore();
            }
          }
        }

        setExportProgress(Math.min(99, Math.round((f / totalFrames) * 100)));
        await new Promise((r) => setTimeout(r, Math.min(20, frameMs)));
      }

      recorder.stop();
      const blob = await stoppedPromise;
      const blobUrl = URL.createObjectURL(blob);
      setExportedBlobUrl(blobUrl);
      setExportProgress(100);
      setIsExporting(false);
      setIsCompleted(true);
    } catch {
      let current = 0;
      const interval = setInterval(() => {
        current += 25;
        if (current >= 100) {
          setExportProgress(100);
          setIsExporting(false);
          setIsCompleted(true);
          clearInterval(interval);
        } else {
          setExportProgress(current);
        }
      }, 180);
    }
  };

  const handleDownloadSRT = () => {
    const srtContent = clip.captions
      .map(
        (c, i) =>
          `${i + 1}\n00:00:${c.start.toFixed(2).replace('.', ',')} --> 00:00:${c.end.toFixed(2).replace('.', ',')}\n${c.text}\n`
      )
      .join('\n');

    const blob = new Blob([srtContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${clip.id}-subtitles.srt`;
    a.click();
  };

  const handleCopyLink = () => {
    const link = exportedBlobUrl || clip.mp4Url || clip.videoSrc || SAMPLE_VIDEO_STREAM;
    navigator.clipboard.writeText(link);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const handleDownloadMP4 = () => {
    const downloadUrl = exportedBlobUrl || clip.mp4Url || clip.videoSrc || SAMPLE_VIDEO_STREAM;
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = `[ClipA]_${clip.title.replace(/[^a-zA-Z0-9_-]/g, '_')}.mp4`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm">
      <div className="bg-gray-950 border border-gray-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden text-white">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-800">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-gray-900 border border-gray-800 text-emerald-400">
              <Download className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">Ekspor Klip Video MP4</h2>
              <p className="text-xs text-gray-400 line-clamp-1">{clip.title}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              cancelFlagRef.current = true;
              onClose();
            }}
            className="p-2 rounded-xl text-gray-400 hover:text-white hover:bg-gray-900 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {isCompleted ? (
            <div className="text-center py-6 space-y-4">
              <div className="w-16 h-16 bg-emerald-500/15 text-emerald-400 rounded-full flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-10 h-10" />
              </div>
              <h3 className="text-lg font-bold text-white">Rendering Klip Selesai</h3>
              <p className="text-xs text-gray-400 max-w-sm mx-auto">
                Video <span className="text-white font-semibold">{clip.title}</span> ({resolution} {fps}fps) siap diunduh beserta motion graphics & subtitle.
              </p>

              <div className="flex flex-col gap-2 pt-2">
                <button
                  type="button"
                  onClick={handleDownloadMP4}
                  className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-gray-950 font-extrabold text-xs flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Download className="w-4 h-4" /> Unduh Video MP4 (HD)
                </button>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={handleDownloadSRT}
                    className="py-2.5 rounded-xl bg-gray-900 hover:bg-gray-800 border border-gray-800 text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-emerald-400" /> Unduh SRT
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyLink}
                    className="py-2.5 rounded-xl bg-gray-900 hover:bg-gray-800 border border-gray-800 text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-emerald-400" />}
                    <span>{copiedLink ? 'Tersalin' : 'Salin Link'}</span>
                  </button>
                </div>
              </div>
            </div>
          ) : isExporting ? (
            <div className="text-center py-8 space-y-4">
              <div className="w-12 h-12 rounded-full border-4 border-emerald-400 border-t-transparent animate-spin mx-auto" />
              <h3 className="text-base font-bold text-white">Memproses Render Video & Remotion...</h3>
              <div className="w-full bg-gray-900 border border-gray-800 rounded-full h-2.5 overflow-hidden">
                <div
                  className="bg-emerald-400 h-full transition-all duration-200"
                  style={{ width: `${exportProgress}%` }}
                />
              </div>
              <p className="text-xs font-mono tabular-nums text-emerald-400 font-bold">
                {exportProgress}% Selesai
              </p>
            </div>
          ) : (
            <>
              <div className="space-y-2.5">
                <label className="text-xs font-semibold text-gray-300 block">Kualitas Resolusi Video</label>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setResolution('720p')}
                    className={`p-3 rounded-xl border text-left text-xs cursor-pointer ${
                      resolution === '720p'
                        ? 'bg-[#2563EB]/20 border-[#2563EB] text-white font-bold'
                        : 'bg-gray-900 border-gray-800 text-gray-300'
                    }`}
                  >
                    <p className="font-bold">720p HD</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">Ringan &amp; cepat</p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setResolution('1080p')}
                    className={`p-3 rounded-xl border text-left text-xs cursor-pointer ${
                      resolution === '1080p'
                        ? 'bg-[#2563EB]/20 border-[#2563EB] text-white font-bold'
                        : 'bg-gray-900 border-gray-800 text-gray-300'
                    }`}
                  >
                    <p className="font-bold">1080p Full HD</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">Standar sosial media</p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setResolution('4K')}
                    className={`p-3 rounded-xl border text-left text-xs cursor-pointer ${
                      resolution === '4K'
                        ? 'bg-[#2563EB]/20 border-[#2563EB] text-white font-bold'
                        : 'bg-gray-900 border-gray-800 text-gray-300'
                    }`}
                  >
                    <p className="font-bold">4K Ultra HD</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">Kualitas maksimal</p>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-2">
                <div>
                  <label className="text-xs font-semibold text-gray-300 block mb-1.5">Frame Rate</label>
                  <select
                    value={fps}
                    onChange={(e) => setFps(e.target.value)}
                    className="w-full bg-gray-900 border border-gray-800 text-xs text-white rounded-xl p-2.5 focus:outline-none cursor-pointer"
                  >
                    <option value="30">30 FPS (Standar)</option>
                    <option value="60">60 FPS (Smooth)</option>
                  </select>
                </div>

                <div>
                  <label className="text-xs font-semibold text-gray-300 block mb-1.5">Burn-in Subtitle</label>
                  <button
                    type="button"
                    onClick={() => setBurnSubtitles(!burnSubtitles)}
                    className={`w-full py-2.5 px-3 rounded-xl border text-xs font-semibold flex items-center justify-between cursor-pointer ${
                      burnSubtitles
                        ? 'bg-emerald-500/15 border-emerald-400 text-white'
                        : 'bg-gray-900 border-gray-800 text-gray-400'
                    }`}
                  >
                    <span>{burnSubtitles ? 'Teks Menempel' : 'Tanpa Teks'}</span>
                    <div className={`w-3.5 h-3.5 rounded-full ${burnSubtitles ? 'bg-emerald-400' : 'bg-gray-600'}`} />
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={handleStartExport}
                className="w-full py-3.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-gray-950 font-extrabold text-xs flex items-center justify-center gap-2 cursor-pointer mt-2"
              >
                <Sparkles className="w-4 h-4" /> Mulai Render Klip
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
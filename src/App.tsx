import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  AspectRatioType,
  CaptionItem,
  CaptionStyleType,
  ClipItem,
  ProjectItem,
  RecipeStyleConfig,
  ReferenceItem,
  VideoData,
} from './types';
import { SAMPLE_VIDEOS, SAMPLE_VIDEO_STREAM, CLIP_THUMBNAILS } from './data/sampleData';
import {
  DEFAULT_REFERENCES,
  getStoredReferences,
  saveStoredReferences,
} from './data/defaultReferences';
import { Sidebar, SidebarTabId } from './components/Sidebar';
import { HomeDashboardView } from './components/HomeDashboardView';
import { ProcessingDashboardView } from './components/ProcessingDashboardView';
import { ResultsGridView } from './components/ResultsGridView';
import { MyProjectsView } from './components/MyProjectsView';
import { ReferenceVaultView } from './components/ReferenceVaultView';
import { AutoScriptView } from './components/AutoScriptView';
import { SettingsView } from './components/SettingsView';
import { ManualEditorView } from './components/ManualEditorView';
import { VideoPlayerVertical } from './components/VideoPlayerVertical';
import { TimelineEditor } from './components/TimelineEditor';
import { CaptionEditorModal } from './components/CaptionEditorModal';
import { ExportModal } from './components/ExportModal';
import { RecipeStyleModal } from './components/RecipeStyleModal';
import { ReferenceVaultModal } from './components/ReferenceVaultModal';
import { ApiSettingsModal } from './components/ApiSettingsModal';
import { ViralAnalysisDrawer } from './components/ViralAnalysisDrawer';
import {
  AiEditFloatingWidget,
  EditorUndoSnapshot,
  VideoAiEditActions,
} from './components/AiEditFloatingWidget';
import {
  extractYouTubeVideoId,
  resolveYouTubeTranscriptSmart,
} from './utils/youtubeTranscript';
import { extractLocalAudioWavBase64 } from './utils/audioExtractor';
import { BUILTIN_SUBTITLE_PRESETS, normalizePresetName } from './utils/subtitleStyleMatcher';
import { VIDEO_FILTERS_CATALOG } from './utils/videoFilters';
import { ArrowLeft, X, Upload, Sparkles, Sliders, Download, Film, ChevronDown } from 'lucide-react';

const DEFAULT_RECIPE: RecipeStyleConfig = {
  layout: '9:16',
  framingLayout: 'full-bleed',
  autoHook: true,
  subtitleTemplateId: 'blue_pill_1baris',
  subtitleTemplateName: 'Blue Pill 1-Baris',
  customInstructions: '',
};

const STORAGE_KEY_PROJECTS = 'clipa_studio_projects_v2';

function loadStoredProjects(): ProjectItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PROJECTS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function App() {
  const [activeTab, setActiveTab] = useState<SidebarTabId>('home');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);

  const [videoUrl, setVideoUrl] = useState<string>('');
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [localObjectUrl, setLocalObjectUrl] = useState<string>('');
  const [recipe, setRecipe] = useState<RecipeStyleConfig>(DEFAULT_RECIPE);

  const [projects, setProjects] = useState<ProjectItem[]>(loadStoredProjects);
  const [references, setReferences] = useState<ReferenceItem[]>(() => {
    const stored = getStoredReferences();
    return stored.length > 0 ? stored : DEFAULT_REFERENCES;
  });
  const [activeTemplateId, setActiveTemplateId] = useState<string>('');

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [processingLabel, setProcessingLabel] = useState<string>('Memproses video...');
  const [activeVideoData, setActiveVideoData] = useState<VideoData | null>(null);
  const [selectedClip, setSelectedClip] = useState<ClipItem | null>(null);
  const [viewMode, setViewMode] = useState<'tab' | 'results' | 'clip-editor'>('tab');

  // Editor playback & UI state
  const [aspectRatio, setAspectRatio] = useState<AspectRatioType>('9:16');
  const [captionStyle, setCaptionStyle] = useState<CaptionStyleType>('hormozi');
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [editorSourceDuration, setEditorSourceDuration] = useState<number>(0);
  const [instantVideoThumb, setInstantVideoThumb] = useState<string | null>(null);
  const [exportResolution, setExportResolution] = useState<'720p' | '1080p' | '4K'>('1080p');
  const [seekSignal, setSeekSignal] = useState<{ time: number; seq: number } | null>(null);
  const [selectedCaptionId, setSelectedCaptionId] = useState<string | null>(null);

  const playerVideoRef = useRef<HTMLVideoElement | null>(null);
  const togglePlayRef = useRef<(() => void) | null>(null);

  // Modals & Drawers
  const [isRecipeModalOpen, setIsRecipeModalOpen] = useState<boolean>(false);
  const [isReferenceModalOpen, setIsReferenceModalOpen] = useState<boolean>(false);
  const [isApiSettingsOpen, setIsApiSettingsOpen] = useState<boolean>(false);
  const [isCaptionEditorOpen, setIsCaptionEditorOpen] = useState<boolean>(false);
  const [isExportModalOpen, setIsExportModalOpen] = useState<boolean>(false);
  const [analysisDrawerClip, setAnalysisDrawerClip] = useState<ClipItem | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
  }, []);

  useEffect(() => {
    if (!toastMessage) return;
    const t = window.setTimeout(() => setToastMessage(null), 3200);
    return () => window.clearTimeout(t);
  }, [toastMessage]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_PROJECTS, JSON.stringify(projects));
    } catch {
      // ignore quota errors
    }
  }, [projects]);

  useEffect(() => {
    saveStoredReferences(references);
  }, [references]);

  useEffect(() => {
    if (!uploadedFile) {
      setLocalObjectUrl('');
      return;
    }
    const url = URL.createObjectURL(uploadedFile);
    setLocalObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [uploadedFile]);

  // Keep instantVideoThumb intact when sourceDuration updates after trim
  useEffect(() => {
    setInstantVideoThumb(null);
    const mediaUrl = selectedClip?.mp4Url || selectedClip?.videoSrc || '';
    if (!mediaUrl && !uploadedFile) {
      setEditorSourceDuration(selectedClip?.sourceDuration || 0);
      return;
    }
    let cancelled = false;
    const vid = document.createElement('video');
    vid.preload = 'metadata';
    const objUrl = uploadedFile ? URL.createObjectURL(uploadedFile) : '';
    vid.src = objUrl || mediaUrl;
    vid.onloadedmetadata = () => {
      if (!cancelled && Number.isFinite(vid.duration) && vid.duration > 0) {
        setEditorSourceDuration(Math.round(vid.duration * 100) / 100);
      }
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
    vid.onerror = () => {
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
    return () => {
      cancelled = true;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [uploadedFile, selectedClip?.videoSrc, selectedClip?.mp4Url]);

  const handleExplicitSeek = useCallback((seconds: number) => {
    const safeSec = Math.max(0, Number(seconds) || 0);
    setCurrentTime(safeSec);
    setSeekSignal((prev) => ({ time: safeSec, seq: (prev?.seq || 0) + 1 }));
  }, []);

  const handleUpdateClipTransform = useCallback((patch: Partial<ClipItem>) => {
    setSelectedClip((prev) => {
      if (!prev) return prev;
      const nextClip: ClipItem = { ...prev, ...patch };
      if (patch.aspectRatio) {
        setAspectRatio(patch.aspectRatio);
      }
      setActiveVideoData((vd) =>
        vd
          ? {
              ...vd,
              clips: vd.clips.map((c) => (c.id === nextClip.id ? nextClip : c)),
            }
          : vd
      );
      return nextClip;
    });
  }, []);

  const openClipInEditor = useCallback(
    (clip: ClipItem) => {
      setSelectedClip(clip);
      setAspectRatio(clip.aspectRatio || '9:16');
      setCurrentTime(0);
      setIsPlaying(false);
      setSelectedCaptionId(null);
      setViewMode('clip-editor');
    },
    []
  );

  const handleReplaceEditorVideoFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadedFile(file);
    const nextUrl = URL.createObjectURL(file);
    const tempVid = document.createElement('video');
    tempVid.preload = 'metadata';
    tempVid.muted = true;
    tempVid.src = nextUrl;
    tempVid.onloadedmetadata = () => {
      const dur = Number.isFinite(tempVid.duration) && tempVid.duration > 0 ? Math.round(tempVid.duration * 10) / 10 : 30;
      const baseClip: ClipItem = selectedClip || {
        id: `manual-${Date.now()}`,
        title: file.name.replace(/\.[^.]+$/, ''),
        hook: '',
        startTime: 0,
        endTime: dur,
        duration: `${Math.floor(dur / 60).toString().padStart(2, '0')}:${Math.round(dur % 60).toString().padStart(2, '0')}`,
        viralScore: 95,
        scoreReason: 'Video diunggah langsung ke Edit Video.',
        aspectRatio: 'original',
        framingLayout: 'full-bleed',
        category: 'Manual Edit',
        captions: [],
        sourceMode: 'local',
      };
      const updated: ClipItem = {
        ...baseClip,
        title: file.name.replace(/\.[^.]+$/, ''),
        videoSrc: nextUrl,
        mp4Url: nextUrl,
        sourceMode: 'local',
        startTime: 0,
        endTime: dur,
        sourceDuration: dur,
      };
      setSelectedClip(updated);
      setAspectRatio(updated.aspectRatio || 'original');
      setCurrentTime(0);
      setIsPlaying(false);
      setViewMode('clip-editor');
    };
  };

  const runAutoClipJob = async (opts?: { retryProject?: ProjectItem }) => {
    const retryProj = opts?.retryProject;
    const targetUrl = retryProj
      ? (retryProj.sourceType === 'youtube' ? retryProj.sourceUrl : '')
      : videoUrl.trim();
    const targetFile = retryProj ? null : uploadedFile;

    if (!targetFile && !targetUrl) {
      showToast(
        retryProj
          ? 'File MP4 lokal sudah tidak tersedia, silakan unggah ulang.'
          : 'Tempel link YouTube atau unggah file MP4 terlebih dahulu.'
      );
      return;
    }

    setIsProcessing(true);
    setProcessingLabel(targetFile ? targetFile.name : targetUrl);

    try {
      const ytId = !targetFile ? extractYouTubeVideoId(targetUrl) : null;
      const sourceObjUrl = targetFile ? localObjectUrl || URL.createObjectURL(targetFile) : '';

      let audioPayload: { audioBase64?: string; audioMimeType?: string } = {};
      if (targetFile) {
        try {
          const extracted = await extractLocalAudioWavBase64(targetFile);
          if (extracted.hasAudioTrack && extracted.audioBase64) {
            audioPayload = {
              audioBase64: extracted.audioBase64,
              audioMimeType: extracted.audioMimeType,
            };
          }
        } catch {
          // continue without inline audio
        }
      }

      let ytResolved: Awaited<ReturnType<typeof resolveYouTubeTranscriptSmart>> | null = null;
      if (!targetFile && ytId) {
        try {
          ytResolved = await resolveYouTubeTranscriptSmart(targetUrl, { skipGeminiFallback: true });
        } catch (ytErr: any) {
          if (
            ytErr?.code === 'VIDEO_PRIVATE_OR_DELETED' ||
            ytErr?.code === 'NO_API_KEY' ||
            ytErr?.code === 'QUOTA_EXCEEDED' ||
            /Video bersifat pribadi atau dihapus|Link YouTube tidak valid/i.test(String(ytErr?.message || ''))
          ) {
            throw ytErr;
          }
          ytResolved = null;
        }
      }

      const res = await fetch('/api/auto-clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: targetFile ? undefined : targetUrl,
          videoUrl: targetFile ? undefined : ytResolved?.cleanUrl || targetUrl,
          videoId: ytResolved?.videoId || ytId || undefined,
          videoTitle: ytResolved?.title || undefined,
          videoDuration: ytResolved?.durationSeconds || undefined,
          transcriptSegments: ytResolved?.segments || undefined,
          transcriptSource: ytResolved?.source || undefined,
          fileName: targetFile?.name,
          aspectRatio: retryProj?.aspectRatio || recipe.layout,
          framingLayout: retryProj?.framingLayout || recipe.framingLayout || 'full-bleed',
          autoHook: recipe.autoHook,
          subtitleTemplate: recipe.subtitleTemplateName,
          customInstructions: recipe.customInstructions,
          ...audioPayload,
        }),
      });

      const normalizeReturnedClip = (rawClip: any, idx: number): ClipItem => {
        const startTime = Math.max(
          0,
          Number(rawClip.startTime ?? rawClip.start_sec ?? rawClip.start_seconds ?? 0) || 0
        );
        const rawEnd = Number(rawClip.endTime ?? rawClip.end_sec ?? rawClip.end_seconds ?? 0);
        const endTime = rawEnd > startTime + 0.5 ? rawEnd : startTime + 25;
        const clipDuration = Math.max(1, endTime - startTime);

        const rawList: any[] = Array.isArray(rawClip.captions)
          ? rawClip.captions
          : Array.isArray(rawClip.subtitles)
          ? rawClip.subtitles
          : [];

        const normalizedCaptions: CaptionItem[] = [];
        for (let sIdx = 0; sIdx < rawList.length; sIdx++) {
          const seg = rawList[sIdx];
          const text = String(seg?.text || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;

          const hasExplicitRel =
            seg?.start !== undefined &&
            Number(seg.start) >= 0 &&
            Number(seg.start) <= clipDuration + 0.5 &&
            seg?.start_sec === undefined &&
            seg?.startTime === undefined;

          let relStart: number;
          let relEnd: number;
          if (hasExplicitRel) {
            relStart = Math.max(0, Number(seg.start) || 0);
            relEnd = Math.min(clipDuration, Math.max(relStart + 0.14, Number(seg.end) || relStart + 1.2));
          } else {
            const absS = Number(seg?.start_sec ?? seg?.startTime ?? seg?.start ?? startTime) || 0;
            const absE = Number(seg?.end_sec ?? seg?.endTime ?? seg?.end ?? absS + 1.4) || absS + 1.4;
            const isAbsolute =
              absS >= startTime - 0.5 &&
              (startTime > 0.05 || absE > clipDuration + 0.5);
            relStart = Math.max(0, isAbsolute ? absS - startTime : absS);
            relEnd = Math.min(clipDuration, Math.max(relStart + 0.14, isAbsolute ? absE - startTime : absE));
          }

          if (relStart >= clipDuration - 0.05) continue;

          const words = text.split(' ').filter(Boolean);
          if (words.length <= 4) {
            normalizedCaptions.push({
              id: String(seg?.id || `cap-${idx}-${sIdx}`),
              start: Number(relStart.toFixed(3)),
              end: Number(relEnd.toFixed(3)),
              text,
              highlight: seg?.highlight || seg?.highlightWord,
              highlightWord: seg?.highlightWord || seg?.highlight,
            });
          } else {
            const groups: string[][] = [];
            let wCursor = 0;
            while (wCursor < words.length) {
              const rem = words.length - wCursor;
              const take = rem <= 4 ? rem : rem === 5 ? 3 : 3;
              groups.push(words.slice(wCursor, wCursor + take));
              wCursor += take;
            }
            const totalChars = Math.max(1, words.reduce((acc, w) => acc + w.length, 0));
            const span = Math.max(0.25, relEnd - relStart);
            let tCursor = relStart;
            groups.forEach((grp, gIdx) => {
              const grpChars = Math.max(1, grp.reduce((acc, w) => acc + w.length, 0));
              const dur = span * (grpChars / totalChars);
              const nextT = gIdx === groups.length - 1 ? relEnd : Math.min(relEnd, tCursor + dur);
              normalizedCaptions.push({
                id: `${seg?.id || `cap-${idx}-${sIdx}`}-${gIdx}`,
                start: Number(tCursor.toFixed(3)),
                end: Number(Math.max(tCursor + 0.14, nextT).toFixed(3)),
                text: grp.join(' '),
                highlight: seg?.highlight || seg?.highlightWord,
                highlightWord: seg?.highlightWord || seg?.highlight,
              });
              tCursor = nextT;
            });
          }
        }

        return {
          ...rawClip,
          id: rawClip.id || `clip-${Date.now()}-${idx}`,
          title: rawClip.title || `Klip #${idx + 1}`,
          hook: rawClip.hook || rawClip.hook_headline || rawClip.title || '',
          startTime,
          endTime,
          duration:
            rawClip.duration ||
            `${Math.floor(clipDuration / 60)
              .toString()
              .padStart(2, '0')}:${Math.round(clipDuration % 60)
              .toString()
              .padStart(2, '0')}`,
          viralScore: Number(rawClip.viralScore ?? rawClip.viral_score ?? rawClip.score ?? 88) || 88,
          scoreReason: rawClip.scoreReason || rawClip.alasan_viral || 'Momen bernilai tinggi dengan hook kuat.',
          aspectRatio: rawClip.aspectRatio || recipe.layout,
          category: rawClip.category || 'Sorotan Utama',
          captions: normalizedCaptions,
          videoSrc: sourceObjUrl || rawClip.videoSrc || SAMPLE_VIDEO_STREAM,
          mp4Url: sourceObjUrl || rawClip.mp4Url || '',
          youtubeVideoId: ytId || rawClip.videoId || rawClip.youtubeVideoId,
          thumbnailUrl:
            rawClip.thumbnailUrl ||
            rawClip.coverImage ||
            (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : CLIP_THUMBNAILS[0]),
          sourceMode: uploadedFile ? 'local' : ytId ? 'youtube' : rawClip.sourceMode,
        };
      };

      const json = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(String(json?.error || `Gagal memproses video (HTTP ${res.status})`));
      }

      let parsedData: VideoData | null = null;
      if (json && Array.isArray(json.clips) && json.clips.length > 0) {
        parsedData = {
          videoId: json.videoId || ytId || `local-${Date.now()}`,
          videoTitle: json.videoTitle || ytResolved?.title || targetFile?.name || 'Hasil Auto-Clip',
          channelName: json.channelName || 'ClipA Studio',
          totalDuration: json.totalDuration || '01:00',
          thumbnailUrl: json.thumbnailUrl || (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : CLIP_THUMBNAILS[0]),
          clips: json.clips.map((c: any, idx: number) => normalizeReturnedClip(c, idx)),
        };
      }

      if (!parsedData) {
        throw new Error('Gemini API tidak mengembalikan segmen klip.');
      }

      const newProj: ProjectItem = {
        id: retryProj ? retryProj.id : `proj-${Date.now()}`,
        title: parsedData.videoTitle,
        sourceUrl: targetFile ? targetFile.name : targetUrl,
        sourceType: targetFile ? 'local' : 'youtube',
        createdAt: new Date().toLocaleDateString('id-ID'),
        aspectRatio: retryProj?.aspectRatio || recipe.layout,
        framingLayout: retryProj?.framingLayout || recipe.framingLayout || 'full-bleed',
        clipsCount: parsedData.clips.length,
        topScore: Math.max(...parsedData.clips.map((c) => c.viralScore || 85)),
        thumbnailUrl: parsedData.thumbnailUrl || CLIP_THUMBNAILS[0],
        status: 'done',
        errorMessage: undefined,
        videoData: parsedData,
      };
      setProjects((prev) =>
        retryProj
          ? prev.map((p) => (p.id === retryProj.id ? newProj : p))
          : [newProj, ...prev]
      );
      setActiveVideoData(parsedData);
      setViewMode('results');
    } catch (err: any) {
      const errMsg = String(err?.message || 'Gagal memproses video. Periksa koneksi atau coba ulangi.');
      const fallbackYtId = extractYouTubeVideoId(targetUrl);
      const failedProj: ProjectItem = {
        id: retryProj ? retryProj.id : `proj-${Date.now()}`,
        title: retryProj?.title || (targetFile ? targetFile.name : fallbackYtId ? `Video YouTube (${fallbackYtId})` : 'Proyek Video'),
        sourceUrl: targetFile ? targetFile.name : targetUrl,
        sourceType: targetFile ? 'local' : 'youtube',
        createdAt: new Date().toLocaleDateString('id-ID'),
        aspectRatio: retryProj?.aspectRatio || recipe.layout,
        framingLayout: retryProj?.framingLayout || recipe.framingLayout || 'full-bleed',
        clipsCount: 0,
        topScore: 0,
        thumbnailUrl: retryProj?.thumbnailUrl || (fallbackYtId ? `https://i.ytimg.com/vi/${fallbackYtId}/hqdefault.jpg` : CLIP_THUMBNAILS[0]),
        status: 'error',
        errorMessage: errMsg,
        videoData: {
          videoId: fallbackYtId || 'failed',
          videoTitle: retryProj?.title || 'Gagal Memproses',
          channelName: 'ClipA Studio',
          totalDuration: '00:00',
          thumbnailUrl: fallbackYtId ? `https://i.ytimg.com/vi/${fallbackYtId}/hqdefault.jpg` : CLIP_THUMBNAILS[0],
          clips: [],
        },
      };
      setProjects((prev) =>
        retryProj
          ? prev.map((p) => (p.id === retryProj.id ? failedProj : p))
          : [failedProj, ...prev]
      );
      showToast(errMsg);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleProcessAutoClip = () => runAutoClipJob();
  const handleRetryProject = (project: ProjectItem) => runAutoClipJob({ retryProject: project });

  const handleApplyAiEditActions = async (actions: VideoAiEditActions): Promise<string[]> => {
    if (!selectedClip) return [];
    const badges: string[] = [];
    let nextAspect: AspectRatioType = aspectRatio;
    const nextClip: ClipItem = { ...selectedClip };

    if (actions.setAspectRatio) {
      const rawRatio = actions.setAspectRatio.trim().toLowerCase();
      if (rawRatio === 'asli' || rawRatio === 'original') {
        nextAspect = 'original';
        nextClip.aspectRatio = 'original';
        badges.push('✓ Rasio Asli');
      } else {
        const validRatios: AspectRatioType[] = [
          '9:16',
          '16:9',
          '1:1',
          '4:5',
          '3:4',
          '4:3',
          '5:8',
          '2:1',
          '2.35:1',
          '1.85:1',
        ];
        const found = validRatios.find((r) => r === actions.setAspectRatio);
        if (found) {
          nextAspect = found;
          nextClip.aspectRatio = found;
          badges.push(`✓ Rasio ${found}`);
        }
      }
    }

    if (typeof actions.enableAutoReframe === 'boolean') {
      nextClip.autoReframeEnabled = actions.enableAutoReframe;
      if (actions.enableAutoReframe) {
        nextClip.cropPreset =
          nextAspect === 'original' || nextAspect === '4:5' ? 'free' : nextAspect;
        badges.push('✓ Fokus ke Pembicara');
      } else {
        badges.push('✓ Fokus Pembicara Nonaktif');
      }
    }

    if (actions.setFilterPreset) {
      const rawFilter = actions.setFilterPreset.trim().toLowerCase();
      const aliasMap: Record<string, string> = {
        cerah: 'cahaya_pagi',
        terang: 'studio_hd',
        jernih: '4k_jernih',
        tajam: '8k_tajam',
        estetik: 'sunset_emas',
        aesthetic: 'sunset_emas',
        hangat: 'kopi_hangat',
        sinematik: 'cinematic',
        film: 'film_klasik',
        hidup: 'vibrant',
        hitam_putih: 'bw_kontras',
        monokrom: 'monokrom_lembut',
        normal: 'asli',
      };
      const targetId = aliasMap[rawFilter] || rawFilter;
      const foundFilter = VIDEO_FILTERS_CATALOG.find(
        (f) => f.id === targetId || f.label.toLowerCase() === rawFilter
      );
      if (foundFilter) {
        nextClip.videoFilterId = foundFilter.id;
        if (nextClip.videoFilterIntensity === undefined) {
          nextClip.videoFilterIntensity = 85;
        }
        badges.push(`✓ Filter ${foundFilter.label}`);
      }
    }

    if (actions.setSubtitleTemplate) {
      const norm = normalizePresetName(actions.setSubtitleTemplate);
      if (norm && BUILTIN_SUBTITLE_PRESETS[norm]) {
        badges.push(`✓ Subtitle ${norm}`);
      }
    }

    if (actions.clearSubtitles) {
      nextClip.captions = [];
      badges.push('✓ Subtitle Dihapus');
    }

    if (actions.addHookOverlay?.text) {
      nextClip.hook = actions.addHookOverlay.text;
      nextClip.hookDuration = actions.addHookOverlay.durationSeconds || 3;
      badges.push('✓ Hook Ditambahkan');
    }

    if (actions.updateExistingHookText) {
      nextClip.hook = actions.updateExistingHookText;
      badges.push('✓ Hook Diperbarui');
    }

    if (actions.setVideoTitle) {
      nextClip.title = actions.setVideoTitle;
      badges.push('✓ Judul Diperbarui');
    }

    if (actions.trimRange) {
      nextClip.startTime = Math.max(0, actions.trimRange.startSeconds);
      nextClip.endTime = Math.max(nextClip.startTime + 1, actions.trimRange.endSeconds);
      badges.push(`✓ Trim ${nextClip.startTime.toFixed(1)}s–${nextClip.endTime.toFixed(1)}s`);
    } else if (typeof actions.trimEndSeconds === 'number' && actions.trimEndSeconds > 1) {
      nextClip.endTime = Math.max(nextClip.startTime + 1, actions.trimEndSeconds);
      badges.push(`✓ Durasi ${nextClip.endTime.toFixed(1)}s`);
    }

    if (actions.addMotionGraphic) {
      const mg = actions.addMotionGraphic;
      const existing = nextClip.motionGraphics || [];
      nextClip.motionGraphics = [
        ...existing,
        {
          id: `mg-${Date.now()}`,
          type: mg.type,
          title: mg.title,
          subtitle: mg.subtitle,
          startValue: mg.startValue || undefined,
          endValue: mg.endValue || undefined,
          accentColor: mg.accentColor || '#2563EB',
          startTime: typeof mg.atSeconds === 'number' ? mg.atSeconds : currentTime,
          duration: mg.durationSeconds || 4,
        },
      ];
      badges.push(`✓ Motion Graphic ${mg.type}`);
    }

    if (actions.generateAutoSubtitles && nextClip.captions.length === 0) {
      nextClip.captions = [
        {
          id: `cap-${Date.now()}-1`,
          start: 0,
          end: 2.5,
          text: nextClip.hook || nextClip.title || 'Subtitle Otomatis AI',
        },
      ];
      badges.push('✓ Subtitle Otomatis');
    }

    setAspectRatio(nextAspect);
    setSelectedClip(nextClip);
    setActiveVideoData((vd) =>
      vd
        ? { ...vd, clips: vd.clips.map((c) => (c.id === nextClip.id ? nextClip : c)) }
        : vd
    );
    return badges;
  };

  const handleApplySnapshot = (snap: EditorUndoSnapshot) => {
    setSelectedClip(snap.clip);
    setAspectRatio(snap.aspectRatio);
    setCaptionStyle(snap.captionStyle);
  };

  return (
    <div className="min-h-screen flex bg-[#E6ECF5] text-[#0A192F]">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setActiveTab(tab);
          if (tab === 'edit-manual') {
            if (!selectedClip) {
              const firstSample = SAMPLE_VIDEOS['podcast-ai'].clips[0];
              setSelectedClip(firstSample);
              setAspectRatio(firstSample.aspectRatio || '9:16');
            }
            setViewMode('clip-editor');
          } else {
            setViewMode('tab');
          }
        }}
        projectsCount={projects.length}
        referencesCount={references.length}
        isCollapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        hideMobileBottomNav={viewMode === 'clip-editor'}
      />

      <main
        className={`flex-1 min-w-0 flex flex-col min-h-screen ${
          viewMode === 'clip-editor' ? '' : 'pb-20 md:pb-0'
        }`}
      >
        {isProcessing ? (
          <ProcessingDashboardView
            sourceLabel={processingLabel}
            recipe={recipe}
            isUploadingLocal={Boolean(uploadedFile)}
            onCancel={() => setIsProcessing(false)}
          />
        ) : viewMode === 'clip-editor' && selectedClip ? (
          <div className="flex-1 flex flex-col bg-[#0A192F] text-white p-2 sm:p-4 gap-3 pt-16 lg:pt-4">
            {/* Editor Top Bar */}
            <header className="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={() => setViewMode(activeVideoData ? 'results' : 'tab')}
                  className="p-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 cursor-pointer shrink-0"
                  aria-label="Kembali"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-[#2563EB] text-white text-xs font-extrabold whitespace-nowrap shadow-sm shrink-0">
                  <Film className="w-3.5 h-3.5" />
                  <span>Edit Video</span>
                </span>
                <div className="hidden sm:block min-w-0">
                  <h2 className="text-xs font-bold text-slate-200 truncate">
                    {selectedClip.title}
                  </h2>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 shrink-0">
                <label className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs font-bold text-slate-200 cursor-pointer whitespace-nowrap">
                  <Upload className="w-3.5 h-3.5 text-[#2563EB]" />
                  <span>Ganti MP4</span>
                  <input
                    type="file"
                    accept="video/mp4,video/webm,video/*"
                    className="hidden"
                    onChange={handleReplaceEditorVideoFile}
                  />
                </label>

                <div className="relative inline-flex items-center">
                  <select
                    value={exportResolution}
                    onChange={(e) =>
                      setExportResolution(e.target.value as '720p' | '1080p' | '4K')
                    }
                    aria-label="Resolusi Ekspor"
                    className="appearance-none bg-slate-900 hover:bg-slate-800 border border-slate-700 text-white text-xs font-bold rounded-xl pl-2.5 pr-7 py-1.5 focus:outline-none focus:border-[#2563EB] cursor-pointer"
                  >
                    <option value="720p">720p</option>
                    <option value="1080p">1080p</option>
                    <option value="4K">4K</option>
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-slate-300 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" />
                </div>

                <button
                  type="button"
                  onClick={() => setIsExportModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#2563EB] hover:bg-blue-500 text-white text-xs font-extrabold whitespace-nowrap shadow-md cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Ekspor</span>
                </button>

                <button
                  type="button"
                  onClick={() => setViewMode('tab')}
                  className="w-8 h-8 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 flex items-center justify-center cursor-pointer shrink-0"
                  aria-label="Tutup Editor"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </header>

            <div className="flex-1 flex flex-col lg:grid lg:grid-cols-12 gap-3 min-h-0">
              <div className="flex-1 lg:col-span-5 min-h-[42vh] flex flex-col">
                <VideoPlayerVertical
                  clip={selectedClip}
                  videoId={selectedClip.youtubeVideoId || ''}
                  videoSrc={selectedClip.mp4Url || selectedClip.videoSrc}
                  thumbnailUrl={selectedClip.thumbnailUrl}
                  captionStyle={captionStyle}
                  setCaptionStyle={setCaptionStyle}
                  aspectRatio={aspectRatio}
                  setAspectRatio={(nextR) => {
                    setAspectRatio(nextR);
                    handleUpdateClipTransform({ aspectRatio: nextR });
                  }}
                  currentTime={currentTime}
                  setCurrentTime={setCurrentTime}
                  isPlaying={isPlaying}
                  setIsPlaying={setIsPlaying}
                  onOpenCaptionEditor={() => setIsCaptionEditorOpen(true)}
                  onOpenExportModal={() => setIsExportModalOpen(true)}
                  onUpdateClipTransform={handleUpdateClipTransform}
                  onVideoFrameReady={(dataUrl) => setInstantVideoThumb(dataUrl)}
                  instantFrameThumb={instantVideoThumb}
                  exportResolution={exportResolution}
                  onChangeExportResolution={setExportResolution}
                  videoRef={playerVideoRef}
                  seekSignal={seekSignal}
                  onExplicitSeek={handleExplicitSeek}
                  togglePlayRef={togglePlayRef}
                  selectedCaptionId={selectedCaptionId}
                  onSelectCaption={setSelectedCaptionId}
                  sourceFile={uploadedFile}
                />
              </div>

              <div className="lg:col-span-7 shrink-0 lg:min-h-[300px]">
                <TimelineEditor
                  clip={selectedClip}
                  currentTime={currentTime}
                  setCurrentTime={setCurrentTime}
                  isPlaying={isPlaying}
                  setIsPlaying={setIsPlaying}
                  onUpdateCaptions={(captions) => handleUpdateClipTransform({ captions })}
                  onUpdateMotionGraphics={(motionGraphics) =>
                    handleUpdateClipTransform({ motionGraphics })
                  }
                  selectedCaptionId={selectedCaptionId}
                  onSelectCaption={setSelectedCaptionId}
                  onExplicitSeek={handleExplicitSeek}
                  onTogglePlay={() => togglePlayRef.current?.()}
                  instantFrameThumb={instantVideoThumb}
                  sourceDurationSeconds={editorSourceDuration}
                  onQuickAddTrack={(kind) => {
                    if (kind === 'audio' && selectedClip) {
                      const existingAudio = selectedClip.audioTracks || [];
                      if (existingAudio.length === 0) {
                        const dur = Math.max(1, (selectedClip.endTime || 30) - (selectedClip.startTime || 0));
                        handleUpdateClipTransform({
                          audioTracks: [
                            {
                              id: `aud-${Date.now()}`,
                              name: 'Audio Klip',
                              start: 0,
                              end: dur,
                            },
                          ],
                        });
                      }
                    } else if (kind === 'overlay' && selectedClip) {
                      const existingMg = selectedClip.motionGraphics || [];
                      if (existingMg.length === 0) {
                        handleUpdateClipTransform({
                          motionGraphics: [
                            {
                              id: `mg-${Date.now()}`,
                              type: 'lower-third',
                              title: selectedClip.title || 'Judul Overlay',
                              subtitle: 'Klip Baru',
                              accentColor: '#2563EB',
                              startTime: Math.max(0, Math.round(currentTime * 10) / 10),
                              duration: 3,
                            },
                          ],
                        });
                      }
                    }
                  }}
                  onScrubSourceTime={(sourceSec) => {
                    const vid = playerVideoRef.current;
                    if (!vid || vid.readyState < 1) return;
                    if (!vid.paused) {
                      vid.pause();
                      setIsPlaying(false);
                    }
                    try {
                      vid.currentTime = Math.max(0, sourceSec);
                    } catch {
                      // ignore seek error during metadata load
                    }
                  }}
                  onTrimClip={(patch, resetPlayheadSeconds) => {
                    handleUpdateClipTransform(patch);
                    if (typeof resetPlayheadSeconds === 'number') {
                      handleExplicitSeek(resetPlayheadSeconds);
                    }
                  }}
                />
              </div>
            </div>

            <AiEditFloatingWidget
              clip={selectedClip}
              aspectRatio={aspectRatio}
              captionStyle={captionStyle}
              playheadSeconds={currentTime}
              sourceDurationSeconds={editorSourceDuration}
              onApplySnapshot={handleApplySnapshot}
              onApplyAiActions={handleApplyAiEditActions}
            />
          </div>
        ) : viewMode === 'results' && activeVideoData ? (
          <ResultsGridView
            videoData={activeVideoData}
            onDownloadClip={(clip) => {
              setSelectedClip(clip);
              setIsExportModalOpen(true);
            }}
            onEditManual={(clip) => openClipInEditor(clip)}
            onBackToHome={() => setViewMode('tab')}
            onOpenAnalysis={(clip) => setAnalysisDrawerClip(clip)}
          />
        ) : activeTab === 'projects' ? (
          <MyProjectsView
            projects={projects}
            onOpenProject={(proj) => {
              if (proj.status === 'error') return;
              setActiveVideoData(proj.videoData);
              setViewMode('results');
            }}
            onRetryProject={handleRetryProject}
            onDeleteProject={(id) =>
              setProjects((prev) => prev.filter((p) => p.id !== id))
            }
            onCreateNew={() => setActiveTab('home')}
          />
        ) : activeTab === 'transcribe' ? (
          <AutoScriptView onToast={showToast} />
        ) : activeTab === 'references' ? (
          <ReferenceVaultView
            references={references}
            activeTemplateId={activeTemplateId}
            onSelectAsTemplate={(item) => {
              setActiveTemplateId(item.id);
              if (item.styleRecipe) {
                setRecipe((prev) => ({
                  ...prev,
                  layout: item.styleRecipe?.aspectRatio || prev.layout,
                  framingLayout: item.styleRecipe?.framingLayout || prev.framingLayout,
                  subtitleTemplateName: item.title,
                }));
              }
              showToast(`Referensi "${item.title}" dijadikan gaya aktif.`);
            }}
            onAddReference={(newRef) => setReferences((prev) => [newRef, ...prev])}
            onDeleteReference={(id) =>
              setReferences((prev) => prev.filter((r) => r.id !== id))
            }
          />
        ) : activeTab === 'settings' ? (
          <SettingsView
            recipe={recipe}
            onUpdateRecipe={setRecipe}
            onSavedToast={showToast}
          />
        ) : activeTab === 'auto-publish' ? (
          <div className="min-h-screen bg-[#E6ECF5] px-4 sm:px-8 py-8 pt-20 lg:pt-8">
            <div className="max-w-4xl mx-auto rounded-3xl bg-white p-6 sm:p-8 shadow-sm border border-slate-200 space-y-4">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-2xl bg-[#0A192F] text-white">
                  <Sparkles className="w-5 h-5 text-[#2563EB]" />
                </div>
                <div>
                  <h1 className="text-xl font-extrabold text-[#0A192F]">Auto Publish Sosial</h1>
                  <p className="text-xs text-slate-500">
                    Jadwalkan &amp; publikasikan klip ke TikTok, YouTube Shorts, dan Instagram Reels.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('home')}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#2563EB] text-white text-xs font-extrabold cursor-pointer"
              >
                <Sliders className="w-4 h-4" />
                <span>Buat Klip Baru Sekarang</span>
              </button>
            </div>
          </div>
        ) : activeTab === 'edit-manual' ? (
          <ManualEditorView
            onClose={() => {
              setActiveTab('home');
              setViewMode('tab');
            }}
            isVisible
          />
        ) : (
          <HomeDashboardView
            videoUrl={videoUrl}
            setVideoUrl={setVideoUrl}
            uploadedFile={uploadedFile}
            setUploadedFile={setUploadedFile}
            recipe={recipe}
            onOpenRecipeModal={() => setIsRecipeModalOpen(true)}
            onProcessVideo={handleProcessAutoClip}
            isProcessing={isProcessing}
            recentProjects={projects}
            onOpenProject={(proj) => {
              setActiveVideoData(proj.videoData);
              setViewMode('results');
            }}
          />
        )}
      </main>

      <RecipeStyleModal
        isOpen={isRecipeModalOpen}
        onClose={() => setIsRecipeModalOpen(false)}
        recipe={recipe}
        onSaveRecipe={setRecipe}
        references={references}
        onOpenReferenceVault={() => {
          setIsRecipeModalOpen(false);
          setIsReferenceModalOpen(true);
        }}
      />

      <ReferenceVaultModal
        isOpen={isReferenceModalOpen}
        onClose={() => setIsReferenceModalOpen(false)}
        references={references}
        onAddReference={(item) => setReferences((prev) => [item, ...prev])}
        onDeleteReference={(id) =>
          setReferences((prev) => prev.filter((r) => r.id !== id))
        }
      />

      <ApiSettingsModal
        isOpen={isApiSettingsOpen}
        onClose={() => setIsApiSettingsOpen(false)}
      />

      {selectedClip && (
        <>
          <CaptionEditorModal
            clip={selectedClip}
            isOpen={isCaptionEditorOpen}
            onClose={() => setIsCaptionEditorOpen(false)}
            onUpdateCaptions={(captions: CaptionItem[]) =>
              handleUpdateClipTransform({ captions })
            }
          />
          <ExportModal
            clip={selectedClip}
            isOpen={isExportModalOpen}
            onClose={() => setIsExportModalOpen(false)}
            initialResolution={exportResolution}
          />
        </>
      )}

      <ViralAnalysisDrawer
        clip={analysisDrawerClip}
        isOpen={Boolean(analysisDrawerClip)}
        onClose={() => setAnalysisDrawerClip(null)}
      />

      {toastMessage && (
        <div className="fixed bottom-5 right-5 z-[100] px-4 py-2.5 rounded-xl bg-[#0A192F] text-white text-xs font-bold shadow-xl border border-[#2563EB]/40">
          {toastMessage}
        </div>
      )}
    </div>
  );
}

export default App;
import React, { useEffect, useState } from 'react';
import {
  CaptionItem,
  CaptionStyleType,
  ClipItem,
  SubtitleStudioStyleConfig,
} from '../types';
import {
  getSubtitleTemplateById,
  resolveEffectiveSubtitleStudioConfig,
  SUBTITLE_ANIMATIONS,
  SUBTITLE_AUTO_MINI_PRESET_IDS,
  SUBTITLE_EFFECTS,
  SUBTITLE_FONTS,
  SUBTITLE_SWATCHES,
  SUBTITLE_TEMPLATE_CATEGORIES,
  SUBTITLE_TEMPLATES,
  SubtitleTemplateCategoryId,
} from '../utils/subtitleStudioCatalog';
import {
  isBlueFillSubtitleConfig,
  splitLongCaptionsIntoShortPhrases,
} from '../utils/subtitleHelpers';
import {
  Check,
  Copy,
  Layers,
  ListChecks,
  Palette,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
  Type,
  Wand2,
  X,
} from 'lucide-react';

export type SubtitlePhase = 'create' | 'edit';
export type SubtitlePanelView = 'home' | 'auto' | 'studio' | 'batch';
export type AutoSubSourceMode = 'all' | 'video' | 'audio';
export type AutoSubLanguage = 'auto' | 'id' | 'en';
type StudioTabId = 'template' | 'font' | 'gaya' | 'efek' | 'animasi';
type GayaLayerId = 'text' | 'highlight' | 'stroke' | 'background' | 'shadow';

interface SubtitleStudioPanelProps {
  clip: ClipItem;
  captionStyle: CaptionStyleType;
  setCaptionStyle: (style: CaptionStyleType) => void;
  currentTime: number;
  selectedCaptionId: string | null;
  onSelectCaption: (captionId: string | null) => void;
  onExplicitSeek?: (seconds: number) => void;
  onUpdateClipTransform?: (patch: Partial<ClipItem>) => void;
  subtitlePhase: SubtitlePhase;
  setSubtitlePhase: React.Dispatch<React.SetStateAction<SubtitlePhase>>;
  panelView: SubtitlePanelView;
  setPanelView: React.Dispatch<React.SetStateAction<SubtitlePanelView>>;
  onStartAutoGenerate: (opts: {
    sourceMode: AutoSubSourceMode;
    sourceLanguage: AutoSubLanguage;
    initialTemplateId: string;
  }) => void;
  isGeneratingAutoSub: boolean;
  autoSubError: string | null;
  onClosePanel: () => void;
}

export const SubtitleStudioPanel: React.FC<SubtitleStudioPanelProps> = ({
  clip,
  captionStyle,
  setCaptionStyle,
  currentTime,
  selectedCaptionId,
  onSelectCaption,
  onExplicitSeek,
  onUpdateClipTransform,
  subtitlePhase,
  setSubtitlePhase,
  panelView,
  setPanelView,
  onStartAutoGenerate,
  isGeneratingAutoSub,
  autoSubError,
  onClosePanel,
}) => {
  const [sourceMode, setSourceMode] = useState<AutoSubSourceMode>('all');
  const [sourceLanguage, setSourceLanguage] = useState<AutoSubLanguage>('auto');
  const [initialTemplateId, setInitialTemplateId] = useState<string>(
    clip.subtitleStudioConfig?.templateId || 'blue_pill_1baris'
  );
  const [studioTab, setStudioTab] = useState<StudioTabId>('template');
  const [templateCategory, setTemplateCategory] = useState<SubtitleTemplateCategoryId>('semua');
  const [gayaLayer, setGayaLayer] = useState<GayaLayerId>('text');
  const [quickTextDraft, setQuickTextDraft] = useState('');

  const captions = clip.captions || [];
  const totalDur = Math.max(1, (clip.endTime || 30) - (clip.startTime || 0));

  const targetCaption: CaptionItem | undefined =
    captions.find((c) => c.id === selectedCaptionId) ||
    captions.find((c) => currentTime >= c.start && currentTime <= c.end) ||
    captions[0];

  useEffect(() => {
    setQuickTextDraft(targetCaption?.text || '');
  }, [targetCaption?.id, targetCaption?.text]);

  const applyAll = clip.applySubtitleStyleToAll !== false;
  const effectiveCfg = resolveEffectiveSubtitleStudioConfig(clip, targetCaption, captionStyle);
  const subScalePct = Math.max(35, Math.min(250, Math.round(Number(clip.subtitleScale ?? 85))));

  const updateStudioStyle = (
    patch: Partial<SubtitleStudioStyleConfig>,
    nextLegacyStyle?: CaptionStyleType,
    defaultPosY?: number
  ) => {
    const mergedClipCfg: SubtitleStudioStyleConfig = {
      ...effectiveCfg,
      ...patch,
    };
    const shouldSplitBlue = isBlueFillSubtitleConfig(mergedClipCfg);
    if (nextLegacyStyle) {
      setCaptionStyle(nextLegacyStyle);
    }
    const posPatch: Partial<ClipItem> =
      defaultPosY !== undefined ? { subtitlePosX: 50, subtitlePosY: defaultPosY } : {};

    if (applyAll || !targetCaption) {
      let nextCaps = captions.map((c) =>
        c.styleOverride ? { ...c, styleOverride: undefined } : c
      );
      if (shouldSplitBlue && nextCaps.some((c) => c.text.trim().split(/\s+/).filter(Boolean).length > 4)) {
        nextCaps = splitLongCaptionsIntoShortPhrases(nextCaps, 4);
      }
      onUpdateClipTransform?.({
        ...posPatch,
        subtitleStudioConfig: mergedClipCfg,
        applySubtitleStyleToAll: true,
        captions: nextCaps,
      });
    } else {
      let updatedCaptions = captions.map((c) =>
        c.id === targetCaption.id
          ? {
              ...c,
              styleOverride: {
                ...(c.styleOverride || {}),
                ...patch,
              },
            }
          : c
      );
      if (shouldSplitBlue && updatedCaptions.some((c) => c.text.trim().split(/\s+/).filter(Boolean).length > 4)) {
        updatedCaptions = splitLongCaptionsIntoShortPhrases(updatedCaptions, 4);
      }
      onUpdateClipTransform?.({
        ...posPatch,
        applySubtitleStyleToAll: false,
        captions: updatedCaptions,
      });
    }
  };

  const handleInsertManualSubtitle = () => {
    const startSec = Math.round(Math.max(0, Math.min(totalDur - 0.8, currentTime)) * 10) / 10;
    const endSec = Math.round(Math.min(totalDur, startSec + 2.5) * 10) / 10;
    const newCap: CaptionItem = {
      id: `sub-manual-${Date.now()}`,
      start: startSec,
      end: Math.max(startSec + 0.5, endSec),
      text: 'Ketik teks subtitle di sini',
      highlight: 'subtitle',
    };
    const nextCaptions = [...captions, newCap].sort((a, b) => a.start - b.start);
    onUpdateClipTransform?.({ captions: nextCaptions });
    onSelectCaption(newCap.id);
    setSubtitlePhase('edit');
    setPanelView('studio');
  };

  const handleSplitSelectedCaption = () => {
    if (!targetCaption) return;
    const splitPoint =
      currentTime > targetCaption.start + 0.25 && currentTime < targetCaption.end - 0.25
        ? Math.round(currentTime * 10) / 10
        : Math.round(((targetCaption.start + targetCaption.end) / 2) * 10) / 10;
    if (splitPoint <= targetCaption.start + 0.15 || splitPoint >= targetCaption.end - 0.15) return;

    const words = targetCaption.text.trim().split(/\s+/).filter(Boolean);
    const halfIdx = Math.max(1, Math.ceil(words.length / 2));
    const firstText = words.length > 1 ? words.slice(0, halfIdx).join(' ') : targetCaption.text;
    const secondText = words.length > 1 ? words.slice(halfIdx).join(' ') : `${targetCaption.text} (2)`;

    const firstCap: CaptionItem = { ...targetCaption, end: splitPoint, text: firstText };
    const secondCap: CaptionItem = {
      ...targetCaption,
      id: `sub-split-${Date.now()}`,
      start: splitPoint,
      text: secondText || firstText,
    };
    const nextCaptions = captions
      .filter((c) => c.id !== targetCaption.id)
      .concat([firstCap, secondCap])
      .sort((a, b) => a.start - b.start);

    onUpdateClipTransform?.({ captions: nextCaptions });
    onSelectCaption(secondCap.id);
  };

  const handleDuplicateSelectedCaption = () => {
    if (!targetCaption) return;
    const segDur = Math.max(0.6, targetCaption.end - targetCaption.start);
    const nextStart = Math.round(Math.min(totalDur - 0.5, targetCaption.end + 0.1) * 10) / 10;
    const nextEnd = Math.round(Math.min(totalDur, nextStart + segDur) * 10) / 10;
    const dup: CaptionItem = {
      ...targetCaption,
      id: `sub-dup-${Date.now()}`,
      start: nextStart,
      end: Math.max(nextStart + 0.4, nextEnd),
    };
    const nextCaptions = [...captions, dup].sort((a, b) => a.start - b.start);
    onUpdateClipTransform?.({ captions: nextCaptions });
    onSelectCaption(dup.id);
    if (onExplicitSeek) onExplicitSeek(dup.start);
  };

  const handleDeleteSelectedCaption = () => {
    if (!targetCaption) return;
    const nextCaptions = captions.filter((c) => c.id !== targetCaption.id);
    onUpdateClipTransform?.({ captions: nextCaptions });
    if (nextCaptions.length === 0) {
      onSelectCaption(null);
      setSubtitlePhase('create');
      setPanelView('home');
    } else {
      onSelectCaption(nextCaptions[0].id);
    }
  };

  const handleQuickTextUpdate = (val: string, commit = false) => {
    setQuickTextDraft(val);
    if (!targetCaption) return;
    const updated = captions.map((c) => (c.id === targetCaption.id ? { ...c, text: val } : c));
    onUpdateClipTransform?.({ captions: updated });
    if (commit) {
      setPanelView('home');
    }
  };

  const filteredTemplates = SUBTITLE_TEMPLATES.filter(
    (tpl) => templateCategory === 'semua' || tpl.cat === templateCategory
  );

  return (
    <div className="w-full mb-2 rounded-2xl bg-[#E6ECF5] border border-[#2563EB]/30 shadow-xl text-[#0A192F] flex flex-col gap-2.5 p-3 z-30">
      {/* Header Row */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#0A192F]/10">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-6 h-6 rounded-lg bg-[#2563EB] text-white flex items-center justify-center shrink-0">
            <Sparkles className="w-3.5 h-3.5" />
          </span>
          <span className="text-xs font-extrabold text-[#0A192F] truncate">
            {panelView === 'auto'
              ? 'Subtitle Otomatis'
              : panelView === 'batch'
              ? `Edit Batch Subtitle (${captions.length})`
              : panelView === 'studio'
              ? 'Gaya & Template Subtitle'
              : subtitlePhase === 'edit' && captions.length > 0
              ? 'Edit Subtitle'
              : 'Buat Subtitle'}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {panelView !== 'home' && (
            <button
              type="button"
              onClick={() => setPanelView('home')}
              className="px-2 py-1 rounded-lg bg-white/85 hover:bg-white text-[#0A192F] text-[10px] font-bold border border-white cursor-pointer"
            >
              Kembali
            </button>
          )}
          <button
            type="button"
            onClick={onClosePanel}
            className="w-7 h-7 rounded-lg bg-[#0A192F]/10 hover:bg-[#0A192F]/20 text-[#0A192F] flex items-center justify-center cursor-pointer"
            aria-label="Tutup Panel Subtitle"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Stage 1 Creation Toolbar OR Stage 3 Edit Toolbar */}
      {subtitlePhase === 'create' || captions.length === 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
          <button
            type="button"
            onClick={() => setPanelView(panelView === 'auto' ? 'home' : 'auto')}
            className={`px-2.5 py-2 rounded-xl text-[11px] font-extrabold flex items-center justify-center gap-1.5 cursor-pointer transition-all shadow-sm ${
              panelView === 'auto'
                ? 'bg-[#0A192F] text-white ring-2 ring-[#2563EB]'
                : 'bg-[#2563EB] hover:bg-blue-700 text-white'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">Subtitle Otomatis</span>
          </button>

          <button
            type="button"
            onClick={handleInsertManualSubtitle}
            className="px-2.5 py-2 rounded-xl bg-white hover:bg-blue-50 text-[#0A192F] border border-white text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
          >
            <Plus className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
            <span className="truncate">Masukkan Subtitle</span>
          </button>

          <button
            type="button"
            onClick={() => setPanelView(panelView === 'studio' ? 'home' : 'studio')}
            className={`px-2.5 py-2 rounded-xl border text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer shadow-sm ${
              panelView === 'studio'
                ? 'bg-[#2563EB] text-white border-[#2563EB]'
                : 'bg-white hover:bg-blue-50 text-[#0A192F] border-white'
            }`}
          >
            <Palette className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">Template Subtitle</span>
          </button>

          <button
            type="button"
            disabled={captions.length === 0}
            onClick={() => setPanelView(panelView === 'batch' ? 'home' : 'batch')}
            className={`px-2.5 py-2 rounded-xl border text-[11px] font-bold flex items-center justify-center gap-1.5 shadow-sm ${
              captions.length === 0
                ? 'bg-white/45 text-slate-400 border-white/50 cursor-not-allowed'
                : panelView === 'batch'
                ? 'bg-[#2563EB] text-white border-[#2563EB] cursor-pointer'
                : 'bg-white hover:bg-blue-50 text-[#0A192F] border-white cursor-pointer'
            }`}
          >
            <ListChecks className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">Edit Batch</span>
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleSplitSelectedCaption}
            disabled={!targetCaption}
            className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-blue-50 disabled:opacity-40 text-[#0A192F] border border-white text-[11px] font-bold flex items-center gap-1 cursor-pointer shadow-sm"
          >
            <Scissors className="w-3.5 h-3.5 text-[#2563EB]" />
            <span>Bagi</span>
          </button>

          <button
            type="button"
            onClick={() => setPanelView(panelView === 'studio' ? 'home' : 'studio')}
            className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-bold flex items-center gap-1 cursor-pointer shadow-sm ${
              panelView === 'studio'
                ? 'bg-[#2563EB] text-white border-[#2563EB]'
                : 'bg-white hover:bg-blue-50 text-[#0A192F] border-white'
            }`}
          >
            <Palette className="w-3.5 h-3.5" />
            <span>Gaya</span>
          </button>

          <button
            type="button"
            onClick={() => setPanelView(panelView === 'batch' ? 'home' : 'batch')}
            className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-bold flex items-center gap-1 cursor-pointer shadow-sm ${
              panelView === 'batch'
                ? 'bg-[#2563EB] text-white border-[#2563EB]'
                : 'bg-white hover:bg-blue-50 text-[#0A192F] border-white'
            }`}
          >
            <ListChecks className="w-3.5 h-3.5" />
            <span>Edit Batch</span>
          </button>

          <button
            type="button"
            onClick={handleDuplicateSelectedCaption}
            disabled={!targetCaption}
            className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-blue-50 disabled:opacity-40 text-[#0A192F] border border-white text-[11px] font-bold flex items-center gap-1 cursor-pointer shadow-sm"
          >
            <Copy className="w-3.5 h-3.5 text-[#2563EB]" />
            <span>Duplikat</span>
          </button>

          <button
            type="button"
            onClick={handleDeleteSelectedCaption}
            disabled={!targetCaption}
            className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-rose-50 disabled:opacity-40 text-rose-600 border border-white text-[11px] font-bold flex items-center gap-1 cursor-pointer shadow-sm"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Hapus</span>
          </button>

          <button
            type="button"
            onClick={() => setPanelView('auto')}
            className="ml-auto px-2.5 py-1.5 rounded-xl bg-[#2563EB]/12 hover:bg-[#2563EB]/20 text-[#2563EB] border border-[#2563EB]/30 text-[11px] font-extrabold flex items-center gap-1 cursor-pointer"
          >
            <Sparkles className="w-3 h-3" />
            <span>Buat Ulang AI</span>
          </button>
        </div>
      )}

      {/* Stage 2: Auto Subtitle Config Panel */}
      {panelView === 'auto' && (
        <div className="bg-white/90 rounded-xl border border-white p-3 flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-extrabold text-[#0A192F]">Hasilkan dari</span>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'all', label: 'Semua' },
                  { id: 'video', label: 'Video' },
                  { id: 'audio', label: 'Audio / Pengisi suara' },
                ] as { id: AutoSubSourceMode; label: string }[]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSourceMode(opt.id)}
                  className={`px-2 py-1.5 rounded-lg text-[10px] font-bold cursor-pointer transition-all truncate border ${
                    sourceMode === opt.id
                      ? 'bg-[#2563EB] text-white border-[#2563EB] shadow-sm'
                      : 'bg-[#E6ECF5]/70 text-[#0A192F] border-transparent hover:border-[#2563EB]/40'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <label className="flex items-center justify-between gap-3">
            <span className="text-[11px] font-extrabold text-[#0A192F] whitespace-nowrap">
              Bahasa sumber
            </span>
            <select
              value={sourceLanguage}
              onChange={(e) => setSourceLanguage(e.target.value as AutoSubLanguage)}
              className="flex-1 max-w-[210px] bg-[#E6ECF5] border border-[#2563EB]/25 rounded-lg px-2.5 py-1.5 text-[11px] font-bold text-[#0A192F] focus:outline-none cursor-pointer"
            >
              <option value="auto">Deteksi otomatis</option>
              <option value="id">Bahasa Indonesia</option>
              <option value="en">English</option>
            </select>
          </label>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-extrabold text-[#0A192F]">
              Pratinjau Template Awal (Opsional)
            </span>
            <div className="grid grid-cols-5 gap-1.5">
              {SUBTITLE_AUTO_MINI_PRESET_IDS.map((tplId) => {
                const tpl = getSubtitleTemplateById(tplId);
                const isSelected = initialTemplateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => {
                      setInitialTemplateId(tpl.id);
                      updateStudioStyle(tpl.config, tpl.legacyStyle, tpl.defaultPosY);
                    }}
                    className={`p-1.5 rounded-xl flex flex-col items-center gap-1 cursor-pointer transition-all border ${
                      isSelected
                        ? 'bg-[#EFF6FF] border-[#2563EB] ring-2 ring-[#2563EB]/25'
                        : 'bg-[#0A192F]/5 border-transparent hover:border-[#2563EB]/40'
                    }`}
                  >
                    <div className="w-full h-9 rounded-lg bg-[#0A192F] flex items-center justify-center px-1 overflow-hidden">
                      <span
                        style={{
                          fontFamily: tpl.config.fontFamily,
                          color: tpl.config.textColor,
                          background: tpl.config.bgGradient
                            ? tpl.config.bgGradient
                            : tpl.config.bgColor !== 'transparent'
                            ? tpl.config.bgColor
                            : undefined,
                          borderRadius:
                            tpl.config.bgGradient || tpl.config.bgColor !== 'transparent'
                              ? '999px'
                              : undefined,
                          padding:
                            tpl.config.bgGradient || tpl.config.bgColor !== 'transparent'
                              ? '2px 6px'
                              : undefined,
                          border: tpl.config.bgBorderColor
                            ? `1px solid ${tpl.config.bgBorderColor}`
                            : undefined,
                          WebkitTextStroke:
                            tpl.config.strokeWidth > 0
                              ? `0.8px ${tpl.config.strokeColor}`
                              : undefined,
                        }}
                        className={`text-[9px] font-black leading-none whitespace-nowrap truncate ${
                          tpl.config.uppercase ? 'uppercase' : ''
                        }`}
                      >
                        {tpl.id === 'royal_highlight' ? (
                          <>
                            KLIP{' '}
                            <span className="bg-[#2563EB] text-white px-1.5 py-0.5 rounded-full">
                              PRO
                            </span>
                          </>
                        ) : tpl.config.uppercase ? (
                          'KLIP PRO'
                        ) : (
                          'Klip Pro'
                        )}
                      </span>
                    </div>
                    <span className="text-[9px] font-bold text-[#0A192F] truncate w-full text-center">
                      {tpl.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {autoSubError && (
            <p className="text-[11px] font-bold text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5 whitespace-normal break-words max-w-full">
              {autoSubError}
            </p>
          )}

          <button
            type="button"
            disabled={isGeneratingAutoSub}
            onClick={() =>
              onStartAutoGenerate({
                sourceMode,
                sourceLanguage,
                initialTemplateId,
              })
            }
            className="w-full py-2.5 rounded-xl bg-[#2563EB] hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-extrabold flex items-center justify-center gap-1.5 shadow-md cursor-pointer"
          >
            <Wand2 className="w-4 h-4" />
            <span>{isGeneratingAutoSub ? 'Menghasilkan...' : 'Hasilkan'}</span>
          </button>
        </div>
      )}

      {/* Stage 3: Full Studio Editor Panel */}
      {panelView === 'studio' && (
        <div className="bg-white/90 rounded-xl border border-white p-3 flex flex-col gap-2.5">
          {/* Top Quick Text Input + Check Confirm */}
          {targetCaption && (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={quickTextDraft}
                onChange={(e) => handleQuickTextUpdate(e.target.value, false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    handleQuickTextUpdate(quickTextDraft, true);
                  }
                }}
                placeholder="Edit cepat teks subtitle aktif..."
                className="flex-1 bg-[#E6ECF5] border border-[#2563EB]/25 focus:border-[#2563EB] rounded-lg px-2.5 py-1.5 text-xs font-bold text-[#0A192F] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => handleQuickTextUpdate(quickTextDraft, true)}
                aria-label="Terapkan Teks Subtitle"
                className="w-8 h-8 rounded-lg bg-[#2563EB] hover:bg-blue-700 text-white flex items-center justify-center shrink-0 cursor-pointer"
              >
                <Check className="w-4 h-4 stroke-[2.5]" />
              </button>
            </div>
          )}

          {/* Terapkan ke semua subtitle + Ukuran Teks */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-[#0A192F]/10">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={applyAll}
                onChange={(e) =>
                  onUpdateClipTransform?.({ applySubtitleStyleToAll: e.target.checked })
                }
                className="w-3.5 h-3.5 accent-[#2563EB] rounded cursor-pointer"
              />
              <span className="text-[11px] font-bold text-[#0A192F]">
                Terapkan ke semua subtitle
              </span>
            </label>

            <label className="flex items-center gap-1.5 text-[10px] font-bold text-[#0A192F]">
              <span>Ukuran ({subScalePct}%)</span>
              <input
                type="range"
                min={35}
                max={250}
                step={2}
                value={subScalePct}
                onChange={(e) =>
                  onUpdateClipTransform?.({ subtitleScale: Number(e.target.value) })
                }
                className="w-20 accent-[#2563EB] cursor-pointer"
              />
            </label>
          </div>

          {/* 5 Studio Tabs */}
          <div className="grid grid-cols-5 gap-1 p-1 rounded-xl bg-[#E6ECF5]">
            {(
              [
                { id: 'template', label: 'Template' },
                { id: 'font', label: 'Font' },
                { id: 'gaya', label: 'Gaya' },
                { id: 'efek', label: 'Efek' },
                { id: 'animasi', label: 'Animasi' },
              ] as { id: StudioTabId; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStudioTab(tab.id)}
                className={`py-1.5 rounded-lg text-[10px] font-extrabold cursor-pointer transition-colors ${
                  studioTab === tab.id
                    ? 'bg-[#0A192F] text-white shadow-sm'
                    : 'text-[#0A192F]/75 hover:text-[#2563EB]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Tab Content */}
          {studioTab === 'template' && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                {SUBTITLE_TEMPLATE_CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setTemplateCategory(cat.id)}
                    className={`px-2.5 py-1 rounded-lg text-[10px] font-bold whitespace-nowrap cursor-pointer ${
                      templateCategory === cat.id
                        ? 'bg-[#2563EB] text-white'
                        : 'bg-[#E6ECF5] text-[#0A192F] hover:text-[#2563EB]'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-3 gap-1.5 max-h-[190px] overflow-y-auto pr-0.5">
                {filteredTemplates.map((tpl) => {
                  const isActive = effectiveCfg.templateId === tpl.id;
                  const hasBg = Boolean(tpl.config.bgGradient || (tpl.config.bgColor && tpl.config.bgColor !== 'transparent'));
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => updateStudioStyle(tpl.config, tpl.legacyStyle, tpl.defaultPosY)}
                      className={`p-1.5 rounded-xl flex flex-col items-center gap-1 cursor-pointer border transition-all ${
                        isActive
                          ? 'bg-[#EFF6FF] border-[#2563EB] ring-2 ring-[#2563EB]/20'
                          : 'bg-[#E6ECF5]/60 border-transparent hover:border-[#2563EB]/40'
                      }`}
                    >
                      <div className="w-full h-11 rounded-lg bg-[#0A192F] flex items-center justify-center px-1.5 overflow-hidden">
                        {tpl.id === 'single_word_pop' ? (
                          <span
                            style={{
                              fontFamily: tpl.config.fontFamily,
                              WebkitTextStroke: '1px #000000',
                              paintOrder: 'stroke fill',
                            }}
                            className="text-[11px] font-black uppercase text-white tracking-wide"
                          >
                            KATA
                          </span>
                        ) : tpl.id === 'gold_active_word' ? (
                          <div
                            style={{ fontFamily: tpl.config.fontFamily }}
                            className="flex flex-col items-center leading-[1.05] text-[8.5px] font-black"
                          >
                            <span>
                              <span className="text-white">SOROT </span>
                              <span className="text-[#FACC15]">KATA</span>
                            </span>
                            <span className="text-white">EMAS</span>
                          </div>
                        ) : tpl.id === 'dark_pill_phrase' ? (
                          <span
                            style={{ fontFamily: tpl.config.fontFamily }}
                            className="bg-[#0A192F]/85 border border-white/20 rounded-md px-2 py-0.5 text-[8.5px] font-extrabold uppercase text-white whitespace-nowrap shadow"
                          >
                            FRASA GELAP
                          </span>
                        ) : tpl.id === 'stacked_kinetic_pop' ? (
                          <div
                            style={{ fontFamily: tpl.config.fontFamily }}
                            className="flex flex-col items-center leading-[0.95] text-[7.5px] font-black uppercase"
                          >
                            <span className="text-white">TUMPUK</span>
                            <span className="text-white">KATA</span>
                            <span className="text-[#FACC15] text-[9px]">POP!</span>
                          </div>
                        ) : tpl.id === 'mixed_editorial_stack' ? (
                          <div
                            style={{ fontFamily: tpl.config.fontFamily }}
                            className="flex flex-col items-center leading-[0.95] uppercase"
                          >
                            <span className="text-[6.5px] font-bold text-slate-200 tracking-wider">KUNCI</span>
                            <span className="text-[11px] font-black text-[#FACC15] leading-none">VIRAL</span>
                            <span className="text-[6.5px] font-bold text-slate-200 tracking-wider">KONTEN</span>
                          </div>
                        ) : (
                          <span
                            style={{
                              fontFamily: tpl.config.fontFamily,
                              color: tpl.config.textColor,
                              background: tpl.config.bgGradient
                                ? tpl.config.bgGradient
                                : tpl.config.bgColor !== 'transparent'
                                ? tpl.config.bgColor
                                : undefined,
                              borderRadius: hasBg
                                ? `${Math.min(999, tpl.config.bgRadius)}px`
                                : undefined,
                              padding: hasBg ? '2px 7px' : undefined,
                              border: tpl.config.bgBorderColor
                                ? `1px solid ${tpl.config.bgBorderColor}`
                                : undefined,
                              backdropFilter: tpl.config.glassBlur ? 'blur(8px)' : undefined,
                              textShadow:
                                tpl.config.shadowBlur > 10 && !hasBg
                                  ? `0 0 8px ${tpl.config.shadowColor}`
                                  : undefined,
                              WebkitTextStroke:
                                tpl.config.strokeWidth > 0
                                  ? `0.8px ${tpl.config.strokeColor}`
                                  : undefined,
                            }}
                            className={`text-[10px] font-black leading-none whitespace-nowrap truncate ${
                              tpl.config.uppercase ? 'uppercase' : ''
                            }`}
                          >
                            {tpl.id === 'royal_highlight' ? (
                              <>
                                VIRAL{' '}
                                <span className="bg-[#2563EB] text-white px-1.5 py-0.5 rounded-full">
                                  AI
                                </span>
                              </>
                            ) : (
                              <>
                                {tpl.config.uppercase ? 'VIRAL ' : 'Viral '}
                                <span style={{ color: tpl.config.highlightColor }}>AI</span>
                              </>
                            )}
                          </span>
                        )}
                      </div>
                      <span className="text-[9.5px] font-bold text-[#0A192F] truncate w-full text-center">
                        {tpl.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {studioTab === 'font' && (
            <div className="grid grid-cols-3 gap-1.5 max-h-[180px] overflow-y-auto pr-0.5">
              {SUBTITLE_FONTS.map((f) => {
                const isActive = effectiveCfg.fontFamily === f.css;
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => updateStudioStyle({ fontFamily: f.css })}
                    className={`p-2 rounded-xl flex flex-col items-center gap-0.5 cursor-pointer border ${
                      isActive
                        ? 'bg-[#EFF6FF] border-[#2563EB] text-[#2563EB]'
                        : 'bg-[#E6ECF5]/65 border-transparent text-[#0A192F] hover:border-[#2563EB]/40'
                    }`}
                  >
                    <span style={{ fontFamily: f.css }} className="text-base font-extrabold leading-tight">
                      Aa Bb
                    </span>
                    <span className="text-[9px] font-bold truncate w-full text-center">
                      {f.label}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {studioTab === 'gaya' && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
                {(
                  [
                    { id: 'text', label: 'Teks' },
                    { id: 'highlight', label: 'Sorotan' },
                    { id: 'stroke', label: 'Stroke' },
                    { id: 'background', label: 'Background' },
                    { id: 'shadow', label: 'Bayangan' },
                  ] as { id: GayaLayerId; label: string }[]
                ).map((lyr) => (
                  <button
                    key={lyr.id}
                    type="button"
                    onClick={() => setGayaLayer(lyr.id)}
                    className={`px-2 py-1 rounded-lg text-[10px] font-bold whitespace-nowrap cursor-pointer ${
                      gayaLayer === lyr.id
                        ? 'bg-[#2563EB] text-white'
                        : 'bg-[#E6ECF5] text-[#0A192F]'
                    }`}
                  >
                    {lyr.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {SUBTITLE_SWATCHES[gayaLayer].map((hex) => {
                  const currentVal =
                    gayaLayer === 'text'
                      ? effectiveCfg.textColor
                      : gayaLayer === 'highlight'
                      ? effectiveCfg.highlightColor
                      : gayaLayer === 'stroke'
                      ? effectiveCfg.strokeColor
                      : gayaLayer === 'background'
                      ? effectiveCfg.bgColor
                      : effectiveCfg.shadowColor;
                  const active = currentVal.toLowerCase() === hex.toLowerCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => {
                        if (gayaLayer === 'text') updateStudioStyle({ textColor: hex });
                        else if (gayaLayer === 'highlight') updateStudioStyle({ highlightColor: hex });
                        else if (gayaLayer === 'stroke') updateStudioStyle({ strokeColor: hex });
                        else if (gayaLayer === 'background') updateStudioStyle({ bgColor: hex });
                        else updateStudioStyle({ shadowColor: hex });
                      }}
                      title={hex}
                      className={`w-6 h-6 rounded-full border-2 cursor-pointer ${
                        active ? 'border-[#2563EB] scale-110' : 'border-white'
                      }`}
                      style={{
                        background:
                          hex === 'transparent'
                            ? 'repeating-linear-gradient(45deg,#cbd5e1,#cbd5e1 4px,#fff 4px,#fff 8px)'
                            : hex,
                      }}
                    />
                  );
                })}
                <input
                  type="color"
                  value={
                    (gayaLayer === 'text'
                      ? effectiveCfg.textColor
                      : gayaLayer === 'highlight'
                      ? effectiveCfg.highlightColor
                      : gayaLayer === 'stroke'
                      ? effectiveCfg.strokeColor
                      : gayaLayer === 'background'
                      ? effectiveCfg.bgColor.startsWith('#')
                        ? effectiveCfg.bgColor
                        : '#0A192F'
                      : effectiveCfg.shadowColor.startsWith('#')
                      ? effectiveCfg.shadowColor
                      : '#000000') || '#FFFFFF'
                  }
                  onChange={(e) => {
                    const hex = e.target.value;
                    if (gayaLayer === 'text') updateStudioStyle({ textColor: hex });
                    else if (gayaLayer === 'highlight') updateStudioStyle({ highlightColor: hex });
                    else if (gayaLayer === 'stroke') updateStudioStyle({ strokeColor: hex });
                    else if (gayaLayer === 'background') updateStudioStyle({ bgColor: hex });
                    else updateStudioStyle({ shadowColor: hex });
                  }}
                  className="w-6 h-6 rounded border border-slate-300 bg-transparent cursor-pointer"
                />
              </div>

              <div className="grid grid-cols-2 gap-2 text-[10px] font-bold">
                {gayaLayer === 'stroke' && (
                  <label className="flex flex-col gap-0.5 col-span-2">
                    <span>Ketebalan Stroke ({effectiveCfg.strokeWidth}px)</span>
                    <input
                      type="range"
                      min={0}
                      max={8}
                      step={0.5}
                      value={effectiveCfg.strokeWidth}
                      onChange={(e) =>
                        updateStudioStyle({ strokeWidth: Number(e.target.value) })
                      }
                      className="accent-[#2563EB]"
                    />
                  </label>
                )}

                {gayaLayer === 'shadow' && (
                  <label className="flex flex-col gap-0.5 col-span-2">
                    <span>Blur Bayangan ({effectiveCfg.shadowBlur}px)</span>
                    <input
                      type="range"
                      min={0}
                      max={24}
                      step={1}
                      value={effectiveCfg.shadowBlur}
                      onChange={(e) =>
                        updateStudioStyle({ shadowBlur: Number(e.target.value) })
                      }
                      className="accent-[#2563EB]"
                    />
                  </label>
                )}

                {gayaLayer === 'background' && (
                  <>
                    <label className="flex flex-col gap-0.5">
                      <span>Sudut ({effectiveCfg.bgRadius}px)</span>
                      <input
                        type="range"
                        min={0}
                        max={28}
                        step={2}
                        value={effectiveCfg.bgRadius}
                        onChange={(e) =>
                          updateStudioStyle({ bgRadius: Number(e.target.value) })
                        }
                        className="accent-[#2563EB]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span>Padding ({effectiveCfg.bgPadding}px)</span>
                      <input
                        type="range"
                        min={2}
                        max={16}
                        step={1}
                        value={effectiveCfg.bgPadding}
                        onChange={(e) =>
                          updateStudioStyle({ bgPadding: Number(e.target.value) })
                        }
                        className="accent-[#2563EB]"
                      />
                    </label>
                  </>
                )}

                <label className="flex flex-col gap-0.5">
                  <span>Opasitas ({effectiveCfg.opacity}%)</span>
                  <input
                    type="range"
                    min={20}
                    max={100}
                    step={5}
                    value={effectiveCfg.opacity}
                    onChange={(e) => updateStudioStyle({ opacity: Number(e.target.value) })}
                    className="accent-[#2563EB]"
                  />
                </label>

                <label className="inline-flex items-center gap-1.5 self-end pb-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={effectiveCfg.uppercase}
                    onChange={(e) => updateStudioStyle({ uppercase: e.target.checked })}
                    className="accent-[#2563EB]"
                  />
                  <span>Huruf Kapital</span>
                </label>
              </div>
            </div>
          )}

          {studioTab === 'efek' && (
            <div className="grid grid-cols-3 gap-1.5 max-h-[168px] overflow-y-auto pr-0.5">
              {SUBTITLE_EFFECTS.map((ef) => {
                const isActive = effectiveCfg.textEffect === ef.id;
                return (
                  <button
                    key={ef.id}
                    type="button"
                    onClick={() => updateStudioStyle(ef.patch)}
                    className={`p-2 rounded-xl flex flex-col items-center gap-1 cursor-pointer border ${
                      isActive
                        ? 'bg-[#EFF6FF] border-[#2563EB]'
                        : 'bg-[#E6ECF5]/70 border-transparent hover:border-[#2563EB]/40'
                    }`}
                  >
                    <div className="w-full h-8 rounded-lg bg-[#0A192F] flex items-center justify-center">
                      <span
                        className="text-xs font-black"
                        style={{
                          color: ef.patch.textColor || '#FFFFFF',
                          backgroundColor:
                            ef.patch.bgColor && ef.patch.bgColor !== 'transparent'
                              ? ef.patch.bgColor
                              : undefined,
                          padding:
                            ef.patch.bgColor && ef.patch.bgColor !== 'transparent'
                              ? '1px 6px'
                              : undefined,
                          borderRadius: '6px',
                          textShadow:
                            ef.patch.shadowBlur && ef.patch.shadowColor
                              ? `0 0 8px ${ef.patch.shadowColor}`
                              : undefined,
                        }}
                      >
                        Teks
                      </span>
                    </div>
                    <span className="text-[10px] font-bold text-[#0A192F] truncate w-full text-center">
                      {ef.label}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {studioTab === 'animasi' && (
            <div className="grid grid-cols-3 gap-1.5 max-h-[168px] overflow-y-auto pr-0.5">
              {SUBTITLE_ANIMATIONS.map((an) => {
                const isActive = effectiveCfg.animation === an.id;
                return (
                  <button
                    key={an.id}
                    type="button"
                    onClick={() => updateStudioStyle({ animation: an.id })}
                    className={`px-2 py-2 rounded-xl text-[10px] font-bold cursor-pointer border flex items-center justify-center gap-1 ${
                      isActive
                        ? 'bg-[#2563EB] text-white border-[#2563EB]'
                        : 'bg-[#E6ECF5]/80 text-[#0A192F] border-transparent hover:border-[#2563EB]/40'
                    }`}
                  >
                    <Layers className="w-3 h-3 shrink-0" />
                    <span className="truncate">{an.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Stage 3: Batch Inline Editor */}
      {panelView === 'batch' && (
        <div className="bg-white/90 rounded-xl border border-white p-2.5 flex flex-col gap-2">
          <div className="flex flex-col gap-1.5 max-h-[185px] overflow-y-auto pr-0.5">
            {captions.length === 0 ? (
              <p className="text-[11px] font-semibold text-slate-500 text-center py-3">
                Belum ada blok subtitle. Tekan &quot;Subtitle Otomatis&quot; atau &quot;Masukkan Subtitle&quot;.
              </p>
            ) : (
              captions.map((cap, idx) => {
                const isSelected = targetCaption?.id === cap.id;
                return (
                  <div
                    key={cap.id || idx}
                    onClick={() => {
                      onSelectCaption(cap.id);
                      if (onExplicitSeek) onExplicitSeek(cap.start);
                    }}
                    className={`flex items-center gap-1.5 p-1.5 rounded-xl border cursor-pointer ${
                      isSelected
                        ? 'bg-[#EFF6FF] border-[#2563EB]'
                        : 'bg-[#E6ECF5]/60 border-transparent hover:border-[#2563EB]/35'
                    }`}
                  >
                    <span className="px-1.5 py-0.5 rounded bg-[#0A192F] text-white text-[9px] font-mono font-bold shrink-0">
                      {cap.start.toFixed(1)}s
                    </span>
                    <input
                      type="text"
                      value={cap.text}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectCaption(cap.id);
                      }}
                      onChange={(e) => {
                        const val = e.target.value;
                        const updated = captions.map((item) =>
                          item.id === cap.id ? { ...item, text: val } : item
                        );
                        onUpdateClipTransform?.({ captions: updated });
                      }}
                      className="flex-1 bg-white border border-slate-200 focus:border-[#2563EB] rounded-lg px-2 py-1 text-[11px] font-semibold text-[#0A192F] focus:outline-none min-w-0"
                    />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        const nextCaps = captions.filter((item) => item.id !== cap.id);
                        onUpdateClipTransform?.({ captions: nextCaps });
                        if (nextCaps.length === 0) {
                          onSelectCaption(null);
                          setSubtitlePhase('create');
                          setPanelView('home');
                        }
                      }}
                      className="p-1 text-slate-400 hover:text-rose-600 rounded cursor-pointer shrink-0"
                      aria-label="Hapus baris subtitle"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <button
            type="button"
            onClick={handleInsertManualSubtitle}
            className="w-full py-1.5 rounded-xl border border-dashed border-[#2563EB]/50 text-[#2563EB] hover:bg-[#2563EB]/10 text-[11px] font-extrabold flex items-center justify-center gap-1 cursor-pointer"
          >
            <Type className="w-3.5 h-3.5" />
            <span>Tambah Baris Subtitle</span>
          </button>
        </div>
      )}
    </div>
  );
};

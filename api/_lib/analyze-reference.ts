import { GoogleGenAI, Type } from '@google/genai';
import { safeJsonParse } from '../../lib/safeJsonParse.js';

type AspectRatioVal = '9:16' | '16:9' | '1:1' | '4:5' | '3:4' | '4:3';
type FramingLayoutVal = 'full-bleed' | 'blur-backdrop-center' | 'split-screen';

const VALID_ASPECT_RATIOS: AspectRatioVal[] = ['9:16', '16:9', '1:1', '4:5', '3:4', '4:3'];
const VALID_FRAMING_LAYOUTS: FramingLayoutVal[] = ['full-bleed', 'blur-backdrop-center', 'split-screen'];
const BUILTIN_PRESET_NAMES = [
  'Mozi Pop',
  'Single Word Clean',
  'Simple Clean',
  'Cyan Kinetic',
  'Single Yellow Pop',
  'Blue Pill Highlight',
  'Neon Glow',
  'Karaoke Highlight',
] as const;

function computeRatioFromDimensions(w?: number, h?: number): AspectRatioVal | null {
  if (!w || !h || w <= 0 || h <= 0) return null;
  const r = w / h;
  const candidates: Array<{ key: AspectRatioVal; val: number }> = [
    { key: '9:16', val: 9 / 16 },
    { key: '3:4', val: 3 / 4 },
    { key: '4:5', val: 4 / 5 },
    { key: '1:1', val: 1 },
    { key: '4:3', val: 4 / 3 },
    { key: '16:9', val: 16 / 9 },
  ];
  let best: AspectRatioVal = '9:16';
  let minDiff = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const d = Math.abs(r - c.val);
    if (d < minDiff) {
      minDiff = d;
      best = c.key;
    }
  }
  return best;
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || process.env.GEMINI_API || '',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const {
      frames = [],
      audioWavBase64,
      audioMimeType = 'audio/wav',
      title = '',
      videoWidth,
      videoHeight,
      detectedAspectRatio,
    } = req.body || {};

    if (!Array.isArray(frames) || frames.length === 0) {
      return res.status(400).json({ success: false, error: 'Frame video referensi tidak ditemukan.' });
    }

    const measuredAspect =
      computeRatioFromDimensions(Number(videoWidth), Number(videoHeight)) ||
      (VALID_ASPECT_RATIOS.includes(detectedAspectRatio) ? detectedAspectRatio : null);

    const parts: any[] = [
      {
        text: `Kamu adalah analis desain motion graphics, komposisi video & audio untuk video pendek (TikTok/Reels/Shorts/Feed).
Analisis 4 cuplikan frame (posisi 5%, 25%, 55%, 85%) dan audio 16kHz mono WAV dari video referensi "${title}".
${videoWidth && videoHeight ? `Dimensi piksel video referensi terukur: ${videoWidth}x${videoHeight} (${measuredAspect || 'unknown'}).` : ''}

Tugas ketat:
1. aspectRatio & framingLayout:
   - aspectRatio: Pilih rasio kanvas exact dari ['9:16', '16:9', '1:1', '4:5', '3:4', '4:3'] sesuai dimensi video referensi${measuredAspect ? ` (terukur ${measuredAspect})` : ''}.
   - framingLayout:
     * "blur-backdrop-center" jika di tengah ada video utama (mis. lanskap/persegi) sementara area atas & bawahnya diisi backdrop blur / latar gelap.
     * "split-screen" jika layar terbagi 2 panel atas-bawah (mis. pembicara di atas + reaksi/gameplay/B-roll di bawah).
     * "full-bleed" jika video mengisi seluruh kanvas penuh tepi ke tepi.
2. Pencocokan Preset Subtitle (matchesExistingPreset):
   - Pertama cek apakah gaya subtitle referensi cocok dengan salah satu preset bawaan:
     ['Mozi Pop', 'Single Word Clean', 'Simple Clean', 'Cyan Kinetic', 'Single Yellow Pop', 'Blue Pill Highlight', 'Neon Glow', 'Karaoke Highlight'].
   - Jika cocok 1:1 secara visual (font, warna utama, warna sorotan, jumlah kata per ketukan, bentuk background), isi matchesExistingPreset dengan nama preset persisnya; jika gaya kustom/berbeda, WAJIB isi "none".
3. Parameter Visual Subtitle Exact:
   - wordsPerCue: 1 jika tepat 1 kata per ketukan, 2-4 sesuai jumlah kata per tampilan.
   - fontFamily: Nama font dominan (mis. "Montserrat", "Plus Jakarta Sans", "Inter", "Anton", "Rubik", "Playfair Display").
   - fontWeight: 600, 700, 800, atau 900.
   - textTransform: "uppercase" | "capitalize" | "none".
   - primaryTextColor & highlightWordColor: Hex warna akurat (mis. "#FFFFFF", "#FACC15", "#38BDF8", "#6EE7B7").
   - strokeColor & strokeWidth (0-8), hasDropShadow (boolean).
   - backgroundShape: "none" (tanpa kotak/pill) | "pill" (kapsul membulat) | "box" (kotak persegi).
   - backgroundColor: Hex/rgba warna background jika backgroundShape !== "none", atau "transparent".
   - animationStyle: "pop" | "slide-up" | "fade" | "karaoke" | "none".
   - subtitleY: Posisi vertikal subtitle dalam % tinggi frame (15-90, mis. 56 untuk tengah-bawah, 78 untuk bawah).
4. cornerBadge: Deteksi lencana/kode kecil di pojok atas (enabled=true HANYA jika terlihat jelas).
5. hasEditorialCard: Deteksi kartu berita putih ber-pill kanal di area bawah.
6. hasSfx & hasZoomTransitions: Dengarkan WAV audio untuk SFX nyata (whoosh/pop/ding/riser) dan amati pergantian frame untuk zoom dinamis.`,
      },
    ];

    for (const frame of frames) {
      if (frame?.data) {
        parts.push({
          inlineData: {
            mimeType: frame.mimeType || 'image/jpeg',
            data: frame.data,
          },
        });
      }
    }

    if (audioWavBase64) {
      parts.push({
        inlineData: {
          mimeType: audioMimeType,
          data: audioWavBase64,
        },
      });
    }

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts }],
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            aspectRatio: { type: Type.STRING, enum: VALID_ASPECT_RATIOS },
            framingLayout: { type: Type.STRING, enum: VALID_FRAMING_LAYOUTS },
            matchesExistingPreset: {
              type: Type.STRING,
              enum: [...BUILTIN_PRESET_NAMES, 'none'],
            },
            wordsPerCue: { type: Type.INTEGER },
            fontFamily: { type: Type.STRING },
            fontWeight: { type: Type.INTEGER },
            textTransform: { type: Type.STRING, enum: ['uppercase', 'capitalize', 'none'] },
            primaryTextColor: { type: Type.STRING },
            highlightWordColor: { type: Type.STRING },
            strokeColor: { type: Type.STRING },
            strokeWidth: { type: Type.NUMBER },
            hasDropShadow: { type: Type.BOOLEAN },
            backgroundShape: { type: Type.STRING, enum: ['none', 'pill', 'box'] },
            backgroundColor: { type: Type.STRING },
            animationStyle: { type: Type.STRING, enum: ['pop', 'slide-up', 'fade', 'karaoke', 'none'] },
            subtitleY: { type: Type.INTEGER },
            cornerBadge: {
              type: Type.OBJECT,
              properties: {
                enabled: { type: Type.BOOLEAN },
                text: { type: Type.STRING },
                position: { type: Type.STRING, enum: ['top-left', 'top-right'] },
                accentColor: { type: Type.STRING },
                hasLeftBracket: { type: Type.BOOLEAN },
              },
              required: ['enabled', 'text', 'position', 'accentColor', 'hasLeftBracket'],
            },
            hasEditorialCard: { type: Type.BOOLEAN },
            editorialCard: {
              type: Type.OBJECT,
              properties: {
                channelBadge: { type: Type.STRING },
                badgeBgColor: { type: Type.STRING },
                cardBgColor: { type: Type.STRING },
                textColor: { type: Type.STRING },
                highlightColor: { type: Type.STRING },
              },
              required: ['channelBadge', 'badgeBgColor', 'cardBgColor', 'textColor', 'highlightColor'],
            },
            subtitleMode: { type: Type.STRING, enum: ['single-word', 'multi-word'] },
            subtitleStrokeColor: { type: Type.STRING },
            hasSfx: { type: Type.BOOLEAN },
            hasZoomTransitions: { type: Type.BOOLEAN },
            detectedSfxNotes: { type: Type.STRING },
            summaryNotes: { type: Type.STRING },
          },
          required: [
            'aspectRatio',
            'framingLayout',
            'matchesExistingPreset',
            'wordsPerCue',
            'fontFamily',
            'fontWeight',
            'textTransform',
            'primaryTextColor',
            'highlightWordColor',
            'strokeColor',
            'strokeWidth',
            'hasDropShadow',
            'backgroundShape',
            'backgroundColor',
            'animationStyle',
            'subtitleY',
            'cornerBadge',
            'hasEditorialCard',
            'subtitleMode',
            'subtitleStrokeColor',
            'hasSfx',
            'hasZoomTransitions',
            'summaryNotes',
          ],
        },
      },
    });

    const parsed = safeJsonParse(response.text, {});

    const resolvedAspectRatio: AspectRatioVal =
      measuredAspect ||
      (VALID_ASPECT_RATIOS.includes(parsed?.aspectRatio) ? parsed.aspectRatio : '9:16');
    const resolvedFramingLayout: FramingLayoutVal = VALID_FRAMING_LAYOUTS.includes(parsed?.framingLayout)
      ? parsed.framingLayout
      : 'full-bleed';

    const rawPreset = String(parsed?.matchesExistingPreset || 'none').trim();
    const matchedPreset = (BUILTIN_PRESET_NAMES as readonly string[]).includes(rawPreset)
      ? rawPreset
      : 'none';

    const wordsPerCue = Math.max(
      1,
      Math.min(4, Math.round(Number(parsed?.wordsPerCue) || (parsed?.subtitleMode === 'single-word' ? 1 : 2)))
    );
    const subtitleMode = wordsPerCue === 1 || parsed?.subtitleMode === 'single-word' ? 'single-word' : 'multi-word';

    const primaryTextColor = /^#[0-9A-Fa-f]{6}$/.test(parsed?.primaryTextColor || '')
      ? parsed.primaryTextColor
      : '#FFFFFF';
    const highlightWordColor = /^#[0-9A-Fa-f]{6}$/.test(parsed?.highlightWordColor || '')
      ? parsed.highlightWordColor
      : primaryTextColor;
    const strokeColor = /^#[0-9A-Fa-f]{6}$/.test(parsed?.strokeColor || parsed?.subtitleStrokeColor || '')
      ? (parsed.strokeColor || parsed.subtitleStrokeColor)
      : '#000000';
    const backgroundShape: 'none' | 'pill' | 'box' =
      parsed?.backgroundShape === 'pill' || parsed?.backgroundShape === 'box'
        ? parsed.backgroundShape
        : 'none';

    const styleRecipe = {
      aspectRatio: resolvedAspectRatio,
      framingLayout: resolvedFramingLayout,
      sourceWidth: Number(videoWidth) > 0 ? Number(videoWidth) : undefined,
      sourceHeight: Number(videoHeight) > 0 ? Number(videoHeight) : undefined,
      matchesExistingPreset: matchedPreset,
      wordsPerCue,
      fontFamily: String(parsed?.fontFamily || 'Montserrat').replace(/['"]/g, '').trim() || 'Montserrat',
      fontWeight: [600, 700, 800, 900].includes(Number(parsed?.fontWeight)) ? Number(parsed.fontWeight) : 800,
      textTransform: (['uppercase', 'capitalize', 'none'].includes(parsed?.textTransform)
        ? parsed.textTransform
        : 'uppercase') as 'uppercase' | 'capitalize' | 'none',
      primaryTextColor,
      highlightWordColor,
      strokeColor,
      strokeWidth: Math.max(0, Math.min(8, Number(parsed?.strokeWidth ?? 2))),
      hasDropShadow: parsed?.hasDropShadow !== false,
      backgroundShape,
      backgroundColor:
        backgroundShape === 'none'
          ? 'transparent'
          : String(parsed?.backgroundColor || 'rgba(10, 25, 47, 0.85)').trim(),
      animationStyle: (['pop', 'slide-up', 'fade', 'karaoke', 'none'].includes(parsed?.animationStyle)
        ? parsed.animationStyle
        : 'pop') as 'pop' | 'slide-up' | 'fade' | 'karaoke' | 'none',
      subtitleY: Math.max(15, Math.min(90, Math.round(Number(parsed?.subtitleY) || 56))),
      cornerBadge: {
        enabled: Boolean(parsed?.cornerBadge?.enabled),
        text: String(parsed?.cornerBadge?.text || ''),
        position: (parsed?.cornerBadge?.position === 'top-right' ? 'top-right' : 'top-left') as
          | 'top-left'
          | 'top-right',
        accentColor: String(parsed?.cornerBadge?.accentColor || '#DC2626'),
        hasLeftBracket: Boolean(parsed?.cornerBadge?.hasLeftBracket ?? true),
      },
      hasEditorialCard: Boolean(parsed?.hasEditorialCard),
      editorialCard: parsed?.hasEditorialCard
        ? {
            channelBadge: String(parsed?.editorialCard?.channelBadge || '@ClipA_Channel'),
            badgeBgColor: String(parsed?.editorialCard?.badgeBgColor || '#991B1B'),
            cardBgColor: String(parsed?.editorialCard?.cardBgColor || '#FFFFFF'),
            textColor: String(parsed?.editorialCard?.textColor || '#0A192F'),
            highlightColor: String(parsed?.editorialCard?.highlightColor || '#DC2626'),
          }
        : undefined,
      subtitleMode: subtitleMode as 'single-word' | 'multi-word',
      subtitleColor: primaryTextColor,
      subtitleStrokeColor: strokeColor,
      hasSfx: Boolean(parsed?.hasSfx),
      hasZoomTransitions: Boolean(parsed?.hasZoomTransitions),
      detectedSfxNotes: String(parsed?.detectedSfxNotes || ''),
    };

    return res.status(200).json({
      success: true,
      styleRecipe,
      summaryNotes: String(parsed?.summaryNotes || 'Resep gaya berhasil diekstrak dari video referensi.'),
    });
  } catch (err: any) {
    console.error('analyze-reference error:', err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Gagal menganalisis video referensi.',
    });
  }
}
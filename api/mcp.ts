import crypto from "crypto";
import { GoogleGenAI, Type } from "@google/genai";
import {
  findProjectByIdOrTitle,
  getUserById,
  getUserByMcpToken,
  incrementUserDailyAiCredits,
  listProjectsByUser,
  recomputeUserStorage,
  resetDailyCreditsIfNeeded,
  upsertProject,
  type ProjectStatus,
  type UserRecord,
} from "../src/lib/turso";
import { safeJsonParse } from "../lib/safeJsonParse.js";

const VALID_ASPECT_RATIOS = ["9:16", "16:9", "1:1", "4:5", "3:4", "4:3"] as const;
const VALID_SUBTITLE_STYLES = [
  "blue_pill_1baris",
  "mozi_pop",
  "simple_clean",
  "single_word_clean",
  "cyan_kinetic",
  "single_yellow_pop",
  "neon_glow",
  "karaoke_highlight",
] as const;
const VALID_FILTERS = [
  "asli",
  "4k_jernih",
  "8k_tajam",
  "cinematic",
  "hd_gelap",
  "cahaya_pagi",
  "teal_orange",
  "vibrant",
  "bw_kontras",
  "studio_hd",
  "film_klasik",
  "sunset_emas",
] as const;

let cachedGeminiKey = "";
let cachedGeminiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const key = String(process.env.GEMINI_API_KEY || process.env.GEMINI_API || "").trim();
  if (!key || /^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(key)) {
    return null;
  }
  if (!cachedGeminiClient || cachedGeminiKey !== key) {
    cachedGeminiKey = key;
    cachedGeminiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
      },
    });
  }
  return cachedGeminiClient;
}

function extractMcpToken(req: any): string | null {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === "string" && /^Bearer\s+/i.test(authHeader)) {
    const tok = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (tok) return tok;
  }
  const qTok = req.query?.token;
  if (typeof qTok === "string" && qTok.trim()) {
    return qTok.trim();
  }
  try {
    const urlStr = String(req.url || "");
    const qIdx = urlStr.indexOf("?");
    if (qIdx !== -1) {
      const sp = new URLSearchParams(urlStr.slice(qIdx + 1));
      const pTok = sp.get("token");
      if (pTok && pTok.trim()) return pTok.trim();
    }
  } catch {}
  return null;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0" || h.endsWith(".local")) {
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function validateExternalMediaUrl(rawUrl: string): { valid: boolean; reason?: string; youtubeId?: string; cleanUrl?: string } {
  const s = String(rawUrl || "").trim();
  if (!s) return { valid: false, reason: "URL media kosong." };
  if (s.startsWith("/api/uploads/")) {
    return { valid: true, cleanUrl: s };
  }
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return { valid: false, reason: "Format URL tidak valid." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { valid: false, reason: "Gunakan URL http:// atau https://." };
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    return { valid: false, reason: "URL lokal atau alamat privat tidak diizinkan." };
  }
  const ytMatch =
    s.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
    s.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/) ||
    s.match(/youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/) ||
    s.match(/youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/);
  return {
    valid: true,
    cleanUrl: parsed.toString(),
    youtubeId: ytMatch ? ytMatch[1] : undefined,
  };
}

function mapSubtitleStyleInput(raw: string): string {
  const s = String(raw || "").toLowerCase().trim();
  if (s.includes("blue") && (s.includes("pill") || s.includes("1"))) return "blue_pill_1baris";
  if (s.includes("mozi") || s.includes("hormozi")) return "mozi_pop";
  if (s.includes("cyan") || s.includes("kinetic")) return "cyan_kinetic";
  if (s.includes("yellow") || s.includes("kuning")) return "single_yellow_pop";
  if (s.includes("neon")) return "neon_glow";
  if (s.includes("karaoke")) return "karaoke_highlight";
  if (s.includes("single")) return "single_word_clean";
  if (s.includes("simple") || s.includes("clean") || s.includes("polos")) return "simple_clean";
  return (VALID_SUBTITLE_STYLES as readonly string[]).includes(s) ? s : "blue_pill_1baris";
}

function parseProjectData(jsonStr: string): any {
  try {
    const obj = JSON.parse(jsonStr || "{}");
    return obj && typeof obj === "object" ? obj : {};
  } catch {
    return {};
  }
}

function ensureClipStructure(clip: any, projectTitle: string, mediaUrl: string): any {
  const c = clip && typeof clip === "object" ? { ...clip } : {};
  const startSec = Number.isFinite(Number(c.start_sec)) ? Math.max(0, Number(c.start_sec)) : 0;
  const endSec = Number.isFinite(Number(c.end_sec)) && Number(c.end_sec) > startSec
    ? Number(c.end_sec)
    : Math.max(startSec + 15, 30);
  return {
    ...c,
    id: c.id || `clip_${crypto.randomBytes(6).toString("hex")}`,
    title: c.title || projectTitle || "Klip ClipA",
    mode: c.youtubeId ? "youtube" : (c.mode || "cloud"),
    videoUrl: c.videoUrl || mediaUrl || "",
    mediaUrl: c.mediaUrl || mediaUrl || "",
    start_sec: startSec,
    end_sec: endSec,
    aspectRatio: c.aspectRatio || "9:16",
    cropAspectRatio: c.cropAspectRatio || c.aspectRatio || "9:16",
    fitMode: c.fitMode || "normal",
    style: c.style || "blue_pill_1baris",
    filterPreset: c.filterPreset || "asli",
    videoSpeed: Number(c.videoSpeed) || 1.0,
    videoZoomPercent: Number(c.videoZoomPercent) || 100,
    scale: Number(c.scale) || (Number(c.videoZoomPercent || 100) / 100),
    panX: Number(c.panX) || 0,
    panY: Number(c.panY) || 0,
    offsetX: Number(c.offsetX || c.panX) || 0,
    offsetY: Number(c.offsetY || c.panY) || 0,
    autoReframe: c.autoReframe && typeof c.autoReframe === "object"
      ? c.autoReframe
      : { enabled: false, mode: "speaker", aspectRatio: c.aspectRatio || "9:16" },
    subtitles: Array.isArray(c.subtitles) ? c.subtitles : [],
    hookOverlays: Array.isArray(c.hookOverlays) ? c.hookOverlays : [],
    videoSegments: Array.isArray(c.videoSegments) ? c.videoSegments : [],
    musicTracks: Array.isArray(c.musicTracks) ? c.musicTracks : [],
    sfxEvents: Array.isArray(c.sfxEvents) ? c.sfxEvents : [],
  };
}

function buildKutipPutihOverlay(text: string, durationSec: number, labelTop?: string): any {
  const cleanText = String(text || "").trim().slice(0, 140);
  const cleanLabel = String(labelTop || "").trim().slice(0, 40);
  return {
    id: `hook_${crypto.randomBytes(6).toString("hex")}`,
    text: cleanText,
    label: cleanLabel,
    template: "kutip_putih",
    style: "kutip_putih",
    bgColor: "#FFFFFF",
    textColor: "#000000",
    color: "#000000",
    start: 0,
    end: Math.min(Math.max(3, durationSec), 6),
    x: 50,
    y: 18,
    fontSize: 28,
    fontWeight: 800,
    richSpans: [{ text: cleanText, color: "#000000", fontWeight: 800 }],
  };
}

const MCP_TOOLS = [
  {
    name: "list_projects",
    description:
      "Mengambil daftar proyek video milik pengguna ClipA Studio beserta status (Draft, Diproses AI, Siap Diekspor) dan URL bahan media.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_project_timeline",
    description:
      "Membaca detail timeline proyek: daftar klip, segmen sourceStart/sourceEnd, rasio aspek, filter, kecepatan, subtitle, dan text overlay.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "ID proyek atau judul proyek yang ingin diperiksa.",
        },
      },
      required: ["projectId"],
    },
  },
  {
    name: "create_clip_project",
    description:
      "Membuat proyek klip baru dari link YouTube atau mediaUrl cloud yang sudah diunggah, lalu menyusun segmen klip awal dan draf subtitle otomatis.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Judul proyek baru (opsional).",
        },
        sourceUrl: {
          type: "string",
          description: "Link YouTube atau URL permanen bahan video/audio (mediaUrl) yang telah diunggah.",
        },
        instructions: {
          type: "string",
          description: "Arahan singkat gaya klip atau topik utama yang ingin disorot (opsional).",
        },
      },
      required: ["sourceUrl"],
    },
  },
  {
    name: "edit_project_by_prompt",
    description:
      "Mengedit timeline proyek menggunakan perintah bahasa sehari-hari (potong segmen, ubah rasio 9:16/16:9/1:1, aktifkan fokus pembicara auto-reframe, atur gaya subtitle seperti Blue Pill 1-Baris, tambah judul atas Kutip Putih, filter visual, kecepatan) dan mengubah status proyek menjadi Siap Diekspor.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "ID proyek atau sebagian nama/judul proyek.",
        },
        prompt: {
          type: "string",
          description: "Instruksi pengeditan dalam bahasa Indonesia/Inggris dari pengguna.",
        },
      },
      required: ["projectId", "prompt"],
    },
  },
];

async function checkAiQuotaOrThrow(user: UserRecord): Promise<UserRecord> {
  const fresh = await resetDailyCreditsIfNeeded(user);
  const used = Number(fresh.daily_ai_credits) || 0;
  const limit = Math.max(1, Number(fresh.daily_ai_limit) || 15);
  if (used >= limit) {
    throw new Error(
      `Kuota AI harian akun Anda (${used}/${limit}) sudah habis. Kuota akan otomatis direset besok.`
    );
  }
  return fresh;
}

async function handleListProjects(user: UserRecord) {
  const rows = await listProjectsByUser(user.id);
  const items = rows.map((r) => {
    const data = parseProjectData(r.data_json);
    const clips = Array.isArray(data.clips)
      ? data.clips
      : (data.activeClip ? [data.activeClip] : []);
    return {
      projectId: r.id,
      title: r.title,
      status: r.status,
      editedByAi: r.edited_by_ai,
      mediaUrl: r.media_url || (clips[0] && (clips[0].mediaUrl || clips[0].videoUrl)) || "",
      clipCount: clips.length,
      aspectRatio: (clips[0] && (clips[0].cropAspectRatio || clips[0].aspectRatio)) || "9:16",
      updatedAt: r.updated_at,
    };
  });
  return {
    totalProjects: items.length,
    projects: items,
    quotaRemaining: Math.max(0, (Number(user.daily_ai_limit) || 15) - (Number(user.daily_ai_credits) || 0)),
  };
}

async function handleGetProjectTimeline(user: UserRecord, args: any) {
  const projectRef = String(args?.projectId || "").trim();
  if (!projectRef) throw new Error("Parameter projectId wajib diisi.");
  const project = await findProjectByIdOrTitle(user.id, projectRef);
  if (!project) throw new Error(`Proyek "${projectRef}" tidak ditemukan di akun Anda.`);

  const data = parseProjectData(project.data_json);
  const rawClips = Array.isArray(data.clips) && data.clips.length > 0
    ? data.clips
    : (data.activeClip ? [data.activeClip] : []);
  const clips = rawClips.map((c: any) => ensureClipStructure(c, project.title, project.media_url));

  return {
    projectId: project.id,
    title: project.title,
    status: project.status,
    editedByAi: project.edited_by_ai,
    mediaUrl: project.media_url,
    updatedAt: project.updated_at,
    clips: clips.map((c: any) => ({
      id: c.id,
      title: c.title,
      aspectRatio: c.cropAspectRatio || c.aspectRatio,
      fitMode: c.fitMode,
      subtitleStyle: c.style,
      filterPreset: c.filterPreset,
      videoSpeed: c.videoSpeed,
      autoReframe: c.autoReframe,
      startSec: c.start_sec,
      endSec: c.end_sec,
      segments: c.videoSegments,
      subtitleCount: c.subtitles.length,
      subtitlesSample: c.subtitles.slice(0, 12),
      hookOverlays: c.hookOverlays,
      musicTrackCount: c.musicTracks.length,
    })),
  };
}

async function handleCreateClipProject(user: UserRecord, args: any) {
  const sourceUrlRaw = String(args?.sourceUrl || args?.mediaUrl || "").trim();
  const validated = validateExternalMediaUrl(sourceUrlRaw);
  if (!validated.valid || !validated.cleanUrl) {
    throw new Error(validated.reason || "sourceUrl tidak valid.");
  }

  await checkAiQuotaOrThrow(user);
  const rawTitle = String(args?.title || "").trim();
  const instructions = String(args?.instructions || "").trim();
  const title = (rawTitle || (validated.youtubeId ? `Klip YouTube ${validated.youtubeId}` : "Proyek Klip Baru")).slice(0, 120);

  let clipStart = 0;
  let clipEnd = 30;
  let hookTitle = "";
  let draftSubtitles: Array<{ id: string; start: number; end: number; text: string }> = [];

  const ai = getGeminiClient();
  if (ai) {
    try {
      const promptText = `Kamu adalah asisten editor video pendek ClipA Studio.
Susun rencana klip pembuka 1 buah untuk proyek "${title}" dengan sumber "${validated.cleanUrl}".
Arahan pengguna: "${instructions || "Pilih bagian paling menarik dan jelas, durasi sekitar 20-45 detik"}".
Kembalikan JSON valid berisi:
- startSec (number >= 0)
- endSec (number > startSec, maksimal 90)
- hookTitle (string singkat maksimal 7 kata untuk kartu judul Kutip Putih, boleh kosong)
- subtitles (array 3-5 baris subtitle bahasa Indonesia singkat dengan start, end, text relatif dari 0).`;

      const resp = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [{ role: "user", parts: [{ text: promptText }] }],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              startSec: { type: Type.NUMBER },
              endSec: { type: Type.NUMBER },
              hookTitle: { type: Type.STRING },
              subtitles: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    start: { type: Type.NUMBER },
                    end: { type: Type.NUMBER },
                    text: { type: Type.STRING },
                  },
                  required: ["start", "end", "text"],
                },
              },
            },
            required: ["startSec", "endSec", "subtitles"],
          },
        },
      });
      const parsed: any = safeJsonParse(resp.text || "{}") || {};
      if (Number.isFinite(Number(parsed.startSec))) clipStart = Math.max(0, Number(parsed.startSec));
      if (Number.isFinite(Number(parsed.endSec)) && Number(parsed.endSec) > clipStart + 2) {
        clipEnd = Math.min(clipStart + 180, Number(parsed.endSec));
      }
      if (typeof parsed.hookTitle === "string") hookTitle = parsed.hookTitle.trim();
      if (Array.isArray(parsed.subtitles)) {
        draftSubtitles = parsed.subtitles
          .filter((s: any) => s && typeof s.text === "string" && s.text.trim())
          .slice(0, 20)
          .map((s: any, idx: number) => ({
            id: `sub_mcp_${Date.now()}_${idx}`,
            start: Math.max(0, Number(s.start) || idx * 3),
            end: Math.max((Number(s.start) || idx * 3) + 1.2, Number(s.end) || (idx * 3 + 2.8)),
            text: String(s.text).trim(),
          }));
      }
      await incrementUserDailyAiCredits(user.id);
    } catch (aiErr: any) {
      console.warn("[MCP create_clip_project] Gemini fallback:", aiErr?.message || aiErr);
    }
  }

  const clipDuration = Math.max(5, clipEnd - clipStart);
  const clip = ensureClipStructure(
    {
      id: `clip_${crypto.randomBytes(6).toString("hex")}`,
      title,
      mode: validated.youtubeId ? "youtube" : "cloud",
      youtubeId: validated.youtubeId || "",
      videoId: validated.youtubeId || "",
      thumbnailUrl: validated.youtubeId ? `https://i.ytimg.com/vi/${validated.youtubeId}/hqdefault.jpg` : "",
      videoUrl: validated.youtubeId ? "" : validated.cleanUrl,
      mediaUrl: validated.cleanUrl,
      start_sec: clipStart,
      end_sec: clipEnd,
      aspectRatio: "9:16",
      cropAspectRatio: "9:16",
      style: "blue_pill_1baris",
      videoSegments: [
        {
          id: `seg_${crypto.randomBytes(5).toString("hex")}`,
          timelineStart: 0,
          timelineEnd: clipDuration,
          sourceStart: clipStart,
          sourceEnd: clipEnd,
          scale: 1,
          offsetX: 0,
          offsetY: 0,
          cropRect: null,
        },
      ],
      subtitles: draftSubtitles,
      hookOverlays: hookTitle ? [buildKutipPutihOverlay(hookTitle, clipDuration)] : [],
      _editorFramingInitialized: true,
    },
    title,
    validated.cleanUrl
  );

  const projectId = `prj_${crypto.randomBytes(10).toString("hex")}`;
  const dataJson = JSON.stringify({
    updatedFrom: "MCP",
    createdVia: "mcp",
    activeClip: clip,
    clips: [clip],
  });
  const sizeBytes = Buffer.byteLength(dataJson, "utf8");
  const saved = await upsertProject({
    id: projectId,
    userId: user.id,
    title,
    dataJson,
    mediaUrl: validated.cleanUrl,
    status: "Draft",
    editedByAi: false,
    sizeBytes,
  });
  await recomputeUserStorage(user.id);

  return {
    projectId: saved.id,
    title: saved.title,
    status: saved.status,
    mediaUrl: saved.media_url,
    clipRange: `${clipStart.toFixed(1)}s - ${clipEnd.toFixed(1)}s`,
    subtitleCount: draftSubtitles.length,
    message: `Proyek "${saved.title}" berhasil dibuat. Anda bisa langsung menyuntingnya dengan edit_project_by_prompt.`,
  };
}

interface AiEditPlan {
  summary: string;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  aspectRatio?: string | null;
  fitMode?: string | null;
  enableAutoReframe?: boolean | null;
  subtitleStyle?: string | null;
  generateSubtitleLines?: Array<{ start: number; end: number; text: string }> | null;
  addHookTitle?: string | null;
  hookLabelTop?: string | null;
  filterPreset?: string | null;
  videoSpeed?: number | null;
}

function heuristicEditPlan(prompt: string, currentClip: any): AiEditPlan {
  const lower = prompt.toLowerCase();
  const plan: AiEditPlan = { summary: "Pembaruan timeline diterapkan sesuai perintah Anda." };
  if (/\b9\s*:\s*16\b|vertikal|tiktok|reels|shorts/i.test(lower)) plan.aspectRatio = "9:16";
  else if (/\b16\s*:\s*9\b|lanskap|landscape|youtube/i.test(lower)) plan.aspectRatio = "16:9";
  else if (/\b1\s*:\s*1\b|persegi|square/i.test(lower)) plan.aspectRatio = "1:1";
  else if (/\b4\s*:\s*5\b/i.test(lower)) plan.aspectRatio = "4:5";

  if (/fokus\s*pembicara|auto[- ]?reframe|ikutil?\s*wajah|tengah\s*wajah/i.test(lower)) {
    plan.enableAutoReframe = true;
  }
  if (/blue\s*pill/i.test(lower)) plan.subtitleStyle = "blue_pill_1baris";
  else if (/mozi|hormozi/i.test(lower)) plan.subtitleStyle = "mozi_pop";
  else if (/cyan/i.test(lower)) plan.subtitleStyle = "cyan_kinetic";
  else if (/yellow|kuning/i.test(lower)) plan.subtitleStyle = "single_yellow_pop";
  else if (/neon/i.test(lower)) plan.subtitleStyle = "neon_glow";
  else if (/karaoke/i.test(lower)) plan.subtitleStyle = "karaoke_highlight";

  if (/cinematic|sinematik/i.test(lower)) plan.filterPreset = "cinematic";
  else if (/4k|jernih/i.test(lower)) plan.filterPreset = "4k_jernih";
  else if (/8k|tajam/i.test(lower)) plan.filterPreset = "8k_tajam";
  else if (/teal/i.test(lower)) plan.filterPreset = "teal_orange";
  else if (/vibrant|cerah/i.test(lower)) plan.filterPreset = "vibrant";
  else if (/b&w|hitam\s*putih|monokrom/i.test(lower)) plan.filterPreset = "bw_kontras";

  const speedMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*x\b/);
  if (speedMatch) {
    const val = parseFloat(speedMatch[1].replace(",", "."));
    if (val >= 0.5 && val <= 2.0) plan.videoSpeed = val;
  }

  const trimMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(?:dtk|detik|s)?\s*(?:sampai|hingga|-|–|to)\s*(\d+(?:[.,]\d+)?)\s*(?:dtk|detik|s)?/);
  if (trimMatch) {
    const s = parseFloat(trimMatch[1].replace(",", "."));
    const e = parseFloat(trimMatch[2].replace(",", "."));
    if (Number.isFinite(s) && Number.isFinite(e) && e > s + 1) {
      plan.trimStartSec = s;
      plan.trimEndSec = e;
    }
  }

  const quoteMatch = prompt.match(/(?:judul|hook|kutip\s*putih)[^"“'”]*["“']([^"“'”]{2,120})["”']/i);
  if (quoteMatch) {
    plan.addHookTitle = quoteMatch[1].trim();
  }

  if (/\bblur\b/i.test(lower)) plan.fitMode = "blur";
  else if (/penuh|full|crop/i.test(lower)) plan.fitMode = "crop";

  if (!plan.aspectRatio && currentClip.aspectRatio) {
    plan.aspectRatio = currentClip.aspectRatio;
  }
  return plan;
}

async function handleEditProjectByPrompt(user: UserRecord, args: any) {
  const projectRef = String(args?.projectId || "").trim();
  const prompt = String(args?.prompt || "").trim();
  if (!projectRef) throw new Error("Parameter projectId wajib diisi.");
  if (!prompt) throw new Error("Parameter prompt instruksi edit wajib diisi.");

  const project = await findProjectByIdOrTitle(user.id, projectRef);
  if (!project) throw new Error(`Proyek "${projectRef}" tidak ditemukan di akun Anda.`);

  await checkAiQuotaOrThrow(user);

  const data = parseProjectData(project.data_json);
  const rawClips = Array.isArray(data.clips) && data.clips.length > 0
    ? data.clips
    : (data.activeClip ? [data.activeClip] : [{}]);
  const primaryClip = ensureClipStructure(rawClips[0], project.title, project.media_url);

  // Mark as "Diproses AI" while Gemini processes the edit plan
  await upsertProject({
    id: project.id,
    userId: user.id,
    title: project.title,
    dataJson: project.data_json,
    mediaUrl: project.media_url,
    status: "Diproses AI" as ProjectStatus,
    editedByAi: project.edited_by_ai,
    sizeBytes: project.size_bytes,
  });

  let plan: AiEditPlan = heuristicEditPlan(prompt, primaryClip);
  const ai = getGeminiClient();
  let aiUsed = false;

  if (ai) {
    try {
      const systemPrompt = `Kamu adalah sutradara & editor timeline ClipA Studio.
Terjemahkan perintah edit dari pengguna menjadi JSON terstruktur untuk mengubah proyek video "${project.title}".
Kondisi proyek saat ini:
- start_sec: ${primaryClip.start_sec}
- end_sec: ${primaryClip.end_sec}
- aspectRatio: ${primaryClip.cropAspectRatio || primaryClip.aspectRatio}
- fitMode: ${primaryClip.fitMode}
- subtitleStyle: ${primaryClip.style}
- filterPreset: ${primaryClip.filterPreset}
- videoSpeed: ${primaryClip.videoSpeed}
- autoReframe.enabled: ${Boolean(primaryClip.autoReframe?.enabled)}
- subtitleCount: ${primaryClip.subtitles.length}
- hookOverlayCount: ${primaryClip.hookOverlays.length}

Pilihan valid:
- aspectRatio: ${VALID_ASPECT_RATIOS.join(", ")}
- fitMode: normal, blur, crop
- subtitleStyle: ${VALID_SUBTITLE_STYLES.join(", ")} (gunakan "blue_pill_1baris" untuk gaya Blue Pill 1-Baris)
- filterPreset: ${VALID_FILTERS.join(", ")}
- videoSpeed: 0.5 sampai 2.0

Aturan:
- Isi hanya properti yang diminta diubah oleh pengguna (sisanya null).
- Jika pengguna meminta menambahkan judul atas / kartu "Kutip Putih", isi addHookTitle (teks judul singkat).
- Jika pengguna meminta membuat/menulis ulang subtitle sementara subtitle kosong, isi generateSubtitleLines (array objek {start, end, text} dalam bahasa Indonesia).
- summary harus berupa 1-2 kalimat ramah bahasa Indonesia yang merangkum semua perubahan.`;

      const resp = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nPerintah pengguna:\n${prompt}` }] }],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              trimStartSec: { type: Type.NUMBER, nullable: true },
              trimEndSec: { type: Type.NUMBER, nullable: true },
              aspectRatio: { type: Type.STRING, nullable: true },
              fitMode: { type: Type.STRING, nullable: true },
              enableAutoReframe: { type: Type.BOOLEAN, nullable: true },
              subtitleStyle: { type: Type.STRING, nullable: true },
              addHookTitle: { type: Type.STRING, nullable: true },
              hookLabelTop: { type: Type.STRING, nullable: true },
              filterPreset: { type: Type.STRING, nullable: true },
              videoSpeed: { type: Type.NUMBER, nullable: true },
              generateSubtitleLines: {
                type: Type.ARRAY,
                nullable: true,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    start: { type: Type.NUMBER },
                    end: { type: Type.NUMBER },
                    text: { type: Type.STRING },
                  },
                  required: ["start", "end", "text"],
                },
              },
            },
            required: ["summary"],
          },
        },
      });
      const parsed = safeJsonParse(resp.text || "{}");
      if (parsed && typeof parsed === "object") {
        plan = { ...plan, ...parsed };
        aiUsed = true;
      }
    } catch (aiErr: any) {
      console.warn("[MCP edit_project_by_prompt] Gemini fallback heuristic:", aiErr?.message || aiErr);
    }
  }

  const appliedChanges: string[] = [];

  if (typeof plan.trimStartSec === "number" && typeof plan.trimEndSec === "number" && plan.trimEndSec > plan.trimStartSec + 0.5) {
    primaryClip.start_sec = Math.max(0, Math.round(plan.trimStartSec * 100) / 100);
    primaryClip.end_sec = Math.round(plan.trimEndSec * 100) / 100;
    const dur = Math.max(0.5, primaryClip.end_sec - primaryClip.start_sec);
    primaryClip.videoSegments = [
      {
        id: `seg_${crypto.randomBytes(5).toString("hex")}`,
        timelineStart: 0,
        timelineEnd: dur,
        sourceStart: primaryClip.start_sec,
        sourceEnd: primaryClip.end_sec,
        scale: primaryClip.scale || 1,
        offsetX: primaryClip.offsetX || 0,
        offsetY: primaryClip.offsetY || 0,
        cropRect: primaryClip.cropRect || null,
      },
    ];
    appliedChanges.push(`Potong segmen ${primaryClip.start_sec}s–${primaryClip.end_sec}s`);
  }

  if (plan.aspectRatio && (VALID_ASPECT_RATIOS as readonly string[]).includes(plan.aspectRatio)) {
    primaryClip.aspectRatio = plan.aspectRatio;
    primaryClip.cropAspectRatio = plan.aspectRatio;
    primaryClip.autoReframe = {
      ...(primaryClip.autoReframe || {}),
      aspectRatio: plan.aspectRatio,
    };
    appliedChanges.push(`Rasio ${plan.aspectRatio}`);
  }

  if (plan.fitMode && ["normal", "blur", "crop"].includes(plan.fitMode)) {
    primaryClip.fitMode = plan.fitMode;
    appliedChanges.push(`Mode bingkai ${plan.fitMode}`);
  }

  if (plan.enableAutoReframe === true) {
    primaryClip.autoReframe = {
      ...(primaryClip.autoReframe || {}),
      enabled: true,
      mode: "speaker",
      aspectRatio: primaryClip.cropAspectRatio || primaryClip.aspectRatio || "9:16",
    };
    appliedChanges.push("Fokus pembicara (Auto-Reframe) aktif");
  }

  if (plan.subtitleStyle) {
    const mappedStyle = mapSubtitleStyleInput(plan.subtitleStyle);
    primaryClip.style = mappedStyle;
    appliedChanges.push(`Gaya subtitle ${mappedStyle}`);
  }

  if (Array.isArray(plan.generateSubtitleLines) && plan.generateSubtitleLines.length > 0) {
    primaryClip.subtitles = plan.generateSubtitleLines
      .filter((l) => l && typeof l.text === "string" && l.text.trim())
      .slice(0, 60)
      .map((l, i) => ({
        id: `sub_ai_${Date.now()}_${i}`,
        start: Math.max(0, Number(l.start) || i * 2.5),
        end: Math.max((Number(l.start) || i * 2.5) + 0.8, Number(l.end) || (i * 2.5 + 2.2)),
        text: l.text.trim(),
      }));
    appliedChanges.push(`${primaryClip.subtitles.length} baris subtitle diperbarui`);
  }

  if (plan.addHookTitle && String(plan.addHookTitle).trim()) {
    const totalDur = Math.max(4, Number(primaryClip.end_sec) - Number(primaryClip.start_sec));
    const overlay = buildKutipPutihOverlay(String(plan.addHookTitle), totalDur, plan.hookLabelTop || undefined);
    primaryClip.hookOverlays = [overlay, ...primaryClip.hookOverlays.filter((h: any) => h?.template !== "kutip_putih")];
    primaryClip.hook_headline = String(plan.addHookTitle).trim();
    appliedChanges.push(`Judul atas Kutip Putih: "${overlay.text}"`);
  }

  if (plan.filterPreset && (VALID_FILTERS as readonly string[]).includes(plan.filterPreset)) {
    primaryClip.filterPreset = plan.filterPreset;
    appliedChanges.push(`Filter ${plan.filterPreset}`);
  }

  if (typeof plan.videoSpeed === "number" && Number.isFinite(plan.videoSpeed)) {
    const clampedSpeed = Math.max(0.5, Math.min(2.0, Math.round(plan.videoSpeed * 100) / 100));
    primaryClip.videoSpeed = clampedSpeed;
    appliedChanges.push(`Kecepatan ${clampedSpeed}x`);
  }

  primaryClip._editorFramingInitialized = true;
  primaryClip._referenceFramingLocked = true;
  primaryClip.editedByAi = true;

  const updatedClips = [primaryClip, ...rawClips.slice(1)];
  const nextData = {
    ...data,
    updatedFrom: "MCP",
    lastAiEditPrompt: prompt,
    lastAiEditSummary: plan.summary,
    activeClip: primaryClip,
    clips: updatedClips,
  };
  const nextJson = JSON.stringify(nextData);
  const sizeBytes = Buffer.byteLength(nextJson, "utf8");

  const saved = await upsertProject({
    id: project.id,
    userId: user.id,
    title: project.title,
    dataJson: nextJson,
    mediaUrl: project.media_url,
    status: "Siap Diekspor",
    editedByAi: true,
    sizeBytes,
  });

  if (aiUsed || appliedChanges.length > 0) {
    await incrementUserDailyAiCredits(user.id);
  }
  await recomputeUserStorage(user.id);
  const freshAfter = await getUserById(user.id);

  return {
    projectId: saved.id,
    title: saved.title,
    status: saved.status,
    editedByAi: saved.edited_by_ai,
    summary: plan.summary,
    appliedChanges,
    quotaUsedToday: freshAfter ? Number(freshAfter.daily_ai_credits) : undefined,
    quotaLimitToday: freshAfter ? Number(freshAfter.daily_ai_limit) : undefined,
    message: `Proyek "${saved.title}" selesai diedit oleh AI dan berstatus Siap Diekspor. Buka ClipA Studio -> My Projects untuk langsung mengunduh .MP4.`,
  };
}

function setMcpCorsHeaders(req: any, res: any): void {
  const origin = typeof req.headers?.origin === "string" ? req.headers.origin.trim() : "";
  if (origin && /^https?:\/\//i.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Accept");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}

async function processJsonRpcMessage(user: UserRecord, msg: any): Promise<any | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Format permintaan JSON-RPC 2.0 tidak valid." },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;
  const { method, params, id } = msg;

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "clipa-studio-mcp",
          version: "1.0.0",
        },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === "tools/call") {
    const toolName = String(params?.name || "").trim();
    const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      let resultObj: any;
      if (toolName === "list_projects") {
        resultObj = await handleListProjects(user);
      } else if (toolName === "get_project_timeline") {
        resultObj = await handleGetProjectTimeline(user, toolArgs);
      } else if (toolName === "create_clip_project") {
        resultObj = await handleCreateClipProject(user, toolArgs);
      } else if (toolName === "edit_project_by_prompt") {
        resultObj = await handleEditProjectByPrompt(user, toolArgs);
      } else {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Tool MCP "${toolName}" tidak ditemukan.` },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(resultObj, null, 2) }],
          isError: false,
        },
      };
    } catch (toolErr: any) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: toolErr?.message || "Gagal menjalankan perintah MCP." }],
          isError: true,
        },
      };
    }
  }

  if (!hasId) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Metode MCP "${method}" tidak didukung.` },
  };
}

export default async function handler(req: any, res: any) {
  setMcpCorsHeaders(req, res);

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const token = extractMcpToken(req);
  if (!token) {
    return res.status(401).json({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32001,
        message: "Token MCP tidak ditemukan. Sertakan ?token=<mcpToken> atau header Authorization: Bearer <mcpToken>.",
      },
    });
  }

  const user = await getUserByMcpToken(token);
  if (!user) {
    return res.status(401).json({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32001,
        message: "Token MCP tidak valid atau telah dibuat ulang.",
      },
    });
  }

  // Streamable HTTP GET (SSE channel or status check)
  if (req.method === "GET") {
    const accept = String(req.headers?.accept || "");
    if (accept.includes("text/event-stream")) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.write(`event: ready\ndata: ${JSON.stringify({ server: "clipa-studio-mcp", version: "1.0.0", user: user.name })}\n\n`);
      const keepAlive = setInterval(() => {
        try {
          res.write(`: ping ${Date.now()}\n\n`);
        } catch {
          clearInterval(keepAlive);
        }
      }, 25000);
      req.on("close", () => clearInterval(keepAlive));
      return;
    }
    return res.status(200).json({
      ok: true,
      server: "clipa-studio-mcp",
      version: "1.0.0",
      transport: "streamable-http",
      tools: MCP_TOOLS.map((t) => t.name),
      account: user.name,
    });
  }

  if (req.method === "POST") {
    const body = req.body;
    if (Array.isArray(body)) {
      const responses = (await Promise.all(body.map((item) => processJsonRpcMessage(user, item)))).filter(
        (r) => r !== null
      );
      if (responses.length === 0) return res.status(202).end();
      return res.status(200).json(responses);
    }

    const single = await processJsonRpcMessage(user, body);
    if (single === null) {
      return res.status(202).end();
    }
    return res.status(200).json(single);
  }

  return res.status(405).json({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Metode HTTP tidak didukung." },
  });
}

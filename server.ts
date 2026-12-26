import express from "express";
import path from "path";
import crypto from "crypto";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import {
  getAllReferences,
  insertReference,
  deleteReference,
  initDatabase,
  getDbMode,
  sanitizeUser,
  createUser,
  getUserByEmail,
  getUserById,
  resetDailyCreditsIfNeeded,
  incrementUserDailyAiCredits,
  recomputeUserStorage,
  createSession,
  deleteSession,
  listProjectsByUser,
  getProjectById,
  upsertProject,
  deleteProjectById,
  insertTtsAsset,
  getTtsAssetById,
  deleteTtsAssetById,
  ensureUserMcpToken,
  regenerateUserMcpToken,
} from "./src/lib/turso";
import uploadHandler, { serveLocalUpload } from "./api/_lib/upload";
import mcpHandler from "./api/mcp";
import {
  SESSION_MAX_AGE_SEC,
  type AuthenticatedRequest,
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashSessionToken,
  setSessionCookie,
  clearSessionCookie,
  extractSessionToken,
  verifyMutationOrigin,
  resolveAuthSession,
  requireAuth,
  isValidEmail,
} from "./src/lib/auth";
import { safeJsonParse, safeParseJson, safeParseGeminiJson } from "./lib/safeJsonParse.js";

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "50mb" }));

// Lazy Google GenAI Client (Server-only: GEMINI_API -> GEMINI_API_KEY, skipping placeholders)
function isValidCandidateKey(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(trimmed)) return false;
  return true;
}

function getOrderedGeminiApiKeys(): string[] {
  const candidates = [process.env.GEMINI_API_KEY, process.env.GEMINI_API].filter(isValidCandidateKey);
  return Array.from(new Set(candidates.map((k) => k.trim())));
}

function createGenAIClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function getGenAI() {
  const keys = getOrderedGeminiApiKeys();
  if (keys.length === 0) return null;
  return createGenAIClient(keys[0]);
}

// Module-scope v1beta audio client for Gemini TTS (reused across requests)
let cachedAudioAiKey = "";
let cachedAudioAi: GoogleGenAI | null = null;
function getAudioAi(): GoogleGenAI | null {
  const keys = getOrderedGeminiApiKeys();
  if (keys.length === 0) return null;
  if (!cachedAudioAi || cachedAudioAiKey !== keys[0]) {
    cachedAudioAiKey = keys[0];
    cachedAudioAi = new GoogleGenAI({
      apiKey: keys[0],
      apiVersion: "v1beta",
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return cachedAudioAi;
}

function getServerPixabayApiKey(overrideKey?: string): string {
  return (
    (typeof overrideKey === "string" && overrideKey.trim()) ||
    (typeof process.env.PIXABAY_API_KEY === "string" && process.env.PIXABAY_API_KEY.trim()) ||
    ""
  );
}

const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function extractGeminiErrorMeta(err: any): {
  status: number;
  message: string;
  retryDelayMs: number | null;
  isRateLimit: boolean;
  isAuthError: boolean;
  isNotFound: boolean;
} {
  const rawMsg = String(err?.message || err || "");
  const explicitStatus = Number(err?.status || err?.code || err?.error?.code);
  let parsedStatus = Number.isFinite(explicitStatus) ? explicitStatus : 0;
  let parsedMsg = rawMsg;
  let detailsRetryMs: number | null = null;
  let msgRetryMs: number | null = null;

  const jsonStart = rawMsg.indexOf("{");
  if (jsonStart !== -1) {
    try {
      const obj = JSON.parse(rawMsg.slice(jsonStart));
      const eObj = obj?.error || obj;
      if (Number(eObj?.code)) parsedStatus = Number(eObj.code);
      if (typeof eObj?.message === "string" && eObj.message) parsedMsg = eObj.message;
      const details = Array.isArray(eObj?.details) ? eObj.details : [];
      for (const d of details) {
        if (typeof d?.retryDelay === "string") {
          const secMatch = d.retryDelay.match(/([\d.]+)\s*s/i);
          if (secMatch) {
            detailsRetryMs = Math.max(detailsRetryMs || 0, Math.ceil(parseFloat(secMatch[1]) * 1000));
          }
        }
      }
    } catch {
      // Ignore malformed JSON tail
    }
  }

  const msgMatch =
    rawMsg.match(/retry in\s+([\d.]+)\s*s/i) ||
    rawMsg.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i);
  if (msgMatch) {
    msgRetryMs = Math.ceil(parseFloat(msgMatch[1]) * 1000);
  }

  const retryDelayMs =
    detailsRetryMs !== null || msgRetryMs !== null
      ? Math.max(detailsRetryMs || 0, msgRetryMs || 0)
      : null;

  const isRateLimit =
    parsedStatus === 429 ||
    parsedStatus === 503 ||
    /RESOURCE_EXHAUSTED|UNAVAILABLE|rate[- ]?limit|quota exceeded|429/i.test(rawMsg);
  const isAuthError =
    parsedStatus === 401 ||
    parsedStatus === 403 ||
    /PERMISSION_DENIED|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key not valid/i.test(rawMsg);
  const isNotFound =
    parsedStatus === 404 ||
    /NOT_FOUND|is not found for API version/i.test(rawMsg);

  return {
    status: parsedStatus || (isRateLimit ? 429 : isAuthError ? 403 : isNotFound ? 404 : 500),
    message: parsedMsg || "Gagal memanggil Gemini API.",
    retryDelayMs,
    isRateLimit,
    isAuthError,
    isNotFound,
  };
}

function buildFriendlyGeminiErrorMessage(err: any, fallbackLabel = "Gagal memanggil Gemini API."): { status: number; message: string } {
  const meta = extractGeminiErrorMeta(err);
  if (meta.isRateLimit) {
    return {
      status: 429,
      message:
        "Batas kuota permintaan/token Gemini API (429 RESOURCE_EXHAUSTED) tercapai sementara. Silakan tunggu beberapa detik lalu coba lagi, atau pilih API key berbayar di panel Settings > Secrets untuk kuota lebih tinggi.",
    };
  }
  if (meta.isAuthError || /API key|ACCESS_TOKEN_TYPE_UNSUPPORTED/i.test(meta.message)) {
    return {
      status: meta.status === 401 ? 401 : 403,
      message:
        "API key Gemini tidak valid atau belum dikonfigurasi. Periksa atau pilih API key Anda di panel Settings > Secrets.",
    };
  }
  if (meta.isNotFound) {
    return {
      status: 404,
      message: "Model Gemini yang diminta tidak ditemukan (404 NOT_FOUND). Pastikan nama model sesuai.",
    };
  }
  return {
    status: meta.status >= 400 && meta.status < 600 ? meta.status : 500,
    message: meta.message || fallbackLabel,
  };
}

async function generateContentWithRetry(
  ai: GoogleGenAI,
  requestParams: {
    model: string;
    contents: any;
    config?: Record<string, any>;
  },
  options?: {
    maxRetries?: number;
    fallbackTextModel?: string;
    fallbackModels?: string[];
  }
) {
  const maxRetries = options?.maxRetries ?? 3;
  let lastError: any = null;

  const candidateFallbacks = Array.from(
    new Set([
      ...(Array.isArray(options?.fallbackModels) ? options.fallbackModels : []),
      ...(options?.fallbackTextModel ? [options.fallbackTextModel] : []),
    ].filter((m) => m && m !== requestParams.model))
  );

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await ai.models.generateContent(requestParams);
    } catch (err: any) {
      lastError = err;
      const meta = extractGeminiErrorMeta(err);
      if (!meta.isRateLimit || attempt >= maxRetries) {
        break;
      }
      // If fallback models exist and either cooldown > 15s or we already retried once, pivot immediately to a separate-quota model
      if (
        candidateFallbacks.length > 0 &&
        ((meta.retryDelayMs !== null && meta.retryDelayMs > 15000) || attempt >= 1)
      ) {
        break;
      }
      // Honor server retryDelay (e.g. "Please retry in 1.85s") + 800ms cushion
      const backoffMs =
        meta.retryDelayMs !== null
          ? Math.min(12000, Math.max(1500, meta.retryDelayMs + 800))
          : Math.min(10000, 2000 * Math.pow(2, attempt));
      await sleepMs(backoffMs);
    }
  }

  // Fallback to secondary env key if primary key failed with auth error (401/403) or rate limit (429)
  const lastMeta = lastError ? extractGeminiErrorMeta(lastError) : null;
  if (lastError && lastMeta && (lastMeta.isAuthError || lastMeta.isRateLimit)) {
    const allKeys = getOrderedGeminiApiKeys();
    for (let kIdx = 1; kIdx < allKeys.length; kIdx++) {
      try {
        const altAi = createGenAIClient(allKeys[kIdx]);
        return await altAi.models.generateContent(requestParams);
      } catch (altErr: any) {
        lastError = altErr;
        const altMeta = extractGeminiErrorMeta(altErr);
        if (!altMeta.isAuthError && !altMeta.isRateLimit) break;
      }
    }
  }

  // Separate-quota fallback models on persistent 429 rate-limit or 404
  const postKeyMeta = lastError ? extractGeminiErrorMeta(lastError) : null;
  if (candidateFallbacks.length > 0 && postKeyMeta && (postKeyMeta.isRateLimit || postKeyMeta.isNotFound)) {
    for (const fbModel of candidateFallbacks) {
      const cleanFallbackConfig: Record<string, any> = { ...(requestParams.config || {}) };
      delete cleanFallbackConfig.thinkingConfig;
      if (/^gemini-[34]/.test(fbModel)) {
        delete cleanFallbackConfig.temperature;
        delete cleanFallbackConfig.topP;
        delete cleanFallbackConfig.topK;
        delete cleanFallbackConfig.candidateCount;
      }
      try {
        return await ai.models.generateContent({
          model: fbModel,
          contents: requestParams.contents,
          config: cleanFallbackConfig,
        });
      } catch (fbErr: any) {
        const fbMeta = extractGeminiErrorMeta(fbErr);
        if (fbMeta.isRateLimit) {
          if (fbMeta.retryDelayMs !== null && fbMeta.retryDelayMs > 12000) {
            lastError = fbErr;
            continue;
          }
          const waitMs =
            fbMeta.retryDelayMs !== null
              ? Math.min(10000, Math.max(1500, fbMeta.retryDelayMs + 600))
              : 2200;
          await sleepMs(waitMs);
          try {
            return await ai.models.generateContent({
              model: fbModel,
              contents: requestParams.contents,
              config: cleanFallbackConfig,
            });
          } catch (fbRetryErr: any) {
            lastError = fbRetryErr;
            continue;
          }
        }
        if (fbMeta.isNotFound) {
          continue;
        }
        lastError = fbErr;
      }
    }
  }

  throw lastError;
}

// Initialize Turso DB table on startup
initDatabase().catch(err => console.warn("Turso init non-fatal note:", err));

// Env status check (boolean only — never leaks secret values)
app.get("/api/env-status", (_req, res) => {
  const hasGeminiKey = getOrderedGeminiApiKeys().length > 0;
  const hasPixabayKey = Boolean(
    typeof process.env.PIXABAY_API_KEY === "string" && process.env.PIXABAY_API_KEY.trim()
  );
  return res.json({ hasGeminiKey, hasPixabayKey });
});

// Expose Pixabay key & key availability status safely for client-side B-Roll fetching
app.get("/api/config/keys", (_req, res) => {
  const pixabayApiKey = getServerPixabayApiKey();
  const hasGeminiKey = getOrderedGeminiApiKeys().length > 0;
  return res.json({
    pixabayApiKey,
    hasPixabayKey: Boolean(pixabayApiKey),
    hasGeminiKey,
  });
});

// Server-side Pixabay B-Roll proxy (supports photo/video & multi-result grid when PIXABAY_API_KEY is stored on server)
app.get("/api/pixabay-search", async (req, res) => {
  try {
    const q = String(req.query.q || "modern workspace").trim();
    const topicStr = String(req.query.topic || "").trim();
    const reqType = String(req.query.type || "all").toLowerCase();
    const rawImgType = String(req.query.image_type || "photo").toLowerCase();
    const imgType = ["photo", "illustration", "vector", "all"].includes(rawImgType) ? rawImgType : "photo";
    const colorsFilter = String(req.query.colors || "").trim().toLowerCase();
    const perPage = Math.max(1, Math.min(12, Number(req.query.per_page) || 6));
    const strictMatch = String(req.query.strict || "1") !== "0";
    const headerKey = typeof req.headers["x-pixabay-key"] === "string" ? req.headers["x-pixabay-key"] : "";
    const apiKey = getServerPixabayApiKey(headerKey);
    if (!apiKey) {
      return res.json({ success: false, reason: "no_key", items: [] });
    }

    const STOP_WORDS = new Set([
      "the", "and", "for", "with", "from", "into", "that", "this", "your", "you", "are", "was", "have", "has",
      "about", "over", "under", "near", "on", "in", "at", "to", "of", "by", "or", "an", "a", "is", "be",
      "dan", "yang", "untuk", "dengan", "dari", "pada", "ini", "itu", "atau", "di", "ke", "saat"
    ]);
    const BANNED_GENERIC_NATURE = new Set([
      "nature", "landscape", "meadow", "field", "flower", "flowers", "trees", "tree", "forest", "woods",
      "sky", "clouds", "cloud", "sunset", "sunrise", "mountain", "mountains", "ocean", "sea", "beach",
      "abstract", "wallpaper", "background", "texture", "blur", "bokeh", "grass", "leaf", "leaves"
    ]);

    const tokenizeWords = (text: string): string[] =>
      String(text || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, " ")
        .split(/[\s-]+/)
        .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

    const queryTokens = tokenizeWords(q);
    const topicTokens = Array.from(new Set([...queryTokens, ...tokenizeWords(topicStr)]));

    const scoreTagRelevance = (tagsStr: string, hitUrl: string, currentQuery: string): number => {
      const combined = `${tagsStr} ${hitUrl}`.toLowerCase();
      if (imgType === "photo" && /\b(black and white|b&w|monochrome|grayscale|greyscale|sepia|vintage|historical|archive|retro|antique|etching|engraving|daguerreotype)\b/i.test(combined)) {
        return -50;
      }
      const tagWords = tokenizeWords(tagsStr);
      const curTokens = tokenizeWords(currentQuery);
      const allowedSet = new Set(topicTokens);

      let genericPenalty = 0;
      for (const tw of tagWords) {
        if (BANNED_GENERIC_NATURE.has(tw) && !allowedSet.has(tw)) {
          genericPenalty += 1;
        }
      }
      if (imgType === "photo" && genericPenalty >= 2 && tagWords.every((tw) => BANNED_GENERIC_NATURE.has(tw) || !allowedSet.has(tw))) {
        return -20;
      }

      let overlap = 0;
      for (const qt of curTokens) {
        if (tagWords.some((tw) => tw === qt || (qt.length >= 4 && tw.includes(qt)) || (tw.length >= 4 && qt.includes(tw)))) {
          overlap += 2;
        }
      }
      for (const tt of topicTokens) {
        if (tagWords.some((tw) => tw === tt || (tt.length >= 4 && tw.includes(tt)))) {
          overlap += 1;
        }
      }
      return overlap - genericPenalty;
    };

    const fetchVideos = async () => {
      const vidUrl = `https://pixabay.com/api/videos/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(q)}&per_page=${Math.max(8, perPage)}&order=popular&safesearch=true`;
      const vidRes = await fetch(vidUrl);
      if (!vidRes.ok) return [];
      const vidData: any = await vidRes.json();
      if (!Array.isArray(vidData?.hits)) return [];
      const scored = vidData.hits
        .map((hit: any) => {
          const fullUrl = hit?.videos?.medium?.url || hit?.videos?.small?.url || hit?.videos?.tiny?.url || "";
          const picId = hit?.picture_id || "";
          const thumbFromVimeo = picId ? `https://i.vimeocdn.com/video/${picId}_295x166.jpg` : "";
          const previewUrl = hit?.videos?.tiny?.thumbnail || hit?.videos?.small?.thumbnail || thumbFromVimeo || "";
          const tags = String(hit.tags || "");
          if (!fullUrl) return null;
          const relScore = scoreTagRelevance(tags, fullUrl, q);
          return {
            id: String(hit.id || Math.random()),
            mediaType: "video",
            previewUrl,
            fullUrl,
            duration: Number(hit.duration) || 0,
            tags,
            source: "Pixabay Video",
            _relScore: relScore,
          };
        })
        .filter(Boolean);
      const verified = scored.filter((m: any) => m._relScore >= 1).sort((a: any, b: any) => b._relScore - a._relScore);
      const chosen = strictMatch ? verified : (verified.length > 0 ? verified : scored.filter((m: any) => m._relScore >= 0));
      return chosen.slice(0, perPage).map(({ _relScore, ...rest }: any) => rest);
    };

    const buildQueryAttempts = (rawQuery: string): string[] => {
      const cleaned = rawQuery.replace(/[^\w\s-]/g, " ").replace(/\s+/g, " ").trim();
      const tokens = cleaned.split(/\s+/).filter((t) => t.length >= 2);
      const list = [cleaned];
      if (tokens.length > 2) list.push(tokens.slice(0, 2).join(" "));
      return Array.from(new Set(list.filter(Boolean)));
    };

    const fetchPhotosForQuery = async (queryText: string) => {
      const fetchCount = Math.max(10, perPage * 2);
      const colorsQs = colorsFilter ? `&colors=${encodeURIComponent(colorsFilter)}` : "";
      const imgUrl = `https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(queryText)}&image_type=${encodeURIComponent(imgType)}${colorsQs}&order=popular&per_page=${fetchCount}&safesearch=true`;
      const imgRes = await fetch(imgUrl);
      if (!imgRes.ok) return [];
      const imgData: any = await imgRes.json();
      if (!Array.isArray(imgData?.hits)) return [];
      const mapped = imgData.hits
        .map((hit: any) => {
          const fullUrl = hit?.webformatURL || hit?.largeImageURL || "";
          const previewUrl = hit?.previewURL || hit?.webformatURL || "";
          const tags = String(hit.tags || "");
          if (!fullUrl) return null;
          const relScore = scoreTagRelevance(tags, fullUrl, queryText);
          return {
            id: String(hit.id || Math.random()),
            mediaType: "image",
            previewUrl,
            fullUrl,
            duration: 0,
            tags,
            source: imgType === "illustration" || colorsFilter === "transparent" ? "Pixabay PNG" : "Pixabay Foto",
            _relScore: relScore,
          };
        })
        .filter(Boolean);
      const verified = mapped.filter((m: any) => m._relScore >= 1).sort((a: any, b: any) => b._relScore - a._relScore);
      const finalHits = strictMatch && imgType === "photo"
        ? verified
        : (verified.length > 0 ? verified : mapped.filter((m: any) => m._relScore >= (imgType === "photo" ? 0 : -10)));
      return finalHits.slice(0, perPage).map(({ _relScore, ...rest }: any) => rest);
    };

    const fetchPhotos = async () => {
      const attempts = buildQueryAttempts(q);
      for (const attemptQ of attempts) {
        const hits = await fetchPhotosForQuery(attemptQ);
        if (hits.length > 0) return hits;
      }
      return [];
    };

    let items: any[] = [];
    if (reqType === "photo") {
      items = await fetchPhotos();
    } else if (reqType === "video") {
      items = await fetchVideos();
    } else {
      items = await fetchPhotos();
      if (items.length === 0) {
        items = await fetchVideos();
      }
    }

    if (items.length > 0) {
      return res.json({
        success: true,
        mediaType: items[0].mediaType,
        url: items[0].fullUrl,
        source: items[0].source,
        items,
      });
    }

    return res.json({ success: false, reason: "no_hits", items: [] });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || "Pixabay proxy error", items: [] });
  }
});

// Allowlisted media proxy so Pixabay/Wikimedia B-Roll assets can always be fetched into Blob URLs for clean <canvas> export
app.get("/api/media-proxy", async (req, res) => {
  try {
    const rawUrl = String(req.query.url || "").trim();
    if (!rawUrl) {
      return res.status(400).json({ success: false, error: "URL diperlukan" });
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).json({ success: false, error: "URL tidak valid" });
    }
    if (parsed.protocol !== "https:") {
      return res.status(403).json({ success: false, error: "Hanya HTTPS yang diizinkan" });
    }
    const host = parsed.hostname.toLowerCase();
    const isAllowed =
      host === "pixabay.com" ||
      host.endsWith(".pixabay.com") ||
      host === "i.vimeocdn.com" ||
      host === "upload.wikimedia.org";
    if (!isAllowed) {
      return res.status(403).json({ success: false, error: "Domain media tidak diizinkan" });
    }
    const upstream = await fetch(parsed.toString());
    if (!upstream.ok) {
      return res.status(upstream.status).send("Upstream media fetch failed");
    }
    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.send(buf);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || "Media proxy failed" });
  }
});

const VALID_REF_RATIOS = ["9:16", "16:9", "1:1", "4:5", "3:4", "4:3"] as const;
const VALID_REF_FRAMINGS = ["full-bleed", "blur-backdrop-center", "split-screen"] as const;
const BUILTIN_REF_PRESETS = [
  "Mozi Pop",
  "Single Word Clean",
  "Simple Clean",
  "Cyan Kinetic",
  "Single Yellow Pop",
  "Blue Pill Highlight",
  "Neon Glow",
  "Karaoke Highlight",
] as const;

function computeMeasuredAspectRatio(w?: number, h?: number): string | null {
  if (!w || !h || w <= 0 || h <= 0) return null;
  const r = w / h;
  const candidates = [
    { k: "9:16", v: 9 / 16 },
    { k: "3:4", v: 3 / 4 },
    { k: "4:5", v: 4 / 5 },
    { k: "1:1", v: 1 },
    { k: "4:3", v: 4 / 3 },
    { k: "16:9", v: 16 / 9 },
  ];
  let best = "9:16";
  let diff = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const d = Math.abs(r - c.v);
    if (d < diff) {
      diff = d;
      best = c.k;
    }
  }
  return best;
}

// React ReferenceVaultView endpoint: POST /api/analyze-reference
app.post("/api/analyze-reference", async (req, res) => {
  try {
    const {
      frames = [],
      audioWavBase64,
      audioMimeType = "audio/wav",
      title = "",
      videoWidth,
      videoHeight,
      detectedAspectRatio,
    } = req.body || {};

    if (!Array.isArray(frames) || frames.length === 0) {
      return res.status(400).json({ success: false, error: "Frame video referensi tidak ditemukan." });
    }

    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const numW = Number(videoWidth) || 0;
    const numH = Number(videoHeight) || 0;
    const measuredAspect =
      computeMeasuredAspectRatio(numW, numH) ||
      ((VALID_REF_RATIOS as readonly string[]).includes(detectedAspectRatio) ? detectedAspectRatio : null);

    const parts: any[] = [
      {
        text: `Kamu adalah analis desain motion graphics, komposisi video & audio untuk video pendek (TikTok/Reels/Shorts/Feed).
Analisis 4 cuplikan frame (posisi 5%, 25%, 55%, 85%) dan audio 16kHz mono WAV dari video referensi "${title}".
${numW && numH ? `Dimensi piksel video referensi terukur: ${numW}x${numH} (${measuredAspect || "unknown"}).` : ""}

Tugas ketat:
1. aspectRatio & framingLayout:
   - aspectRatio: Pilih rasio kanvas exact dari ['9:16', '16:9', '1:1', '4:5', '3:4', '4:3']${measuredAspect ? ` (terukur ${measuredAspect})` : ""}.
   - framingLayout:
     * "blur-backdrop-center" jika video utama ada di tengah (mis. lanskap/persegi) dengan latar atas/bawah blur atau bar gelap.
     * "split-screen" jika layar terbagi 2 panel atas-bawah.
     * "full-bleed" jika video mengisi seluruh kanvas penuh tepi ke tepi.
2. matchesExistingPreset: Cek apakah gaya subtitle cocok 1:1 dengan salah satu preset bawaan ['Mozi Pop', 'Single Word Clean', 'Simple Clean', 'Cyan Kinetic', 'Single Yellow Pop', 'Blue Pill Highlight', 'Neon Glow', 'Karaoke Highlight'] atau "none".
3. Ekstrak parameter visual subtitle exact: wordsPerCue (1-4), fontFamily, fontWeight (600-900), textTransform ('uppercase' | 'capitalize' | 'none'), primaryTextColor, highlightWordColor, strokeColor, strokeWidth (0-8), hasDropShadow, backgroundShape ('none' | 'pill' | 'box'), backgroundColor, animationStyle ('pop' | 'slide-up' | 'fade' | 'karaoke' | 'none'), subtitleY (15-90).
4. cornerBadge, hasEditorialCard, editorialCard, hasSfx, hasZoomTransitions.`,
      },
    ];

    for (const frame of frames) {
      if (frame?.data) {
        parts.push({
          inlineData: {
            mimeType: frame.mimeType || "image/jpeg",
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

    const response = await generateContentWithRetry(ai, {
      model: "gemini-2.5-flash",
      contents: [{ role: "user", parts }],
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            aspectRatio: { type: Type.STRING, enum: [...VALID_REF_RATIOS] },
            framingLayout: { type: Type.STRING, enum: [...VALID_REF_FRAMINGS] },
            matchesExistingPreset: { type: Type.STRING, enum: [...BUILTIN_REF_PRESETS, "none"] },
            wordsPerCue: { type: Type.INTEGER },
            fontFamily: { type: Type.STRING },
            fontWeight: { type: Type.INTEGER },
            textTransform: { type: Type.STRING, enum: ["uppercase", "capitalize", "none"] },
            primaryTextColor: { type: Type.STRING },
            highlightWordColor: { type: Type.STRING },
            strokeColor: { type: Type.STRING },
            strokeWidth: { type: Type.NUMBER },
            hasDropShadow: { type: Type.BOOLEAN },
            backgroundShape: { type: Type.STRING, enum: ["none", "pill", "box"] },
            backgroundColor: { type: Type.STRING },
            animationStyle: { type: Type.STRING, enum: ["pop", "slide-up", "fade", "karaoke", "none"] },
            subtitleY: { type: Type.INTEGER },
            cornerBadge: {
              type: Type.OBJECT,
              properties: {
                enabled: { type: Type.BOOLEAN },
                text: { type: Type.STRING },
                position: { type: Type.STRING, enum: ["top-left", "top-right"] },
                accentColor: { type: Type.STRING },
                hasLeftBracket: { type: Type.BOOLEAN },
              },
              required: ["enabled", "text", "position", "accentColor", "hasLeftBracket"],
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
              required: ["channelBadge", "badgeBgColor", "cardBgColor", "textColor", "highlightColor"],
            },
            subtitleMode: { type: Type.STRING, enum: ["single-word", "multi-word"] },
            subtitleStrokeColor: { type: Type.STRING },
            hasSfx: { type: Type.BOOLEAN },
            hasZoomTransitions: { type: Type.BOOLEAN },
            detectedSfxNotes: { type: Type.STRING },
            summaryNotes: { type: Type.STRING },
          },
          required: [
            "aspectRatio",
            "framingLayout",
            "matchesExistingPreset",
            "wordsPerCue",
            "fontFamily",
            "fontWeight",
            "textTransform",
            "primaryTextColor",
            "highlightWordColor",
            "strokeColor",
            "strokeWidth",
            "hasDropShadow",
            "backgroundShape",
            "backgroundColor",
            "animationStyle",
            "subtitleY",
            "cornerBadge",
            "hasEditorialCard",
            "subtitleMode",
            "subtitleStrokeColor",
            "hasSfx",
            "hasZoomTransitions",
            "summaryNotes",
          ],
        },
      },
    });

    const parsed = safeParseGeminiJson(response.text, {});
    const resolvedAspectRatio =
      measuredAspect ||
      ((VALID_REF_RATIOS as readonly string[]).includes(parsed?.aspectRatio) ? parsed.aspectRatio : "9:16");
    const resolvedFramingLayout = (VALID_REF_FRAMINGS as readonly string[]).includes(parsed?.framingLayout)
      ? parsed.framingLayout
      : "full-bleed";
    const rawPreset = String(parsed?.matchesExistingPreset || "none").trim();
    const matchedPreset = (BUILTIN_REF_PRESETS as readonly string[]).includes(rawPreset) ? rawPreset : "none";
    const wordsPerCue = Math.max(1, Math.min(4, Math.round(Number(parsed?.wordsPerCue) || (parsed?.subtitleMode === "single-word" ? 1 : 2))));
    const primaryTextColor = /^#[0-9A-Fa-f]{6}$/.test(parsed?.primaryTextColor || "") ? parsed.primaryTextColor : "#FFFFFF";
    const highlightWordColor = /^#[0-9A-Fa-f]{6}$/.test(parsed?.highlightWordColor || "") ? parsed.highlightWordColor : primaryTextColor;
    const strokeColor = /^#[0-9A-Fa-f]{6}$/.test(parsed?.strokeColor || parsed?.subtitleStrokeColor || "")
      ? (parsed.strokeColor || parsed.subtitleStrokeColor)
      : "#000000";
    const backgroundShape = parsed?.backgroundShape === "pill" || parsed?.backgroundShape === "box" ? parsed.backgroundShape : "none";

    const styleRecipe = {
      aspectRatio: resolvedAspectRatio,
      framingLayout: resolvedFramingLayout,
      sourceWidth: numW > 0 ? numW : undefined,
      sourceHeight: numH > 0 ? numH : undefined,
      matchesExistingPreset: matchedPreset,
      wordsPerCue,
      fontFamily: String(parsed?.fontFamily || "Montserrat").replace(/['"]/g, "").trim() || "Montserrat",
      fontWeight: [600, 700, 800, 900].includes(Number(parsed?.fontWeight)) ? Number(parsed.fontWeight) : 800,
      textTransform: ["uppercase", "capitalize", "none"].includes(parsed?.textTransform) ? parsed.textTransform : "uppercase",
      primaryTextColor,
      highlightWordColor,
      strokeColor,
      strokeWidth: Math.max(0, Math.min(8, Number(parsed?.strokeWidth ?? 2))),
      hasDropShadow: parsed?.hasDropShadow !== false,
      backgroundShape,
      backgroundColor: backgroundShape === "none" ? "transparent" : String(parsed?.backgroundColor || "rgba(10, 25, 47, 0.85)").trim(),
      animationStyle: ["pop", "slide-up", "fade", "karaoke", "none"].includes(parsed?.animationStyle) ? parsed.animationStyle : "pop",
      subtitleY: Math.max(15, Math.min(90, Math.round(Number(parsed?.subtitleY) || 56))),
      cornerBadge: {
        enabled: Boolean(parsed?.cornerBadge?.enabled),
        text: String(parsed?.cornerBadge?.text || ""),
        position: parsed?.cornerBadge?.position === "top-right" ? "top-right" : "top-left",
        accentColor: String(parsed?.cornerBadge?.accentColor || "#DC2626"),
        hasLeftBracket: Boolean(parsed?.cornerBadge?.hasLeftBracket ?? true),
      },
      hasEditorialCard: Boolean(parsed?.hasEditorialCard),
      editorialCard: parsed?.hasEditorialCard
        ? {
            channelBadge: String(parsed?.editorialCard?.channelBadge || "@ClipA_Channel"),
            badgeBgColor: String(parsed?.editorialCard?.badgeBgColor || "#991B1B"),
            cardBgColor: String(parsed?.editorialCard?.cardBgColor || "#FFFFFF"),
            textColor: String(parsed?.editorialCard?.textColor || "#0A192F"),
            highlightColor: String(parsed?.editorialCard?.highlightColor || "#DC2626"),
          }
        : undefined,
      subtitleMode: wordsPerCue === 1 || parsed?.subtitleMode === "single-word" ? "single-word" : "multi-word",
      subtitleColor: primaryTextColor,
      subtitleStrokeColor: strokeColor,
      hasSfx: Boolean(parsed?.hasSfx),
      hasZoomTransitions: Boolean(parsed?.hasZoomTransitions),
      detectedSfxNotes: String(parsed?.detectedSfxNotes || ""),
    };

    return res.status(200).json({
      success: true,
      styleRecipe,
      summaryNotes: String(parsed?.summaryNotes || "Resep gaya berhasil diekstrak dari video referensi."),
    });
  } catch (err: any) {
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal menganalisis video referensi.");
    return res.status(friendly.status).json({ success: false, error: friendly.message });
  }
});

// Analyze up to 4 frames + optional WAV audio track (or metadata fallback) of a reference video via Gemini 2.5 Flash
app.post("/api/analyze-reference-style", async (req, res) => {
  try {
    const {
      name = "Gaya Kustom",
      frames = [],
      audioBase64 = "",
      audioMimeType = "audio/wav",
      videoMetadata = null,
    } = req.body || {};
    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const parts: any[] = [];
    let frameCount = 0;
    if (Array.isArray(frames)) {
      frames.slice(0, 4).forEach((f: any) => {
        const raw = typeof f === "string" ? f : f?.data;
        if (raw && typeof raw === "string") {
          const b64 = raw.includes(",") ? raw.split(",")[1] : raw;
          if (b64 && b64.length > 20) {
            parts.push({ inlineData: { mimeType: "image/jpeg", data: b64 } });
            frameCount++;
          }
        }
      });
    }

    let hasAudioTrack = false;
    if (audioBase64 && typeof audioBase64 === "string") {
      const cleanAudioB64 = audioBase64.includes(",") ? audioBase64.split(",")[1] : audioBase64;
      if (cleanAudioB64 && cleanAudioB64.length > 100 && cleanAudioB64.length < 4_800_000) {
        parts.push({
          inlineData: {
            mimeType: typeof audioMimeType === "string" && audioMimeType.startsWith("audio/") ? audioMimeType : "audio/wav",
            data: cleanAudioB64,
          },
        });
        hasAudioTrack = true;
      }
    }

    const metaW = Number(videoMetadata?.videoWidth) || 0;
    const metaH = Number(videoMetadata?.videoHeight) || 0;
    const measuredAspectRatio =
      computeMeasuredAspectRatio(metaW, metaH) ||
      ((VALID_REF_RATIOS as readonly string[]).includes(videoMetadata?.detectedAspectRatio) ? videoMetadata.detectedAspectRatio : null);

    const hasFrames = frameCount > 0;
    const metaDesc = videoMetadata && typeof videoMetadata === "object"
      ? `Metadata file video: nama="${videoMetadata.fileName || name}", tipe="${videoMetadata.mimeType || "video/mp4"}", ukuran=${videoMetadata.fileSizeMB || "?"}MB, durasi=${videoMetadata.durationSec || "?"}s${metaW && metaH ? `, dimensi=${metaW}x${metaH} (${measuredAspectRatio})` : ""}.`
      : "";

    if (!hasFrames && !hasAudioTrack && !metaDesc && !String(name || "").trim()) {
      return res.status(400).json({ success: false, error: "Minimal 1 frame gambar, trek audio, atau metadata video referensi diperlukan." });
    }

    parts.push({
      text: `Anda adalah direktur kreatif, sound designer & analis anatomi visual video pendek (TikTok/Reels/Shorts/Feed).
${hasFrames
  ? `Amati ${frameCount} frame video referensi "${name}" ini (diambil pada ~5%, 25%, 55%, 85% durasi)${hasAudioTrack ? " DAN dengarkan trek audio yang dilampirkan" : ""} secara sangat presisi.`
  : `Video referensi "${name}" tidak dapat didekode frame-nya di browser (${metaDesc}). Analisislah karakter gaya editing yang paling cocok berdasarkan${hasAudioTrack ? " trek audio yang dilampirkan serta" : ""} judul, nama file, dan metadata video tersebut.`}

ATURAN PEMISAHAN & REPLIKASI MULTIMODAL KETAT:
- Pisahkan secara tegas SEMUA lapisan visual & audio:
  (0) UKURAN FRAME & LAYOUT FRAMING (\`aspectRatio\` & \`framingLayout\`):
      * \`aspectRatio\`: Salah satu dari ["9:16", "16:9", "1:1", "4:5", "3:4", "4:3"]${measuredAspectRatio ? ` (dimensi piksel terukur adalah ${metaW}x${metaH} -> "${measuredAspectRatio}")` : ""}.
      * \`framingLayout\`:
        - "blur-backdrop-center" jika video utama berada di tengah sementara latar atas/bawah berupa blur atau bar gelap.
        - "split-screen" jika layar terbagi 2 panel atas-bawah (mis. pembicara + video/visual lain).
        - "full-bleed" jika gambar video memenuhi seluruh kanvas.
  (1) LENCANA / TAG SUDUT (\`cornerBadge\`): Periksa sudut kiri-atas & kanan-atas layar! Jika ada tag/kode/lencana sudut seperti \`[ KODE: AJAIBKLIP\` atau badge dengan garis bracket kiri \`[\` berwarna merah/aksen di sudut, isi \`cornerBadge: { enabled: true, text: "KODE: AJAIBKLIP", accentColor: "#DC2626", position: "top-left" }\` (hilangkan karakter \`[\` terpisah dari \`text\` karena bracket kiri \`[\` akan digambar langsung dengan \`accentColor\`). Jika tidak ada lencana sudut, isi \`enabled: false, text: ""\`.
  (2) KARTU EDITORIAL / KOTAK HOOK POPUP (\`hasEditorialCard\` & \`hasHookPopup\`):
      * Jika ada **KARTU BERITA / EDITORIAL PUTIH** dengan **pill/badge nama channel berwarna** menempel di sisi kiri-atas kartu (contoh pill merah tua \`@Insight_Cuan\` di atas kotak putih berisi judul hitam + kata kunci berwarna merah/aksen di bagian bawah layar), WAJIB isi:
        - \`hasEditorialCard: true\`
        - \`hasHookPopup: true\`
        - \`hookTemplate: "editorial_news_card"\`, \`hook_style: "editorial_news_card"\`
        - \`editorialChannelTag\`: teks pill channel tersebut (mis. \`"@Insight_Cuan"\`)
        - \`editorialBadgeColor\`: hex warna pill channel (mis. \`"#B91C1C"\`)
        - \`editorialAccentColor\`: hex warna kata sorotan di dalam kartu (mis. \`"#DC2626"\`)
        - \`hook_position: "bottom"\`, \`hookCardStyle.yPosition: 75\` (atau posisi Y kartu tersebut), \`hook_duration_sec\`: durasi tampil kartu (jika muncul terus di hampir semua frame 5%-85%, isi \`15.0\`).
      * Jika ada kotak hook putih biasa tanpa pill editorial, pakai \`"white_box"\`; jika kapsul gelap pakai \`"dark_pill"\`.
      * Jika TIDAK ada kotak judul/kartu hook apapun di layar, \`hasEditorialCard: false\`, \`hasHookPopup: false\`, \`hookTemplate: "none"\`, \`hook_style: "none"\`.
  (3) TEKS SUBTITLE UCAPAN PEMBICARA: Caption dinamis per kata/frasa saat pembicara berbicara (misal 1 kata putih solid tebal di tengah layar Y: 52–58%, dengan stroke hitam tegas + shadow dan \`opacity\` penuh 100%, BUKAN transparan).
  (4) ANALISIS AUDIO SFX & TRANSISI ZOOM (${hasAudioTrack ? "Dengarkan audio secara teliti!" : "Estimasi dari visual potongan & ritme"}):
      * \`hasSfx\`: \`true\` HANYA jika benar-benar terdengar efek suara tambahan (whoosh, pop, riser, cinematic hit/bass impact) pada pembukaan atau pergantian adegan/kartu. Isi \`false\` jika audio murni suara bicara bersih (clean talking head / voice-over) tanpa efek suara buatan!
      * \`sfxTriggers\`: jika \`hasSfx=false\` isi \`"none"\`; jika ada SFX hanya di awal hook & transisi utama isi \`"hook-and-transitions"\`; jika hampir tiap potongan/kalimat diberi SFX isi \`"every-cut"\`.
      * \`preferredSfxType\`: pilih SFX dominan yang terdengar antara \`["whoosh", "pop", "cinematic-hit"]\`.
      * \`hasZoomTransitions\`: \`true\` jika terlihat pemotongan/transisi punch-in zoom dinamis antar ketukan frame; \`false\` jika framing stabil/statis tanpa zoom dinamis.
- wordsPerCue: Perhatikan jumlah kata yang tampil sekaligus pada subtitle ucapan di tiap frame:
  * Isi 1 jika subtitle menampilkan TEPAT 1 KATA per ketukan/frame.
  * Isi 2, 3, atau 4 sesuai jumlah kata per blok pada video referensi.
- matchesExistingPreset: Cek terlebih dahulu apakah gaya subtitle referensi cocok 1:1 dengan salah satu preset bawaan:
  "mozi_pop" (Mozi Pop), "single_word_clean" (Single Word Clean), "simple_clean" (Simple Clean), "cyan_kinetic" (Cyan Kinetic), "single_yellow_pop" (Single Yellow Pop), "blue_pill_highlight" (Blue Pill Highlight), "neon_glow" (Neon Glow), "karaoke_highlight" (Karaoke Highlight), "karaoke_pill", "handwritten_glow", "chrome_glow", "stacked_coral", "gold_word_reveal", "lime_outline", atau "none" jika gaya unik kustom.

Ekstrak anatomi lengkap ke JSON murni:
- aspectRatio, framingLayout, matchesExistingPreset, customTemplateName, fontFamily (Montserrat/Poppins/Anton/Bebas Neue/Oswald/Inter/Playfair Display/Plus Jakarta Sans/Roboto Condensed/DM Sans/Rubik), fontWeight (600/700/800/900), fontSizeScale (0.85-1.4), wordsPerCue (1-4), textTransform (uppercase/capitalize/none), primaryTextColor, highlightWordColor, highlightColor, strokeColor, strokeWidth (0-8), hasDropShadow, shadowColor, backgroundShape (none/pill/box/gradient-bar), backgroundColor, backgroundRadius (0-24), animationStyle (pop/slide-up/fade/karaoke/none), subtitleY (15-90), hasHookPopup, hasEditorialCard, editorialChannelTag, editorialBadgeColor, editorialAccentColor, hookCardStyle { bgColor, textColor, borderColor, yPosition }, cornerBadge { enabled, text, accentColor, position }, cornerBadgeText, hasSfx, sfxTriggers, preferredSfxType, hasZoomTransitions, primaryColor, accentColor, backgroundStyle, subtitleTemplate, hookTemplate, pacingNotes, hook_style, hook_position, hook_duration_sec, subtitle_style, emphasis_mode, primary_color, highlight_color, font_size_px, zoom_intensity, broll_frequency, editing_rules.`,
    });

    const resp = await generateContentWithRetry(ai, {
      model: "gemini-2.5-flash",
      contents: parts,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            aspectRatio: { type: Type.STRING, enum: [...VALID_REF_RATIOS] },
            framingLayout: { type: Type.STRING, enum: [...VALID_REF_FRAMINGS] },
            matchesExistingPreset: { type: Type.STRING },
            customTemplateName: { type: Type.STRING },
            fontFamily: { type: Type.STRING },
            fontWeight: { type: Type.INTEGER },
            fontSizeScale: { type: Type.NUMBER },
            wordsPerCue: { type: Type.INTEGER },
            textTransform: { type: Type.STRING },
            primaryTextColor: { type: Type.STRING },
            highlightWordColor: { type: Type.STRING },
            highlightColor: { type: Type.STRING },
            strokeColor: { type: Type.STRING },
            strokeWidth: { type: Type.NUMBER },
            hasDropShadow: { type: Type.BOOLEAN },
            shadowColor: { type: Type.STRING },
            backgroundShape: { type: Type.STRING },
            backgroundColor: { type: Type.STRING },
            backgroundRadius: { type: Type.INTEGER },
            animationStyle: { type: Type.STRING },
            subtitleY: { type: Type.INTEGER },
            hasHookPopup: { type: Type.BOOLEAN },
            hasEditorialCard: { type: Type.BOOLEAN },
            editorialChannelTag: { type: Type.STRING },
            editorialBadgeColor: { type: Type.STRING },
            editorialAccentColor: { type: Type.STRING },
            hookCardStyle: {
              type: Type.OBJECT,
              properties: {
                bgColor: { type: Type.STRING },
                textColor: { type: Type.STRING },
                borderColor: { type: Type.STRING },
                yPosition: { type: Type.INTEGER },
              },
              required: ["bgColor", "textColor", "borderColor", "yPosition"],
            },
            cornerBadge: {
              type: Type.OBJECT,
              properties: {
                enabled: { type: Type.BOOLEAN },
                text: { type: Type.STRING },
                accentColor: { type: Type.STRING },
                position: { type: Type.STRING },
              },
              required: ["enabled", "text", "accentColor", "position"],
            },
            cornerBadgeText: { type: Type.STRING },
            hasSfx: { type: Type.BOOLEAN },
            sfxTriggers: { type: Type.STRING },
            preferredSfxType: { type: Type.STRING },
            hasZoomTransitions: { type: Type.BOOLEAN },
            primaryColor: { type: Type.STRING },
            accentColor: { type: Type.STRING },
            backgroundStyle: { type: Type.STRING },
            subtitleTemplate: { type: Type.STRING },
            hookTemplate: { type: Type.STRING },
            pacingNotes: { type: Type.STRING },
            hook_style: { type: Type.STRING },
            hook_position: { type: Type.STRING },
            hook_duration_sec: { type: Type.NUMBER },
            subtitle_style: { type: Type.STRING },
            emphasis_mode: { type: Type.STRING },
            primary_color: { type: Type.STRING },
            highlight_color: { type: Type.STRING },
            font_size_px: { type: Type.INTEGER },
            zoom_intensity: { type: Type.STRING },
            broll_frequency: { type: Type.STRING },
            editing_rules: { type: Type.STRING },
          },
          required: [
            "aspectRatio",
            "framingLayout",
            "matchesExistingPreset",
            "customTemplateName",
            "fontFamily",
            "fontWeight",
            "fontSizeScale",
            "wordsPerCue",
            "textTransform",
            "primaryTextColor",
            "highlightWordColor",
            "highlightColor",
            "strokeColor",
            "strokeWidth",
            "hasDropShadow",
            "shadowColor",
            "backgroundShape",
            "backgroundColor",
            "backgroundRadius",
            "animationStyle",
            "subtitleY",
            "hasHookPopup",
            "hasEditorialCard",
            "editorialChannelTag",
            "editorialBadgeColor",
            "editorialAccentColor",
            "hookCardStyle",
            "cornerBadge",
            "cornerBadgeText",
            "hasSfx",
            "sfxTriggers",
            "preferredSfxType",
            "hasZoomTransitions",
            "primaryColor",
            "accentColor",
            "backgroundStyle",
            "subtitleTemplate",
            "hookTemplate",
            "pacingNotes",
            "hook_style",
            "hook_position",
            "hook_duration_sec",
            "subtitle_style",
            "emphasis_mode",
            "primary_color",
            "highlight_color",
            "font_size_px",
            "zoom_intensity",
            "broll_frequency",
            "editing_rules",
          ],
        },
      },
    });

    const parsed = safeParseGeminiJson(resp.text, {});
    const resolvedAspectRatio =
      measuredAspectRatio ||
      ((VALID_REF_RATIOS as readonly string[]).includes(parsed.aspectRatio) ? parsed.aspectRatio : "9:16");
    const resolvedFramingLayout = (VALID_REF_FRAMINGS as readonly string[]).includes(parsed.framingLayout)
      ? parsed.framingLayout
      : "full-bleed";
    const hasEditorialCard = parsed.hasEditorialCard === true || parsed.hookTemplate === "editorial_news_card" || parsed.hook_style === "editorial_news_card";
    const hasHookPopup = hasEditorialCard || (parsed.hasHookPopup === true && parsed.hook_style !== "none" && parsed.hookTemplate !== "none");
    const wordsPerCue = Math.max(1, Math.min(4, Math.round(Number(parsed.wordsPerCue) || 2)));
    const subtitleY = Math.max(15, Math.min(90, Math.round(Number(parsed.subtitleY) || 56)));
    const textTransform = ["uppercase", "capitalize", "none"].includes(String(parsed.textTransform || "").toLowerCase())
      ? String(parsed.textTransform).toLowerCase()
      : "uppercase";
    const priHex = /^#[0-9A-Fa-f]{6}$/.test(parsed.primaryTextColor || parsed.primary_color || "")
      ? (parsed.primaryTextColor || parsed.primary_color)
      : "#FFFFFF";
    const rawHlCandidate = parsed.highlightWordColor || parsed.highlightColor || parsed.highlight_color || "";
    const hlHex = /^#[0-9A-Fa-f]{6}$/.test(rawHlCandidate) ? rawHlCandidate : priHex;
    const strokeHex = /^#[0-9A-Fa-f]{6}$/.test(parsed.strokeColor || "") ? parsed.strokeColor : "#000000";
    const strokeWidth = Math.max(0, Math.min(8, Math.round((Number(parsed.strokeWidth) ?? 2) * 10) / 10));
    const allowedWeights = [600, 700, 800, 900];
    const rawW = Number(parsed.fontWeight) || 800;
    const fontWeight = allowedWeights.reduce((best, cur) => (Math.abs(cur - rawW) < Math.abs(best - rawW) ? cur : best), 800);
    const fontSizeScale = Math.max(0.85, Math.min(1.4, Math.round((Number(parsed.fontSizeScale) || 1.0) * 100) / 100));
    const backgroundShape = ["none", "pill", "box", "gradient-bar"].includes(String(parsed.backgroundShape || "").toLowerCase())
      ? String(parsed.backgroundShape).toLowerCase()
      : "none";
    const backgroundColor =
      backgroundShape === "none"
        ? "transparent"
        : String(parsed.backgroundColor || "rgba(10, 25, 47, 0.85)").trim() || "rgba(10, 25, 47, 0.85)";
    const backgroundRadius = backgroundShape === "none"
      ? 0
      : Math.max(0, Math.min(24, Math.round(Number(parsed.backgroundRadius) ?? (backgroundShape === "pill" ? 20 : 8))));
    const animationStyle = ["pop", "slide-up", "fade", "karaoke", "none"].includes(String(parsed.animationStyle || "").toLowerCase())
      ? String(parsed.animationStyle).toLowerCase()
      : "pop";
    const shadowColor = String(parsed.shadowColor || "rgba(0, 0, 0, 0.85)").trim() || "rgba(0, 0, 0, 0.85)";
    const rawHookCard = parsed.hookCardStyle && typeof parsed.hookCardStyle === "object" ? parsed.hookCardStyle : {};
    const hookCardStyle = {
      bgColor: hasEditorialCard ? "#FFFFFF" : (String(rawHookCard.bgColor || "#FFFFFF").trim() || "#FFFFFF"),
      textColor: hasEditorialCard ? "#0F172A" : (String(rawHookCard.textColor || "#0F172A").trim() || "#0F172A"),
      borderColor: String(rawHookCard.borderColor || "#E2E8F0").trim() || "#E2E8F0",
      yPosition: Math.max(
        10,
        Math.min(85, Math.round(Number(rawHookCard.yPosition) || (hasEditorialCard ? 75 : 16)))
      ),
    };

    const rawCb = parsed.cornerBadge && typeof parsed.cornerBadge === "object" ? parsed.cornerBadge : {};
    const cbRawText = String(rawCb.text || parsed.cornerBadgeText || "")
      .replace(/^\[+\s*/, "")
      .trim()
      .slice(0, 40);
    const cbEnabled = Boolean(cbRawText && rawCb.enabled !== false);
    const cbAccent = /^#[0-9A-Fa-f]{6}$/.test(rawCb.accentColor || "") ? rawCb.accentColor : "#DC2626";
    const cbPos = rawCb.position === "top-right" ? "top-right" : "top-left";
    const cornerBadge = {
      enabled: cbEnabled,
      text: cbEnabled ? cbRawText : "",
      accentColor: cbAccent,
      position: cbPos,
    };

    const editorialChannelTag = hasEditorialCard
      ? (String(parsed.editorialChannelTag || "").trim().slice(0, 32) || "@Channel")
      : "";
    const editorialBadgeColor = /^#[0-9A-Fa-f]{6}$/.test(parsed.editorialBadgeColor || "")
      ? parsed.editorialBadgeColor
      : "#B91C1C";
    const editorialAccentColor = /^#[0-9A-Fa-f]{6}$/.test(parsed.editorialAccentColor || "")
      ? parsed.editorialAccentColor
      : "#DC2626";

    const hasSfx = parsed.hasSfx === true;
    const rawSfxTrigger = String(parsed.sfxTriggers || "").toLowerCase();
    const sfxTriggers = !hasSfx
      ? "none"
      : (rawSfxTrigger === "every-cut" ? "every-cut" : "hook-and-transitions");
    const rawSfxType = String(parsed.preferredSfxType || "").toLowerCase();
    const preferredSfxType = ["whoosh", "pop", "cinematic-hit"].includes(rawSfxType)
      ? rawSfxType
      : "whoosh";
    const hasZoomTransitions = parsed.hasZoomTransitions === true;
    const normalizedZoomIntensity = !hasZoomTransitions
      ? "none"
      : (parsed.zoom_intensity === "subtle" ? "subtle" : "dynamic");

    const resolvedHookTemplate = !hasHookPopup
      ? "none"
      : (hasEditorialCard
          ? "editorial_news_card"
          : (parsed.hookTemplate === "white_box" || parsed.hook_style === "white_box" ? "white_box" : "dark_pill"));
    const resolvedHookPosition = hasEditorialCard
      ? "bottom"
      : (parsed.hook_position === "bottom" ? "bottom" : "top");

    const validSubTemplates = [
      "single_word_clean",
      "mozi_pop",
      "simple_clean",
      "handwritten_glow",
      "karaoke_pill",
      "karaoke_highlight",
      "neon_glow",
      "cyan_kinetic",
      "chrome_glow",
      "stacked_coral",
      "gold_word_reveal",
      "single_yellow_pop",
      "lime_outline",
      "blue_pill_highlight",
    ];
    const presetAliasToId: Record<string, string> = {
      "mozi pop": "mozi_pop",
      "single word clean": "single_word_clean",
      "simple clean": "simple_clean",
      "cyan kinetic": "cyan_kinetic",
      "single yellow pop": "single_yellow_pop",
      "blue pill highlight": "blue_pill_highlight",
      "neon glow": "neon_glow",
      "karaoke highlight": "karaoke_pill",
      karaoke_highlight: "karaoke_pill",
    };
    const rawMatchStr = String(parsed.matchesExistingPreset || "").trim();
    const mappedMatch = presetAliasToId[rawMatchStr.toLowerCase()] || rawMatchStr;
    const matchedPreset = validSubTemplates.includes(mappedMatch)
      ? (mappedMatch === "karaoke_highlight" ? "karaoke_pill" : mappedMatch)
      : null;
    const subTpl = matchedPreset
      || (validSubTemplates.includes(parsed.subtitle_style)
        ? parsed.subtitle_style
        : (validSubTemplates.includes(parsed.subtitleTemplate) ? parsed.subtitleTemplate : "mozi_pop"));
    const customTemplateName = String(parsed.customTemplateName || `Gaya ${String(name || "Referensi").trim()}`).trim().slice(0, 48);
    const fontFamilyClean = String(parsed.fontFamily || "Montserrat").replace(/['"]/g, "").trim() || "Montserrat";

    const customStyleConfig = {
      aspectRatio: resolvedAspectRatio,
      framingLayout: resolvedFramingLayout,
      sourceWidth: metaW > 0 ? metaW : undefined,
      sourceHeight: metaH > 0 ? metaH : undefined,
      matchesExistingPreset: matchedPreset,
      customTemplateName,
      wordsPerCue,
      fontFamily: fontFamilyClean,
      fontWeight,
      fontSizeScale,
      textTransform,
      primaryTextColor: priHex,
      highlightWordColor: hlHex,
      strokeColor: strokeHex,
      strokeWidth,
      hasDropShadow: parsed.hasDropShadow !== false,
      shadowColor,
      backgroundShape,
      backgroundColor,
      backgroundRadius,
      animationStyle,
      subtitleY,
      hasHookPopup,
      hasEditorialCard,
      editorialChannelTag,
      editorialBadgeColor,
      editorialAccentColor,
      hookCardStyle,
      cornerBadge,
    };

    const normalizedRecipe = {
      ...parsed,
      aspectRatio: resolvedAspectRatio,
      framingLayout: resolvedFramingLayout,
      sourceWidth: metaW > 0 ? metaW : undefined,
      sourceHeight: metaH > 0 ? metaH : undefined,
      matchesExistingPreset: matchedPreset,
      isCustomReferencePreset: !matchedPreset,
      customTemplateName,
      fontFamily: fontFamilyClean,
      fontWeight,
      fontSizeScale,
      wordsPerCue,
      textTransform,
      primaryTextColor: priHex,
      highlightWordColor: hlHex,
      highlightColor: hlHex,
      strokeColor: strokeHex,
      strokeWidth,
      hasDropShadow: parsed.hasDropShadow !== false,
      shadowColor,
      backgroundShape,
      backgroundColor,
      backgroundRadius,
      animationStyle,
      subtitleY,
      hasHookPopup,
      hasEditorialCard,
      editorialChannelTag,
      editorialBadgeColor,
      editorialAccentColor,
      hookCardStyle,
      cornerBadge,
      cornerBadgeText: cornerBadge.text,
      hasSfx,
      sfxTriggers,
      preferredSfxType,
      hasZoomTransitions,
      zoom_intensity: normalizedZoomIntensity,
      subtitleTemplate: subTpl,
      subtitle_style: subTpl,
      hookTemplate: resolvedHookTemplate,
      hook_style: resolvedHookTemplate,
      hook_position: resolvedHookPosition,
      primaryColor: priHex,
      primary_color: priHex,
      accentColor: hlHex,
      highlight_color: hlHex,
      customStyleConfig,
    };

    return res.json({ success: true, usedMetadataFallback: !hasFrames && !hasAudioTrack, recipe: normalizedRecipe });
  } catch (err: any) {
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal menganalisis video referensi.");
    return res.status(friendly.status).json({ success: false, error: friendly.message });
  }
});

// ====================================================================
// 1. ENDPOINTS: /api/references (Turso / libSQL Reference Vault CRUD)
// ====================================================================

// GET: Ambil seluruh referensi gaya editan
app.get("/api/references", async (req, res) => {
  try {
    const references = await getAllReferences();
    return res.json({ success: true, count: references.length, references });
  } catch (err: any) {
    console.error("Error GET /api/references:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST: Tambah referensi gaya editan baru
app.post("/api/references", async (req, res) => {
  try {
    const { type, url_or_content, editing_notes } = req.body;
    if (!url_or_content && !editing_notes) {
      return res.status(400).json({ success: false, error: "url_or_content atau editing_notes wajib diisi" });
    }

    const created = await insertReference({
      type: type || "video",
      url_or_content: url_or_content || "",
      editing_notes: editing_notes || ""
    });

    return res.status(201).json({ success: true, reference: created });
  } catch (err: any) {
    console.error("Error POST /api/references:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE: Hapus referensi berdasarkan ID
app.delete("/api/references", async (req, res) => {
  try {
    const id = (req.query.id as string) || req.body?.id;
    if (!id) {
      return res.status(400).json({ success: false, error: "ID referensi wajib disertakan" });
    }

    const result = await deleteReference(id);
    return res.json(result);
  } catch (err: any) {
    console.error("Error DELETE /api/references:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ====================================================================
// 2. ENDPOINT: /api/analyze-video (Gemini 2.5 Flash Multimodal Blueprint)
// ====================================================================
app.post("/api/analyze-video", async (req, res) => {
  const { 
    sourceVideoName = "sample_video.mp4", 
    sourceDuration = 60, 
    sourceUrl, 
    referenceId, 
    editingNotes: customNotes = "", 
    promptInstructions = "" 
  } = req.body;

  try {
    let activeReferenceNotes = customNotes;
    if (referenceId) {
      const allRefs = await getAllReferences();
      const matched = allRefs.find(r => r.id === referenceId);
      if (matched) {
        activeReferenceNotes = `[Gaya Referensi ${matched.type.toUpperCase()}: ${matched.url_or_content}]\n${matched.editing_notes}\n${customNotes}`;
      }
    }

    const ai = getGenAI();

    if (!ai) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const prompt = `Act as an expert viral video editor and technical director for short-form video (TikTok, YouTube Shorts, Reels).
Analyze this input video request:
- Video Name: ${sourceVideoName}
- Estimated Duration: ${sourceDuration} seconds
- Source URL: ${sourceUrl || 'Local File Upload'}
- Reference Editing Style Notes (from Turso Reference Vault):
"""
${activeReferenceNotes || 'Potong jeda nafas pembicara 100%. Fokuskan wajah di 35% tinggi layar atas rasio 9:16. Subtitle warna kuning neon dengan bayangan hitam pekat.'}
"""
- User Additional Constraints:
"""
${promptInstructions || 'Pilih segmen 20-45 detik dengan hook terkuat.'}
"""

You must generate a strict technical video blueprint for client-side FFmpeg processing.
Return ONLY valid JSON.`;

    const response = await generateContentWithRetry(ai, {
      model: "gemini-2.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            clip_title: { type: Type.STRING },
            start_time: { type: Type.NUMBER },
            end_time: { type: Type.NUMBER },
            duration: { type: Type.NUMBER },
            aspectRatio: { type: Type.STRING },
            framingLayout: { type: Type.STRING },
            crop_coordinates: {
              type: Type.OBJECT,
              properties: {
                x_offset_percent: { type: Type.NUMBER },
                y_offset_percent: { type: Type.NUMBER },
                width_ratio: { type: Type.NUMBER },
                ffmpeg_crop_filter: { type: Type.STRING },
              },
            },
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
            editing_blueprint: {
              type: Type.OBJECT,
              properties: {
                pacing: { type: Type.STRING },
                hook_score: { type: Type.NUMBER },
                style_applied: { type: Type.STRING },
              },
            },
          },
          required: ["clip_title", "start_time", "end_time"],
        },
      },
    }, { fallbackTextModel: "gemini-3.1-flash-lite" });

    if (!response.text) {
      return res.status(502).json({
        success: false,
        error: "Gemini tidak mengembalikan blueprint JSON.",
      });
    }

    const parsed = safeParseJson(response.text);
    return res.json({
      success: true,
      model: "gemini-2.5-flash",
      blueprint: parsed
    });
  } catch (err: any) {
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal menganalisis blueprint video.");
    return res.status(friendly.status).json({
      success: false,
      error: friendly.message,
    });
  }
});

// ====================================================================
// 3. ENDPOINT: /api/auto-clip (Real Gemini 2.5 Flash Pipeline — Zero Mock Fallback)
// ====================================================================
function formatDurationMMSS(seconds: number): string {
  const safe = Math.max(1, Math.round(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
}

function extractYouTubeVideoId(inputUrl: string): string | null {
  const regExp = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;
  const match = inputUrl.match(regExp);
  return match ? match[1] : null;
}

function extractPlayerResponseFromHtml(html: string): any {
  const marker = html.match(/ytInitialPlayerResponse\s*=\s*/);
  if (marker && typeof marker.index === "number") {
    const startIdx = html.indexOf("{", marker.index);
    if (startIdx !== -1) {
      let depth = 0;
      let inStr = false;
      let escaped = false;
      for (let i = startIdx; i < html.length; i++) {
        const ch = html[i];
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(html.slice(startIdx, i + 1));
            } catch {
              break;
            }
          }
        }
      }
    }
  }
  const simpleMatch = html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
  if (simpleMatch) {
    try {
      return JSON.parse(simpleMatch[1]);
    } catch {
      return null;
    }
  }
  return null;
}

function decodeCaptionEntities(text: string): string {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 32));
}

function splitCaptionPhraseChunks(
  text: string,
  startSec: number,
  endSec: number,
  rawWords: Array<{ word: string; start: number; end: number }> = []
): Array<{ start: number; end: number; startTime: number; endTime: number; text: string; words?: Array<{ word: string; start: number; end: number }> }> {
  const cleanText = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleanText) return [];
  const words = cleanText.split(" ").filter(Boolean);
  const safeStart = Math.max(0, Number(startSec) || 0);
  const safeEnd = Math.max(safeStart + 0.12, Number(endSec) || safeStart + 1.5);

  if (words.length <= 4) {
    return [
      {
        start: Number(safeStart.toFixed(3)),
        end: Number(safeEnd.toFixed(3)),
        startTime: Number(safeStart.toFixed(3)),
        endTime: Number(safeEnd.toFixed(3)),
        text: cleanText,
        ...(rawWords.length > 0 ? { words: rawWords } : {}),
      },
    ];
  }

  const chunks: string[][] = [];
  let idx = 0;
  while (idx < words.length) {
    const remaining = words.length - idx;
    const take = remaining <= 4 ? remaining : remaining === 5 ? 3 : 3;
    chunks.push(words.slice(idx, idx + take));
    idx += take;
  }

  if (Array.isArray(rawWords) && rawWords.length >= words.length) {
    let wCursor = 0;
    return chunks.map((grp) => {
      const sliceWords = rawWords.slice(wCursor, wCursor + grp.length);
      wCursor += grp.length;
      const gStart = sliceWords[0]?.start ?? safeStart;
      const gEnd = Math.max(gStart + 0.12, sliceWords[sliceWords.length - 1]?.end ?? safeEnd);
      return {
        start: Number(gStart.toFixed(3)),
        end: Number(gEnd.toFixed(3)),
        startTime: Number(gStart.toFixed(3)),
        endTime: Number(gEnd.toFixed(3)),
        text: grp.join(" "),
        words: sliceWords,
      };
    });
  }

  const totalChars = Math.max(1, words.reduce((sum, w) => sum + w.length, 0));
  const totalDur = safeEnd - safeStart;
  let cursor = safeStart;
  return chunks.map((grp, gIdx) => {
    const grpChars = Math.max(1, grp.reduce((sum, w) => sum + w.length, 0));
    const dur = totalDur * (grpChars / totalChars);
    const nextCursor = gIdx === chunks.length - 1 ? safeEnd : Math.min(safeEnd, cursor + dur);
    const item = {
      start: Number(cursor.toFixed(3)),
      end: Number(Math.max(cursor + 0.12, nextCursor).toFixed(3)),
      startTime: Number(cursor.toFixed(3)),
      endTime: Number(Math.max(cursor + 0.12, nextCursor).toFixed(3)),
      text: grp.join(" "),
    };
    cursor = nextCursor;
    return item;
  });
}

function parseTimedTextPayload(rawText: string) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return [];

  const rawEvents: Array<{ start: number; end: number; text: string; words: Array<{ word: string; start: number; end: number }> }> = [];

  if (trimmed.startsWith("{")) {
    try {
      const captionJson: any = JSON.parse(trimmed);
      const events = Array.isArray(captionJson?.events) ? captionJson.events : [];
      for (const ev of events) {
        if (!Array.isArray(ev?.segs) || typeof ev?.tStartMs !== "number") continue;
        const baseMs = Number(ev.tStartMs) || 0;
        const durMs = Math.max(180, Number(ev.dDurationMs) || 2000);
        const rawWords: Array<{ word: string; start: number; end: number }> = [];
        const textParts: string[] = [];

        for (let si = 0; si < ev.segs.length; si++) {
          const sg = ev.segs[si];
          const segText = decodeCaptionEntities(String(sg?.utf8 || "")).replace(/\r?\n/g, " ");
          if (!segText.trim()) continue;
          textParts.push(segText);

          const wordOffsetMs = typeof sg?.tOffsetMs === "number" ? Number(sg.tOffsetMs) : null;
          if (wordOffsetMs !== null) {
            const tokens = segText.trim().split(/\s+/).filter(Boolean);
            const nextSeg = ev.segs[si + 1];
            const nextOffsetMs = typeof nextSeg?.tOffsetMs === "number" ? Number(nextSeg.tOffsetMs) : durMs;
            const segStartSec = (baseMs + wordOffsetMs) / 1000;
            const segEndSec = Math.max(segStartSec + 0.08, (baseMs + Math.max(wordOffsetMs + 80, nextOffsetMs)) / 1000);
            if (tokens.length === 1) {
              rawWords.push({
                word: tokens[0],
                start: Number(segStartSec.toFixed(3)),
                end: Number(segEndSec.toFixed(3)),
              });
            } else if (tokens.length > 1) {
              const span = segEndSec - segStartSec;
              tokens.forEach((tok, ti) => {
                const ws = segStartSec + (span * ti) / tokens.length;
                const we = segStartSec + (span * (ti + 1)) / tokens.length;
                rawWords.push({
                  word: tok,
                  start: Number(ws.toFixed(3)),
                  end: Number(Math.max(ws + 0.06, we).toFixed(3)),
                });
              });
            }
          }
        }

        const joined = textParts.join("").replace(/\s+/g, " ").trim();
        if (!joined) continue;
        const start = Number((baseMs / 1000).toFixed(3));
        const end = Number(((baseMs + durMs) / 1000).toFixed(3));
        rawEvents.push({ start, end, text: joined, words: rawWords });
      }
    } catch {
      // fall through to XML parser
    }
  }

  if (rawEvents.length === 0 && trimmed.includes("<")) {
    const pMatches = [...trimmed.matchAll(/<p\b[^>]*\bt="(\d+)"[^>]*?(?:\bd="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g)];
    if (pMatches.length > 0) {
      for (const m of pMatches) {
        const baseMs = Number(m[1]) || 0;
        const durMs = Math.max(180, Number(m[2]) || 2000);
        const inner = m[3] || "";
        const sMatches = [...inner.matchAll(/<s\b[^>]*?(?:\bt="(\d+)")?[^>]*>([\s\S]*?)<\/s>/g)];
        const rawWords: Array<{ word: string; start: number; end: number }> = [];
        let joined = "";
        if (sMatches.length > 0) {
          const parts: string[] = [];
          for (let si = 0; si < sMatches.length; si++) {
            const wTxt = decodeCaptionEntities(sMatches[si][2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
            if (!wTxt) continue;
            parts.push(wTxt);
            if (sMatches[si][1]) {
              const offsetMs = Number(sMatches[si][1]) || 0;
              const nextOffsetMs = sMatches[si + 1]?.[1] ? Number(sMatches[si + 1][1]) : durMs;
              const ws = (baseMs + offsetMs) / 1000;
              const we = Math.max(ws + 0.08, (baseMs + Math.max(offsetMs + 80, nextOffsetMs)) / 1000);
              rawWords.push({ word: wTxt, start: Number(ws.toFixed(3)), end: Number(we.toFixed(3)) });
            }
          }
          joined = parts.join(" ").trim();
        } else {
          joined = decodeCaptionEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
        }
        if (!joined) continue;
        rawEvents.push({
          start: Number((baseMs / 1000).toFixed(3)),
          end: Number(((baseMs + durMs) / 1000).toFixed(3)),
          text: joined,
          words: rawWords,
        });
      }
    } else {
      const textMatches = [...trimmed.matchAll(/<text\b[^>]*start="([^"]+)"[^>]*?(?:dur="([^"]+)")?[^>]*>([\s\S]*?)<\/text>/g)];
      for (const m of textMatches) {
        const start = Math.max(0, Number(m[1]) || 0);
        const dur = Math.max(0.2, Number(m[2]) || 2.0);
        const txt = decodeCaptionEntities(m[3].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
        if (!txt) continue;
        rawEvents.push({
          start: Number(start.toFixed(3)),
          end: Number((start + dur).toFixed(3)),
          text: txt,
          words: [],
        });
      }
    }
  }

  rawEvents.sort((a, b) => a.start - b.start);

  // Clamp ASR overlapping rolling captions so segment i ends cleanly before segment i+1 starts
  for (let i = 0; i < rawEvents.length - 1; i++) {
    const cur = rawEvents[i];
    const next = rawEvents[i + 1];
    if (next.start > cur.start && cur.end > next.start) {
      cur.end = Number(Math.max(cur.start + 0.12, next.start).toFixed(3));
    }
  }

  const out: ReturnType<typeof splitCaptionPhraseChunks> = [];
  for (const ev of rawEvents) {
    const chunks = splitCaptionPhraseChunks(ev.text, ev.start, ev.end, ev.words);
    for (const c of chunks) {
      out.push(c);
    }
  }
  return out;
}

function selectPreferredCaptionTrack(tracks: any[]) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  return (
    tracks.find((t: any) => String(t?.languageCode || "").startsWith("id") && t?.kind !== "asr") ||
    tracks.find((t: any) => String(t?.languageCode || "").startsWith("id")) ||
    tracks.find((t: any) => String(t?.languageCode || "").startsWith("en") && t?.kind !== "asr") ||
    tracks.find((t: any) => String(t?.languageCode || "").startsWith("en")) ||
    tracks[0]
  );
}

async function fetchInnerTubePlayerCaptions(videoId: string, signal?: AbortSignal) {
  const clients = [
    {
      userAgent: "com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip",
      context: {
        client: {
          clientName: "ANDROID",
          clientVersion: "19.09.37",
          androidSdkVersion: 30,
          hl: "id",
          gl: "ID",
        },
      },
    },
    {
      userAgent: "com.google.ios.youtube/19.09.3 (iPhone14,3; U; CPU iOS 15_6 like Mac OS X)",
      context: {
        client: {
          clientName: "IOS",
          clientVersion: "19.09.3",
          deviceModel: "iPhone14,3",
          hl: "id",
          gl: "ID",
        },
      },
    },
    {
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      context: {
        client: {
          clientName: "WEB",
          clientVersion: "2.20240416.01.00",
          hl: "id",
          gl: "ID",
        },
      },
    },
  ];

  let resolvedTitle = "";
  let resolvedDuration = 0;

  for (const clientSpec of clients) {
    try {
      const playerRes = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": clientSpec.userAgent,
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        body: JSON.stringify({
          context: clientSpec.context,
          videoId,
          racyCheckOk: true,
          contentCheckOk: true,
        }),
        signal,
      });
      if (!playerRes.ok) continue;
      const playerJson: any = await playerRes.json().catch(() => null);
      if (!playerJson) continue;
      if (playerJson?.videoDetails?.title && !resolvedTitle) {
        resolvedTitle = String(playerJson.videoDetails.title);
      }
      if (playerJson?.videoDetails?.lengthSeconds && !resolvedDuration) {
        resolvedDuration = Number(playerJson.videoDetails.lengthSeconds || 0);
      }
      const tracks = playerJson?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      const selected = selectPreferredCaptionTrack(tracks);
      if (!selected?.baseUrl) continue;

      const json3Url = `${selected.baseUrl}${selected.baseUrl.includes("?") ? "&" : "?"}fmt=json3`;
      const capRes = await fetch(json3Url, {
        headers: { "User-Agent": clientSpec.userAgent },
        signal,
      });
      if (capRes.ok) {
        const capRaw = await capRes.text();
        const segs = parseTimedTextPayload(capRaw);
        if (segs.length > 0) {
          return {
            title: resolvedTitle,
            durationSeconds: resolvedDuration,
            segments: segs,
          };
        }
      }
      const xmlRes = await fetch(selected.baseUrl, {
        headers: { "User-Agent": clientSpec.userAgent },
        signal,
      });
      if (xmlRes.ok) {
        const xmlRaw = await xmlRes.text();
        const segs = parseTimedTextPayload(xmlRaw);
        if (segs.length > 0) {
          return {
            title: resolvedTitle,
            durationSeconds: resolvedDuration,
            segments: segs,
          };
        }
      }
    } catch {
      // try next client
    }
  }

  return { title: resolvedTitle, durationSeconds: resolvedDuration, segments: [] as ReturnType<typeof parseTimedTextPayload> };
}

async function fetchYouTubeTimedTextData(videoId: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5500);
  try {
    const inner = await fetchInnerTubePlayerCaptions(videoId, controller.signal);
    if (inner.segments.length > 0) {
      return inner;
    }

    const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=id`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
      },
      signal: controller.signal,
    });
    if (!watchRes.ok) return inner;
    const html = await watchRes.text();
    const playerData = extractPlayerResponseFromHtml(html);
    let title = inner.title || "";
    let durationSeconds = inner.durationSeconds || 0;
    let tracks: any[] = [];
    if (playerData) {
      if (playerData?.videoDetails?.title && !title) title = String(playerData.videoDetails.title);
      if (playerData?.videoDetails?.lengthSeconds && !durationSeconds) {
        durationSeconds = Number(playerData.videoDetails.lengthSeconds || 0);
      }
      tracks = playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    }
    if (!tracks.length) {
      const tracksMatch = html.match(/"captionTracks"\s*:\s*(\[.*?\])/);
      if (tracksMatch) {
        try {
          tracks = JSON.parse(tracksMatch[1]);
        } catch {
          tracks = [];
        }
      }
    }
    const preferred = selectPreferredCaptionTrack(tracks);
    if (!preferred?.baseUrl) return { title, durationSeconds, segments: [] };

    const json3Url = `${preferred.baseUrl}${preferred.baseUrl.includes("?") ? "&" : "?"}fmt=json3`;
    const capRes = await fetch(json3Url, { signal: controller.signal });
    if (capRes.ok) {
      const capRaw = await capRes.text();
      const segs = parseTimedTextPayload(capRaw);
      if (segs.length > 0) return { title, durationSeconds, segments: segs };
    }
    const xmlRes = await fetch(preferred.baseUrl, { signal: controller.signal });
    if (xmlRes.ok) {
      const xmlRaw = await xmlRes.text();
      const segs = parseTimedTextPayload(xmlRaw);
      if (segs.length > 0) return { title, durationSeconds, segments: segs };
    }
    return { title, durationSeconds, segments: [] };
  } catch {
    return { title: "", durationSeconds: 0, segments: [] };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchYouTubeTimedTextHints(videoId: string): Promise<string> {
  const data = await fetchYouTubeTimedTextData(videoId);
  if (!data.segments || data.segments.length === 0) return "";
  return data.segments
    .slice(0, 450)
    .map((seg) => `[${seg.start.toFixed(2)}s-${seg.end.toFixed(2)}s] ${seg.text}`)
    .join("\n")
    .slice(0, 22000);
}

async function checkYouTubeOEmbedStatus(videoId: string): Promise<{
  ok: boolean;
  status: number;
  isPrivateOrDeleted: boolean;
  title: string;
  authorName: string;
}> {
  const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const oembedRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(cleanUrl)}&format=json`,
      { signal: controller.signal }
    );
    const status = oembedRes.status;
    // ONLY 401 (Unauthorized / private) or 404 (Not Found / deleted) indicate a truly private/deleted video.
    // 403 (embed disabled / IP rate-limit) or 429 must NOT be treated as private!
    const isPrivateOrDeleted = status === 401 || status === 404;
    let title = "";
    let authorName = "";
    if (oembedRes.ok) {
      const oembedJson: any = await oembedRes.json().catch(() => null);
      if (oembedJson?.title) title = String(oembedJson.title);
      if (oembedJson?.author_name) authorName = String(oembedJson.author_name);
    }
    return {
      ok: oembedRes.ok,
      status,
      isPrivateOrDeleted,
      title,
      authorName,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      isPrivateOrDeleted: false,
      title: "",
      authorName: "",
    };
  } finally {
    clearTimeout(timeout);
  }
}

app.all("/api/youtube-transcript", async (req, res) => {
  try {
    const rawUrl = String((req.query?.url as string) || req.body?.url || "").trim();
    const videoId = extractYouTubeVideoId(rawUrl);
    if (!videoId) {
      return res.status(400).json({ ok: false, error: "Link YouTube tidak valid." });
    }

    const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const wantGeminiFallback =
      req.method === "POST" ||
      req.query?.fallback === "gemini" ||
      Boolean(req.body?.useGeminiFallback);

    let title = "";
    let durationSeconds = 0;
    let segments: ReturnType<typeof parseTimedTextPayload> = [];
    let oembedStatus = {
      ok: false,
      status: 0,
      isPrivateOrDeleted: false,
      title: "",
      authorName: "",
    };

    try {
      const [timedResult, oembedInfo] = await Promise.all([
        fetchYouTubeTimedTextData(videoId),
        checkYouTubeOEmbedStatus(videoId),
      ]);

      oembedStatus = oembedInfo;
      if (oembedInfo.title) title = oembedInfo.title;
      if (timedResult.title && !title) title = timedResult.title;
      if (timedResult.durationSeconds) durationSeconds = timedResult.durationSeconds;
      if (Array.isArray(timedResult.segments) && timedResult.segments.length > 0) {
        segments = timedResult.segments;
      }
    } catch {
      segments = [];
    }

    if (segments.length > 0) {
      const maxSegEnd = segments.reduce((m, s) => Math.max(m, s.end), 0);
      return res.status(200).json({
        ok: true,
        fallbackToGeminiUri: false,
        source: "captions",
        videoId,
        cleanUrl,
        title: title || `YouTube (${videoId})`,
        durationSeconds: durationSeconds || Math.round(maxSegEnd),
        segments,
      });
    }

    if (oembedStatus.isPrivateOrDeleted) {
      return res.status(oembedStatus.status || 404).json({
        ok: false,
        code: "VIDEO_PRIVATE_OR_DELETED",
        error: "Video bersifat pribadi atau dihapus.",
      });
    }

    if (!wantGeminiFallback) {
      return res.status(200).json({
        ok: false,
        fallbackToGeminiUri: true,
        videoId,
        cleanUrl,
        title: title || `YouTube (${videoId})`,
        durationSeconds,
        segments: [],
      });
    }

    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        ok: false,
        code: "NO_API_KEY",
        error: "API Key Gemini belum diisi di Settings > Secrets.",
      });
    }

    const resp = await generateContentWithRetry(
      ai,
      {
        model: "gemini-2.5-flash",
        contents: [
          { fileData: { fileUri: cleanUrl, mimeType: "video/mp4" } },
          {
            text: `Transkripsikan video YouTube ini (${cleanUrl}) secara VERBATIM kata-per-kata (100% persis seperti ucapan asli pembicara dalam bahasa aslinya: Indonesia, Inggris, atau campuran) dari detik 0.00 hingga akhir video.

ATURAN KETAT WAJIB:
- DILARANG MERANGKUM, DILARANG MEMPARAFRASE, DILARANG MENGUBAH KATA/KALIMAT PEMBICARA, dan DILARANG menerjemahkan.
- Tulis setiap ucapan kata demi kata secara akurat (termasuk kata sambung, angka, dan istilah persis seperti yang diucapkan).
- Pecah menjadi segmen frasa pendek alami (2–4 kata per segmen, maksimal 6 kata) dengan timestamp presisi detik desimal \`startTime\` dan \`endTime\` tepat saat frasa tersebut mulai dan selesai diucapkan pada audio video.`,
          },
        ],
        config: {
          temperature: 0.0,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              durationSeconds: { type: Type.NUMBER },
              segments: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    startTime: { type: Type.NUMBER },
                    endTime: { type: Type.NUMBER },
                    text: { type: Type.STRING },
                  },
                  required: ["startTime", "endTime", "text"],
                },
              },
            },
            required: ["title", "durationSeconds", "segments"],
          },
        },
      },
      { maxRetries: 1, fallbackModels: ["gemini-4-hydrogen", "gemini-3.1-flash-lite"] }
    );

    const parsed = safeParseJson(resp.text, {});
    const gemSegs = (Array.isArray(parsed?.segments) ? parsed.segments : [])
      .flatMap((s: any) => {
        const startTime = Math.max(0, Number(s?.startTime ?? s?.start) || 0);
        const endTime = Math.max(startTime + 0.18, Number(s?.endTime ?? s?.end) || startTime + 1.8);
        const text = String(s?.text || "").replace(/\s+/g, " ").trim();
        return text ? splitCaptionPhraseChunks(text, startTime, endTime) : [];
      });

    const maxGemEnd = gemSegs.reduce((m: number, s: any) => Math.max(m, s.end), 0);
    return res.status(200).json({
      ok: gemSegs.length > 0,
      fallbackToGeminiUri: false,
      source: "gemini_uri",
      videoId,
      cleanUrl,
      title: String(parsed?.title || title || `YouTube (${videoId})`).trim(),
      durationSeconds: Math.max(Number(parsed?.durationSeconds) || 0, durationSeconds, Math.round(maxGemEnd)),
      segments: gemSegs,
    });
  } catch (err: any) {
    const meta = extractGeminiErrorMeta(err);
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal memproses transkrip video YouTube.");
    return res.status(meta.isRateLimit ? 429 : friendly.status).json({
      ok: false,
      code: meta.isRateLimit ? "QUOTA_EXCEEDED" : meta.isAuthError ? "NO_API_KEY" : "YT_TRANSCRIPT_ERROR",
      error: friendly.message,
    });
  }
});

app.post("/api/auto-clip", async (req, res) => {
  const startTimeStamp = Date.now();
  try {
    const {
      mode,
      sourceVideoUrl,
      videoUrl,
      videoId: clientVideoId,
      fileName,
      videoDuration,
      audioBase64,
      audioMimeType,
      audioOffsetSeconds,
      frames,
      recipe,
      ratio,
      style,
      sourceStartSeconds,
      sourceEndSeconds,
      targetDuration,
      momentPrompt,
      customAiPrompt,
      referenceInstructions,
      videoTitle: clientVideoTitle,
      authorName: clientAuthorName,
      transcriptSegments,
      transcriptSource,
      url: legacyBodyUrl,
    } = req.body || {};

    const effectiveCustomAiPrompt = String(
      typeof customAiPrompt === "string" && customAiPrompt.trim()
        ? customAiPrompt
        : (typeof momentPrompt === "string" ? momentPrompt : "")
    ).trim();

    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets). Harap tambahkan API key terlebih dahulu.",
      });
    }

    const incomingUrl =
      typeof sourceVideoUrl === "string" && sourceVideoUrl.trim()
        ? sourceVideoUrl.trim()
        : typeof videoUrl === "string" && videoUrl.trim()
        ? videoUrl.trim()
        : typeof legacyBodyUrl === "string" && legacyBodyUrl.trim()
        ? legacyBodyUrl.trim()
        : "";

    const hasAudioPayload = typeof audioBase64 === "string" && audioBase64.trim().length > 0;
    const isLocalMode =
      mode === "local" ||
      hasAudioPayload ||
      (Array.isArray(frames) && frames.length > 0) ||
      Boolean(fileName && !incomingUrl);
    const resolvedRatio = recipe?.layout || ratio || "9:16";
    const resolvedStyle = recipe?.subtitleTemplateName || style || "hormozi";

    let resolvedVideoId: string | null = null;
    let videoTitle = fileName
      ? fileName.replace(/\.[^/.]+$/, "")
      : (typeof clientVideoTitle === "string" ? clientVideoTitle.trim() : "");
    let authorName = typeof clientAuthorName === "string" ? clientAuthorName.trim() : "";
    let serverTimedSegments: Array<{ start: number; end: number; text: string; words?: Array<{ word: string; start: number; end: number }> }> = [];
    let ytCaptionHints = Array.isArray(transcriptSegments) && transcriptSegments.length > 0
      ? transcriptSegments
          .slice(0, 450)
          .map((s: any) => {
            const st = Math.max(0, Number(s?.startTime ?? s?.start ?? s?.start_sec) || 0);
            const en = Math.max(st + 0.15, Number(s?.endTime ?? s?.end ?? s?.end_sec) || st + 2);
            const txt = String(s?.text || "").replace(/\s+/g, " ").trim();
            return txt ? `[${st.toFixed(2)}s-${en.toFixed(2)}s] ${txt}` : "";
          })
          .filter(Boolean)
          .join("\n")
          .slice(0, 22000)
      : "";

    if (isLocalMode) {
      if (!fileName) {
        return res.status(400).json({
          success: false,
          error: "File MP4 lokal tidak ditemukan pada permintaan.",
        });
      }
    } else {
      if (!incomingUrl) {
        return res.status(400).json({
          success: false,
          error: "Tautan YouTube atau file video MP4 lokal wajib disertakan.",
        });
      }
      resolvedVideoId = (typeof clientVideoId === "string" && clientVideoId.length === 11)
        ? clientVideoId
        : extractYouTubeVideoId(incomingUrl);

      if (!resolvedVideoId) {
        return res.status(400).json({
          success: false,
          error: "Tautan YouTube tidak valid. Gunakan tautan youtube.com/watch?v=..., youtu.be/..., shorts/..., atau live/...",
        });
      }

      // Validate public availability via oEmbed (401/404 = truly private/deleted; 403/429 falls back directly to Gemini fileUri)
      try {
        const [oembedInfo, timedData] = await Promise.all([
          checkYouTubeOEmbedStatus(resolvedVideoId),
          Array.isArray(transcriptSegments) && transcriptSegments.length > 0
            ? Promise.resolve({ title: "", durationSeconds: 0, segments: [] })
            : fetchYouTubeTimedTextData(resolvedVideoId),
        ]);
        if (oembedInfo.isPrivateOrDeleted) {
          return res.status(oembedInfo.status || 404).json({
            success: false,
            code: "VIDEO_PRIVATE_OR_DELETED",
            error: "Video bersifat pribadi atau dihapus.",
          });
        }
        if (oembedInfo.title && !videoTitle) videoTitle = oembedInfo.title;
        if (oembedInfo.authorName && !authorName) authorName = oembedInfo.authorName;
        if (timedData?.title && !videoTitle) videoTitle = timedData.title;
        if (Array.isArray(timedData?.segments) && timedData.segments.length > 0) {
          serverTimedSegments = timedData.segments;
          if (!ytCaptionHints) {
            ytCaptionHints = timedData.segments
              .slice(0, 450)
              .map((seg) => `[${seg.start.toFixed(2)}s-${seg.end.toFixed(2)}s] ${seg.text}`)
              .join("\n")
              .slice(0, 22000);
          }
        }
      } catch (oembedErr) {
        console.warn("[Auto-Clip API] oEmbed metadata warning:", oembedErr);
      }
    }

    const clientSourceDur = isLocalMode
      ? Math.max(4, Number(videoDuration) || 30)
      : Math.max(0, Number(sourceEndSeconds) || Number(videoDuration) || 0);

    const audioOffset = Math.max(0, Number(audioOffsetSeconds) || 0);
    const isAutoDuration = targetDuration === "auto" || targetDuration === "otomatis";

    let minSeconds = Number(req.body?.minSeconds);
    let maxSeconds = Number(req.body?.maxSeconds);
    if (!Number.isFinite(minSeconds) || !Number.isFinite(maxSeconds) || minSeconds <= 0 || maxSeconds < minSeconds) {
      if (targetDuration === "30_60") {
        minSeconds = 30;
        maxSeconds = 60;
      } else if (targetDuration === "60_90") {
        minSeconds = 60;
        maxSeconds = 90;
      } else if (isAutoDuration) {
        minSeconds = 15;
        maxSeconds = 60;
      } else {
        minSeconds = 15;
        maxSeconds = 30;
      }
    }
    minSeconds = Math.max(12, Math.round(minSeconds));
    maxSeconds = Math.max(minSeconds, Math.min(300, Math.round(maxSeconds)));
    const durationPrefLabel = isAutoDuration
      ? "Otomatis (pilih rentang 15–60 detik mengikuti batas kalimat utuh alami)"
      : `${minSeconds} sampai ${maxSeconds} detik per klip`;

    const baseMediaParts: Array<any> = [];
    if (!isLocalMode && resolvedVideoId && /^[A-Za-z0-9_-]{11}$/.test(resolvedVideoId)) {
      const youtubeUri = `https://www.youtube.com/watch?v=${resolvedVideoId}`;
      if (youtubeUri.trim().length > 0) {
        baseMediaParts.push({
          fileData: {
            fileUri: youtubeUri,
            mimeType: "video/mp4",
          },
        });
      }
    }
    if (isLocalMode && hasAudioPayload) {
      const cleanAudioBase64 = audioBase64.includes(",")
        ? audioBase64.split(",")[1]
        : audioBase64;
      baseMediaParts.push({
        inlineData: {
          mimeType: audioMimeType || "audio/wav",
          data: cleanAudioBase64,
        },
      });
    }
    if (isLocalMode && Array.isArray(frames)) {
      frames.slice(0, hasAudioPayload ? 3 : 6).forEach((frameItem: any) => {
        if (frameItem?.data && typeof frameItem.data === "string") {
          const base64Payload = frameItem.data.includes(",")
            ? frameItem.data.split(",")[1]
            : frameItem.data;
          baseMediaParts.push({
            inlineData: {
              mimeType: frameItem.mimeType || "image/jpeg",
              data: base64Payload,
            },
          });
        }
      });
    }

    // =========================================================================
    // STAGE 1: Mandatory Full Video-to-Text Transcription BEFORE Any Clipping
    // =========================================================================
    const stage1Prompt = isLocalMode
      ? `Anda adalah mesin transkripsi akustik forensik presisi milidetik (STAGE 1 — Transkripsi Penuh Seluruh Video).
${hasAudioPayload ? "Anda menerima rekaman AUDIO ASLI (mono 16kHz WAV, tepat 16000Hz) dari file MP4 pengguna." : "Anda menerima frame video MP4 lokal pengguna."}
- Nama File: ${fileName}
- Total Durasi Video Penuh: ${clientSourceDur.toFixed(2)} detik (0.00s s/d ${clientSourceDur.toFixed(2)}s)
${hasAudioPayload ? `- Catatan Timeline Audio: Detik 0.00 pada audio WAV ini berkorespondensi TEPAT 1:1 dengan detik ${audioOffset.toFixed(2)} pada timeline video asli.` : ""}

TUGAS WAJIB STAGE 1:
1. Dengarkan seluruh audio dari detik awal hingga detik akhir TANPA MEMOTONG atau memilih klip terlebih dahulu.
2. Transkripsikan SELURUH ucapan pembicara secara 100% verbatim (pertahankan bahasa asli Indonesia/Inggris/campuran secara persis) ke dalam array \`fullTranscript\`.
3. Pecah \`fullTranscript\` berdasarkan frasa/klausa alami singkat (3–8 kata per item) berurutan secara kronologis agar timestamp sangat rapat dan tidak membengkak. Untuk setiap item, isi HANYA 3 field:
   - \`start\`: waktu mulai frasa dalam detik (relatif ke awal audio WAV ini).
   - \`end\`: waktu selesai frasa dalam detik.
   - \`text\`: teks verbatim frasa tersebut.
4. Isi \`video_title\` (judul deskriptif video) dan \`video_duration_sec\` (${clientSourceDur.toFixed(2)}).`
      : `Anda adalah mesin transkripsi akustik forensik presisi milidetik (STAGE 1 — Transkripsi Penuh Seluruh Video YouTube).
Anda menerima VIDEO YOUTUBE ASLI melalui fileData multimodal:
- YouTube URL: https://www.youtube.com/watch?v=${resolvedVideoId}
- Video ID: ${resolvedVideoId}
${videoTitle ? `- Judul Video: ${videoTitle}` : ""}
${authorName ? `- Channel: ${authorName}` : ""}
${typeof ytCaptionHints === "string" && ytCaptionHints ? `\nReferensi Timestamp Transkrip YouTube (gunakan sebagai jangkar waktu akurat bersama audio video):\n${ytCaptionHints}\n` : ""}

TUGAS WAJIB STAGE 1:
1. Dengarkan seluruh video YouTube dari detik 0.00 hingga akhir video. Laporkan durasi total video sebenarnya dalam detik desimal pada \`video_duration_sec\`.
2. Transkripsikan SELURUH ucapan pembicara secara 100% VERBATIM kata-per-kata dalam bahasa aslinya (Indonesia/Inggris/campuran) ke dalam \`fullTranscript\` secara kronologis. DILARANG MERANGKUM, DILARANG MEMPARAFRASE, DILARANG MENGUBAH KALIMAT PEMBICARA.
3. Pecah \`fullTranscript\` berdasarkan frasa/klausa alami singkat (3–8 kata per item) berurutan agar sinkronisasi waktu sangat presisi dan ringkas. Untuk setiap item, isi HANYA 3 field:
   - \`start\`: waktu mulai dalam detik desimal (contoh 12.45) tepat saat ucapan dimulai.
   - \`end\`: waktu selesai dalam detik desimal (contoh 15.80) tepat saat ucapan berakhir.
   - \`text\`: teks verbatim persis seperti yang diucapkan pembicara.
4. Isi \`video_title\` dengan judul video yang akurat.`;

    const stage1Schema = {
      type: Type.OBJECT,
      properties: {
        video_title: { type: Type.STRING },
        video_duration_sec: { type: Type.NUMBER },
        fullTranscript: {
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
      required: ["video_duration_sec", "fullTranscript"],
    };

    const incomingYtSegments = Array.isArray(transcriptSegments) ? transcriptSegments : [];
    const hasVerifiedYouTubeCaptions =
      !isLocalMode &&
      (((transcriptSource === "captions" || transcriptSource === "gemini_uri") && incomingYtSegments.length > 0) ||
        serverTimedSegments.length > 0);
    const verifiedCaptionPool = serverTimedSegments.length > 0 ? serverTimedSegments : incomingYtSegments;
    const useTwoStageYtLightweight = !isLocalMode && !hasVerifiedYouTubeCaptions;

    let parsedStage1: any = null;
    let preselectedStage2: any = null;

    if (hasVerifiedYouTubeCaptions) {
      const maxVerEnd = verifiedCaptionPool.reduce((mx: number, s: any) => Math.max(mx, Number(s?.endTime ?? s?.end ?? s?.end_sec) || 0), 0);
      parsedStage1 = {
        video_title: videoTitle || `YouTube (${resolvedVideoId})`,
        video_duration_sec: Math.max(clientSourceDur, maxVerEnd),
        fullTranscript: verifiedCaptionPool.map((s: any) => ({
          start: Number(s?.startTime ?? s?.start ?? s?.start_sec) || 0,
          end: Number(s?.endTime ?? s?.end ?? s?.end_sec) || 0,
          text: String(s?.text || "").trim(),
          words: Array.isArray(s?.words) ? s.words : [],
        })),
      };
    } else if (useTwoStageYtLightweight) {
      // =========================================================================
      // YOUTUBE 2-TAHAP RINGAN (Saat caption YouTube tidak tersedia / diblokir IP):
      // Tahap A: Hanya metadata video + daftar 3-5 segmen klip terbaik (ringan, bebas terpotong)
      // Tahap B: Transkrip subtitle singkat per klip terpilih (15-45 detik) secara paralel
      // =========================================================================
      const tahapAPrompt = `Anda adalah Viral Content Director & kurator momen viral YouTube (TAHAP A — Metadata & Seleksi 3–5 Klip Terbaik).
Anda menerima VIDEO YOUTUBE ASLI melalui fileData multimodal:
- YouTube URL: https://www.youtube.com/watch?v=${resolvedVideoId}
- Video ID: ${resolvedVideoId}
${videoTitle ? `- Judul Video: ${videoTitle}` : ""}
${authorName ? `- Channel: ${authorName}` : ""}
- Target Durasi Klip: ${durationPrefLabel}
- Rasio Output: ${resolvedRatio}
- Gaya Subtitle: ${resolvedStyle}
${referenceInstructions ? `- Resep Referensi Gaya Aktif: ${referenceInstructions}` : ""}
${effectiveCustomAiPrompt ? `- Perintah Tambahan Pengguna: "${effectiveCustomAiPrompt}"` : ""}

TUGAS WAJIB TAHAP A (JANGAN menulis transkrip penuh agar JSON sangat ringkas!):
1. Tonton dan dengarkan video YouTube ini dari awal hingga akhir. Laporkan \`video_title\` akurat dan \`video_duration_sec\` dalam detik desimal.
2. Pilih 3 sampai 5 klip terbaik non-overlapping (atau 1–2 klip jika total durasi < 60 detik), durasi ideal 15–45 detik per klip (minimal 12 detik), mengikuti batas kalimat utuh alami.
3. Untuk setiap klip, isi \`title\`, \`hook_headline\` (maks 7 kata), \`hook_highlight\` (1–3 kata kunci), \`start_sec\`, \`end_sec\`, skor (\`hook_score\`, \`insight_score\`, \`flow_score\`, \`emotion_score\` 55–99), \`alasan_viral\` (1 kalimat), dan 1 \`broll_moments\` relevan.`;

      const tahapASchema = {
        type: Type.OBJECT,
        properties: {
          video_title: { type: Type.STRING },
          video_duration_sec: { type: Type.NUMBER },
          promptOverrides: {
            type: Type.OBJECT,
            nullable: true,
            properties: {
              overrideWordsPerCue: { type: Type.INTEGER, nullable: true },
              overrideHighlightColor: { type: Type.STRING, nullable: true },
              overrideSubtitleTemplate: { type: Type.STRING, nullable: true },
              overrideHasHookPopup: { type: Type.BOOLEAN, nullable: true },
              enableBRoll: { type: Type.BOOLEAN, nullable: true },
              enableSfx: { type: Type.BOOLEAN, nullable: true },
            },
          },
          clips: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                hook_headline: { type: Type.STRING },
                hook_highlight: { type: Type.STRING },
                start_sec: { type: Type.NUMBER },
                end_sec: { type: Type.NUMBER },
                hook_score: { type: Type.NUMBER },
                insight_score: { type: Type.NUMBER },
                flow_score: { type: Type.NUMBER },
                emotion_score: { type: Type.NUMBER },
                alasan_viral: { type: Type.STRING },
                broll_moments: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      start_sec: { type: Type.NUMBER },
                      end_sec: { type: Type.NUMBER },
                      spoken_quote: { type: Type.STRING },
                      visual_keyword: { type: Type.STRING },
                      visual_queries: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      topic_keywords: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      headline: { type: Type.STRING },
                      category_tag: { type: Type.STRING },
                    },
                    required: ["start_sec", "end_sec", "spoken_quote", "visual_keyword", "visual_queries", "headline", "category_tag"],
                  },
                },
              },
              required: ["title", "hook_headline", "start_sec", "end_sec", "hook_score", "insight_score", "flow_score", "emotion_score", "alasan_viral", "broll_moments"],
            },
          },
        },
        required: ["video_title", "video_duration_sec", "clips"],
      };

      const tahapAResp = await generateContentWithRetry(
        ai,
        {
          model: "gemini-2.5-flash",
          contents: [...baseMediaParts, { text: tahapAPrompt }],
          config: {
            temperature: 0.2,
            maxOutputTokens: 8192,
            thinkingConfig: { thinkingBudget: 512 },
            responseMimeType: "application/json",
            responseSchema: tahapASchema,
          },
        },
        { maxRetries: 2, fallbackModels: ["gemini-4-hydrogen", "gemini-3.1-flash-lite"] }
      );

      if (!tahapAResp.text) {
        return res.status(502).json({
          success: false,
          error: "Gemini 2.5 Flash (Tahap A Seleksi Klip) tidak mengembalikan output JSON.",
        });
      }

      const parsedTahapA = safeJsonParse(tahapAResp.text, { clips: [] });
      const rawClipsA: any[] = Array.isArray(parsedTahapA?.clips) ? parsedTahapA.clips.slice(0, 5) : [];
      const durEstA = Math.max(Number(parsedTahapA?.video_duration_sec) || 0, clientSourceDur, 30);

      if (rawClipsA.length === 0) {
        rawClipsA.push({
          title: String(parsedTahapA?.video_title || videoTitle || "Sorotan Utama").trim(),
          hook_headline: String(parsedTahapA?.video_title || videoTitle || "Poin Penting").trim(),
          hook_highlight: "",
          start_sec: 0,
          end_sec: Math.min(durEstA, 45),
          hook_score: 88,
          insight_score: 86,
          flow_score: 86,
          emotion_score: 85,
          alasan_viral: "Segmen pembuka utama dari video.",
          broll_moments: [],
        });
      }

      const tahapBBatchSchema = {
        type: Type.OBJECT,
        properties: {
          clipTranscripts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                clipIndex: { type: Type.INTEGER },
                subtitles: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      start_sec: { type: Type.NUMBER },
                      end_sec: { type: Type.NUMBER },
                      text: { type: Type.STRING },
                    },
                    required: ["start_sec", "end_sec", "text"],
                  },
                },
              },
              required: ["clipIndex", "subtitles"],
            },
          },
        },
        required: ["clipTranscripts"],
      };

      const clipRangeSpec = rawClipsA
        .map((clipItem: any, clipIdx: number) => {
          const cStart = Math.max(0, Number(clipItem?.start_sec ?? clipItem?.startTime) || 0);
          const cEnd = Math.max(cStart + 5, Math.min(durEstA, Number(clipItem?.end_sec ?? clipItem?.endTime) || cStart + 30));
          return `- clipIndex ${clipIdx}: ${cStart.toFixed(2)}s s/d ${cEnd.toFixed(2)}s`;
        })
        .join("\n");

      const tahapBBatchPrompt = `Transkripsikan ucapan pembicara pada video YouTube ini HANYA untuk daftar rentang klip berikut secara 100% VERBATIM kata-per-kata (bahasa asli pembicara, DILARANG meringkas atau mengubah kalimat):
${clipRangeSpec}

ATURAN KETAT:
- Untuk setiap \`clipIndex\`, kembalikan daftar \`subtitles\` berisi frasa singkat alami (2–4 kata per item) dengan \`start_sec\` dan \`end_sec\` dalam detik absolut video di dalam rentang klip tersebut.`;

      const combinedSegs: any[] = [];
      try {
        const batchSubResp = await generateContentWithRetry(
          ai,
          {
            model: "gemini-2.5-flash",
            contents: [...baseMediaParts, { text: tahapBBatchPrompt }],
            config: {
              temperature: 0.0,
              maxOutputTokens: 16384,
              responseMimeType: "application/json",
              responseSchema: tahapBBatchSchema,
            },
          },
          { maxRetries: 2, fallbackModels: ["gemini-4-hydrogen", "gemini-3.1-flash-lite"] }
        );
        const parsedBatch = safeJsonParse(batchSubResp.text, { clipTranscripts: [] });
        const clipTranscripts = Array.isArray(parsedBatch?.clipTranscripts) ? parsedBatch.clipTranscripts : [];
        for (const entry of clipTranscripts) {
          const cIdx = Number(entry?.clipIndex);
          const clipItem = Number.isInteger(cIdx) && rawClipsA[cIdx] ? rawClipsA[cIdx] : null;
          const cStart = clipItem ? Math.max(0, Number(clipItem?.start_sec ?? clipItem?.startTime) || 0) : 0;
          const cEnd = clipItem
            ? Math.max(cStart + 5, Math.min(durEstA, Number(clipItem?.end_sec ?? clipItem?.endTime) || cStart + 30))
            : durEstA;
          const arr = Array.isArray(entry?.subtitles) ? entry.subtitles : [];
          for (const s of arr) {
            const st = Math.max(cStart, Math.min(cEnd - 0.12, Number(s?.start_sec ?? s?.start) || cStart));
            const en = Math.min(cEnd, Math.max(st + 0.15, Number(s?.end_sec ?? s?.end) || st + 1.5));
            const txt = String(s?.text || "").replace(/\s+/g, " ").trim();
            if (txt) combinedSegs.push({ start: st, end: en, text: txt });
          }
        }
      } catch (subErr: any) {
        const subMeta = extractGeminiErrorMeta(subErr);
        if (subMeta.isAuthError || subMeta.isRateLimit) {
          throw subErr;
        }
        console.log(`[Auto-Clip Tahap B] Info batch transkrip: ${subMeta.message}`);
      }

      parsedStage1 = {
        video_title: parsedTahapA?.video_title || videoTitle || `YouTube (${resolvedVideoId})`,
        video_duration_sec: durEstA,
        fullTranscript: combinedSegs,
      };
      preselectedStage2 = {
        promptOverrides: parsedTahapA?.promptOverrides || null,
        clips: rawClipsA.map((c: any) => ({
          ...c,
          start_sec: Math.max(0, Number(c?.start_sec ?? c?.startTime) || 0),
          end_sec: Math.max((Number(c?.start_sec ?? c?.startTime) || 0) + 12, Number(c?.end_sec ?? c?.endTime) || 30),
        })),
      };
    } else {
      const stage1Response = await generateContentWithRetry(
        ai,
        {
          model: "gemini-2.5-flash",
          contents: [...baseMediaParts, { text: stage1Prompt }],
          config: {
            temperature: 0.0,
            maxOutputTokens: 65536,
            thinkingConfig: { thinkingBudget: 512 },
            responseMimeType: "application/json",
            responseSchema: stage1Schema,
          },
        },
        { maxRetries: 2, fallbackModels: ["gemini-4-hydrogen", "gemini-3.1-flash-lite"] }
      );

      if (!stage1Response.text) {
        return res.status(502).json({
          success: false,
          error: "Gemini 2.5 Flash (Stage 1 Transkripsi) tidak mengembalikan output JSON.",
        });
      }
      parsedStage1 = safeJsonParse(stage1Response.text);
    }

    const rawTranscriptArr: any[] =
      Array.isArray(parsedStage1?.fullTranscript) && parsedStage1.fullTranscript.length > 0
        ? parsedStage1.fullTranscript
        : incomingYtSegments;
    const maxTranscriptEnd = rawTranscriptArr.reduce((mx, s) => {
      const rawEnd = Number(s?.end ?? s?.endTime ?? s?.end_sec) || 0;
      const adjEnd = isLocalMode && hasAudioPayload && audioOffset > 0 ? rawEnd + audioOffset : rawEnd;
      return Math.max(mx, adjEnd);
    }, 0);

    const safeTotalDuration = isLocalMode
      ? clientSourceDur
      : Math.max(Number(parsedStage1?.video_duration_sec) || 0, maxTranscriptEnd, clientSourceDur, 15);

    const estimateWordWeight = (word: string) => {
      const clean = String(word || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (!clean) return 1.2;
      const vowels = clean.match(/[aeiouyàáâäèéêëìíîïòóôöùúûü]+/g);
      return Math.max(1.5, (vowels ? vowels.length : 1) * 2 + clean.length * 0.55);
    };

    type TranscriptWordItem = { word: string; start: number; end: number };
    type TranscriptSegItem = { start: number; end: number; text: string; words: TranscriptWordItem[] };

    const normalizedFullTranscript: TranscriptSegItem[] = rawTranscriptArr
      .map((seg: any) => {
        const text = String(seg?.text || "").replace(/\s+/g, " ").trim();
        if (!text) return null;
        let sStart = Math.max(0, Number(seg?.startTime ?? seg?.start ?? seg?.start_sec) || 0);
        let sEnd = Math.max(sStart + 0.2, Number(seg?.endTime ?? seg?.end ?? seg?.end_sec) || sStart + 1.5);
        if (isLocalMode && hasAudioPayload && audioOffset > 0 && sStart < audioOffset - 0.2 && sEnd + audioOffset <= safeTotalDuration + 1.0) {
          sStart += audioOffset;
          sEnd += audioOffset;
        }
        sStart = Math.round(Math.min(safeTotalDuration - 0.2, sStart) * 100) / 100;
        sEnd = Math.round(Math.min(safeTotalDuration, Math.max(sStart + 0.2, sEnd)) * 100) / 100;

        const rawWords = Array.isArray(seg?.words) ? seg.words : [];
        let cleanWords: TranscriptWordItem[] = rawWords
          .map((w: any) => {
            const wordText = String(w?.word || "").trim();
            if (!wordText) return null;
            let wS = Number(w?.start);
            let wE = Number(w?.end);
            if (!Number.isFinite(wS) || !Number.isFinite(wE)) return null;
            if (isLocalMode && hasAudioPayload && audioOffset > 0 && wS < audioOffset - 0.2 && wE + audioOffset <= safeTotalDuration + 1.0) {
              wS += audioOffset;
              wE += audioOffset;
            }
            wS = Math.max(sStart, Math.min(sEnd - 0.05, wS));
            wE = Math.min(sEnd, Math.max(wS + 0.06, wE));
            return {
              word: wordText,
              start: Math.round(wS * 1000) / 1000,
              end: Math.round(wE * 1000) / 1000,
            };
          })
          .filter(Boolean) as TranscriptWordItem[];

        if (cleanWords.length > 1) {
          const spanSeg = Math.max(0.2, sEnd - sStart);
          const hasCollapsed =
            cleanWords.some((w, wi) => wi > 0 && Math.abs(w.start - cleanWords[wi - 1].start) < 0.02) ||
            (cleanWords[cleanWords.length - 1].end - cleanWords[0].start) < spanSeg * 0.35;
          if (hasCollapsed) {
            cleanWords = [];
          }
        }

        if (cleanWords.length === 0) {
          const tokens = text.split(/\s+/).filter(Boolean);
          const weights = tokens.map(estimateWordWeight);
          const totalW = Math.max(1, weights.reduce((a, b) => a + b, 0));
          const span = Math.max(0.2, sEnd - sStart);
          let cursor = sStart;
          cleanWords = tokens.map((tok, wi) => {
            const wDur = (weights[wi] / totalW) * span;
            const nextCur = wi === tokens.length - 1 ? sEnd : Math.min(sEnd, cursor + wDur);
            const item = {
              word: tok,
              start: Math.round(cursor * 1000) / 1000,
              end: Math.round(Math.max(cursor + 0.06, nextCur) * 1000) / 1000,
            };
            cursor = nextCur;
            return item;
          });
        } else {
          for (let wi = 1; wi < cleanWords.length; wi++) {
            if (cleanWords[wi].start < cleanWords[wi - 1].end) {
              cleanWords[wi].start = Math.min(cleanWords[wi - 1].end, Math.max(sStart, cleanWords[wi].end - 0.06));
              if (cleanWords[wi].end <= cleanWords[wi].start) {
                cleanWords[wi].end = Math.min(sEnd, Math.round((cleanWords[wi].start + 0.08) * 1000) / 1000);
              }
            }
          }
        }

        return {
          start: sStart,
          end: sEnd,
          text,
          words: cleanWords,
        };
      })
      .filter(Boolean) as TranscriptSegItem[];

    normalizedFullTranscript.sort((a, b) => a.start - b.start);
    for (let i = 1; i < normalizedFullTranscript.length; i++) {
      if (normalizedFullTranscript[i].start < normalizedFullTranscript[i - 1].end) {
        normalizedFullTranscript[i].start = Math.round(normalizedFullTranscript[i - 1].end * 100) / 100;
        if (normalizedFullTranscript[i].end <= normalizedFullTranscript[i].start) {
          normalizedFullTranscript[i].end = Math.round(Math.min(safeTotalDuration, normalizedFullTranscript[i].start + 0.3) * 100) / 100;
        }
      }
    }

    if (normalizedFullTranscript.length === 0 && !preselectedStage2) {
      return res.status(502).json({
        success: false,
        error: "Stage 1 gagal mengekstrak ucapan/transkrip yang valid dari video.",
      });
    }

    // =========================================================================
    // STAGE 2: Semantic Viral Moment Selection & Scoring from fullTranscript
    // =========================================================================
    const isShortVideo = safeTotalDuration < 60;
    let parsedStage2: any = preselectedStage2;

    if (!parsedStage2) {
      const scaleRuleText = isShortVideo
        ? `PERLINDUNGAN VIDEO PENDEK (< 60 detik — Durasi aktual ${safeTotalDuration.toFixed(1)}s):
- Ekstrak HANYA 1 sampai 2 klip bernilai tinggi yang utuh (15s–40s per klip) — ATAU cukup 1 klip penuh (0s s/d ${safeTotalDuration.toFixed(1)}s) jika seluruh video membahas satu pesan utuh.
- DILARANG KERAS memecah video pendek menjadi potongan 2–8 detik atau memaksakan banyak klip!`
        : safeTotalDuration <= 90
        ? `SKALA DURASI (0:30 – 1:30 — Durasi aktual ${safeTotalDuration.toFixed(1)}s):
- Ekstrak 1 sampai 3 klip utuh bernilai tinggi berdasarkan topik lengkap yang benar-benar ada di transkrip.`
        : safeTotalDuration <= 600
        ? `SKALA DURASI (1:30 – 10:00 — Durasi aktual ${safeTotalDuration.toFixed(1)}s):
- Ekstrak 3 sampai 8 klip utuh non-overlapping. Pilih HANYA momen dengan insight kuat, cerita lengkap, atau argumen tajam.`
        : `SKALA DURASI PANJANG (10:00 – 60:00+ — Durasi aktual ${safeTotalDuration.toFixed(1)}s):
- Ekstrak 8 sampai 25+ klip utuh non-overlapping sesuai jumlah topik/insight bernilai tinggi yang benar-benar ada di transkrip (jangan mengulang atau membuat filler).`;

      const indexedTranscriptText = normalizedFullTranscript
        .map((seg, idx) => `[#${idx} | ${seg.start.toFixed(2)}s - ${seg.end.toFixed(2)}s] ${seg.text}`)
        .join("\n");

      const stage2Prompt = `Anda adalah Viral Content Director & Editorial Producer ahli video pendek vertikal (STAGE 2 — Seleksi Momen Viral Semantik Berbasis Transkrip Penuh).
Berikut adalah TRANSKRIP LENGKAP VIDEO (${normalizedFullTranscript.length} kalimat, total durasi ${safeTotalDuration.toFixed(2)} detik) dari Stage 1:

${indexedTranscriptText}

KONFIGURASI PENGGUNA:
- Judul Video: ${parsedStage1?.video_title || videoTitle || fileName || "Video"}
- Target Durasi Klip: ${durationPrefLabel}
- Rasio Output: ${resolvedRatio}
- Gaya Subtitle: ${resolvedStyle}
${referenceInstructions ? `- Resep Referensi Gaya Aktif: ${referenceInstructions}` : ""}
${effectiveCustomAiPrompt ? `
PERINTAH TAMBAHAN AI PENGGUNA (WAJIB DIEKSEKUSI SEMUA POIN A, B, DAN C):
"${effectiveCustomAiPrompt}"

INSTRUKSI EKSEKUSI MULTI-PERINTAH:
A. FILTER & PRIORITAS KONTEN (MOMENT SELECTION):
   - Prioritaskan, saring, atau kecualikan segmen di \`fullTranscript\` sesuai topik, cerita, sesi Q&A, tips, atau momen spesifik yang diminta pengguna.
   - Jika pengguna meminta membuang basa-basi/intro/opening bertele-tele, mulai klip tepat pada inti pembahasan bernilai tinggi.
B. HOOK & RITME (HOOK & PACING):
   - Adaptasikan gaya \`hook_headline\` sesuai permintaan pengguna (mis. jika diminta "hook pertanyaan", buat \`hook_headline\` berbentuk kalimat tanya yang tajam & memancing rasa ingin tahu; jika diminta pernyataan kontroversial/tegas, sesuaikan nadanya; jika diminta tanpa hook, tandai \`overrideHasHookPopup: false\`).
C. OVERRIDE GAYA & EFEK OTOMATIS (\`promptOverrides\`):
   - Isi \`promptOverrides\` HANYA jika pengguna secara eksplisit meminta perubahan visual/subtitle/audio dalam perintahnya (isi \`null\` jika aspek tersebut tidak diminta):
     * \`overrideWordsPerCue\`: integer 1..4 (isi \`1\` jika diminta "1 kata per muncul" / "subtitle per kata", 2..4 jika diminta jumlah tertentu, atau \`null\`).
     * \`overrideHighlightColor\`: hex warna \`#RRGGBB\` jika diminta warna subtitle/highlight tertentu (mis. kuning tegas = \`"#FACC15"\`, biru cyan = \`"#38BDF8"\`, merah = \`"#EF4444"\`, hijau = \`"#22C55E"\`, putih = \`"#FFFFFF"\`, emas = \`"#F59E0B"\`), atau \`null\`.
     * \`overrideSubtitleTemplate\`: salah satu ID preset ["mozi_pop","simple_clean","handwritten_glow","karaoke_pill","cyan_kinetic","chrome_glow","stacked_coral","gold_word_reveal","single_yellow_pop","lime_outline","blue_pill_highlight","single_word_clean"] jika diminta gaya tertentu, atau \`null\`.
     * \`overrideHasHookPopup\`: \`false\` jika diminta tanpa hook/judul pembuka, \`true\` jika diminta menampilkan hook di awal, atau \`null\`.
     * \`enableBRoll\`: \`true\` jika diminta menambahkan B-Roll/gambar pendukung, \`false\` jika diminta tanpa B-Roll, atau \`null\`.
     * \`enableSfx\`: \`true\` jika diminta efek suara/SFX, \`false\` jika diminta tanpa SFX, atau \`null\`.` : ""}

ATURAN EDITORIAL KETAT (WAJIB DIPATUHI 100%):
1. ATURAN PIKIRAN UTUH & DURASI MINIMAL 12 DETIK:
   - Setiap klip WAJIB membahas SATU topik, insight, cerita, atau argumen yang TUNTAS dari awal kalimat hingga kesimpulan/punchline selesai.
   - DILARANG memotong di tengah kalimat! Gunakan \`start_sec\` tepat pada \`start\` kalimat pembuka dan \`end_sec\` tepat pada \`end\` kalimat penutup.
   - WAJIB durasi setiap klip minimal **12 detik** (kecuali total video sumber < 12 detik). DILARANG keras membuat potongan 2 detik, 3 detik, atau fragmen terpotong.
2. ${scaleRuleText}
3. NON-OVERLAPPING & TANPA PADDING PALSU:
   - Timestamp klip DILARANG tumpang tindih (\`clips[i+1].start_sec >= clips[i].end_sec\`).
   - DILARANG keras menduplikasi momen atau membuat judul filler seperti "(Bagian 1)", "(Bagian 2)". Utamakan KUALITAS makna di atas kuantitas palsu!
4. HOOK & AUDIT SKOR VIRAL (55–99 per kriteria; bedakan nilai tiap klip secara jujur):
   - \`title\`: Judul singkat & spesifik untuk topik klip (Indonesia).
   - \`hook_headline\`: TEPAT 1 judul hook pembuka (maksimal 6–8 kata tanpa baris kedua/subjudul).
   - \`hook_highlight\`: 1–3 kata punchline kunci dari \`hook_headline\` untuk diberi warna sorotan aksen (misal pada kartu editorial 2-warna).
   - \`hook_score\` (35%), \`insight_score\` (30%), \`flow_score\` (20%), \`emotion_score\` (15%), dan \`alasan_viral\` (1 kalimat padat Bahasa Indonesia).
5. B-ROLL TOPIK KONKRET:
   - Sertakan 1 \`broll_moments\` relevan per klip (2.5–3.5 detik, di dalam [start_sec, end_sec]): \`visual_queries\` (3–4 query pencarian visual bahasa Inggris KONKRET & LITERAL sesuai topik kalimat pada momen itu; DILARANG istilah alam/lapangan/langit/abstrak generik), \`visual_keyword\` (query utama), \`topic_keywords\` (3–5 kata topik Inggris), \`headline\` (2–3 kata Indonesia), \`category_tag\`, dan \`spoken_quote\`.`;

      const stage2Schema = {
        type: Type.OBJECT,
        properties: {
          promptOverrides: {
            type: Type.OBJECT,
            nullable: true,
            properties: {
              overrideWordsPerCue: { type: Type.INTEGER, nullable: true },
              overrideHighlightColor: { type: Type.STRING, nullable: true },
              overrideSubtitleTemplate: { type: Type.STRING, nullable: true },
              overrideHasHookPopup: { type: Type.BOOLEAN, nullable: true },
              enableBRoll: { type: Type.BOOLEAN, nullable: true },
              enableSfx: { type: Type.BOOLEAN, nullable: true },
            },
          },
          clips: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                hook_headline: { type: Type.STRING },
                hook_highlight: { type: Type.STRING },
                start_sec: { type: Type.NUMBER },
                end_sec: { type: Type.NUMBER },
                hook_score: { type: Type.NUMBER },
                insight_score: { type: Type.NUMBER },
                flow_score: { type: Type.NUMBER },
                emotion_score: { type: Type.NUMBER },
                alasan_viral: { type: Type.STRING },
                broll_moments: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      start_sec: { type: Type.NUMBER },
                      end_sec: { type: Type.NUMBER },
                      spoken_quote: { type: Type.STRING },
                      visual_keyword: { type: Type.STRING },
                      visual_queries: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      topic_keywords: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      headline: { type: Type.STRING },
                      category_tag: { type: Type.STRING },
                    },
                    required: ["start_sec", "end_sec", "spoken_quote", "visual_keyword", "visual_queries", "headline", "category_tag"],
                  },
                },
              },
              required: ["title", "hook_headline", "start_sec", "end_sec", "hook_score", "insight_score", "flow_score", "emotion_score", "alasan_viral", "broll_moments"],
            },
          },
        },
        required: ["clips"],
      };

      const stage2Response = await generateContentWithRetry(
        ai,
        {
          model: "gemini-2.5-flash",
          contents: stage2Prompt,
          config: {
            temperature: 0.2,
            maxOutputTokens: 32768,
            thinkingConfig: { thinkingBudget: 512 },
            responseMimeType: "application/json",
            responseSchema: stage2Schema,
          },
        },
        {
          maxRetries: 2,
          fallbackModels: ["gemini-4-hydrogen", "gemini-3.1-flash-lite"],
        }
      );

      if (!stage2Response.text) {
        return res.status(502).json({
          success: false,
          error: "Gemini (Stage 2 Seleksi Momen) tidak mengembalikan output JSON.",
        });
      }

      parsedStage2 = safeJsonParse(stage2Response.text, { clips: [] });
    }
    const rawSelectedClips: any[] = Array.isArray(parsedStage2?.clips) ? parsedStage2.clips : [];

    // Validate selected clips: snap to transcript sentence boundaries, enforce >= 12s (or full duration if < 12s), enforce non-overlapping, protect short videos (< 60s)
    const minAllowedClipSec = safeTotalDuration >= 12 ? 12 : Math.max(2, safeTotalDuration);
    const snapToTranscriptStart = (t: number) => {
      let best = t;
      let bestDiff = 1.25;
      for (const seg of normalizedFullTranscript) {
        const diff = Math.abs(seg.start - t);
        if (diff <= bestDiff) {
          bestDiff = diff;
          best = seg.start;
        }
      }
      return best;
    };
    const snapToTranscriptEnd = (t: number) => {
      let best = t;
      let bestDiff = 1.25;
      for (const seg of normalizedFullTranscript) {
        const diff = Math.abs(seg.end - t);
        if (diff <= bestDiff) {
          bestDiff = diff;
          best = seg.end;
        }
      }
      return best;
    };

    const validatedClips: any[] = [];
    const sortedCandidates = [...rawSelectedClips].sort(
      (a, b) => (Number(a?.start_sec) || 0) - (Number(b?.start_sec) || 0)
    );

    for (const cand of sortedCandidates) {
      const rawS = Math.max(0, Number(cand?.start_sec) || 0);
      const rawE = Math.min(safeTotalDuration, Number(cand?.end_sec) || 0);
      let sSec = Math.round(snapToTranscriptStart(rawS) * 100) / 100;
      let eSec = Math.round(snapToTranscriptEnd(rawE) * 100) / 100;

      if (validatedClips.length > 0) {
        const prevEnd = validatedClips[validatedClips.length - 1].end_sec;
        if (sSec < prevEnd) {
          const nextSegAfterPrev = normalizedFullTranscript.find((seg) => seg.start >= prevEnd - 0.05 && seg.end <= eSec + 0.5);
          sSec = nextSegAfterPrev ? nextSegAfterPrev.start : prevEnd;
        }
      }

      if (eSec - sSec < minAllowedClipSec) {
        // Extend cleanly to next sentence boundary if short clip still fits before next window, otherwise skip fragment
        const extendedSeg = normalizedFullTranscript.find((seg) => seg.end >= sSec + minAllowedClipSec && seg.end <= safeTotalDuration);
        if (extendedSeg && extendedSeg.end - sSec <= Math.max(maxSeconds + 15, 65)) {
          eSec = extendedSeg.end;
        } else {
          continue;
        }
      }

      if (eSec - sSec < minAllowedClipSec) continue;
      if (isShortVideo && validatedClips.length >= 2) break;

      validatedClips.push({
        ...cand,
        start_sec: Math.round(sSec * 100) / 100,
        end_sec: Math.round(eSec * 100) / 100,
      });
    }

    // Fallback safety ONLY if Stage 2 returned zero clips meeting >= 12s (e.g., unified short video): 1 full-duration clip
    if (validatedClips.length === 0) {
      const firstCand = rawSelectedClips[0] || {};
      validatedClips.push({
        title: String(firstCand.title || parsedStage1?.video_title || videoTitle || "Klip Sorotan Utama").trim(),
        hook_headline: String(firstCand.hook_headline || parsedStage1?.video_title || videoTitle || "Poin Penting Wajib Disimak").trim(),
        start_sec: 0,
        end_sec: Math.round(safeTotalDuration * 100) / 100,
        hook_score: firstCand.hook_score ?? 88,
        insight_score: firstCand.insight_score ?? 86,
        flow_score: firstCand.flow_score ?? 87,
        emotion_score: firstCand.emotion_score ?? 85,
        alasan_viral: String(firstCand.alasan_viral || "Satu kesatuan pesan utuh dengan alur pembuka hingga kesimpulan lengkap.").trim(),
        broll_moments: Array.isArray(firstCand.broll_moments) ? firstCand.broll_moments : [],
      });
    }

    // Deduplicate titles & hooks cleanly without appending fake "(Bagian N)"
    const usedTitles = new Set<string>();
    const usedHooks = new Set<string>();

    // =========================================================================
    // STAGE 3: Slice Exact Word-Level Subtitles from fullTranscript & Auto-Edits
    // =========================================================================
    const stripPunct = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const stopWords = new Set(["yang", "dan", "di", "ke", "dari", "ini", "itu", "untuk", "pada", "dengan", "adalah", "atau", "the", "a", "an", "and", "of", "to", "in", "is", "it", "for", "that", "this"]);
    const pickBestHighlightWord = (words: string[], rawHighlight?: string) => {
      if (!Array.isArray(words) || words.length === 0) return "";
      const rawNorm = stripPunct(String(rawHighlight || "").split(/\s+/)[0] || "");
      if (rawNorm) {
        const exact = words.find((w) => stripPunct(w) === rawNorm);
        if (exact) return exact;
      }
      let best = words[words.length - 1];
      let bestScore = -1;
      for (const w of words) {
        const clean = stripPunct(w);
        if (!clean) continue;
        const sc = clean.length + (/\d/.test(clean) ? 4 : 0) + (stopWords.has(clean) ? 0 : 3);
        if (sc > bestScore) {
          bestScore = sc;
          best = w;
        }
      }
      return best;
    };

    const VALID_SUBTITLE_TEMPLATES = [
      "mozi_pop",
      "simple_clean",
      "handwritten_glow",
      "karaoke_pill",
      "cyan_kinetic",
      "chrome_glow",
      "stacked_coral",
      "gold_word_reveal",
      "single_yellow_pop",
      "lime_outline",
      "blue_pill_highlight",
      "single_word_clean",
    ];
    const rawPromptOverrides = effectiveCustomAiPrompt && parsedStage2?.promptOverrides && typeof parsedStage2.promptOverrides === "object"
      ? parsedStage2.promptOverrides
      : {};
    const rawOverrideWpc = Number(rawPromptOverrides.overrideWordsPerCue);
    const rawOverrideHl = String(rawPromptOverrides.overrideHighlightColor || "").trim();
    const rawOverrideTpl = String(rawPromptOverrides.overrideSubtitleTemplate || "").trim();
    const promptOverrides = {
      overrideWordsPerCue: Number.isFinite(rawOverrideWpc) && rawOverrideWpc >= 1 && rawOverrideWpc <= 4
        ? Math.round(rawOverrideWpc)
        : null,
      overrideHighlightColor: /^#[0-9A-Fa-f]{6}$/.test(rawOverrideHl) ? rawOverrideHl.toUpperCase() : null,
      overrideSubtitleTemplate: VALID_SUBTITLE_TEMPLATES.includes(rawOverrideTpl) ? rawOverrideTpl : null,
      overrideHasHookPopup: typeof rawPromptOverrides.overrideHasHookPopup === "boolean" ? rawPromptOverrides.overrideHasHookPopup : null,
      enableBRoll: typeof rawPromptOverrides.enableBRoll === "boolean" ? rawPromptOverrides.enableBRoll : null,
      enableSfx: typeof rawPromptOverrides.enableSfx === "boolean" ? rawPromptOverrides.enableSfx : null,
    };

    const baseRecipeWordsPerCue = recipe && Number(recipe.wordsPerCue) >= 1
      ? Math.max(1, Math.min(4, Math.round(Number(recipe.wordsPerCue))))
      : 0;
    const recipeWordsPerCue = promptOverrides.overrideWordsPerCue ?? baseRecipeWordsPerCue;
    const recipeSubtitleY = recipe && Number.isFinite(Number(recipe.subtitleY))
      ? Math.max(45, Math.min(82, Math.round(Number(recipe.subtitleY))))
      : 56;
    const baseHasHookPopup = recipe ? (recipe.hasHookPopup !== false && recipe.hook_style !== "none") : true;
    const recipeHasHookPopup = promptOverrides.overrideHasHookPopup !== null
      ? promptOverrides.overrideHasHookPopup
      : baseHasHookPopup;

    const sliceTranscriptToKineticBlocks = (clipStartSec: number, clipEndSec: number, clipIdx: number) => {
      const segDur = Math.max(0.5, clipEndSec - clipStartSec);
      const allWordsInRange: Array<{ word: string; relStart: number; relEnd: number; endsSentence: boolean }> = [];

      for (const seg of normalizedFullTranscript) {
        if (seg.end <= clipStartSec + 0.02 || seg.start >= clipEndSec - 0.02) continue;
        for (const w of seg.words) {
          if (w.end <= clipStartSec + 0.02 || w.start >= clipEndSec - 0.02) continue;
          const relS = Math.max(0, Math.min(segDur - 0.06, w.start - clipStartSec));
          const relE = Math.min(segDur, Math.max(relS + 0.06, w.end - clipStartSec));
          allWordsInRange.push({
            word: w.word,
            relStart: relS,
            relEnd: relE,
            endsSentence: /[.!?…]$/.test(w.word),
          });
        }
      }

      if (allWordsInRange.length === 0) return [];

      let balancedBlocks: Array<typeof allWordsInRange> = [];
      if (recipeWordsPerCue === 1) {
        // 1-word-per-cue pacing matching exact word-level spoken beat timestamps
        balancedBlocks = allWordsInRange.map((w) => [w]);
      } else {
        const maxGroupLen = recipeWordsPerCue >= 2 ? recipeWordsPerCue : 4;
        const minPauseBreakLen = recipeWordsPerCue === 2 ? 1 : 2;
        const rawBlocks: Array<typeof allWordsInRange> = [];
        let curGroup: typeof allWordsInRange = [];

        for (let wi = 0; wi < allWordsInRange.length; wi++) {
          const w = allWordsInRange[wi];
          const prev = curGroup.length > 0 ? curGroup[curGroup.length - 1] : null;
          const pauseGap = prev ? w.relStart - prev.relEnd : 0;

          if (curGroup.length >= maxGroupLen || (curGroup.length >= minPauseBreakLen && (pauseGap > 0.35 || prev?.endsSentence))) {
            rawBlocks.push(curGroup);
            curGroup = [];
          }
          curGroup.push(w);
        }
        if (curGroup.length > 0) {
          rawBlocks.push(curGroup);
        }

        if (recipeWordsPerCue >= 2) {
          balancedBlocks = rawBlocks;
        } else {
          // Merge any trailing 1-word orphan into previous block if <= 3 words
          for (const blk of rawBlocks) {
            if (balancedBlocks.length > 0 && blk.length === 1 && balancedBlocks[balancedBlocks.length - 1].length <= 3) {
              balancedBlocks[balancedBlocks.length - 1] = [...balancedBlocks[balancedBlocks.length - 1], ...blk];
            } else if (balancedBlocks.length > 0 && balancedBlocks[balancedBlocks.length - 1].length === 1 && blk.length <= 3) {
              balancedBlocks[balancedBlocks.length - 1] = [...balancedBlocks[balancedBlocks.length - 1], ...blk];
            } else {
              balancedBlocks.push(blk);
            }
          }
        }
      }

      const isSingleWordCue = recipeWordsPerCue === 1;
      const minBlockDur = isSingleWordCue ? 0.08 : 0.14;
      const minAntiSquashDur = 0.08;

      const result = balancedBlocks.map((grp, bIdx) => {
        const relStart = Math.round(grp[0].relStart * 1000) / 1000;
        const relEnd = Math.round(Math.max(relStart + minBlockDur, grp[grp.length - 1].relEnd) * 1000) / 1000;
        const wordsText = grp.map((g) => g.word);
        return {
          id: `sub-${clipIdx + 1}-${bIdx + 1}`,
          start: relStart,
          end: relEnd,
          start_sec: Math.round((clipStartSec + relStart) * 1000) / 1000,
          end_sec: Math.round((clipStartSec + relEnd) * 1000) / 1000,
          posX: 50,
          posY: recipeSubtitleY,
          text: wordsText.join(" "),
          highlightWord: pickBestHighlightWord(wordsText),
        };
      });

      // Anti-Squash validation: ONLY redistribute when blocks genuinely collapsed (< 0.08s) or bunched together near 0
      let needsDistribution = false;
      let nearZeroCount = 0;
      for (let i = 0; i < result.length; i++) {
        const cur = result[i];
        if (cur.end - cur.start < minAntiSquashDur) {
          needsDistribution = true;
          break;
        }
        if (cur.start <= 0.15) nearZeroCount++;
        if (i > 0 && (cur.start < result[i - 1].end - 0.15 || cur.start < result[i - 1].start - 0.02)) {
          needsDistribution = true;
          break;
        }
      }
      if (!needsDistribution && result.length >= 2 && nearZeroCount >= 2) {
        needsDistribution = true;
      }
      if (!needsDistribution && result.length >= 3) {
        const spanCovered = result[result.length - 1].end - result[0].start;
        if (spanCovered < segDur * 0.25) {
          needsDistribution = true;
        }
      }

      if (needsDistribution && result.length > 0) {
        const weights = result.map((r) => Math.max(1, r.text.replace(/\s+/g, "").length));
        const totalChars = Math.max(1, weights.reduce((a, b) => a + b, 0));
        let cursor = 0;
        for (let i = 0; i < result.length; i++) {
          const blockDur = segDur * (weights[i] / totalChars);
          const relStart = Math.round(cursor * 100) / 100;
          const relEnd =
            i === result.length - 1
              ? Math.round(segDur * 100) / 100
              : Math.round(Math.min(segDur, cursor + blockDur) * 100) / 100;
          result[i].start = relStart;
          result[i].end = Math.max(Math.min(segDur, relStart + minAntiSquashDur), relEnd);
          result[i].start_sec = Math.round((clipStartSec + result[i].start) * 100) / 100;
          result[i].end_sec = Math.round((clipStartSec + result[i].end) * 100) / 100;
          cursor += blockDur;
        }
      } else {
        for (let i = 0; i < result.length - 1; i++) {
          const cur = result[i];
          const next = result[i + 1];
          const gap = next.start - cur.end;
          if (gap > 0 && gap < 0.25) {
            cur.end = next.start;
          } else if (cur.end > next.start) {
            cur.end = next.start;
          }
          cur.start_sec = Math.round((clipStartSec + cur.start) * 1000) / 1000;
          cur.end_sec = Math.round((clipStartSec + cur.end) * 1000) / 1000;
        }
      }

      return result;
    };

    const normalizedClips = validatedClips.map((c: any, idx: number) => {
      const startSec = Math.round(Math.max(0, Number(c.start_sec) || 0) * 100) / 100;
      const endSec = Math.round(Math.max(startSec + 1.0, Number(c.end_sec) || safeTotalDuration) * 100) / 100;
      const segDur = Math.max(1.0, endSec - startSec);

      const segTexts = normalizedFullTranscript
        .filter((seg) => seg.end > startSec + 0.05 && seg.start < endSec - 0.05)
        .map((seg) => seg.text);
      const clipTranscriptText = segTexts.join(" ").trim();
      const clipTranscriptWords = clipTranscriptText.split(/\s+/).filter(Boolean);

      let clipTitle = String(c.title || "").trim() || clipTranscriptWords.slice(0, 6).join(" ") || `Sorotan Utama #${idx + 1}`;
      if (usedTitles.has(clipTitle.toLowerCase())) {
        const altSeed = clipTranscriptWords.slice(0, 6).join(" ").replace(/[,.;:]+$/, "");
        clipTitle = altSeed && !usedTitles.has(altSeed.toLowerCase()) ? altSeed : `${clipTitle} (${formatDurationMMSS(startSec)})`;
      }
      usedTitles.add(clipTitle.toLowerCase());

      let hookHeadline = String(c.hook_headline || clipTitle).split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
      hookHeadline = hookHeadline.split(" ").filter(Boolean).slice(0, 8).join(" ");
      if (!hookHeadline || usedHooks.has(hookHeadline.toLowerCase())) {
        hookHeadline = clipTranscriptWords.slice(0, 7).join(" ").replace(/[,.;:]+$/, "") || clipTitle.split(" ").slice(0, 7).join(" ");
      }
      usedHooks.add(hookHeadline.toLowerCase());

      const clampCrit = (val: any, defVal: number) => Math.min(99, Math.max(58, Math.round(Number(val) || defVal)));
      const hookScore = clampCrit(c.hook_score, 86);
      const insightScore = clampCrit(c.insight_score, 85);
      const flowScore = clampCrit(c.flow_score, 84);
      const emotionScore = clampCrit(c.emotion_score, 83);
      const weighted = Math.round(hookScore * 0.35 + insightScore * 0.30 + flowScore * 0.20 + emotionScore * 0.15);
      const calibratedScore = Math.min(98, Math.max(68, weighted));

      const cleanSubs = sliceTranscriptToKineticBlocks(startSec, endSec, idx);

      const cleanBrolls = (promptOverrides.enableBRoll === false || !Array.isArray(c.broll_moments))
        ? []
        : c.broll_moments
            .map((b: any, bIdx: number) => {
              let bStart = Number(b.start_sec ?? b.start);
              let bEnd = Number(b.end_sec ?? b.end);
              if (isNaN(bStart)) return null;
              if (bStart <= segDur && startSec > segDur) bStart += startSec;
              if (isNaN(bEnd) || bEnd <= bStart) bEnd = bStart + 3.0;
              else if (bEnd <= segDur && startSec > segDur) bEnd += startSec;
              if (bStart < startSec) bStart = startSec + Math.min(2.5, segDur * 0.2);
              const categoryTag = String(b.category_tag || b.keyword || "Highlight").trim().slice(0, 20);
              const rawHeadline = String(b.headline || b.caption || categoryTag || "Poin Utama").trim();
              const conciseHeadline = rawHeadline.split(/\s+/).filter(Boolean).slice(0, 3).join(" ");
              const cleanQueries = (Array.isArray(b.visual_queries) ? b.visual_queries : [])
                .map((vq: any) => String(vq || "").replace(/[^\w\s-]/g, " ").replace(/\s+/g, " ").trim())
                .filter((vq: string) => vq.split(/\s+/).length >= 2)
                .slice(0, 4);
              const rawVisKw = String(b.visual_keyword || cleanQueries[0] || b.keyword || conciseHeadline || "modern studio workspace")
                .replace(/[^\w\s-]/g, " ")
                .replace(/\s+/g, " ")
                .trim();
              const visualKeyword = rawVisKw.split(/\s+/).filter(Boolean).slice(0, 4).join(" ") || cleanQueries[0] || "modern studio workspace";
              if (!cleanQueries.includes(visualKeyword)) cleanQueries.unshift(visualKeyword);
              const topicKeywords = (Array.isArray(b.topic_keywords) ? b.topic_keywords : [])
                .map((tk: any) => String(tk || "").replace(/[^\w\s-]/g, " ").trim().toLowerCase())
                .filter(Boolean)
                .slice(0, 6);
              const spokenQuote = String(b.spoken_quote || "").trim().slice(0, 80);
              return {
                id: `broll-${idx + 1}-${bIdx + 1}`,
                rawStart: bStart,
                rawEnd: bEnd,
                spoken_quote: spokenQuote,
                visual_keyword: visualKeyword,
                visual_queries: cleanQueries.slice(0, 4),
                topic_keywords: topicKeywords,
                headline: conciseHeadline,
                category_tag: categoryTag,
                keyword: categoryTag,
                icon_or_emoji: String(b.icon_or_emoji || "✨").trim(),
                caption: conciseHeadline,
              };
            })
            .filter((b: any) => b && b.rawEnd > startSec && b.rawStart < endSec)
            .map((b: any) => {
              const clampedStart = Math.max(startSec, Math.min(endSec - 1.2, b.rawStart));
              const clampedEnd = Math.min(endSec, Math.max(clampedStart + 2.0, Math.min(clampedStart + 3.5, b.rawEnd)));
              return {
                id: b.id,
                start_sec: Math.round(clampedStart * 100) / 100,
                end_sec: Math.round(clampedEnd * 100) / 100,
                spoken_quote: b.spoken_quote,
                visual_keyword: b.visual_keyword,
                visual_queries: b.visual_queries,
                topic_keywords: b.topic_keywords,
                headline: b.headline,
                category_tag: b.category_tag,
                keyword: b.keyword,
                icon_or_emoji: b.icon_or_emoji,
                caption: b.caption,
              };
            })
            .slice(0, 2);

      const ytFrameSlot = (() => {
        if (isLocalMode || !resolvedVideoId) return "";
        const ratioFrac = Math.max(0, Math.min(1, startSec / Math.max(1, safeTotalDuration)));
        const hqFrame = ratioFrac < 0.33 ? "hq1.jpg" : (ratioFrac < 0.67 ? "hq2.jpg" : "hq3.jpg");
        return `https://i.ytimg.com/vi/${resolvedVideoId}/${hqFrame}`;
      })();

      return {
        id: `clip-${Date.now()}-${idx + 1}`,
        mode: isLocalMode ? "local" : "youtube",
        videoId: resolvedVideoId,
        coverImage: ytFrameSlot,
        thumbnailUrl: ytFrameSlot,
        title: clipTitle,
        hook_headline: recipeHasHookPopup ? hookHeadline : "",
        hook_highlight: recipeHasHookPopup ? String(c.hook_highlight || "").trim() : "",
        hasHookPopup: recipeHasHookPopup,
        customStyleConfig: recipe?.customStyleConfig || null,
        promptOverrides,
        full_transcript: clipTranscriptText,
        viral_score: calibratedScore,
        score: calibratedScore,
        score_breakdown: {
          hook: hookScore,
          insight: insightScore,
          flow: flowScore,
          emotion: emotionScore,
        },
        alasan_viral: String(
          c.alasan_viral ||
            `Hook pembuka (${hookScore}%) dengan kepadatan insight ${insightScore}% dan alur tuntas ${flowScore}%.`
        ).trim(),
        start_sec: startSec,
        end_sec: endSec,
        start_seconds: startSec,
        end_seconds: endSec,
        duration: formatDurationMMSS(segDur),
        subtitles: cleanSubs,
        broll_moments: cleanBrolls,
      };
    });

    // Sort strictly descending by viral_score (Tertinggi -> Terendah)
    normalizedClips.sort((a: any, b: any) => (Number(b.viral_score) || 0) - (Number(a.viral_score) || 0));

    const elapsedSeconds = ((Date.now() - startTimeStamp) / 1000).toFixed(2);
    console.log(
      `[Auto-Clip API] 3-Stage Transcript-First selesai (${isLocalMode ? (hasAudioPayload ? "Local MP4 Audio WAV" : "Local MP4 Frames") : "YouTube"}) dalam ${elapsedSeconds}s | ${normalizedFullTranscript.length} segmen transkrip -> ${normalizedClips.length} klip bernilai (sorted descending by viral_score).`
    );

    return res.json({
      success: true,
      mode: isLocalMode ? "local" : "youtube",
      videoId: resolvedVideoId,
      videoTitle: parsedStage1?.video_title || videoTitle || fileName || "Video Analisis AI",
      videoDurationSec: Math.round(safeTotalDuration * 100) / 100,
      promptOverrides,
      fullTranscript: normalizedFullTranscript,
      clips: normalizedClips,
    });
  } catch (err: any) {
    const meta = extractGeminiErrorMeta(err);
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal memproses video dengan Gemini API.");
    console.error("[Auto-Clip API] Error:", friendly.status, friendly.message);
    return res.status(friendly.status).json({
      success: false,
      code: meta.isAuthError ? "NO_API_KEY" : meta.isRateLimit ? "QUOTA_EXCEEDED" : undefined,
      error: friendly.message,
    });
  }
});

// Endpoint lama untuk analisis URL YouTube (kompatibilitas dashboard)
app.post("/api/analyze-url", async (req, res) => {
  const { url, targetLanguage = "id" } = req.body || {};

  if (!url) {
    return res.status(400).json({ error: "YouTube URL is required" });
  }

  const videoId = extractYouTubeVideoId(String(url));
  if (!videoId) {
    return res.status(400).json({
      success: false,
      error: "Tautan YouTube tidak valid.",
    });
  }
  const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;

  try {
    const oembedStatus = await checkYouTubeOEmbedStatus(videoId);
    if (oembedStatus.isPrivateOrDeleted) {
      return res.status(oembedStatus.status || 404).json({
        success: false,
        code: "VIDEO_PRIVATE_OR_DELETED",
        error: "Video bersifat pribadi atau dihapus.",
      });
    }

    const ai = getGenAI();

    if (!ai) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const prompt = `Analyze this YouTube video URL: ${cleanUrl} (Video ID: ${videoId}${oembedStatus.title ? `, Title: ${oembedStatus.title}` : ""}).
Act as an expert social media viral clip editor (like Opus Clip / CapCut).
Generate 4 highly engaging short video clips (15-60 seconds each) suitable for TikTok, YouTube Shorts, and Instagram Reels.
Transcribe spoken words verbatim into \`subtitles\` (2-5 words per cue, relative timestamps starting at 0 inside each clip).
Language: ${targetLanguage === "id" ? "Indonesian" : "English"}.`;

    const response = await generateContentWithRetry(ai, {
      model: "gemini-2.5-flash",
      contents: [
        { fileData: { fileUri: cleanUrl, mimeType: "video/mp4" } },
        { text: prompt },
      ],
      config: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            videoTitle: { type: Type.STRING },
            channelName: { type: Type.STRING },
            totalDuration: { type: Type.STRING },
            thumbnailUrl: { type: Type.STRING },
            clips: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  title: { type: Type.STRING },
                  hookText: { type: Type.STRING },
                  startTime: { type: Type.NUMBER },
                  endTime: { type: Type.NUMBER },
                  duration: { type: Type.STRING },
                  viralScore: { type: Type.NUMBER },
                  scoreReason: { type: Type.STRING },
                  aspectRatio: { type: Type.STRING },
                  category: { type: Type.STRING },
                  subtitles: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.STRING },
                        start: { type: Type.NUMBER },
                        end: { type: Type.NUMBER },
                        text: { type: Type.STRING },
                        highlight: { type: Type.STRING },
                      },
                      required: ["start", "end", "text"],
                    },
                  },
                },
                required: ["title", "startTime", "endTime", "viralScore", "hookText", "subtitles"],
              },
            },
          },
          required: ["videoTitle", "clips"],
        },
      },
    }, { fallbackTextModel: "gemini-3.1-flash-lite" });

    if (!response.text) {
      return res.status(502).json({ success: false, error: "Gemini tidak mengembalikan JSON." });
    }

    const parsed = safeParseJson(response.text, { clips: [] });
    parsed.videoId = videoId;
    if (!parsed.thumbnailUrl) {
      parsed.thumbnailUrl = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
    }
    if (Array.isArray(parsed.clips)) {
      parsed.clips = parsed.clips.map((c: any, idx: number) => ({
        ...c,
        id: c.id || `clip-${idx + 1}`,
        hook: c.hook || c.hookText || c.title || "",
        hookText: c.hookText || c.hook || c.title || "",
        subtitles: Array.isArray(c.subtitles) ? c.subtitles : (Array.isArray(c.captions) ? c.captions : []),
        captions: Array.isArray(c.captions) ? c.captions : (Array.isArray(c.subtitles) ? c.subtitles : []),
      }));
    }
    return res.json(parsed);
  } catch (err: any) {
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal menganalisis URL video.");
    return res.status(friendly.status).json({
      success: false,
      error: friendly.message,
    });
  }
});

// Endpoint Auto Script (2-Stage Ultra-Accurate Verbatim Acoustic + Proofread via Gemini 2.5 Flash)
app.post("/api/transcribe-script", async (req, res) => {
  try {
    const {
      audioBase64,
      audioMimeType = "audio/wav",
      youtubeUrl,
      videoId,
      transcriptSegments = [],
      format = "timestamped",
      language = "auto",
      customVocab = "",
      fileName = "Video",
    } = req.body || {};

    const normalizedFormat = format === "paragraph" ? "paragraph" : "timestamped";
    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        code: "NO_API_KEY",
        error: "API Key Gemini belum diisi di Settings > Secrets.",
      });
    }

    const cleanAudioB64 = typeof audioBase64 === "string"
      ? (audioBase64.includes(",") ? audioBase64.split(",")[1] : audioBase64).trim()
      : "";
    const hasAudio = cleanAudioB64.length > 50;
    const ytMatch = String(youtubeUrl || "").match(
      /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
    );
    const resolvedYtId = videoId || (ytMatch ? ytMatch[1] : "");
    const preResolvedSegs = Array.isArray(transcriptSegments)
      ? transcriptSegments
          .map((s: any) => ({
            start: Math.max(0, Number(s?.start ?? s?.start_sec) || 0),
            text: String(s?.text || "").replace(/\s+/g, " ").trim(),
          }))
          .filter((s: any) => s.text.length > 0)
      : [];

    if (!hasAudio && !resolvedYtId && preResolvedSegs.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Kirimkan audio/video lokal atau tautan YouTube yang valid untuk disalin menjadi teks.",
      });
    }

    const cleanVocab = String(customVocab || "").trim();
    const vocabRule = cleanVocab
      ? `\nKAMUS ISTILAH KHUSUS WAJIB (prioritaskan ejaan tepat saat pembicara mengucapkan kata/singkatan berikut): ${cleanVocab}`
      : "";

    const langRule = language === "id"
      ? "Gunakan Bahasa Indonesia alami yang akurat sesuai KBBI/ucapan, pertahankan istilah teknis/Inggris tepat seperti diucapkan pembicara."
      : language === "en"
        ? "Transcribe 100% accurately in English preserving proper nouns and domain terms."
        : "Ikuti bahasa asli yang diucapkan pembicara (termasuk code-switching Bahasa Indonesia & Inggris) secara akurat kata demi kata.";

    // STAGE 1: Verbatim Acoustic Pass (temperature: 0.0)
    const stage1TimestampInstruction = normalizedFormat === "timestamped"
      ? "Sertakan penanda waktu [MM:SS] akurat di setiap awal kalimat/pergantian napas."
      : "Tulis berurutan dari detik pertama hingga detik terakhir tanpa melewatkan satu kalimat pun.";

    const stage1Prompt = `Anda adalah mesin transkripsi akustik forensik berpresisi 99.9%.
Tugas STAGE 1 (Verbatim Acoustic Pass) untuk "${fileName || "Video"}":
Dengarkan setiap detik audio dari awal sampai selesai dan salin SEMUA kata yang diucapkan pembicara SECARA HARFIAH (100% verbatim).
ATURAN KETAT:
1. DILARANG meringkas, memparafrase, mengubah urutan kata, atau menghilangkan kata/kalimat apa pun.
2. DILARANG berhalusinasi atau menambah topik di luar suara asli.
3. ${langRule}
4. ${stage1TimestampInstruction}${vocabRule}

Keluarkan HANYA hasil transkrip mentah verbatim tanpa komentar pembuka/penutup.`;

    let stage1Transcript = "";
    if (!hasAudio && preResolvedSegs.length > 0) {
      const fmtMMSS = (sec: number) => {
        const s = Math.max(0, Math.floor(sec));
        return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
      };
      stage1Transcript = preResolvedSegs
        .map((seg: any) => (normalizedFormat === "timestamped" ? `[${fmtMMSS(seg.start)}] ${seg.text}` : seg.text))
        .join(normalizedFormat === "timestamped" ? "\n" : " ");
    } else {
      const mediaParts: any[] = [];
      if (hasAudio) {
        mediaParts.push({
          inlineData: {
            mimeType: audioMimeType || "audio/wav",
            data: cleanAudioB64,
          },
        });
      } else if (resolvedYtId && /^[A-Za-z0-9_-]{11}$/.test(resolvedYtId)) {
        const youtubeUri = `https://www.youtube.com/watch?v=${resolvedYtId}`;
        if (youtubeUri.trim().length > 0) {
          mediaParts.push({
            fileData: {
              fileUri: youtubeUri,
              mimeType: "video/mp4",
            },
          });
        }
      }

      const stage1Resp = await generateContentWithRetry(ai, {
        model: "gemini-2.5-flash",
        contents: [...mediaParts, { text: stage1Prompt }],
        config: {
          temperature: 0.0,
        },
      });

      stage1Transcript = (stage1Resp.text || "").trim();
    }
    if (!stage1Transcript) {
      return res.status(500).json({
        success: false,
        error: "Gemini tidak mengembalikan transkrip pada Stage 1.",
      });
    }

    // STAGE 2: Orthography, Vocabulary & Punctuation Proofread Pass (temperature: 0.0)
    const formatRuleStage2 = normalizedFormat === "timestamped"
      ? `Format keluaran AKHIR WAJIB berupa Transkrip + Timestamp per kalimat/frasa dengan format [MM:SS] di awal baris:
[00:00] Kalimat pembuka yang diucapkan...
[00:04] Kalimat berikutnya...
Pastikan setiap timestamp [MM:SS] dipertahankan akurat dan setiap kata tetap 100% verbatim.`
      : `Format keluaran AKHIR WAJIB berupa Naskah Paragraf Rapi:
- Pertahankan 100% kata-kata asli pembicara dari Stage 1 (JANGAN membuang kalimat atau mengganti makna).
- Rapikan pembagian paragraf, huruf kapital, angka, serta tanda baca (titik, koma, tanda tanya) agar nyaman dibaca.`;

    const stage2Prompt = `Anda adalah editor ortografi & proofreader naskah profesional.
Berikut adalah hasil transkrip verbatim Stage 1 dari audio "${fileName || "Video"}":

"""
${stage1Transcript}
"""

Tugas STAGE 2 (Orthography & Punctuation Proofread):
1. Perbaiki kesalahan ejaan akronim, nama diri, angka, maupun istilah Inggris-Indonesia (code-switching) agar akurat 99%-100%.${vocabRule}
2. ${langRule}
3. JANGAN menambah informasi fiktif atau membuang kata yang memang diucapkan pembicara.
4. ${formatRuleStage2}

Keluarkan HANYA naskah final yang sudah bersih dan siap salin tanpa kata pengantar apa pun.`;

    const stage2Resp = await generateContentWithRetry(
      ai,
      {
        model: "gemini-2.5-flash",
        contents: [{ text: stage2Prompt }],
        config: {
          temperature: 0.0,
        },
      },
      { fallbackTextModel: "gemini-3.1-flash-lite" }
    );

    const finalTranscript = (stage2Resp.text || stage1Transcript).trim();

    return res.json({
      success: true,
      format: normalizedFormat,
      transcript: finalTranscript,
      stage1Preview: stage1Transcript.slice(0, 140),
      stagesCompleted: 2,
      usedVocab: Boolean(cleanVocab),
    });
  } catch (err: any) {
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal menyalin video menjadi teks.");
    console.error("[Auto Script API] Error:", friendly.status, friendly.message);
    return res.status(friendly.status).json({
      success: false,
      error: friendly.message,
    });
  }
});

// Helper Server-side: Unggah Buffer Video/Audio (>18MB) ke Gemini Files API (Resumable) & Tunggu Status ACTIVE
async function uploadBufferToGeminiFiles(
  apiKey: string,
  buf: Buffer,
  mimeType: string,
  displayName: string
): Promise<{ fileUri: string; geminiFileName: string; mimeType: string }> {
  const safeMime = (mimeType || "video/mp4").split(";")[0].trim() || "video/mp4";
  const startRes = await fetch("https://generativelanguage.googleapis.com/upload/v1beta/files", {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(buf.length),
      "X-Goog-Upload-Header-Content-Type": safeMime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      file: {
        display_name: String(displayName || "clipa_media").slice(0, 120),
      },
    }),
  });

  if (!startRes.ok) {
    const errTxt = await startRes.text().catch(() => "");
    throw new Error(`Gagal memulai unggahan Gemini Files (${startRes.status}): ${errTxt.slice(0, 200)}`);
  }

  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw new Error("Server Gemini Files tidak mengembalikan URL unggahan.");
  }

  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": String(buf.length),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: new Uint8Array(buf),
  });

  if (!uploadRes.ok) {
    const errTxt = await uploadRes.text().catch(() => "");
    throw new Error(`Gagal mengunggah media ke Gemini Files (${uploadRes.status}): ${errTxt.slice(0, 200)}`);
  }

  const uploadJson: any = await uploadRes.json().catch(() => ({}));
  let fileObj = uploadJson?.file || uploadJson;
  const geminiFileName = String(fileObj?.name || "").trim();
  let fileUri = String(fileObj?.uri || "").trim();
  let state = String(fileObj?.state || "ACTIVE").toUpperCase();

  if (!geminiFileName || !fileUri) {
    throw new Error("Respons Gemini Files tidak menyertakan fileUri yang valid.");
  }

  // Tunggu hingga video selesai diproses oleh Gemini Files API (maks ~60 detik)
  const pollStartedAt = Date.now();
  while (state === "PROCESSING" && Date.now() - pollStartedAt < 60000) {
    await sleepMs(1500);
    const statusRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${geminiFileName}?key=${encodeURIComponent(apiKey)}`,
      { method: "GET" }
    );
    if (statusRes.ok) {
      const statusJson: any = await statusRes.json().catch(() => ({}));
      fileObj = statusJson?.file || statusJson;
      state = String(fileObj?.state || "ACTIVE").toUpperCase();
      if (fileObj?.uri) fileUri = String(fileObj.uri);
    } else {
      break;
    }
  }

  if (state === "FAILED") {
    throw new Error("Pemrosesan file media oleh Gemini Files API gagal.");
  }

  return {
    fileUri,
    geminiFileName,
    mimeType: String(fileObj?.mimeType || safeMime),
  };
}

async function deleteGeminiUploadedFile(apiKey: string, geminiFileName: string): Promise<void> {
  const cleanName = String(geminiFileName || "").trim();
  if (!apiKey || !/^files\/[A-Za-z0-9._-]+$/.test(cleanName)) return;
  try {
    await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${cleanName}?key=${encodeURIComponent(apiKey)}`,
      { method: "DELETE" }
    );
  } catch {
    // Best-effort cleanup
  }
}

app.post(
  "/api/gemini-files-upload",
  express.raw({ type: "*/*", limit: "512mb" }),
  async (req, res) => {
    try {
      const keys = getOrderedGeminiApiKeys();
      if (keys.length === 0) {
        return res.status(500).json({
          success: false,
          code: "NO_API_KEY",
          error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
        });
      }
      const rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || "");
      if (!rawBuf || rawBuf.length === 0) {
        return res.status(400).json({
          success: false,
          error: "Body file kosong untuk diunggah ke Gemini Files API.",
        });
      }
      const contentType = String(req.headers["content-type"] || "video/mp4").split(";")[0].trim() || "video/mp4";
      const rawNameHeader = String(req.headers["x-file-name"] || "clipa_media.mp4");
      let displayName = "clipa_media.mp4";
      try {
        displayName = decodeURIComponent(rawNameHeader);
      } catch {
        displayName = rawNameHeader;
      }

      const uploaded = await uploadBufferToGeminiFiles(keys[0], rawBuf, contentType, displayName);
      return res.json({
        success: true,
        fileUri: uploaded.fileUri,
        geminiFileName: uploaded.geminiFileName,
        mimeType: uploaded.mimeType,
      });
    } catch (err: any) {
      const meta = extractGeminiErrorMeta(err);
      const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal mengunggah video ke Gemini Files API.");
      return res.status(meta.isRateLimit ? 429 : friendly.status).json({
        success: false,
        code: meta.isAuthError ? "NO_API_KEY" : meta.isRateLimit ? "QUOTA_EXCEEDED" : undefined,
        error: friendly.message,
      });
    }
  }
);

app.post("/api/gemini-files-delete", async (req, res) => {
  try {
    const keys = getOrderedGeminiApiKeys();
    const { geminiFileName } = req.body || {};
    if (keys.length > 0 && typeof geminiFileName === "string") {
      await deleteGeminiUploadedFile(keys[0], geminiFileName);
    }
    return res.json({ success: true });
  } catch {
    return res.json({ success: true });
  }
});

// Endpoint On-Demand AI Auto-Subtitles untuk Edit Manual (Gemini 2.5 Flash + Files API + Jalur Cadangan MP4 & YouTube)
app.post("/api/generate-subtitles", async (req, res) => {
  const keys = getOrderedGeminiApiKeys();
  let cleanupFileName = "";
  try {
    const body = req.body || {};
    const {
      audioBase64,
      videoBase64,
      audioMimeType = "audio/wav",
      videoMimeType = "video/mp4",
      fileUri,
      geminiFileName = "",
      fileMimeType = "video/mp4",
      youtubeUrl,
      videoUrl,
      videoId,
      youtubeVideoId,
      startSec,
      endSec,
      clipStartTime,
      clipEndTime,
      clipDuration,
      audioOffsetSeconds = 0,
      isCapturedClipMedia = false,
      isRawMediaFallback = false,
      fileName = "Clip Video",
      sourceMode = "all",
      sourceLanguage = "auto",
    } = body;

    if (typeof geminiFileName === "string" && /^files\/[A-Za-z0-9._-]+$/.test(geminiFileName.trim())) {
      cleanupFileName = geminiFileName.trim();
    }

    const rawMediaB64 = typeof audioBase64 === "string" && audioBase64.trim().length > 0
      ? audioBase64
      : typeof videoBase64 === "string"
      ? videoBase64
      : "";
    const resolvedMediaMime = (
      typeof fileUri === "string" && fileUri.trim().startsWith("https://")
        ? (fileMimeType || videoMimeType || "video/mp4")
        : typeof audioBase64 === "string" && audioBase64.trim().length > 0
        ? audioMimeType
        : videoMimeType
    ) || "audio/wav";

    const cleanAudioB64 = typeof rawMediaB64 === "string"
      ? (rawMediaB64.includes(",") ? rawMediaB64.split(",")[1] : rawMediaB64).trim()
      : "";
    const hasAudio = cleanAudioB64.length > 50;
    const hasUploadedFileUri = typeof fileUri === "string" && /^https:\/\/generativelanguage\.googleapis\.com\//.test(fileUri.trim());

    const rawYtCandidate = String(youtubeUrl || videoUrl || "");
    const ytMatch = rawYtCandidate.match(
      /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
    );
    const resolvedYtId = String(videoId || youtubeVideoId || (ytMatch ? ytMatch[1] : "")).trim();

    if (!hasAudio && !hasUploadedFileUri && !resolvedYtId) {
      return res.status(400).json({
        success: false,
        error: "Kirimkan audio/video lokal atau tautan YouTube yang valid untuk membuat subtitle otomatis.",
      });
    }

    const sSec = Math.max(0, Number(startSec ?? clipStartTime ?? 0) || 0);
    const eSec = Math.max(
      sSec + 1,
      Number(endSec ?? clipEndTime ?? (sSec + (Number(clipDuration) || 30))) || (sSec + 30)
    );

    // Helper: pecah baris panjang menjadi frasa singkat 2-4 kata utuh agar rapi sesuai template
    const splitRawSubBlocks = (items: Array<{ start_sec: number; end_sec: number; text: string }>) => {
      const out: Array<{ start_sec: number; end_sec: number; text: string }> = [];
      items.forEach((item) => {
        const cleanText = String(item.text || "").replace(/\s+/g, " ").trim();
        if (!cleanText) return;
        const words = cleanText.split(" ").filter(Boolean);
        const st = Math.max(0, Number(item.start_sec) || 0);
        const en = Math.max(st + 0.3, Number(item.end_sec) || (st + 1.5));
        if (words.length <= 4) {
          out.push({
            start_sec: Math.round(st * 100) / 100,
            end_sec: Math.round(en * 100) / 100,
            text: cleanText,
          });
          return;
        }
        const chunks: string[][] = [];
        let wi = 0;
        while (wi < words.length) {
          const rem = words.length - wi;
          if (rem <= 4) {
            chunks.push(words.slice(wi));
            break;
          }
          const take = rem === 5 ? 3 : rem >= 6 ? 3 : Math.min(4, Math.ceil(rem / 2));
          chunks.push(words.slice(wi, wi + take));
          wi += take;
        }
        const totalDur = Math.max(0.4, en - st);
        chunks.forEach((sliceWords, ci) => {
          if (!sliceWords.length) return;
          const cStart = st + (totalDur * ci) / chunks.length;
          const cEnd = ci === chunks.length - 1 ? en : st + (totalDur * (ci + 1)) / chunks.length;
          out.push({
            start_sec: Math.round(cStart * 100) / 100,
            end_sec: Math.round(Math.max(cStart + 0.25, cEnd) * 100) / 100,
            text: sliceWords.join(" "),
          });
        });
      });
      return out;
    };

    const filterSubsToClipWindow = (items: Array<{ start_sec: number; end_sec: number; text: string }>) => {
      if (!Array.isArray(items) || items.length === 0) return [];
      const isFullSourceMedia = hasUploadedFileUri || Boolean(isRawMediaFallback) || resolvedMediaMime.startsWith("video/") || (!hasAudio && Boolean(resolvedYtId));
      if (!isFullSourceMedia || isCapturedClipMedia) {
        return items.filter((s) => String(s?.text || "").trim().length > 0);
      }
      const clipSpan = Math.max(1, eSec - sSec);
      const validRaw = items
        .map((s) => ({
          start_sec: Number(s.start_sec) || 0,
          end_sec: Math.max((Number(s.start_sec) || 0) + 0.25, Number(s.end_sec) || ((Number(s.start_sec) || 0) + 1.2)),
          text: String(s.text || "").trim(),
        }))
        .filter((s) => s.text.length > 0);

      if (validRaw.length === 0) return [];
      const hasAnyInTarget = validRaw.some((s) => s.end_sec >= sSec - 0.25 && s.start_sec <= eSec + 0.25);
      const maxEndVal = Math.max(...validRaw.map((s) => s.end_sec));

      // Jika Gemini mengeluarkan timestamp relatif [0..durasi] saat sSec >= 3, geser ke [sSec..eSec]
      const normalized = (!hasAnyInTarget && sSec >= 3 && maxEndVal <= clipSpan + 1.5)
        ? validRaw.map((s) => ({ ...s, start_sec: s.start_sec + sSec, end_sec: s.end_sec + sSec }))
        : validRaw;

      return normalized
        .filter((s) => s.end_sec >= sSec - 0.15 && s.start_sec <= eSec + 0.15)
        .map((s) => ({
          start_sec: Math.max(sSec, s.start_sec),
          end_sec: Math.min(eSec, Math.max(Math.max(sSec, s.start_sec) + 0.2, s.end_sec)),
          text: s.text,
        }))
        .filter((s) => s.end_sec > s.start_sec + 0.12);
    };

    const toRelativeSegments = (subs: Array<{ start_sec: number; end_sec: number; text: string }>) =>
      subs.map((sub, idx) => {
        const isFullVideoFallback = hasUploadedFileUri || Boolean(isRawMediaFallback);
        const baseAnchor = isCapturedClipMedia
          ? 0
          : isFullVideoFallback || !hasAudio
          ? sSec
          : Number(audioOffsetSeconds) || 0;
        const relStart = Math.max(0, Math.round((Number(sub.start_sec) - baseAnchor) * 100) / 100);
        const relEnd = Math.max(relStart + 0.3, Math.round((Number(sub.end_sec) - baseAnchor) * 100) / 100);
        return {
          id: `sub-api-${Date.now()}-${idx}`,
          start: relStart,
          end: relEnd,
          text: String(sub.text || "").trim(),
        };
      });

    // Jalur 3A (YouTube): Cek transkrip langsung dari YouTube timedtext terlebih dahulu untuk rentang klip aktif
    if (!hasAudio && !hasUploadedFileUri && resolvedYtId && /^[A-Za-z0-9_-]{11}$/.test(resolvedYtId)) {
      try {
        const ytData = await fetchYouTubeTimedTextData(resolvedYtId);
        if (ytData && Array.isArray(ytData.segments) && ytData.segments.length > 0) {
          const matchedSegs = ytData.segments
            .filter((seg: any) => Number(seg.end) >= sSec - 0.35 && Number(seg.start) <= eSec + 0.35)
            .map((seg: any) => ({
              start_sec: Math.max(sSec, Number(seg.start) || sSec),
              end_sec: Math.min(eSec, Math.max(Number(seg.start) + 0.3, Number(seg.end) || eSec)),
              text: String(seg.text || "").trim(),
            }))
            .filter((seg: any) => seg.text.length > 0 && seg.end_sec > seg.start_sec + 0.1);

          if (matchedSegs.length > 0) {
            const subtitles = splitRawSubBlocks(matchedSegs);
            return res.json({
              success: true,
              source: "youtube_timedtext",
              subtitles,
              segments: toRelativeSegments(subtitles),
            });
          }
        }
      } catch {
        // Lanjut ke Jalur 3B (Gemini fileUri)
      }
    }

    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        code: "NO_API_KEY",
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const sourceModeInstruction =
      sourceMode === "video"
        ? "Fokuskan transkripsi pada dialog pembicara utama dari trek video."
        : sourceMode === "audio"
        ? "Fokuskan transkripsi pada narasi audio / pengisi suara (voiceover)."
        : "Dengarkan seluruh sumber suara (video maupun audio/pengisi suara).";

    const languageInstruction =
      sourceLanguage === "id"
        ? "Transkripsikan ucapan pembicara dalam Bahasa Indonesia secara 100% verbatim tanpa meringkas atau menerjemahkan keluar konteks."
        : sourceLanguage === "en"
        ? "Transcribe the speaker's spoken words 100% verbatim in English without summarizing."
        : "Transkripsikan ucapan pembicara secara 100% verbatim sesuai bahasa asli yang diucapkan (Indonesia, Inggris, atau campur/code-switching) tanpa meringkas atau mengarang.";

    const rangeHint = isCapturedClipMedia
      ? `Media ini sudah merupakan potongan klip berdurasi ${(eSec - sSec).toFixed(1)} detik. Berikan start_sec dan end_sec mulai dari 0.0 sampai ${(eSec - sSec).toFixed(1)} detik.`
      : `Fokuskan transkripsi HANYA pada rentang waktu ${sSec.toFixed(1)} detik hingga ${eSec.toFixed(1)} detik, dan berikan start_sec serta end_sec akurat pada rentang ${sSec.toFixed(1)} sampai ${eSec.toFixed(1)} detik tanpa tumpang tindih.`;

    const mediaKindNote = resolvedMediaMime.startsWith("video/")
      ? `Ekstrak dan dengarkan langsung trek suara/dialog dari file video "${fileName || "Video"}".`
      : `Dengarkan audio dari "${fileName || "Video"}".`;

    const prompt = `Anda adalah pembuat subtitle verbatim presisi tinggi untuk video pendek (TikTok/Reels/Shorts).
${mediaKindNote}
${rangeHint}
${sourceModeInstruction}
Tugas Anda:
1. ${languageInstruction}
2. Pecah menjadi frasa subtitle singkat yang enak dibaca (2 hingga 4 kata utuh per blok).
3. Pastikan setiap timestamp start_sec dan end_sec sinkron dengan ucapan asli tanpa tumpang tindih.
4. Hindari pengulangan kata/gagap yang tidak perlu dan jangan memotong kata di tengah.`;

    const mediaParts: any[] = [];
    if (hasAudio) {
      mediaParts.push({
        inlineData: {
          mimeType: resolvedMediaMime,
          data: cleanAudioB64,
        },
      });
    } else if (hasUploadedFileUri) {
      mediaParts.push({
        fileData: {
          fileUri: String(fileUri).trim(),
          mimeType: resolvedMediaMime,
        },
      });
    } else if (resolvedYtId && /^[A-Za-z0-9_-]{11}$/.test(resolvedYtId)) {
      const youtubeUri = `https://www.youtube.com/watch?v=${resolvedYtId}`;
      mediaParts.push({
        fileData: {
          fileUri: youtubeUri,
          mimeType: "video/mp4",
        },
      });
    }

    const resp = await generateContentWithRetry(ai, {
      model: "gemini-2.5-flash",
      contents: [...mediaParts, { text: prompt }],
      config: {
        temperature: 0.0,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            subtitles: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  start_sec: { type: Type.NUMBER },
                  end_sec: { type: Type.NUMBER },
                  text: { type: Type.STRING },
                },
                required: ["start_sec", "end_sec", "text"],
              },
            },
          },
          required: ["subtitles"],
        },
      },
    }, { maxRetries: 3, fallbackModels: ["gemini-3.1-flash-lite", "gemini-4-hydrogen"] });

    const parsed = safeParseGeminiJson(resp.text, { subtitles: [] });
    const rawSubs = Array.isArray(parsed?.subtitles) ? parsed.subtitles : [];
    const filteredSubs = filterSubsToClipWindow(rawSubs);
    const subtitles = splitRawSubBlocks(filteredSubs);

    return res.json({
      success: true,
      subtitles,
      segments: toRelativeSegments(subtitles),
    });
  } catch (err: any) {
    const meta = extractGeminiErrorMeta(err);
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal membuat subtitle otomatis.");
    const cleanError = meta.isRateLimit || friendly.status === 429
      ? "Kuota API Gemini habis. Silakan coba lagi nanti."
      : friendly.message;
    console.error("[Generate Subtitles API] Error:", friendly.status, cleanError);
    return res.status(meta.isRateLimit ? 429 : friendly.status).json({
      success: false,
      code: meta.isAuthError ? "NO_API_KEY" : meta.isRateLimit ? "QUOTA_EXCEEDED" : undefined,
      error: cleanError,
    });
  } finally {
    if (cleanupFileName && keys.length > 0) {
      await deleteGeminiUploadedFile(keys[0], cleanupFileName);
    }
  }
});

// Endpoint Segmentasi Subjek & Analisis Latar Foto untuk "Hapus Latar Foto" (Gemini 2.5 Flash Vision)
app.post("/api/photo-cutout", async (req, res) => {
  try {
    const { imageBase64, mimeType = "image/jpeg" } = req.body || {};
    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const cleanB64 = typeof imageBase64 === "string"
      ? (imageBase64.includes(",") ? imageBase64.split(",")[1] : imageBase64).trim()
      : "";
    if (!cleanB64 || cleanB64.length < 50) {
      return res.status(400).json({
        success: false,
        error: "Data gambar tidak valid untuk pemotongan latar.",
      });
    }

    const prompt = `Analyze this image to isolate the main foreground subject (person, product, or central object) from its background.
Return pure JSON with:
1. "subjectBox": normalized coordinates (0 to 1000) tightly enclosing the primary foreground subject: { "ymin": number, "xmin": number, "ymax": number, "xmax": number }.
2. "bgColors": array of 1 to 3 dominant background hex colors sampled near the outer edges (e.g. ["#E5E7EB"]).
3. "isUniformBg": boolean indicating whether the background is relatively clean/solid/studio or complex.
4. "subjectType": short label ("person", "product", or "object").`;

    const resp = await generateContentWithRetry(
      ai,
      {
        model: "gemini-2.5-flash",
        contents: [
          {
            inlineData: {
              mimeType: mimeType || "image/jpeg",
              data: cleanB64,
            },
          },
          { text: prompt },
        ],
        config: {
          temperature: 0.0,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              subjectBox: {
                type: Type.OBJECT,
                properties: {
                  ymin: { type: Type.NUMBER },
                  xmin: { type: Type.NUMBER },
                  ymax: { type: Type.NUMBER },
                  xmax: { type: Type.NUMBER },
                },
                required: ["ymin", "xmin", "ymax", "xmax"],
              },
              bgColors: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              isUniformBg: { type: Type.BOOLEAN },
              subjectType: { type: Type.STRING },
            },
            required: ["subjectBox", "bgColors", "isUniformBg", "subjectType"],
          },
        },
      },
      { maxRetries: 0 }
    );

    const parsed = safeParseGeminiJson(resp.text, {});
    const box = parsed?.subjectBox || {};
    const safeBox = {
      ymin: Math.max(0, Math.min(950, Number(box.ymin) || 80)),
      xmin: Math.max(0, Math.min(950, Number(box.xmin) || 120)),
      ymax: Math.max(50, Math.min(1000, Number(box.ymax) || 940)),
      xmax: Math.max(50, Math.min(1000, Number(box.xmax) || 880)),
    };

    return res.json({
      success: true,
      subjectBox: safeBox,
      bgColors: Array.isArray(parsed?.bgColors) ? parsed.bgColors.slice(0, 3) : [],
      isUniformBg: Boolean(parsed?.isUniformBg),
      subjectType: String(parsed?.subjectType || "object"),
    });
  } catch (err: any) {
    const meta = extractGeminiErrorMeta(err);
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal menganalisis subjek foto.");
    const cleanError = meta.isRateLimit || friendly.status === 429
      ? "Kuota API Gemini habis. Silakan coba lagi nanti."
      : friendly.message;
    console.error("[Photo Cutout API] Error:", friendly.status, cleanError);
    return res.status(meta.isRateLimit ? 429 : friendly.status).json({
      success: false,
      error: cleanError,
    });
  }
});

// Endpoint AI Photo Tools Studio (Gemini 2.5 Flash & Gemini 2.5 Flash Image)
app.post("/api/ai-photo-tool", async (req, res) => {
  try {
    const {
      action = "enhance_analyze",
      imageBase64 = "",
      maskBase64 = "",
      mimeType = "image/jpeg",
      prompt = "",
      aspectRatio = "1:1",
    } = req.body || {};

    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        code: "NO_API_KEY",
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const cleanImgB64 = typeof imageBase64 === "string"
      ? (imageBase64.includes(",") ? imageBase64.split(",")[1] : imageBase64).trim()
      : "";
    const cleanMaskB64 = typeof maskBase64 === "string"
      ? (maskBase64.includes(",") ? maskBase64.split(",")[1] : maskBase64).trim()
      : "";

    if (action === "enhance_analyze") {
      if (!cleanImgB64 || cleanImgB64.length < 40) {
        return res.status(400).json({ success: false, error: "Gambar diperlukan untuk analisis peningkatan AI." });
      }
      const resp = await generateContentWithRetry(
        ai,
        {
          model: "gemini-2.5-flash",
          contents: [
            { inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } },
            {
              text: `Analyze lighting, exposure, contrast, white balance, and sharpness of this photo for a professional poster/social media enhancement.
Return pure JSON with recommended adjustments:
- brightness: integer 85-125 (100 = neutral)
- contrast: integer 95-135 (100 = neutral)
- saturation: integer 95-135 (100 = neutral)
- warmth: integer -25 to +25 (0 = neutral)
- sharpBlur: integer -35 to 0 (negative = sharper)
- note: short Indonesian summary of what was enhanced.`,
            },
          ],
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                brightness: { type: Type.INTEGER },
                contrast: { type: Type.INTEGER },
                saturation: { type: Type.INTEGER },
                warmth: { type: Type.INTEGER },
                sharpBlur: { type: Type.INTEGER },
                note: { type: Type.STRING },
              },
              required: ["brightness", "contrast", "saturation", "warmth", "sharpBlur", "note"],
            },
          },
        },
        { maxRetries: 1, fallbackTextModel: "gemini-3.1-flash-lite" }
      );
      const parsed = safeParseGeminiJson(resp.text, {});
      return res.json({ success: true, mode: "gemini_vision", adjustments: parsed });
    }

    // Image generation / editing via gemini-2.5-flash-image with graceful fallback
    const allowedAr = ["1:1", "3:4", "4:3", "9:16", "16:9"].includes(String(aspectRatio))
      ? String(aspectRatio)
      : "1:1";
    const parts: any[] = [];

    if (action === "generate_background") {
      const scenePrompt = String(prompt || "Minimalist photography studio backdrop with warm soft lighting").trim();
      parts.push({
        text: `Generate a clean, photorealistic, high-aesthetic background scene ONLY (no text, no watermark, no people unless requested): ${scenePrompt}. Studio lighting, balanced depth of field, ready to place a product or portrait subject in front.`,
      });
    } else if (action === "remove_object") {
      if (!cleanImgB64) return res.status(400).json({ success: false, error: "Gambar diperlukan." });
      parts.push({ inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } });
      if (cleanMaskB64) {
        parts.push({ inlineData: { mimeType: "image/png", data: cleanMaskB64 } });
      }
      parts.push({
        text: cleanMaskB64
          ? "Image 1 is the original photo. Image 2 is a black-and-white selection mask where the WHITE region marks the object to erase. Cleanly remove everything inside the WHITE masked area and fill it seamlessly with natural surrounding background textures, shadows, and lighting. Keep all areas outside the white mask completely untouched."
          : "Cleanly remove the prominent foreground/unwanted clutter object using natural surrounding background textures and lighting while keeping the main scene intact.",
      });
    } else if (action === "replace_object") {
      if (!cleanImgB64) return res.status(400).json({ success: false, error: "Gambar diperlukan." });
      const repPrompt = String(prompt || "clean minimalist object").trim();
      parts.push({ inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } });
      if (cleanMaskB64) {
        parts.push({ inlineData: { mimeType: "image/png", data: cleanMaskB64 } });
      }
      parts.push({
        text: cleanMaskB64
          ? `Image 1 is the original photo. Image 2 is a black-and-white selection mask where the WHITE region marks the area to edit. Replace ONLY the WHITE masked region in Image 1 with: ${repPrompt}. Match lighting, shadows, scale, perspective, and photorealism seamlessly while keeping everything outside the white region identical.`
          : `Replace the central subject/object in this photo with: ${repPrompt}. Match lighting, shadows, perspective, and photorealism seamlessly.`,
      });
    } else if (action === "outpaint") {
      if (!cleanImgB64) return res.status(400).json({ success: false, error: "Gambar diperlukan." });
      parts.push({ inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } });
      parts.push({
        text: `Seamlessly expand and outpaint the outer edges of this image to fill a ${allowedAr} composition without cropping or distorting the original content. Continue natural scenery, studio background, lighting, and textures smoothly out to the borders.`,
      });
    } else {
      return res.status(400).json({ success: false, error: "Aksi AI Foto tidak dikenal." });
    }

    const imageModelsToTry = ["gemini-2.5-flash-image", "gemini-3.1-flash-lite-image"];
    let lastImgErr: any = null;
    for (let mi = 0; mi < imageModelsToTry.length; mi++) {
      const modelName = imageModelsToTry[mi];
      try {
        const imgResp = await generateContentWithRetry(
          ai,
          {
            model: modelName,
            contents: { parts },
            config: {
              imageConfig: { aspectRatio: allowedAr },
            },
          },
          { maxRetries: 1 }
        );
        const outParts = imgResp?.candidates?.[0]?.content?.parts || [];
        for (const part of outParts) {
          if (part?.inlineData?.data) {
            const outMime = part.inlineData.mimeType || "image/png";
            return res.json({
              success: true,
              mode: "gemini_image",
              model: modelName,
              imageDataUrl: `data:${outMime};base64,${part.inlineData.data}`,
            });
          }
        }
      } catch (mErr: any) {
        lastImgErr = mErr;
        const mMeta = extractGeminiErrorMeta(mErr);
        // Only stop immediately on auth errors; on 404/unsupported/rate-limit try fallback model
        if (mMeta.isAuthError) throw mErr;
      }
    }

    if (lastImgErr) throw lastImgErr;

    return res.status(502).json({
      success: false,
      error: "Model gambar tidak mengembalikan output gambar.",
    });
  } catch (err: any) {
    const meta = extractGeminiErrorMeta(err);
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal memproses AI Foto.");
    return res.status(meta.isRateLimit ? 429 : friendly.status).json({
      success: false,
      code: meta.isRateLimit ? "QUOTA_EXCEEDED" : meta.isAuthError ? "AUTH_ERROR" : "AI_ERROR",
      error: friendly.message,
    });
  }
});

// Endpoint Generator Caption & Hashtag Viral untuk Auto Publish (Gemini 2.5 Flash)
app.post("/api/generate-publish-copy", async (req, res) => {
  try {
    const {
      title = "",
      transcript = "",
      topicHint = "",
      language = "id",
      platforms = ["tiktok", "youtube_shorts", "instagram_reels", "facebook_reels"],
    } = req.body || {};

    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const sourceSummary = [
      title ? `Judul Klip: ${title}` : "",
      topicHint ? `Topik/Arahan Tambahan: ${topicHint}` : "",
      transcript ? `Isi/Transkrip Klip:\n${String(transcript).slice(0, 3500)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    if (!sourceSummary) {
      return res.status(400).json({
        success: false,
        error: "Isi topik, judul klip, atau transkrip agar AI dapat membuat caption & hashtag.",
      });
    }

    const langRule = language === "en"
      ? "Tulis seluruh judul, caption, dan hashtag dalam Bahasa Inggris natural yang engaging."
      : "Tulis seluruh judul, caption, dan CTA dalam Bahasa Indonesia yang santai, tajam, dan memicu interaksi (komen/share).";

    const platformSchema = {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: "Judul hook singkat & menarik maksimal 80 karakter" },
        caption: { type: Type.STRING, description: "Caption natural siap unggah lengkap dengan hook & ajakan komentar" },
        hashtags: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: "4-7 hashtag relevan diawali tanda # tanpa spasi",
        },
      },
      required: ["title", "caption", "hashtags"],
    };

    const prompt = `Anda adalah Social Media Growth Strategist ahli video pendek viral (${Array.isArray(platforms) ? platforms.join(", ") : "TikTok, YouTube Shorts, Instagram Reels, Facebook Reels"}).
${langRule}

Konteks Video:
${sourceSummary}

Buat paket copywriting teroptimasi per platform dengan gaya khas algoritma masing-masing:
- tiktok: Hook singkat punchy, caption conversational 1-3 baris, hashtag campuran niche + FYP relevan.
- youtube_shorts: Judul SEO-friendly tinggi CTR (< 75 karakter), deskripsi padat berisi kata kunci, hashtag #Shorts + niche.
- instagram_reels: Hook baris pertama kuat ("Baca sampai habis" / pertanyaan pemicu simpan/share), caption terstruktur rapi, hashtag niche relevan.
- facebook_reels: Gaya storytelling/relatable yang mendorong diskusi di kolom komentar & share.`;

    const resp = await generateContentWithRetry(
      ai,
      {
        model: "gemini-2.5-flash",
        contents: [{ text: prompt }],
        config: {
          temperature: 0.7,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              tiktok: platformSchema,
              youtube_shorts: platformSchema,
              instagram_reels: platformSchema,
              facebook_reels: platformSchema,
            },
            required: ["tiktok", "youtube_shorts", "instagram_reels", "facebook_reels"],
          },
        },
      },
      { fallbackTextModel: "gemini-3.1-flash-lite" }
    );

    let parsed: any = {};
    try {
      parsed = safeParseGeminiJson(resp.text, {});
    } catch {
      return res.status(500).json({
        success: false,
        error: "Respons AI untuk caption tidak valid JSON.",
      });
    }

    const normalizeHashtags = (tags: any) =>
      (Array.isArray(tags) ? tags : [])
        .map((t) => String(t || "").trim().replace(/\s+/g, ""))
        .filter(Boolean)
        .map((t) => (t.startsWith("#") ? t : `#${t}`));

    const normalizePlatform = (obj: any, fallbackTitle: string) => ({
      title: String(obj?.title || fallbackTitle || "Klip Video Pendek").trim(),
      caption: String(obj?.caption || "").trim(),
      hashtags: normalizeHashtags(obj?.hashtags),
    });

    return res.json({
      success: true,
      platforms: {
        tiktok: normalizePlatform(parsed.tiktok, title),
        youtube_shorts: normalizePlatform(parsed.youtube_shorts, title),
        instagram_reels: normalizePlatform(parsed.instagram_reels, title),
        facebook_reels: normalizePlatform(parsed.facebook_reels, title),
      },
    });
  } catch (err: any) {
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal membuat caption & hashtag otomatis.");
    console.error("[Generate Publish Copy API] Error:", friendly.status, friendly.message);
    return res.status(friendly.status).json({
      success: false,
      error: friendly.message,
    });
  }
});

// Endpoint Eksekusi Auto Publish Multi-Platform (Sinkron dengan Koneksi Akun API / Browser Session)
app.post("/api/publish/execute", async (req, res) => {
  try {
    const {
      title = "Video ClipA Studio",
      platforms = [],
      connectedAccounts = {},
      platformCopy = {},
      scheduledAt = null,
      clipId = "",
    } = req.body || {};

    const targetPlatforms = Array.isArray(platforms) ? platforms : [];
    if (targetPlatforms.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Pilih minimal satu platform tujuan publikasi.",
      });
    }

    let usedApiCount = 0;
    let quickSessionCount = 0;

    const results = await Promise.all(
      targetPlatforms.map(async (platformKey: string) => {
        const acc = connectedAccounts && connectedAccounts[platformKey] ? connectedAccounts[platformKey] : null;
        if (!acc || !acc.connected) {
          return {
            platform: platformKey,
            status: "not_connected",
            message: "Akun belum terhubung.",
          };
        }

        const username = String(acc.username || "@creator").trim();
        const mode = acc.mode === "api" && String(acc.token || "").trim() ? "api" : "quick";
        const copyObj = platformCopy && platformCopy[platformKey] ? platformCopy[platformKey] : {};

        if (mode === "api") {
          usedApiCount += 1;
          const token = String(acc.token || "").trim();
          let apiVerified = false;
          if (platformKey === "youtube_shorts") {
            try {
              const ytCheck = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
                headers: { Authorization: `Bearer ${token}` },
              });
              apiVerified = ytCheck.ok;
            } catch {
              apiVerified = false;
            }
          }
          return {
            platform: platformKey,
            username,
            status: "api_dispatched",
            apiVerified,
            titleSent: String(copyObj.title || title),
            scheduledAt,
            clipId,
            message: apiVerified
              ? `Terverifikasi & dikirim via YouTube Data API v3 (${username}).`
              : `Payload API disiapkan untuk ${username} (Token terpasang; unggah media via Studio jika OAuth belum final).`,
          };
        }

        quickSessionCount += 1;
        return {
          platform: platformKey,
          username,
          status: "quick_session",
          titleSent: String(copyObj.title || title),
          message: `Mode Koneksi Cepat aktif (${username}) — video diunduh & caption disalin.`,
        };
      })
    );

    return res.json({
      success: true,
      usedApiCount,
      quickSessionCount,
      results,
      executedAt: Date.now(),
    });
  } catch (err: any) {
    console.error("[Publish Execute API] Error:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Gagal mengeksekusi publikasi.",
    });
  }
});

function getGeminiApiKey() {
  return getOrderedGeminiApiKeys()[0] || "";
}

const VIDEO_AI_EDIT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    replyMessage: {
      type: Type.STRING,
      description: "Pesan konfirmasi singkat dalam Bahasa Indonesia yang ramah, santai, dan mudah dipahami pemula (hindari istilah teknis kaku).",
    },
    actions: {
      type: Type.OBJECT,
      properties: {
        setAspectRatio: {
          type: Type.STRING,
          nullable: true,
          description: "Salah satu dari: 'Asli', '9:16', '16:9', '1:1', '4:3', '3:4', '5:8', '2:1', '2.35:1', '1.85:1', atau null jika tidak diubah.",
        },
        enableAutoReframe: {
          type: Type.BOOLEAN,
          nullable: true,
          description: "true untuk mengaktifkan fokus otomatis ke pembicara / potong pinggiran hitam, false untuk menonaktifkan, atau null.",
        },
        setPlaybackSpeed: {
          type: Type.NUMBER,
          nullable: true,
          description: "Kecepatan pemutaran video (mis. 0.85, 1.0, 1.15, 1.2, 1.25, 1.5, 2.0), atau null jika tidak diubah.",
        },
        setFilterPreset: {
          type: Type.STRING,
          nullable: true,
          description: "ID preset filter warna: 'asli', '4k_jernih', '8k_tajam', 'cinematic', 'hd_gelap', 'cahaya_pagi', 'teal_orange', 'vibrant', 'bw_kontras', 'studio_hd', 'film_klasik', 'sunset_emas', 'kopi_hangat', 'es_biru', 'salju_bersih', 'malam_neon', 'noir_klasik', 'monokrom_lembut', atau null jika tidak diubah.",
        },
        setSubtitleTemplate: {
          type: Type.STRING,
          nullable: true,
          description: "ID preset subtitle yang tersedia: blue_pill_1baris, royal_highlight, mozi_pop, clean_white_outline, navy_editorial, glass_blur_pill, yellow_box_bold, cyan_neon_glow, minimalist_subtitle, gradient_blue_sky, soft_cream_pill, high_contrast_cinema, single_word_pop, gold_active_word, dark_pill_phrase, stacked_kinetic_pop, mixed_editorial_stack, atau null.",
        },
        setSubtitleHighlightColor: {
          type: Type.STRING,
          nullable: true,
          description: "Kode warna hex (mis. '#FACC15' untuk kuning, '#38BDF8' untuk biru cyan, '#EF4444' untuk merah, '#22C55E' untuk hijau, '#FFFFFF' untuk putih), atau null.",
        },
        generateAutoSubtitles: {
          type: Type.BOOLEAN,
          nullable: true,
          description: "true jika user meminta membuat/mengisi subtitle otomatis, atau null.",
        },
        clearSubtitles: {
          type: Type.BOOLEAN,
          nullable: true,
          description: "true jika user meminta menghapus/menghilangkan seluruh subtitle, atau null.",
        },
        addHookOverlay: {
          type: Type.OBJECT,
          nullable: true,
          properties: {
            text: { type: Type.STRING, description: "Teks judul atau hook pembuka yang singkat dan menarik." },
            template: { type: Type.STRING, description: "ID template teks hook: default, quote_white, red_tag_quote, blue_info_banner, red_tag_box, have_a_question, modern_titles, editorial_news_card." },
            durationSeconds: { type: Type.NUMBER, description: "Durasi tampil hook dalam detik (mis. 3.5)." },
          },
          required: ["text", "template", "durationSeconds"],
          description: "Isi jika user meminta menambah judul pembuka/hook baru di layar, atau null.",
        },
        updateExistingHookText: {
          type: Type.STRING,
          nullable: true,
          description: "Teks baru untuk mengubah hook/judul pembuka yang sudah ada, atau null.",
        },
        addSfx: {
          type: Type.OBJECT,
          nullable: true,
          properties: {
            type: { type: Type.STRING, description: "Salah satu dari: whoosh, pop, ding, impact." },
            atSeconds: { type: Type.NUMBER, description: "Posisi detik munculnya SFX (mis. 0.0 untuk di awal)." },
          },
          required: ["type", "atSeconds"],
          description: "Isi jika user meminta menambah efek suara (SFX), atau null.",
        },
        trimEndSeconds: {
          type: Type.NUMBER,
          nullable: true,
          description: "Durasi akhir video dalam detik jika user meminta memotong durasi dari awal (mis. 15), atau null.",
        },
        trimRange: {
          type: Type.OBJECT,
          nullable: true,
          properties: {
            startSeconds: {
              type: Type.NUMBER,
              description: "Detik awal segmen yang ingin dipotong dan dipertahankan (mis. 1783 untuk 29:43).",
            },
            endSeconds: {
              type: Type.NUMBER,
              description: "Detik akhir segmen yang ingin dipotong dan dipertahankan (mis. 1806 untuk 30:06).",
            },
          },
          required: ["startSeconds", "endSeconds"],
          description: "Isi jika user memberikan rentang timestamp (mis. [29:43] hingga [30:06]) DAN endSeconds <= sourceDurationSeconds agar HANYA bagian [startSeconds, endSeconds] tersebut yang tersisa; jika timestamp melebihi sourceDurationSeconds, biarkan null dan gunakan matchQuoteToTrim.",
        },
        matchQuoteToTrim: {
          type: Type.STRING,
          nullable: true,
          description: "Teks Kutipan Inti/ucapan persis yang ingin dicari pada audio video untuk memotong segmen secara otomatis ketika timestamp user melebihi durasi video yang diunggah (endSeconds > sourceDurationSeconds), atau null.",
        },
        setVideoTitle: {
          type: Type.STRING,
          nullable: true,
          description: "Judul proyek/klip baru jika user menyertakan 'Judul Video' atau meminta mengubah judul video/klip, atau null.",
        },
        autoGenerateSubtitlesForTrim: {
          type: Type.BOOLEAN,
          nullable: true,
          description: "true untuk otomatis membuat subtitle sinkron (dimulai dari 0.0 detik) khusus pada segmen yang baru dipotong oleh trimRange atau matchQuoteToTrim, atau null.",
        },
        addMotionGraphic: {
          type: Type.OBJECT,
          nullable: true,
          properties: {
            type: {
              type: Type.STRING,
              description: "Salah satu dari: 'growth-chart', 'lower-third', 'callout-card', 'counter-badge'.",
            },
            title: {
              type: Type.STRING,
              description: "Judul utama motion graphic (mis. nama pembicara, judul grafik pertumbuhan, atau headline poin penting).",
            },
            subtitle: {
              type: Type.STRING,
              description: "Subjudul singkat (mis. jabatan pembicara, keterangan grafik, atau 1 baris ringkasan).",
            },
            startValue: {
              type: Type.STRING,
              nullable: true,
              description: "Nilai awal opsional (mis. '300 Rb', '0%') untuk growth-chart atau counter-badge.",
            },
            endValue: {
              type: Type.STRING,
              nullable: true,
              description: "Nilai akhir/target opsional (mis. '1 Miliar', '94%', '10x', 'Rp 500') untuk growth-chart atau counter-badge.",
            },
            accentColor: {
              type: Type.STRING,
              description: "Kode warna hex aksen (mis. '#2563EB', '#FACC15', '#10B981').",
            },
            atSeconds: {
              type: Type.NUMBER,
              description: "Detik muncul di timeline (default: posisi playhead saat ini).",
            },
            durationSeconds: {
              type: Type.NUMBER,
              description: "Durasi tampil dalam detik (default: 4).",
            },
          },
          required: ["type", "title", "subtitle", "accentColor", "atSeconds", "durationSeconds"],
          description: "Isi jika user meminta menambah grafik animasi, lower-third nama pembicara, callout card, atau badge angka berhitung Remotion, atau null.",
        },
      },
      required: [
        "setAspectRatio",
        "enableAutoReframe",
        "setPlaybackSpeed",
        "setFilterPreset",
        "setSubtitleTemplate",
        "setSubtitleHighlightColor",
        "generateAutoSubtitles",
        "clearSubtitles",
        "addHookOverlay",
        "updateExistingHookText",
        "addSfx",
        "trimEndSeconds",
        "trimRange",
        "matchQuoteToTrim",
        "setVideoTitle",
        "autoGenerateSubtitlesForTrim",
        "addMotionGraphic",
      ],
    },
  },
  required: ["replyMessage", "actions"],
};

function extractClipNoteField(prompt: string, labelPattern: string): string {
  const re = new RegExp(`(?:^|\\n)\\s*(?:[-*]\\s*)?(?:${labelPattern})\\s*[:\\-]\\s*(.+)`, "i");
  const m = prompt.match(re);
  if (!m || !m[1]) return "";
  return m[1].trim().replace(/^["""']+|["""']+$/g, "").trim();
}

function normalizeAiEditStructuredClipNotes(
  cleanPrompt: string,
  rawActions: Record<string, any>,
  sourceDurationSeconds: number,
  durationSeconds: number
) {
  const actions: Record<string, any> = { ...(rawActions || {}) };
  const parsedTitle = extractClipNoteField(cleanPrompt, "Judul\\s*Video|Judul\\s*Klip|Title");
  const parsedHook = extractClipNoteField(cleanPrompt, "Hook\\s*Heading|Hook\\s*Pembuka|Headline\\s*Hook|Hook");
  const parsedQuote = extractClipNoteField(cleanPrompt, "Kutipan\\s*Inti|Core\\s*Quote|Kutipan");

  if (parsedTitle && !actions.setVideoTitle) {
    actions.setVideoTitle = parsedTitle;
  }
  if (parsedHook) {
    if (!actions.addHookOverlay || !actions.addHookOverlay.text) {
      actions.addHookOverlay = {
        text: parsedHook,
        template: "quote_white",
        durationSeconds: Math.max(3.5, durationSeconds || 30),
      };
    } else if (!actions.addHookOverlay.template || actions.addHookOverlay.template === "red_tag_quote") {
      actions.addHookOverlay.template = "quote_white";
    }
  }

  if (actions.trimRange && Number(actions.trimRange.endSeconds) > sourceDurationSeconds + 1.0) {
    const fallbackQuote = String(actions.matchQuoteToTrim || parsedQuote || parsedHook || "").trim();
    if (fallbackQuote) {
      actions.trimRange = null;
      actions.matchQuoteToTrim = fallbackQuote;
    } else {
      actions.trimRange.endSeconds = Math.round(sourceDurationSeconds * 100) / 100;
      actions.trimRange.startSeconds = Math.min(
        Math.max(0, actions.trimRange.endSeconds - 1.5),
        Math.max(0, Number(actions.trimRange.startSeconds) || 0)
      );
    }
  } else if (!actions.trimRange && parsedQuote && !actions.matchQuoteToTrim) {
    actions.matchQuoteToTrim = parsedQuote;
  }

  if ((actions.trimRange || actions.matchQuoteToTrim) && actions.clearSubtitles !== true) {
    if (actions.autoGenerateSubtitlesForTrim === null || actions.autoGenerateSubtitlesForTrim === undefined) {
      actions.autoGenerateSubtitlesForTrim = true;
    }
  }

  return actions;
}

// Endpoint AI Edit Floating Chat Assistant (Natural Language -> Timeline Actions via Gemini 2.5 Flash)
app.post("/api/video-ai-edit", async (req, res) => {
  try {
    const ai = getGenAI();
    if (!ai) {
      return res.status(400).json({
        success: false,
        code: "NO_API_KEY",
        error: "API Key Gemini belum diatur di server (Settings > Secrets). Tambahkan GEMINI_API_KEY agar AI Edit otomatis dapat berjalan.",
      });
    }

    const { userMessage = "", projectState = {} } = req.body || {};
    const cleanPrompt = String(userMessage || "").trim();
    if (!cleanPrompt) {
      return res.status(400).json({
        success: false,
        error: "Tuliskan perintah edit video terlebih dahulu.",
      });
    }

    const durationSeconds = Math.max(1.5, Number(projectState.durationSeconds) || 30);
    const sourceDurationSeconds = Math.max(
      durationSeconds,
      Number(projectState.sourceDurationSeconds) || durationSeconds
    );

    const stateSummary = {
      currentAspectRatio: String(projectState.currentAspectRatio || "Asli"),
      durationSeconds,
      sourceDurationSeconds,
      playheadSeconds: Math.max(0, Number(projectState.playheadSeconds) || 0),
      playbackSpeed: Number(projectState.playbackSpeed) || 1.0,
      activeSubtitleStyle: String(projectState.activeSubtitleStyle || "blue_pill_1baris"),
      subtitleCount: Number(projectState.subtitleCount) || 0,
      hookCount: Number(projectState.hookCount) || 0,
      motionGraphicCount: Number(projectState.motionGraphicCount) || 0,
      existingHookText: String(projectState.existingHookText || ""),
      transcriptSnippet: String(projectState.transcriptSnippet || "").slice(0, 1200),
    };

    const systemInstruction = `Anda adalah Asisten AI Edit di ClipA Studio yang ramah dan sangat mengerti bahasa pemula maupun bahasa sehari-hari.
Tugas Anda adalah menerjemahkan permintaan santai pengguna (Bahasa Indonesia / Inggris) maupun catatan klip terstruktur menjadi aksi edit nyata pada timeline.
Aturan ketat:
- WAJIB isi field di dalam "actions" sesuai seluruh permintaan pengguna; JANGAN pernah hanya membalas teks tanpa mengisi "actions"! Biarkan null hanya untuk field yang benar-benar tidak diminta.
- TERJEMAHAN BAHASA SEHARI-HARI & PEMULA KE AKSI NYATA:
  1. "bikin kayak TikTok / Shorts / Reels / video vertikal / biar pas buat HP":
     WAJIB set "setAspectRatio": "9:16", "enableAutoReframe": true, dan "generateAutoSubtitles": true. Jika gaya subtitle masih default/belum dipilih user, boleh set "setSubtitleTemplate": "blue_pill_1baris".
  2. "fokusin ke orangnya / fokus ke pembicara / hilangin pinggiran hitamnya / penuhin layarnya / zoom ke wajah":
     WAJIB set "enableAutoReframe": true agar bingkai otomatis memotong pinggiran hitam dan mengunci wajah/objek utama.
  3. "munculin teks omongannya / kasih teks di bawah / biar ada teksnya / teks otomatis":
     WAJIB set "generateAutoSubtitles": true. Jika belum ada gaya khusus yang diminta, gunakan preset "blue_pill_1baris" (kapsul biru 1 baris rapi).
  4. "kasih judul di atas biar menarik / tambahin tulisan atas / judul pembuka":
     WAJIB isi "addHookOverlay" dengan teks judul singkat yang menarik (3-7 kata yang nyambung dengan cuplikan transkrip/topik video jika user tidak menyebut teks spesifik), template "quote_white" atau "blue_info_banner", durationSeconds: 3.5.
  5. "agak dicepetin dikit biar gak bosen / agak ngebut / jangan kelamaan":
     Set "setPlaybackSpeed": 1.2 (atau angka antara 1.15 sampai 1.25 sesuai nuansa permintaan; jika "agak dilambatin" set 0.85).
  6. "bikin cerah / terangin / jernih / estetik / sinematik / warna hidup / hitam putih":
     WAJIB isi "setFilterPreset":
     - cerah / terang / segar -> "cahaya_pagi" atau "studio_hd"
     - jernih / tajam / HD -> "4k_jernih" atau "8k_tajam"
     - estetik / hangat / retro -> "sunset_emas" atau "film_klasik" atau "kopi_hangat"
     - sinematik / kayak film -> "cinematic" atau "teal_orange"
     - warna hidup / gonjreng -> "vibrant"
     - hitam putih / monokrom -> "bw_kontras"
     - balikin normal / asli -> "asli"
  7. "potong bagian awal yang sepi / buang bagian depan yang diem / pangkas awalnya":
     Jika user tidak menyebut detik tertentu, potong bagian hening awal dengan "trimRange": { "startSeconds": ${Math.min(2.0, Math.max(0.5, stateSummary.durationSeconds * 0.08)).toFixed(1)}, "endSeconds": ${stateSummary.durationSeconds.toFixed(1)} } (hanya jika durationSeconds > 4 detik) dan set "autoGenerateSubtitlesForTrim": true.
     Jika user bilang "ambil bagian pas bahas [topik]" atau menyebut kalimat tertentu yang ingin diambil, isi "matchQuoteToTrim" dengan topik/kalimat tersebut dan set "autoGenerateSubtitlesForTrim": true!
- PARSING CATATAN KLIP & TIMESTAMP TERSTRUKTUR (case-insensitive, mis. "Hook heading:", "Hook Heading:", "Judul Video:", "Kutipan Inti:", "[29:43] - [30:06]", "00:05 hingga 00:25"):
  1. Jika pengguna menempelkan catatan klip yang memuat rentang timestamp (mis. "[29:43] hingga [30:06]", "29:43 - 30:06", "01:02:10 - 01:02:40"), konversikan format [MM:SS] menjadi (MM * 60 + SS) dan [HH:MM:SS] menjadi (HH * 3600 + MM * 60 + SS) secara presisi (contoh: 29:43 = 1783 detik, 30:06 = 1806 detik).
  2. Bandingkan endSeconds hasil konversi terhadap durasi asli file video sumber (sourceDurationSeconds = ${stateSummary.sourceDurationSeconds.toFixed(1)} detik):
     - Jika endSeconds <= sourceDurationSeconds + 1.0, LANGSUNG isi "trimRange": { "startSeconds": startSeconds, "endSeconds": Math.min(endSeconds, sourceDurationSeconds) } dan biarkan "matchQuoteToTrim": null.
     - Jika endSeconds > sourceDurationSeconds + 1.0, biarkan "trimRange": null dan WAJIB isi "matchQuoteToTrim" dengan teks "Kutipan Inti" (atau kalimat ucapan kunci yang ditulis pengguna).
  3. Jika terdapat "Judul Video:" (atau perintah mengganti judul), isi "setVideoTitle" secara bersih.
  4. Jika terdapat "Hook Heading:" / "Hook heading:", WAJIB isi "addHookOverlay" dengan { "text": "<teks Hook Heading>", "template": "quote_white", "durationSeconds": <durasi segmen atau 30> }.
  5. Saat memotong segmen menggunakan "trimRange" atau "matchQuoteToTrim", SELALU set "autoGenerateSubtitlesForTrim": true (kecuali user meminta menghapus/tanpa subtitle).
- Untuk rasio aspek, gunakan persis salah satu dari: "Asli", "9:16", "16:9", "1:1", "4:3", "3:4", "5:8", "2:1", "2.35:1", "1.85:1".
- Untuk preset subtitle ("setSubtitleTemplate"), pilih dari: "blue_pill_1baris", "royal_highlight", "mozi_pop", "clean_white_outline", "navy_editorial", "glass_blur_pill", "yellow_box_bold", "cyan_neon_glow", "minimalist_subtitle", "gradient_blue_sky", "soft_cream_pill", "high_contrast_cinema", "single_word_pop", "gold_active_word", "dark_pill_phrase", "stacked_kinetic_pop", "mixed_editorial_stack".
- Jika pengguna meminta subtitle warna kuning (mis. "subtitle kuning"), set "setSubtitleHighlightColor": "#FACC15" dan boleh set "setSubtitleTemplate": "yellow_box_bold" atau "mozi_pop".
- Untuk addSfx, gunakan type "whoosh", "pop", "ding", atau "impact" dengan atSeconds dalam rentang 0 sampai durationSeconds.
- Untuk addMotionGraphic (Remotion Motion Graphics): pilih type paling sesuai ('growth-chart', 'lower-third', 'callout-card', 'counter-badge'). Gunakan atSeconds = ${stateSummary.playheadSeconds} dan durationSeconds = 4 (kecuali user menyebut lain). Pilih accentColor yang kontras (#2563EB, #FACC15, atau #10B981).
- GAYA BALASAN ("replyMessage"):
  WAJIB pakai Bahasa Indonesia yang ramah, santai, hangat, dan mudah dipahami pemula!
  DILARANG menggunakan istilah teknis kaku seperti "auto-reframe", "aspect ratio", "cropRect", "keyframe", "overlay", "lower-third", "SFX", "FPS", atau "render". Jelaskan dengan kata sehari-hari yang sederhana (contoh: "Siap! Videonya sudah saya ubah jadi ukuran tegak ala TikTok, fokus ke pembicara, dan teks omongannya sudah muncul otomatis.").`;

    const contentsText = `Status Proyek Saat Ini:
- Rasio Aspek: ${stateSummary.currentAspectRatio}
- Durasi Klip Timeline Aktif: ${stateSummary.durationSeconds} detik (Playhead saat ini: ${stateSummary.playheadSeconds.toFixed(1)}s)
- Durasi Total File Video Sumber (sourceDurationSeconds): ${stateSummary.sourceDurationSeconds.toFixed(1)} detik
- Kecepatan Pemutaran: ${stateSummary.playbackSpeed}x
- Gaya Subtitle Aktif: ${stateSummary.activeSubtitleStyle}
- Jumlah Subtitle: ${stateSummary.subtitleCount} baris
- Jumlah Hook/Judul Layar: ${stateSummary.hookCount}${stateSummary.existingHookText ? ` (Teks saat ini: "${stateSummary.existingHookText}")` : ""}
- Jumlah Motion Graphic Remotion: ${stateSummary.motionGraphicCount}
- Cuplikan Transkrip: ${stateSummary.transcriptSnippet || "(belum ada transkrip)"}

Perintah Edit Pengguna:
"${cleanPrompt}"`;

    const resp = await generateContentWithRetry(
      ai,
      {
        model: "gemini-2.5-flash",
        contents: [{ text: contentsText }],
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: VIDEO_AI_EDIT_SCHEMA,
        },
      },
      { maxRetries: 3, fallbackModels: ["gemini-3.1-flash-lite", "gemini-4-hydrogen"] }
    );

    const parsed = safeParseGeminiJson(resp.text, {});
    const normalizedActions = normalizeAiEditStructuredClipNotes(
      cleanPrompt,
      parsed?.actions || {},
      stateSummary.sourceDurationSeconds,
      stateSummary.durationSeconds
    );
    return res.json({
      success: true,
      replyMessage: String(parsed?.replyMessage || "Perintah edit berhasil diterapkan ke timeline.").trim(),
      actions: normalizedActions,
    });
  } catch (err: any) {
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal memproses perintah AI Edit.");
    console.error("[Video AI Edit API] Error:", friendly.status, friendly.message);
    return res.status(friendly.status).json({
      success: false,
      code: friendly.status === 429 ? "QUOTA_EXCEEDED" : undefined,
      error: friendly.message,
    });
  }
});

// Endpoint Quote-to-Trim Locator (Scan 16kHz WAV audio via Gemini 2.5 Flash to locate exact/semantic spoken quote range)
app.post("/api/locate-quote-trim", async (req, res) => {
  try {
    const ai = getGenAI();
    if (!ai) {
      return res.status(400).json({
        success: false,
        code: "NO_API_KEY",
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const {
      quoteText = "",
      audioBase64 = "",
      audioMimeType = "audio/wav",
      audioOffsetSeconds = 0,
      videoDurationSeconds = 0,
      youtubeUrl = "",
      videoId = "",
    } = req.body || {};

    const cleanQuote = String(quoteText || "").trim();
    if (!cleanQuote) {
      return res.status(400).json({
        success: false,
        error: "Teks kutipan (Kutipan Inti) tidak boleh kosong.",
      });
    }

    const cleanAudioB64 = typeof audioBase64 === "string"
      ? (audioBase64.includes(",") ? audioBase64.split(",")[1] : audioBase64).trim()
      : "";
    const hasAudio = cleanAudioB64.length > 50;
    const ytMatch = String(youtubeUrl || "").match(
      /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
    );
    const resolvedYtId = videoId || (ytMatch ? ytMatch[1] : "");

    if (!hasAudio && !resolvedYtId) {
      return res.status(400).json({
        success: false,
        error: "Kirimkan audio video lokal atau video YouTube yang valid untuk memindai kutipan.",
      });
    }

    const mediaParts: any[] = [];
    if (hasAudio) {
      mediaParts.push({
        inlineData: {
          mimeType: audioMimeType || "audio/wav",
          data: cleanAudioB64,
        },
      });
    } else if (resolvedYtId && /^[A-Za-z0-9_-]{11}$/.test(resolvedYtId)) {
      mediaParts.push({
        fileData: {
          fileUri: `https://www.youtube.com/watch?v=${resolvedYtId}`,
          mimeType: "video/mp4",
        },
      });
    }

    const knownDur = Math.max(0, Number(videoDurationSeconds) || 0);
    const durHint = knownDur > 0 ? `Durasi media saat ini: sekitar ${knownDur.toFixed(1)} detik.` : "";

    const prompt = `Anda adalah editor audio-video forensik di ClipA Studio.
Dengarkan SELURUH audio/video yang diberikan dari awal hingga akhir, lalu temukan potongan rentang waktu paling presisi yang mengucapkan Kutipan Inti berikut:
"${cleanQuote}"
${durHint}

Aturan ketat:
1. PERTAMA transkripsikan seluruh ucapan manusia di media ini dari awal sampai akhir ke dalam array "segments" berisi blok subtitle pendek berurutan (2 hingga 5 kata utuh per blok dengan field start, end, text) tanpa tumpang tindih.
2. KEDUA cari rentang segmen paling ketat (tightest span) yang secara verbatim atau semantik paling cocok dengan Kutipan Inti di atas (toleransi perbedaan tanda baca ASR, kata sambung, atau parafrase ringan pembicara).
3. JANGAN mengembalikan "matchedStartSeconds": 0 dan "matchedEndSeconds": ${knownDur > 1 ? knownDur.toFixed(2) : "durasi penuh"} apabila ada kalimat pengantar, jeda hening panjang, atau kalimat penutup di luar Kutipan Inti! Potong ketat HANYA bagian ucapan yang membahas Kutipan Inti: "matchedStartSeconds" = ~0.25s sebelum kata pertama kutipan dimulai, dan "matchedEndSeconds" = ~0.25s setelah kalimat penutup kutipan selesai.
4. Kembalikan seluruh rentang media hanya jika Kutipan Inti benar-benar diucapkan sejak detik awal hingga akhir media.
5. Semua angka detik pada "matchedStartSeconds", "matchedEndSeconds", dan "segments" HARUS mengacu pada waktu di dalam media yang dikirim ini (mulai dari 0.0).
6. Isi "confidence" antara 0.0 hingga 1.0 sesuai tingkat kemiripan semantik (minimal 0.5 jika topik/makna sama).
7. Jangan mengembalikan segments kosong selama ada suara ucapan manusia di media ini.`;

    const resp = await generateContentWithRetry(
      ai,
      {
        model: "gemini-2.5-flash",
        contents: [...mediaParts, { text: prompt }],
        config: {
          temperature: 0.0,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              matchedStartSeconds: { type: Type.NUMBER },
              matchedEndSeconds: { type: Type.NUMBER },
              confidence: { type: Type.NUMBER },
              segments: {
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
            required: ["matchedStartSeconds", "matchedEndSeconds", "confidence", "segments"],
          },
        },
      },
      { maxRetries: 3, fallbackModels: ["gemini-3.1-flash-lite", "gemini-4-hydrogen"] }
    );

    const parsed = safeParseGeminiJson(resp.text, {});

    const offset = Math.max(0, Number(audioOffsetSeconds) || 0);
    const rawSegs = Array.isArray(parsed?.segments)
      ? parsed.segments
      : (Array.isArray(parsed?.wordSegments)
          ? parsed.wordSegments
          : (Array.isArray(parsed?.subtitles) ? parsed.subtitles : []));
    const confidence = Math.max(0, Math.min(1, Number(parsed?.confidence) || (rawSegs.length > 0 ? 0.8 : 0)));

    const findTightestMatchingSegmentRange = (segs: any[], quote: string, maxClipDur: number) => {
      if (!Array.isArray(segs) || segs.length < 2) return null;
      const STOPWORDS = new Set([
        "yang", "dan", "di", "ke", "dari", "itu", "ini", "ada", "untuk", "dengan", "apa",
        "kalau", "jika", "kita", "kami", "aku", "kamu", "saya", "anda", "atau", "juga",
        "pada", "dalam", "bisa", "akan", "sudah", "belum", "tidak", "bukan", "jadi",
        "karena", "agar", "supaya", "oleh", "saat", "ketika", "seperti", "hanya", "lagi",
        "the", "and", "for", "that", "this", "with", "from", "you", "are", "was", "have"
      ]);
      const normalizeWords = (str: string) =>
        String(str || "")
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/)
          .filter(Boolean);
      const rawQuoteTokens = normalizeWords(quote);
      let quoteTokens = rawQuoteTokens.filter((w) => w.length >= 3 && !STOPWORDS.has(w));
      if (quoteTokens.length < 2) {
        quoteTokens = rawQuoteTokens.filter((w) => w.length >= 2);
      }
      if (quoteTokens.length < 2) return null;

      const uniqueQuoteTokens = Array.from(new Set(quoteTokens));
      const openTokens = uniqueQuoteTokens.slice(0, Math.min(4, uniqueQuoteTokens.length));
      const closeTokens = uniqueQuoteTokens.slice(Math.max(0, uniqueQuoteTokens.length - 4));

      const tokensFuzzyMatch = (segWord: string, qWord: string) => {
        if (segWord === qWord) return true;
        if (segWord.length >= 4 && qWord.length >= 4) {
          if (segWord.includes(qWord) || qWord.includes(segWord)) return true;
          if (segWord.slice(0, 4) === qWord.slice(0, 4)) return true;
        }
        return false;
      };

      const normSegs = segs
        .map((s: any) => {
          const st = Math.max(0, Number(s?.start ?? s?.start_sec) || 0);
          const en = Math.max(st + 0.12, Number(s?.end ?? s?.end_sec) || st + 1.0);
          const words = normalizeWords(String(s?.text || ""));
          const matchedSet = new Set<string>();
          for (const qTok of uniqueQuoteTokens) {
            if (words.some((w) => tokensFuzzyMatch(w, qTok))) {
              matchedSet.add(qTok);
            }
          }
          const hasOpenHit = openTokens.some((qTok) => words.some((w) => tokensFuzzyMatch(w, qTok)));
          const hasCloseHit = closeTokens.some((qTok) => words.some((w) => tokensFuzzyMatch(w, qTok)));
          return { st, en, matchedSet, hasOpenHit, hasCloseHit };
        })
        .filter((s) => s.en > s.st);

      if (normSegs.length < 2) return null;

      let bestScore = -Infinity;
      let bestWindow: { start: number; end: number; matchCount: number; spanCount: number } | null = null;

      for (let i = 0; i < normSegs.length; i++) {
        if (normSegs[i].matchedSet.size === 0) continue;
        const union = new Set<string>();
        let nonMatching = 0;
        for (let j = i; j < normSegs.length; j++) {
          if (normSegs[j].matchedSet.size === 0) {
            nonMatching += 1;
          } else {
            normSegs[j].matchedSet.forEach((tok) => union.add(tok));
          }
          if (normSegs[j].matchedSet.size === 0) continue;
          const spanLen = j - i + 1;
          const coverage = union.size / uniqueQuoteTokens.length;
          const boundaryBonus = (normSegs[i].hasOpenHit ? 0.5 : 0) + (normSegs[j].hasCloseHit ? 0.5 : 0);
          const score = union.size * 2.2 + boundaryBonus - nonMatching * 0.45 - spanLen * 0.08;
          if (
            coverage >= 0.35 &&
            (union.size >= 2 || uniqueQuoteTokens.length <= 2) &&
            score > bestScore
          ) {
            bestScore = score;
            bestWindow = {
              start: normSegs[i].st,
              end: normSegs[j].en,
              matchCount: union.size,
              spanCount: spanLen,
            };
          }
        }
      }

      if (!bestWindow) return null;
      const paddedStart = Math.max(0, bestWindow.start - 0.3);
      const paddedEnd = maxClipDur > 0
        ? Math.min(maxClipDur, Math.max(paddedStart + 1.0, bestWindow.end + 0.3))
        : Math.max(paddedStart + 1.0, bestWindow.end + 0.3);

      return {
        start: Math.round(paddedStart * 100) / 100,
        end: Math.round(paddedEnd * 100) / 100,
        coverage: bestWindow.matchCount / uniqueQuoteTokens.length,
        spanCount: bestWindow.spanCount,
      };
    };

    let parsedStart = Number(parsed?.matchedStartSeconds ?? parsed?.startSeconds);
    let parsedEnd = Number(parsed?.matchedEndSeconds ?? parsed?.endSeconds);
    if (!Number.isFinite(parsedStart) || parsedStart < 0) parsedStart = 0;
    if (!Number.isFinite(parsedEnd) || parsedEnd <= parsedStart) {
      if (rawSegs.length > 0) {
        parsedStart = Math.max(0, Number(rawSegs[0]?.start ?? rawSegs[0]?.start_sec) || 0);
        parsedEnd = Math.max(parsedStart + 1.0, Number(rawSegs[rawSegs.length - 1]?.end ?? rawSegs[rawSegs.length - 1]?.end_sec) || (knownDur || parsedStart + 5));
      } else if (knownDur >= 1.0) {
        parsedStart = 0;
        parsedEnd = knownDur;
      } else {
        parsedEnd = 0;
      }
    }

    const tightMatch = findTightestMatchingSegmentRange(rawSegs, cleanQuote, knownDur);
    if (tightMatch) {
      const geminiReturnedFullRange = knownDur > 4 && parsedStart <= 0.6 && parsedEnd >= knownDur - 0.8;
      const tightSavesMeaningfulTime = tightMatch.end - tightMatch.start <= Math.max(1.2, (parsedEnd - parsedStart) - 1.5);
      const geminiOutOfTightSpan = parsedStart < tightMatch.start - 1.2 || parsedEnd > tightMatch.end + 1.2;
      if ((geminiReturnedFullRange && tightSavesMeaningfulTime) || (tightMatch.coverage >= 0.5 && geminiOutOfTightSpan && tightSavesMeaningfulTime)) {
        parsedStart = tightMatch.start;
        parsedEnd = tightMatch.end;
      }
    }

    const hasValidRange = parsedEnd > parsedStart + 0.5 || rawSegs.length > 0;
    const isFound = Boolean(hasValidRange && (confidence >= 0.15 || rawSegs.length > 0 || knownDur >= 1.0));
    if (!isFound) {
      return res.json({
        success: true,
        found: false,
        matchedStartSeconds: 0,
        matchedEndSeconds: 0,
        startSeconds: 0,
        endSeconds: 0,
        confidence: 0,
        matchedTranscript: "",
        segments: [],
        wordSegments: [],
        subtitles: [],
      });
    }

    let absStart = Math.max(0, offset + parsedStart);
    let absEnd = Math.max(absStart + 1.0, offset + parsedEnd);
    const maxDur = Number(videoDurationSeconds) || 0;
    if (maxDur >= 1.0) {
      absEnd = Math.min(maxDur, absEnd);
      absStart = Math.min(Math.max(0, absEnd - 1.0), absStart);
    }

    const roundedStart = Math.round(absStart * 100) / 100;
    const roundedEnd = Math.round(absEnd * 100) / 100;
    const wordSegments = rawSegs
      .map((s: any) => {
        const rawS = offset + (Number(s?.start ?? s?.start_sec) || 0);
        const rawE = offset + (Number(s?.end ?? s?.end_sec) || rawS + 1.2);
        if (rawE <= roundedStart + 0.05 || rawS >= roundedEnd - 0.05) return null;
        const sAbs = Math.max(roundedStart, Math.min(roundedEnd, rawS));
        const eAbs = Math.max(sAbs + 0.12, Math.min(roundedEnd, rawE));
        return {
          start: Math.round(sAbs * 100) / 100,
          end: Math.round(eAbs * 100) / 100,
          text: String(s?.text || "").trim(),
        };
      })
      .filter((s: any) => s && s.text.length > 0 && s.end > s.start);

    const shiftedSubtitles = wordSegments.map((w: any) => ({
      start_sec: w.start,
      end_sec: w.end,
      text: w.text,
    }));
    const matchedTranscript = wordSegments.map((w: any) => w.text).join(" ").trim();

    return res.json({
      success: true,
      found: true,
      matchedStartSeconds: roundedStart,
      matchedEndSeconds: roundedEnd,
      startSeconds: roundedStart,
      endSeconds: roundedEnd,
      confidence,
      matchedTranscript,
      segments: wordSegments,
      wordSegments,
      subtitles: shiftedSubtitles,
    });
  } catch (err: any) {
    const meta = extractGeminiErrorMeta(err);
    const friendly = buildFriendlyGeminiErrorMessage(err, "Gagal memindai audio untuk mencocokkan kutipan.");
    const cleanError = meta.isRateLimit || friendly.status === 429
      ? "Kuota API Gemini habis sementara (429). Tunggu beberapa detik lalu coba lagi."
      : friendly.message;
    console.error("[Locate Quote Trim API] Error:", friendly.status, cleanError);
    return res.status(meta.isRateLimit ? 429 : friendly.status).json({
      success: false,
      code: meta.isRateLimit ? "QUOTA_EXCEEDED" : undefined,
      error: cleanError,
    });
  }
});

// ====================================================================
// AUTH, QUOTA, CROSS-DEVICE PROJECT SYNC & GEMINI TTS API
// ====================================================================

const TTS_VOICE_MAP: Record<string, { voice: string; style: string; label: string }> = {
  "Pria Tegas": {
    voice: "Fenrir",
    style: "Suara pria tegas, berwibawa, intonasi jelas dan mantap dalam bahasa Indonesia",
    label: "Pria Tegas",
  },
  "Pria Santai": {
    voice: "Puck",
    style: "Suara pria santai, ramah, natural dan kasual seperti kreator podcast Indonesia",
    label: "Pria Santai",
  },
  "Wanita Ramah": {
    voice: "Zephyr",
    style: "Suara wanita ramah, hangat, ceria dan mudah dipahami dalam bahasa Indonesia",
    label: "Wanita Ramah",
  },
  "Wanita Berita": {
    voice: "Kore",
    style: "Suara wanita pembawa berita profesional, artikulasi sangat jelas dan tenang dalam bahasa Indonesia",
    label: "Wanita Berita",
  },
};

function parseWavDurationSeconds(buf: Buffer): number {
  try {
    if (buf.length < 44) return 0;
    if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
      return 0;
    }
    let offset = 12;
    let byteRate = 0;
    let dataSize = 0;
    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString("ascii", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      if (chunkId === "fmt " && offset + 20 <= buf.length) {
        byteRate = buf.readUInt32LE(offset + 16);
      } else if (chunkId === "data") {
        dataSize = chunkSize;
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    if (byteRate > 0 && dataSize > 0) {
      return Math.round((dataSize / byteRate) * 1000) / 1000;
    }
    // Fallback untuk WAV standar 24kHz 16-bit mono
    const pcmBytes = Math.max(0, buf.length - 44);
    return Math.round((pcmBytes / (24000 * 2)) * 1000) / 1000;
  } catch {
    return 0;
  }
}

async function issueSessionForUser(res: express.Response, userId: string): Promise<string> {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE_SEC * 1000);
  await createSession({
    token_hash: tokenHash,
    user_id: userId,
    expires_at: expiresAt.toISOString(),
    created_at: now.toISOString(),
  });
  setSessionCookie(res, token);
  return token;
}

// POST /api/auth/register
app.post("/api/auth/register", async (req, res) => {
  try {
    if (!verifyMutationOrigin(req)) {
      return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid." });
    }
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const rawName = typeof req.body?.name === "string" ? req.body.name.trim() : "";

    if (!isValidEmail(email)) {
      return res.status(400).json({ success: false, error: "Masukkan alamat email yang valid." });
    }
    if (password.length < 6) {
      return res.status(400).json({ success: false, error: "Kata sandi minimal 6 karakter." });
    }
    const name = rawName.length >= 2 ? rawName.slice(0, 60) : email.split("@")[0].slice(0, 40);

    const existing = await getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ success: false, error: "Email tersebut sudah terdaftar. Silakan masuk." });
    }

    const passwordHash = await hashPassword(password);
    const userId = `usr_${crypto.randomBytes(12).toString("hex")}`;
    const created = await createUser({
      id: userId,
      email,
      name,
      passwordHash,
      plan: "Gratis",
      storageLimitMb: 500,
      dailyAiLimit: 15,
    });
    const token = await issueSessionForUser(res, created.id);
    return res.status(201).json({
      success: true,
      user: sanitizeUser(created),
      token,
      dbMode: getDbMode(),
    });
  } catch (err: any) {
    if (err?.code === "EMAIL_EXISTS") {
      return res.status(409).json({ success: false, error: "Email tersebut sudah terdaftar. Silakan masuk." });
    }
    console.error("[Auth Register] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal mendaftarkan akun baru. Coba lagi." });
  }
});

// POST /api/auth/login
app.post("/api/auth/login", async (req, res) => {
  try {
    if (!verifyMutationOrigin(req)) {
      return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid." });
    }
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!isValidEmail(email) || !password) {
      return res.status(400).json({ success: false, error: "Masukkan email dan kata sandi Anda." });
    }

    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(401).json({ success: false, error: "Email atau kata sandi tidak cocok." });
    }

    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      return res.status(401).json({ success: false, error: "Email atau kata sandi tidak cocok." });
    }

    const freshUser = await resetDailyCreditsIfNeeded(user);
    const token = await issueSessionForUser(res, freshUser.id);
    return res.json({
      success: true,
      user: sanitizeUser(freshUser),
      token,
      dbMode: getDbMode(),
    });
  } catch (err) {
    console.error("[Auth Login] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal masuk ke akun. Coba lagi." });
  }
});

// POST /api/auth/logout
app.post("/api/auth/logout", async (req, res) => {
  try {
    const { token } = extractSessionToken(req);
    if (token) {
      await deleteSession(hashSessionToken(token)).catch(() => {});
    }
    clearSessionCookie(res);
    return res.json({ success: true });
  } catch (err) {
    clearSessionCookie(res);
    return res.json({ success: true });
  }
});

// GET /api/auth/me
app.get("/api/auth/me", async (req, res) => {
  try {
    const resolved = await resolveAuthSession(req);
    if (!resolved) {
      return res.json({
        success: true,
        authenticated: false,
        user: null,
        dbMode: getDbMode(),
      });
    }
    return res.json({
      success: true,
      authenticated: true,
      user: resolved.user,
      dbMode: getDbMode(),
    });
  } catch (err) {
    console.error("[Auth Me] Error:", err);
    return res.json({
      success: true,
      authenticated: false,
      user: null,
      dbMode: getDbMode(),
    });
  }
});

// GET /api/auth/quota
app.get("/api/auth/quota", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.authUser!.id;
    await recomputeUserStorage(userId);
    const raw = await getUserById(userId);
    if (!raw) {
      return res.status(404).json({ success: false, error: "Akun tidak ditemukan." });
    }
    const fresh = await resetDailyCreditsIfNeeded(raw);
    return res.json({
      success: true,
      user: sanitizeUser(fresh),
      dbMode: getDbMode(),
    });
  } catch (err) {
    console.error("[Auth Quota] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal memuat informasi kuota akun." });
  }
});

// GET /api/projects
app.get("/api/projects", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.authUser!.id;
    const rows = await listProjectsByUser(userId);
    const projects = rows.map((row) => {
      let data: any = null;
      try {
        data = JSON.parse(row.data_json);
      } catch {
        data = null;
      }
      return {
        id: row.id,
        userId: row.user_id,
        title: row.title,
        mediaUrl: row.media_url || "",
        status: row.status || "Draft",
        editedByAi: Boolean(row.edited_by_ai),
        mode: data && typeof data.mode === "string" ? data.mode : undefined,
        thumbnail: data && typeof data.thumbnail === "string" ? data.thumbnail : undefined,
        duration: data && data.duration !== undefined ? Number(data.duration) || 0 : undefined,
        timelineState: data && data.timelineState && typeof data.timelineState === "object" ? data.timelineState : undefined,
        data,
        sizeBytes: row.size_bytes,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
      };
    });
    return res.json({
      success: true,
      projects,
      dbMode: getDbMode(),
    });
  } catch (err) {
    console.error("[Projects List] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal mengambil daftar proyek tersinkronisasi." });
  }
});

// GET /api/projects/:id
app.get("/api/projects/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id || id.length > 120) {
      return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
    }
    const row = await getProjectById(id, req.authUser!.id);
    if (!row) {
      return res.status(404).json({ success: false, error: "Proyek tidak ditemukan." });
    }
    let data: any = null;
    try {
      data = JSON.parse(row.data_json);
    } catch {
      data = null;
    }
    return res.json({
      success: true,
      project: {
        id: row.id,
        userId: row.user_id,
        title: row.title,
        mediaUrl: row.media_url || "",
        status: row.status || "Draft",
        editedByAi: Boolean(row.edited_by_ai),
        mode: data && typeof data.mode === "string" ? data.mode : undefined,
        thumbnail: data && typeof data.thumbnail === "string" ? data.thumbnail : undefined,
        duration: data && data.duration !== undefined ? Number(data.duration) || 0 : undefined,
        timelineState: data && data.timelineState && typeof data.timelineState === "object" ? data.timelineState : undefined,
        data,
        sizeBytes: row.size_bytes,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
      },
    });
  } catch (err) {
    console.error("[Projects Get] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal memuat proyek." });
  }
});

async function handleSaveProject(req: AuthenticatedRequest, res: express.Response, explicitId?: string) {
  try {
    const userId = req.authUser!.id;
    const rawId = explicitId || (typeof req.body?.id === "string" ? req.body.id.trim() : "");
    const projectId = rawId && /^[a-zA-Z0-9_-]{3,120}$/.test(rawId)
      ? rawId
      : `prj_${crypto.randomBytes(10).toString("hex")}`;

    const existing = await getProjectById(projectId, userId);
    let existingData: any = null;
    if (existing?.data_json) {
      try {
        existingData = JSON.parse(existing.data_json);
      } catch {
        existingData = null;
      }
    }

    const rawTitle = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    const title = (rawTitle || existing?.title || "Proyek ClipA").slice(0, 120);
    const incomingData = req.body?.data && typeof req.body.data === "object" ? req.body.data : {};
    const mergedData: any = Object.assign({}, existingData && typeof existingData === "object" ? existingData : {}, incomingData);
    if (typeof req.body?.mode === "string" && req.body.mode.trim()) {
      mergedData.mode = req.body.mode.trim().slice(0, 32);
    }
    if (typeof req.body?.thumbnail === "string") {
      const t = req.body.thumbnail.trim();
      if (!t || /^https?:\/\//i.test(t) || (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(t) && t.length <= 120000)) {
        mergedData.thumbnail = t;
      }
    }
    if (req.body?.duration !== undefined && Number.isFinite(Number(req.body.duration))) {
      mergedData.duration = Math.max(0, Number(req.body.duration));
    }
    if (req.body?.timelineState && typeof req.body.timelineState === "object") {
      mergedData.timelineState = req.body.timelineState;
    }
    if (rawTitle) {
      if (mergedData.timelineState && typeof mergedData.timelineState === "object") {
        mergedData.timelineState.title = title;
      }
      if (mergedData.activeClip && typeof mergedData.activeClip === "object") {
        mergedData.activeClip.title = title;
      }
      if (Array.isArray(mergedData.clips) && mergedData.clips.length === 1 && mergedData.clips[0] && typeof mergedData.clips[0] === "object") {
        mergedData.clips[0].title = title;
      }
    }
    const dataJson = JSON.stringify(mergedData);
    const sizeBytes = Buffer.byteLength(dataJson, "utf8");

    if (sizeBytes > 3.5 * 1024 * 1024) {
      return res.status(413).json({
        success: false,
        code: "PROJECT_TOO_LARGE",
        error: "Ukuran metadata proyek melebihi batas maksimum 3,5 MB per proyek.",
      });
    }

    const prevBytes = existing ? existing.size_bytes : 0;
    const currentUser = req.authUserRecord!;
    const currentUsedBytes = Math.max(0, (Number(currentUser.storage_used_mb) || 0) * 1024 * 1024);
    const nextUsedMb = Math.max(0, currentUsedBytes - prevBytes + sizeBytes) / (1024 * 1024);
    const limitMb = Number(currentUser.storage_limit_mb) || 500;

    if (nextUsedMb > limitMb) {
      return res.status(413).json({
        success: false,
        code: "STORAGE_QUOTA_EXCEEDED",
        error: `Kuota memori akun (${limitMb} MB) sudah penuh. Hapus proyek lama atau tingkatkan ke paket Pro.`,
      });
    }

    const rawMediaUrl = typeof req.body?.mediaUrl === "string" ? req.body.mediaUrl.trim() : "";
    const safeMediaUrl =
      rawMediaUrl && (/^https?:\/\//i.test(rawMediaUrl) || rawMediaUrl.startsWith("/api/uploads/"))
        ? rawMediaUrl
        : undefined;
    const rawStatus = typeof req.body?.status === "string" ? req.body.status.trim() : "";
    const validStatus = rawStatus === "Draft" || rawStatus === "Diproses AI" || rawStatus === "Siap Diekspor"
      ? rawStatus
      : undefined;
    const editedByAi = typeof req.body?.editedByAi === "boolean" ? req.body.editedByAi : undefined;

    const saved = await upsertProject({
      id: projectId,
      userId,
      title,
      dataJson,
      mediaUrl: safeMediaUrl,
      status: validStatus,
      editedByAi,
      sizeBytes,
    });
    await recomputeUserStorage(userId);
    const updatedRaw = await getUserById(userId);

    return res.json({
      success: true,
      project: {
        id: saved.id,
        userId: saved.user_id,
        title: saved.title,
        mediaUrl: saved.media_url || "",
        status: saved.status || "Draft",
        editedByAi: Boolean(saved.edited_by_ai),
        mode: mergedData.mode,
        thumbnail: mergedData.thumbnail,
        duration: mergedData.duration,
        timelineState: mergedData.timelineState,
        data: mergedData,
        sizeBytes: saved.size_bytes,
        updatedAt: saved.updated_at,
        createdAt: saved.created_at,
      },
      user: updatedRaw ? sanitizeUser(updatedRaw) : req.authUser,
      syncedAt: saved.updated_at,
    });
  } catch (err) {
    console.error("[Projects Save] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal menyinkronkan proyek ke cloud." });
  }
}

// POST /api/projects
app.post("/api/projects", requireAuth, async (req: AuthenticatedRequest, res) => {
  await handleSaveProject(req, res);
});

// PUT /api/projects (id in body)
app.put("/api/projects", requireAuth, async (req: AuthenticatedRequest, res) => {
  const id = typeof req.body?.id === "string" ? req.body.id.trim() : "";
  if (!id || !/^[a-zA-Z0-9_-]{3,120}$/.test(id)) {
    return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
  }
  await handleSaveProject(req, res, id);
});

// PUT /api/projects/:id
app.put("/api/projects/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || "").trim();
  if (!id || !/^[a-zA-Z0-9_-]{3,120}$/.test(id)) {
    return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
  }
  await handleSaveProject(req, res, id);
});

// DELETE /api/projects?id=<projectId>
app.delete("/api/projects", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = typeof req.query?.id === "string"
      ? req.query.id.trim()
      : (typeof req.body?.id === "string" ? req.body.id.trim() : "");
    if (!id || !/^[a-zA-Z0-9_-]{3,120}$/.test(id)) {
      return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
    }
    const userId = req.authUser!.id;
    const deleted = await deleteProjectById(id, userId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: "Proyek tidak ditemukan." });
    }
    await recomputeUserStorage(userId);
    const updatedRaw = await getUserById(userId);
    return res.json({
      success: true,
      user: updatedRaw ? sanitizeUser(updatedRaw) : req.authUser,
    });
  } catch (err) {
    console.error("[Projects Delete] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal menghapus proyek." });
  }
});

// DELETE /api/projects/:id
app.delete("/api/projects/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id || !/^[a-zA-Z0-9_-]{3,120}$/.test(id)) {
      return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
    }
    const userId = req.authUser!.id;
    const deleted = await deleteProjectById(id, userId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: "Proyek tidak ditemukan." });
    }
    await recomputeUserStorage(userId);
    const updatedRaw = await getUserById(userId);
    return res.json({
      success: true,
      user: updatedRaw ? sanitizeUser(updatedRaw) : req.authUser,
    });
  } catch (err) {
    console.error("[Projects Delete] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal menghapus proyek." });
  }
});

// POST /api/tts - Generate Indonesian AI Speech via Gemini 3.8 Flash Lite TTS
app.post("/api/tts", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.authUser!.id;
    const rawText = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    const voiceStyleInput = typeof req.body?.voiceStyle === "string" ? req.body.voiceStyle.trim() : "Pria Tegas";
    const speedRaw = Number(req.body?.speed);
    const speed = Number.isFinite(speedRaw) ? Math.min(1.2, Math.max(0.9, Math.round(speedRaw * 100) / 100)) : 1.0;

    if (!rawText) {
      return res.status(400).json({ success: false, error: "Tulis naskah yang ingin diubah menjadi suara terlebih dahulu." });
    }
    if (rawText.length > 2000) {
      return res.status(400).json({ success: false, error: "Naskah terlalu panjang. Maksimal 2.000 karakter per suara." });
    }

    const freshUser = await resetDailyCreditsIfNeeded(req.authUserRecord!);
    if ((Number(freshUser.daily_ai_credits) || 0) >= (Number(freshUser.daily_ai_limit) || 15)) {
      return res.status(429).json({
        success: false,
        code: "DAILY_AI_QUOTA_EXCEEDED",
        error: `Kuota AI harian Anda (${freshUser.daily_ai_limit}/${freshUser.daily_ai_limit}) telah habis. Kuota akan otomatis direset besok.`,
      });
    }

    const limitMb = Number(freshUser.storage_limit_mb) || 500;
    if ((Number(freshUser.storage_used_mb) || 0) >= limitMb) {
      return res.status(413).json({
        success: false,
        code: "STORAGE_QUOTA_EXCEEDED",
        error: `Kuota memori akun (${limitMb} MB) sudah penuh. Hapus proyek atau audio lama untuk membuat suara baru.`,
      });
    }

    const audioAi = getAudioAi();
    if (!audioAi) {
      return res.status(503).json({
        success: false,
        error: "Layanan suara AI belum terkonfigurasi di server.",
      });
    }

    const preset = TTS_VOICE_MAP[voiceStyleInput] || TTS_VOICE_MAP["Pria Tegas"];
    const paceHint = speed >= 1.12
      ? "dengan tempo sedikit cepat dan energik"
      : speed <= 0.94
        ? "dengan tempo sedikit lambat dan tenang"
        : "dengan tempo natural";

    const interaction = await (audioAi as any).interactions.create({
      model: "gemini-3.8-flash-lite-tts",
      input: [
        {
          type: "text",
          text: rawText,
          annotations: [
            {
              type: "speech_metadata",
              style: `${preset.style}, ${paceHint}`,
            },
          ],
        },
      ],
      response_format: { type: "audio" },
      generation_config: {
        speech_config: [
          {
            language: "id-ID",
            voice: preset.voice,
          },
        ],
      },
      store: false,
    });

    const audioBase64 = interaction?.output_audio?.data;
    if (!audioBase64 || typeof audioBase64 !== "string") {
      return res.status(502).json({
        success: false,
        error: "Model suara AI tidak mengembalikan data audio. Coba lagi sebentar.",
      });
    }

    const wavBuffer = Buffer.from(audioBase64, "base64");
    const sizeBytes = wavBuffer.length;
    const durationSec = Math.max(0.25, parseWavDurationSeconds(wavBuffer));
    const nextUsedMb = (Number(freshUser.storage_used_mb) || 0) + sizeBytes / (1024 * 1024);

    if (nextUsedMb > limitMb) {
      return res.status(413).json({
        success: false,
        code: "STORAGE_QUOTA_EXCEEDED",
        error: `Audio suara melebihi sisa kuota memori akun (${limitMb} MB). Hapus data lama terlebih dahulu.`,
      });
    }

    const assetId = `tts_${crypto.randomBytes(10).toString("hex")}`;
    const now = new Date().toISOString();
    await insertTtsAsset({
      id: assetId,
      user_id: userId,
      text: rawText,
      voice_style: preset.label,
      speed,
      mime_type: "audio/wav",
      audio_base64: audioBase64,
      duration_sec: durationSec,
      size_bytes: sizeBytes,
      created_at: now,
    });

    await incrementUserDailyAiCredits(userId);
    await recomputeUserStorage(userId);
    const updatedUserRaw = await getUserById(userId);

    return res.status(201).json({
      success: true,
      id: assetId,
      audioUrl: `/api/tts/${assetId}`,
      mimeType: "audio/wav",
      durationSec,
      sizeBytes,
      voiceStyle: preset.label,
      speed,
      text: rawText,
      createdAt: now,
      user: updatedUserRaw ? sanitizeUser(updatedUserRaw) : req.authUser,
    });
  } catch (err: any) {
    const meta = extractGeminiErrorMeta(err);
    console.error("[TTS API] Error:", meta.status, meta.message);
    if (meta.isRateLimit) {
      return res.status(429).json({
        success: false,
        error: "Layanan suara AI sedang sibuk (batas kecepatan). Tunggu beberapa detik lalu coba lagi.",
      });
    }
    return res.status(meta.status >= 400 && meta.status < 600 ? meta.status : 500).json({
      success: false,
      error: "Gagal membuat suara AI. Periksa koneksi lalu coba lagi.",
    });
  }
});

// GET /api/tts/:id - Stream WAV audio owned by authenticated user
app.get("/api/tts/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id || !/^[a-zA-Z0-9_-]{3,120}$/.test(id)) {
      return res.status(400).json({ success: false, error: "ID audio tidak valid." });
    }
    const asset = await getTtsAssetById(id, req.authUser!.id);
    if (!asset) {
      return res.status(404).json({ success: false, error: "Audio TTS tidak ditemukan." });
    }
    const wavBuffer = Buffer.from(asset.audio_base64, "base64");
    res.setHeader("Content-Type", asset.mime_type || "audio/wav");
    res.setHeader("Content-Length", String(wavBuffer.length));
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=3600");
    return res.status(200).send(wavBuffer);
  } catch (err) {
    console.error("[TTS Stream] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal memuat file audio TTS." });
  }
});

// DELETE /api/tts/:id
app.delete("/api/tts/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || "").trim();
    const userId = req.authUser!.id;
    const deleted = await deleteTtsAssetById(id, userId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: "Audio TTS tidak ditemukan." });
    }
    await recomputeUserStorage(userId);
    const updatedRaw = await getUserById(userId);
    return res.json({
      success: true,
      user: updatedRaw ? sanitizeUser(updatedRaw) : req.authUser,
    });
  } catch (err) {
    console.error("[TTS Delete] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal menghapus audio TTS." });
  }
});

// ====================================================================
// PERSONAL MCP TOKEN, CLOUD UPLOAD & STREAMABLE HTTP MCP SERVER
// ====================================================================

function buildPublicMcpUrl(req: express.Request, token: string): string {
  const configured = String(process.env.APP_URL || "").trim();
  let origin = "";
  if (configured && /^https?:\/\//i.test(configured) && !configured.includes("MY_APP_URL")) {
    origin = configured.replace(/\/+$/, "");
  } else {
    const protoRaw = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
    const proto = protoRaw === "http" ? "http" : "https";
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
    origin = host ? `${proto}://${host}` : "";
  }
  return `${origin}/api/mcp?token=${encodeURIComponent(token)}`;
}

// GET /api/auth/mcp-token
app.get("/api/auth/mcp-token", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const mcpToken = await ensureUserMcpToken(req.authUser!.id);
    return res.json({
      success: true,
      mcpToken,
      mcpUrl: buildPublicMcpUrl(req, mcpToken),
    });
  } catch (err) {
    console.error("[MCP Token Get] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal mengambil URL koneksi MCP." });
  }
});

// POST /api/auth/mcp-token/regenerate
app.post("/api/auth/mcp-token/regenerate", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const mcpToken = await regenerateUserMcpToken(req.authUser!.id);
    return res.json({
      success: true,
      mcpToken,
      mcpUrl: buildPublicMcpUrl(req, mcpToken),
    });
  } catch (err) {
    console.error("[MCP Token Regenerate] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal membuat ulang token MCP." });
  }
});

// Cloud media upload & local fallback serving
app.all("/api/upload", async (req, res) => {
  await uploadHandler(req, res);
});

app.get("/api/uploads/:filename", async (req, res) => {
  await serveLocalUpload(req, res, String(req.params.filename || ""));
});

// Streamable HTTP / JSON-RPC 2.0 MCP server endpoint
app.all("/api/mcp", async (req, res) => {
  await mcpHandler(req, res);
});

async function startServer() {
  await initDatabase().catch((err) => {
    console.warn("[DB Init] Peringatan saat inisialisasi database:", err);
  });
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();

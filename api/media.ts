import crypto from "crypto";
import { GoogleGenAI } from "@google/genai";
import {
  deleteTtsAssetById,
  getTtsAssetById,
  getUserById,
  incrementUserDailyAiCredits,
  insertTtsAsset,
  recomputeUserStorage,
  resetDailyCreditsIfNeeded,
  sanitizeUser,
} from "../src/lib/turso";
import { resolveAuthSession, verifyMutationOrigin } from "../src/lib/auth";
import uploadHandler, { serveLocalUpload } from "./_lib/upload";
import geminiFilesUploadHandler from "./_lib/gemini-files-upload.js";
import geminiFilesDeleteHandler from "./_lib/gemini-files-delete.js";
import photoAiEditHandler from "./_lib/photo-ai-edit.js";
import photoCutoutHandler from "./_lib/photo-cutout.js";
import aiPhotoToolHandler from "./_lib/ai-photo-tool.js";

// Allow raw binary streaming for /api/upload and /api/gemini-files-upload.
// JSON actions parse the request body safely inside ensureJsonBody().
export const config = {
  api: {
    bodyParser: false,
  },
};

const MAX_JSON_BYTES = 50 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{3,120}$/;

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

let cachedAudioAiKey = "";
let cachedAudioAi: GoogleGenAI | null = null;

function getAudioAi(): GoogleGenAI | null {
  const candidates = [process.env.GEMINI_API_KEY, process.env.GEMINI_API]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0 && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(v.trim()))
    .map((v) => v.trim());
  const key = candidates[0] || "";
  if (!key) return null;
  if (!cachedAudioAi || cachedAudioAiKey !== key) {
    cachedAudioAiKey = key;
    cachedAudioAi = new GoogleGenAI({
      apiKey: key,
      apiVersion: "v1beta",
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
      },
    });
  }
  return cachedAudioAi;
}

function parseWavDurationSeconds(buf: Buffer): number {
  try {
    if (buf.length < 44) return 0;
    if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return 0;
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
    return Math.round((Math.max(0, buf.length - 44) / (24000 * 2)) * 1000) / 1000;
  } catch {
    return 0;
  }
}

async function ensureJsonBody(req: any): Promise<void> {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && !(req.body instanceof Uint8Array)) {
    return;
  }
  const ct = String(req.headers?.["content-type"] || "").toLowerCase();
  if (!ct.includes("application/json")) return;
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        reject(new Error("BODY_TOO_LARGE"));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
  if (raw.length === 0) {
    req.body = {};
    return;
  }
  try {
    req.body = JSON.parse(raw.toString("utf8"));
  } catch {
    req.body = {};
  }
}

function resolveMediaAction(req: any): { action: string; param: string } {
  const qAction = typeof req.query?.action === "string" ? req.query.action.trim().toLowerCase() : "";
  const qId = typeof req.query?.id === "string" ? req.query.id.trim() : "";
  const qFilename = typeof req.query?.filename === "string" ? req.query.filename.trim() : "";
  if (qAction) {
    return { action: qAction, param: qFilename || qId };
  }

  const pathname = String(req.url || "").split("?")[0].replace(/\/+$/, "");
  const uploadMatch = pathname.match(/^\/api\/uploads\/([^/]+)$/);
  if (uploadMatch) return { action: "uploads", param: decodeURIComponent(uploadMatch[1]) };
  if (pathname.endsWith("/api/upload")) return { action: "upload", param: "" };

  const ttsMatch = pathname.match(/^\/api\/tts\/([^/]+)$/);
  if (ttsMatch) return { action: "tts", param: decodeURIComponent(ttsMatch[1]) };
  if (pathname.endsWith("/api/tts")) return { action: "tts", param: qId };

  if (pathname.endsWith("/api/gemini-files-upload")) return { action: "gemini-files-upload", param: "" };
  if (pathname.endsWith("/api/gemini-files-delete")) return { action: "gemini-files-delete", param: "" };
  if (pathname.endsWith("/api/photo-ai-edit")) return { action: "photo-ai-edit", param: "" };
  if (pathname.endsWith("/api/photo-cutout")) return { action: "photo-cutout", param: "" };
  if (pathname.endsWith("/api/ai-photo-tool")) return { action: "ai-photo-tool", param: "" };
  if (pathname.endsWith("/api/media-proxy")) return { action: "media-proxy", param: "" };
  if (pathname.endsWith("/api/pixabay-search")) return { action: "pixabay-search", param: "" };

  return { action: "upload", param: "" };
}

async function handleTts(req: any, res: any, assetIdParam: string) {
  const method = String(req.method || "GET").toUpperCase();
  if (method !== "GET" && !verifyMutationOrigin(req)) {
    return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid." });
  }
  const resolved = await resolveAuthSession(req);
  if (!resolved) {
    return res.status(401).json({
      success: false,
      code: "UNAUTHORIZED",
      error: "Silakan masuk ke akun ClipA Studio Anda terlebih dahulu.",
    });
  }
  const userId = resolved.user.id;

  // GET /api/tts/:id
  if (method === "GET") {
    if (!assetIdParam || !SAFE_ID_RE.test(assetIdParam)) {
      return res.status(400).json({ success: false, error: "ID audio tidak valid." });
    }
    const asset = await getTtsAssetById(assetIdParam, userId);
    if (!asset) {
      return res.status(404).json({ success: false, error: "Audio TTS tidak ditemukan." });
    }
    const wavBuffer = Buffer.from(asset.audio_base64, "base64");
    res.setHeader("Content-Type", asset.mime_type || "audio/wav");
    res.setHeader("Content-Length", String(wavBuffer.length));
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=3600");
    return res.status(200).send(wavBuffer);
  }

  // DELETE /api/tts/:id
  if (method === "DELETE") {
    if (!assetIdParam || !SAFE_ID_RE.test(assetIdParam)) {
      return res.status(400).json({ success: false, error: "ID audio tidak valid." });
    }
    const deleted = await deleteTtsAssetById(assetIdParam, userId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: "Audio TTS tidak ditemukan." });
    }
    await recomputeUserStorage(userId);
    const updatedRaw = await getUserById(userId);
    return res.json({
      success: true,
      user: updatedRaw ? sanitizeUser(updatedRaw) : resolved.user,
    });
  }

  // POST /api/tts
  if (method === "POST") {
    await ensureJsonBody(req);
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

    const freshUser = await resetDailyCreditsIfNeeded(resolved.userRecord);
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
      return res.status(503).json({ success: false, error: "Layanan suara AI belum terkonfigurasi di server." });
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
        speech_config: [{ language: "id-ID", voice: preset.voice }],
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
      user: updatedUserRaw ? sanitizeUser(updatedUserRaw) : resolved.user,
    });
  }

  return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
}

async function handleMediaProxy(req: any, res: any) {
  const rawUrl = String(req.query?.url || "").trim();
  if (!rawUrl) return res.status(400).json({ success: false, error: "URL diperlukan" });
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
  if (!upstream.ok) return res.status(upstream.status).send("Upstream media fetch failed");
  const contentType = upstream.headers.get("content-type") || "application/octet-stream";
  const buf = Buffer.from(await upstream.arrayBuffer());
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "public, max-age=3600");
  return res.send(buf);
}

async function handlePixabaySearch(req: any, res: any) {
  const q = String(req.query?.q || "modern workspace").trim();
  const reqType = String(req.query?.type || "all").toLowerCase();
  const rawImgType = String(req.query?.image_type || "photo").toLowerCase();
  const imgType = ["photo", "illustration", "vector", "all"].includes(rawImgType) ? rawImgType : "photo";
  const colorsFilter = String(req.query?.colors || "").trim().toLowerCase();
  const perPage = Math.max(1, Math.min(12, Number(req.query?.per_page) || 6));
  const headerKey = typeof req.headers?.["x-pixabay-key"] === "string" ? req.headers["x-pixabay-key"] : "";
  const apiKey = headerKey.trim() || String(process.env.PIXABAY_API_KEY || "").trim();
  if (!apiKey) return res.json({ success: false, reason: "no_key", items: [] });

  const fetchPhotos = async () => {
    const colorsQs = colorsFilter ? `&colors=${encodeURIComponent(colorsFilter)}` : "";
    const r = await fetch(`https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(q)}&image_type=${encodeURIComponent(imgType)}${colorsQs}&order=popular&per_page=${Math.max(8, perPage)}&safesearch=true`);
    if (!r.ok) return [];
    const data: any = await r.json();
    return (Array.isArray(data?.hits) ? data.hits : []).slice(0, perPage).map((hit: any) => ({
      id: String(hit.id || Math.random()),
      mediaType: "image",
      previewUrl: hit?.previewURL || hit?.webformatURL || "",
      fullUrl: hit?.webformatURL || hit?.largeImageURL || "",
      duration: 0,
      tags: String(hit.tags || ""),
      source: imgType === "illustration" || colorsFilter === "transparent" ? "Pixabay PNG" : "Pixabay Foto",
    })).filter((it: any) => it.fullUrl);
  };

  const fetchVideos = async () => {
    const r = await fetch(`https://pixabay.com/api/videos/?key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(q)}&per_page=${Math.max(8, perPage)}&order=popular&safesearch=true`);
    if (!r.ok) return [];
    const data: any = await r.json();
    return (Array.isArray(data?.hits) ? data.hits : []).slice(0, perPage).map((hit: any) => ({
      id: String(hit.id || Math.random()),
      mediaType: "video",
      previewUrl: hit?.videos?.tiny?.thumbnail || hit?.videos?.small?.thumbnail || "",
      fullUrl: hit?.videos?.medium?.url || hit?.videos?.small?.url || hit?.videos?.tiny?.url || "",
      duration: Number(hit.duration) || 0,
      tags: String(hit.tags || ""),
      source: "Pixabay Video",
    })).filter((it: any) => it.fullUrl);
  };

  let items: any[] = [];
  if (reqType === "photo") items = await fetchPhotos();
  else if (reqType === "video") items = await fetchVideos();
  else {
    items = await fetchPhotos();
    if (items.length === 0) items = await fetchVideos();
  }

  if (items.length > 0) {
    return res.json({ success: true, mediaType: items[0].mediaType, url: items[0].fullUrl, source: items[0].source, items });
  }
  return res.json({ success: false, reason: "no_hits", items: [] });
}

export default async function handler(req: any, res: any) {
  const { action, param } = resolveMediaAction(req);
  try {
    if (action === "uploads") {
      return await serveLocalUpload(req, res, param);
    }
    if (action === "upload") {
      if (String(req.headers?.["content-type"] || "").toLowerCase().includes("application/json")) {
        await ensureJsonBody(req);
      }
      return await uploadHandler(req, res);
    }
    if (action === "tts") {
      return await handleTts(req, res, param);
    }
    if (action === "gemini-files-upload") {
      return await geminiFilesUploadHandler(req, res);
    }
    if (action === "gemini-files-delete") {
      await ensureJsonBody(req);
      return await geminiFilesDeleteHandler(req, res);
    }
    if (action === "photo-ai-edit") {
      await ensureJsonBody(req);
      return await photoAiEditHandler(req, res);
    }
    if (action === "photo-cutout") {
      await ensureJsonBody(req);
      return await photoCutoutHandler(req, res);
    }
    if (action === "ai-photo-tool") {
      await ensureJsonBody(req);
      return await aiPhotoToolHandler(req, res);
    }
    if (action === "media-proxy") {
      return await handleMediaProxy(req, res);
    }
    if (action === "pixabay-search") {
      return await handlePixabaySearch(req, res);
    }
    return res.status(404).json({ success: false, error: "Aksi media tidak dikenal." });
  } catch (err: any) {
    if (err?.message === "BODY_TOO_LARGE") {
      return res.status(413).json({ success: false, error: "Ukuran payload melebihi batas maksimum 50 MB." });
    }
    console.error("[Media API] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal memproses permintaan media." });
  }
}

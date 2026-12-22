import { GoogleGenAI, Type } from "@google/genai";
import { safeJsonParse } from "../../lib/safeJsonParse.js";

function getOrderedGeminiApiKeys() {
  return Array.from(
    new Set(
      [process.env.GEMINI_API_KEY, process.env.GEMINI_API]
        .filter((v) => typeof v === "string" && v.trim() && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(v.trim()))
        .map((v) => v.trim())
    )
  );
}

function getGeminiApiKey() {
  return getOrderedGeminiApiKeys()[0] || "";
}

async function deleteGeminiUploadedFile(apiKey, geminiFileName) {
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

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
  }

  const apiKey = getGeminiApiKey();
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

    if (!apiKey) {
      return res.status(500).json({
        success: false,
        code: "NO_API_KEY",
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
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

    const mediaParts = [];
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
      mediaParts.push({
        fileData: {
          fileUri: `https://www.youtube.com/watch?v=${resolvedYtId}`,
          mimeType: "video/mp4",
        },
      });
    }

    const candidateKeys = getOrderedGeminiApiKeys();
    const candidateModels = ["gemini-2.5-flash", "gemini-3.1-flash-lite", "gemini-4-hydrogen"];
    const subSchema = {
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
    };
    let resp = null;
    let lastErr = null;
    outer: for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const modelName = candidateModels[mIdx];
      const baseCfg = {
        responseMimeType: "application/json",
        responseSchema: subSchema,
      };
      if (!/^gemini-[34]/.test(modelName)) {
        baseCfg.temperature = 0.0;
      }
      for (let i = 0; i < candidateKeys.length; i++) {
        const ai = new GoogleGenAI({
          apiKey: candidateKeys[i],
          httpOptions: {
            headers: {
              "User-Agent": "aistudio-build",
            },
          },
        });
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            resp = await ai.models.generateContent({
              model: modelName,
              contents: [...mediaParts, { text: prompt }],
              config: baseCfg,
            });
            break outer;
          } catch (e) {
            lastErr = e;
            const st = Number(e?.status || e?.code || 0);
            const msg = String(e?.message || e || "");
            const isAuth = st === 401 || st === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key/i.test(msg);
            const isRate = st === 429 || st === 503 || /429|RESOURCE_EXHAUSTED|UNAVAILABLE|quota|rate/i.test(msg);
            const isNotFound = st === 404 || /NOT_FOUND|is not found/i.test(msg);
            if (isAuth) break;
            if (isNotFound) continue outer;
            if (isRate && attempt === 0) {
              await new Promise((r) => setTimeout(r, 2000));
              continue;
            }
            if (!isRate && !isAuth) throw e;
            break;
          }
        }
      }
    }
    if (!resp && lastErr) throw lastErr;

    const parsed = safeJsonParse(resp.text, { subtitles: [] });
    const rawSubs = Array.isArray(parsed?.subtitles) ? parsed.subtitles : [];

    const isFullSourceMedia = hasUploadedFileUri || Boolean(isRawMediaFallback) || resolvedMediaMime.startsWith("video/") || (!hasAudio && Boolean(resolvedYtId));
    const clipSpan = Math.max(1, eSec - sSec);
    let filtered = rawSubs
      .map((s) => ({
        start_sec: Number(s?.start_sec) || 0,
        end_sec: Math.max((Number(s?.start_sec) || 0) + 0.25, Number(s?.end_sec) || ((Number(s?.start_sec) || 0) + 1.2)),
        text: String(s?.text || "").trim(),
      }))
      .filter((s) => s.text.length > 0);

    if (isFullSourceMedia && !isCapturedClipMedia && filtered.length > 0) {
      const hasAnyInTarget = filtered.some((s) => s.end_sec >= sSec - 0.25 && s.start_sec <= eSec + 0.25);
      const maxEndVal = Math.max(...filtered.map((s) => s.end_sec));
      if (!hasAnyInTarget && sSec >= 3 && maxEndVal <= clipSpan + 1.5) {
        filtered = filtered.map((s) => ({ ...s, start_sec: s.start_sec + sSec, end_sec: s.end_sec + sSec }));
      }
      filtered = filtered
        .filter((s) => s.end_sec >= sSec - 0.15 && s.start_sec <= eSec + 0.15)
        .map((s) => ({
          start_sec: Math.max(sSec, s.start_sec),
          end_sec: Math.min(eSec, Math.max(Math.max(sSec, s.start_sec) + 0.2, s.end_sec)),
          text: s.text,
        }))
        .filter((s) => s.end_sec > s.start_sec + 0.12);
    }

    const subtitles = [];
    filtered.forEach((item) => {
      const words = item.text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
      if (words.length <= 4) {
        subtitles.push({
          start_sec: Math.round(item.start_sec * 100) / 100,
          end_sec: Math.round(item.end_sec * 100) / 100,
          text: words.join(" "),
        });
        return;
      }
      const chunks = [];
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
      const dur = Math.max(0.4, item.end_sec - item.start_sec);
      chunks.forEach((sliceWords, ci) => {
        const cStart = item.start_sec + (dur * ci) / chunks.length;
        const cEnd = ci === chunks.length - 1 ? item.end_sec : item.start_sec + (dur * (ci + 1)) / chunks.length;
        subtitles.push({
          start_sec: Math.round(cStart * 100) / 100,
          end_sec: Math.round(Math.max(cStart + 0.25, cEnd) * 100) / 100,
          text: sliceWords.join(" "),
        });
      });
    });

    const isFullVideoFallback = hasUploadedFileUri || Boolean(isRawMediaFallback);
    const segments = subtitles.map((sub, idx) => {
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

    return res.json({
      success: true,
      subtitles,
      segments,
    });
  } catch (err) {
    const rawMsg = String(err?.message || err || "");
    const status = Number(err?.status || err?.code || 0);
    const isQuota = status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(rawMsg);
    const isAuth = status === 401 || status === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key/i.test(rawMsg);
    return res.status(isAuth ? (status === 401 ? 401 : 403) : isQuota ? 429 : 500).json({
      success: false,
      code: isAuth ? "NO_API_KEY" : isQuota ? "QUOTA_EXCEEDED" : undefined,
      error: isAuth
        ? "API Key Gemini belum diisi di Settings > Secrets atau tidak valid."
        : isQuota
        ? "Kuota API Gemini habis. Silakan coba lagi nanti."
        : rawMsg || "Gagal membuat subtitle otomatis.",
    });
  } finally {
    if (cleanupFileName && apiKey) {
      await deleteGeminiUploadedFile(apiKey, cleanupFileName);
    }
  }
}

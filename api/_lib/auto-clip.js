import { GoogleGenAI, Type } from "@google/genai";
import { safeJsonParse } from "../../lib/safeJsonParse.js";

async function checkYouTubeOEmbedStatus(videoId) {
  const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const oembedRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(cleanUrl)}&format=json`,
      { signal: controller.signal }
    );
    const status = oembedRes.status;
    // ONLY 401 or 404 confirms genuinely private/deleted video.
    const isPrivateOrDeleted = status === 401 || status === 404;
    let title = "";
    if (oembedRes.ok) {
      const meta = await oembedRes.json().catch(() => null);
      if (meta?.title) title = String(meta.title);
    }
    return { ok: oembedRes.ok, status, isPrivateOrDeleted, title };
  } catch {
    return { ok: false, status: 0, isPrivateOrDeleted: false, title: "" };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYouTubeTimedTextSegments(videoId) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    let tracks = [];
    for (const cfg of [
      { clientName: "ANDROID", clientVersion: "19.09.37", androidSdkVersion: 30 },
      { clientName: "WEB", clientVersion: "2.20240726.00.00" },
    ]) {
      try {
        const itRes = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept-Language": "id-ID,id;q=0.9,en;q=0.8" },
          body: JSON.stringify({ videoId, context: { client: { ...cfg, hl: "id", gl: "ID" } } }),
          signal: controller.signal,
        });
        if (itRes.ok) {
          const itData = await itRes.json().catch(() => null);
          const found = itData?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
          if (Array.isArray(found) && found.length > 0) {
            tracks = found;
            break;
          }
        }
      } catch {}
    }

    if (tracks.length === 0) {
      const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=id`, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        signal: controller.signal,
      });
      if (watchRes.ok) {
        const html = await watchRes.text();
        const tracksMatch = html.match(/"captionTracks":(\[.*?\])/);
        if (tracksMatch) {
          tracks = safeJsonParse(tracksMatch[1], []);
        }
      }
    }

    if (!Array.isArray(tracks) || tracks.length === 0) return [];
    const preferred =
      tracks.find((t) => String(t?.languageCode || "").startsWith("id") && t?.kind !== "asr") ||
      tracks.find((t) => String(t?.languageCode || "").startsWith("id")) ||
      tracks.find((t) => String(t?.languageCode || "").startsWith("en") && t?.kind !== "asr") ||
      tracks[0];
    if (!preferred?.baseUrl) return [];

    const json3Url = `${preferred.baseUrl}${preferred.baseUrl.includes("?") ? "&" : "?"}fmt=json3`;
    const capRes = await fetch(json3Url, { signal: controller.signal });
    if (!capRes.ok) return [];
    const capData = await capRes.json().catch(() => null);
    if (!Array.isArray(capData?.events)) return [];

    const segs = [];
    for (const ev of capData.events) {
      if (!Array.isArray(ev?.segs) || typeof ev?.tStartMs !== "number") continue;
      const text = ev.segs
        .map((sg) => String(sg?.utf8 || ""))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (!text || text === "\n") continue;
      const start = Math.round((ev.tStartMs / 1000) * 1000) / 1000;
      const dur = Math.max(0.25, Math.round(((Number(ev.dDurationMs) || 1800) / 1000) * 1000) / 1000);
      segs.push({ start, end: Number((start + dur).toFixed(3)), text });
      if (segs.length >= 450) break;
    }
    return segs;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function formatSegmentsToHints(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return "";
  return segments
    .slice(0, 320)
    .map((s) => {
      const start = Math.max(0, Number(s?.start ?? s?.start_sec) || 0);
      const end = Math.max(start + 0.2, Number(s?.end ?? s?.end_sec) || start + 2);
      const text = String(s?.text || "").replace(/\s+/g, " ").trim();
      return text ? `[${start.toFixed(2)}s-${end.toFixed(2)}s] ${text}` : "";
    })
    .filter(Boolean)
    .join("\n")
    .slice(0, 16000);
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method tidak diizinkan" });

  try {
    const body = req.body || {};
    const {
      mode,
      youtubeUrl,
      videoUrl,
      sourceVideoUrl,
      url: legacyBodyUrl,
      videoId: clientVideoId,
      videoTitle: clientVideoTitle,
      fileName,
      videoDuration,
      sourceEndSeconds,
      transcriptSegments,
      audioBase64,
      audioMimeType,
      frames,
      minSeconds = 15,
      maxSeconds = 45,
      styleNotes = "",
      referenceInstructions = "",
      momentPrompt = "",
      customAiPrompt = "",
    } = body;

    const apiKey =
      (typeof process.env.GEMINI_API_KEY === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(process.env.GEMINI_API_KEY.trim()) && process.env.GEMINI_API_KEY.trim()) ||
      (typeof process.env.GEMINI_API === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(process.env.GEMINI_API.trim()) && process.env.GEMINI_API.trim()) ||
      "";

    if (!apiKey) {
      return res.status(500).json({
        success: false,
        code: "NO_API_KEY",
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const safeMinSec = Math.max(12, Math.min(180, Math.round(Number(minSeconds) || 15)));
    const safeMaxSec = Math.max(safeMinSec, Math.min(300, Math.round(Number(maxSeconds) || 45)));

    const cleanAudioB64 = typeof audioBase64 === "string"
      ? (audioBase64.includes(",") ? audioBase64.split(",")[1] : audioBase64).trim()
      : "";
    const hasAudio = cleanAudioB64.length > 50;
    const rawIncomingUrl = String(youtubeUrl || videoUrl || sourceVideoUrl || legacyBodyUrl || "").trim();
    const isLocalMode =
      mode === "local" ||
      hasAudio ||
      (Array.isArray(frames) && frames.length > 0) ||
      Boolean(fileName && !rawIncomingUrl);

    let videoTitle = fileName
      ? String(fileName).replace(/\.[^/.]+$/, "")
      : (typeof clientVideoTitle === "string" && clientVideoTitle.trim() ? clientVideoTitle.trim() : "Video Klip");
    const mp4StreamUrl = null;
    let baseTranscriptPool = Array.isArray(transcriptSegments) ? transcriptSegments : [];
    let ytCaptionHints = formatSegmentsToHints(baseTranscriptPool);
    let resolvedVideoId = null;

    const clientDurationNum = Math.max(Number(videoDuration) || 0, Number(sourceEndSeconds) || 0);
    const maxPreSegEnd = baseTranscriptPool.reduce((mx, s) => Math.max(mx, Number(s?.end ?? s?.end_sec) || 0), 0);
    const effectiveDurationNum = Math.max(clientDurationNum, maxPreSegEnd);

    const mediaParts = [];

    if (isLocalMode) {
      if (hasAudio) {
        mediaParts.push({
          inlineData: {
            mimeType: audioMimeType || "audio/wav",
            data: cleanAudioB64,
          },
        });
      }
      if (Array.isArray(frames)) {
        frames.slice(0, hasAudio ? 3 : 6).forEach((frameItem) => {
          const raw = typeof frameItem === "string" ? frameItem : frameItem?.data;
          if (raw && typeof raw === "string") {
            const b64 = raw.includes(",") ? raw.split(",")[1] : raw;
            if (b64 && b64.length > 20) {
              mediaParts.push({
                inlineData: {
                  mimeType: frameItem?.mimeType || "image/jpeg",
                  data: b64,
                },
              });
            }
          }
        });
      }
      if (mediaParts.length === 0) {
        return res.status(400).json({
          success: false,
          error: "File video/audio tidak memiliki trek suara atau frame yang terbaca.",
        });
      }
    } else {
      const match = rawIncomingUrl.match(
        /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/
      );
      resolvedVideoId = (typeof clientVideoId === "string" && /^[A-Za-z0-9_-]{11}$/.test(clientVideoId))
        ? clientVideoId
        : (match ? match[1] : null);

      if (!resolvedVideoId) {
        return res.status(400).json({
          success: false,
          error: "Link YouTube tidak valid. Tempel link YouTube yang valid atau unggah file MP4 lokal.",
        });
      }

      const canonicalYoutubeUrl = `https://www.youtube.com/watch?v=${resolvedVideoId}`;

      try {
        const [oembedInfo, serverSegs] = await Promise.all([
          checkYouTubeOEmbedStatus(resolvedVideoId),
          baseTranscriptPool.length > 0 ? Promise.resolve([]) : fetchYouTubeTimedTextSegments(resolvedVideoId),
        ]);
        if (oembedInfo.isPrivateOrDeleted) {
          return res.status(oembedInfo.status || 404).json({
            success: false,
            code: "VIDEO_PRIVATE_OR_DELETED",
            error: "Video bersifat pribadi atau dihapus.",
          });
        }
        if (oembedInfo.title && (!clientVideoTitle || videoTitle === "Video Klip")) {
          videoTitle = oembedInfo.title;
        }
        if (baseTranscriptPool.length === 0 && Array.isArray(serverSegs) && serverSegs.length > 0) {
          baseTranscriptPool = serverSegs;
          ytCaptionHints = formatSegmentsToHints(serverSegs);
        }
      } catch (_) {}

      // Jika caption tidak tersedia (misal diblokir IP), teruskan langsung URL YouTube via fileData ke Gemini 2.5 Flash
      mediaParts.push({
        fileData: {
          fileUri: canonicalYoutubeUrl,
          mimeType: "video/mp4",
        },
      });
    }

    const durLabel = effectiveDurationNum > 0
      ? `${effectiveDurationNum.toFixed(1)} detik`
      : "sesuai panjang audio/transkrip";
    const effectiveMomentPrompt = String(customAiPrompt || momentPrompt || "").trim();

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });

    async function callGeminiWithFallback(params) {
      const models = ["gemini-2.5-flash", "gemini-4-hydrogen", "gemini-3.1-flash-lite"];
      let lastErr = null;
      for (const m of models) {
        const cfg = { ...(params.config || {}) };
        if (/^gemini-[34]/.test(m)) {
          delete cfg.temperature;
          delete cfg.thinkingConfig;
        }
        try {
          return await ai.models.generateContent({
            model: m,
            contents: params.contents,
            config: cfg,
          });
        } catch (err) {
          lastErr = err;
          const msg = String(err?.message || err || "");
          const st = Number(err?.status || err?.code || 0);
          const isAuth = st === 401 || st === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key/i.test(msg);
          if (isAuth) throw err;
          const isRateOrNotFound = st === 429 || st === 503 || st === 404 || /429|RESOURCE_EXHAUSTED|UNAVAILABLE|NOT_FOUND|quota/i.test(msg);
          if (!isRateOrNotFound) throw err;
        }
      }
      throw lastErr;
    }

    // =========================================================================
    // TAHAP A (Ringan): Hanya metadata judul video & daftar 3–5 segmen klip terbaik
    // =========================================================================
    const tahapAPrompt = `Anda adalah kurator momen viral video pendek profesional (TAHAP A — Metadata & Seleksi 3–5 Klip Terbaik).
Judul/Sumber: ${videoTitle} (${durLabel}).
${ytCaptionHints ? `Referensi Transkrip Timestamp YouTube:\n${ytCaptionHints}\n` : ""}
Instruksi gaya: ${styleNotes || effectiveMomentPrompt || "Podcast/edukasi viral dinamis"}.
${referenceInstructions ? `Resep Referensi Gaya Aktif: ${referenceInstructions}` : ""}

ATURAN WAJIB TAHAP A (JANGAN menulis transkrip penuh atau array subtitle agar JSON sangat ringkas!):
1. Tonton/analisis video dan tentukan \`videoTitle\` yang akurat serta \`video_duration_sec\` dalam detik.
2. Pilih 3 sampai 5 klip terbaik non-overlapping (atau 1–2 klip jika total video < 60 detik), durasi ideal ${safeMinSec}–${safeMaxSec} detik (minimal 12 detik), mengikuti batas kalimat utuh.
3. Untuk setiap klip isi: \`title\`, \`hookText\` (maks 7 kata), \`startTime\`, \`endTime\`, \`viralScore\` (72–98), \`alasan_viral\` (1 kalimat), dan 1 \`broll_moments\`.`;

    const tahapASchema = {
      type: Type.OBJECT,
      properties: {
        videoTitle: { type: Type.STRING },
        video_duration_sec: { type: Type.NUMBER },
        clips: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              hookText: { type: Type.STRING },
              startTime: { type: Type.NUMBER },
              endTime: { type: Type.NUMBER },
              viralScore: { type: Type.NUMBER },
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
                    headline: { type: Type.STRING },
                    category_tag: { type: Type.STRING },
                  },
                  required: ["start_sec", "end_sec", "spoken_quote", "visual_keyword", "headline", "category_tag"],
                },
              },
            },
            required: ["title", "hookText", "startTime", "endTime", "viralScore"],
          },
        },
      },
      required: ["videoTitle", "video_duration_sec", "clips"],
    };

    const tahapAResp = await callGeminiWithFallback({
      contents: [...mediaParts, { text: tahapAPrompt }],
      config: {
        temperature: 0.2,
        maxOutputTokens: 8192,
        responseMimeType: "application/json",
        responseSchema: tahapASchema,
      },
    });

    const parsedTahapA = safeJsonParse(tahapAResp.text, { clips: [] });
    if (parsedTahapA?.videoTitle && (!clientVideoTitle || videoTitle === "Video Klip")) {
      videoTitle = String(parsedTahapA.videoTitle).trim();
    }

    const rawClipsA = (Array.isArray(parsedTahapA?.clips) ? parsedTahapA.clips : []).slice(0, 5);
    const maxClipEndA = rawClipsA.reduce((mx, c) => Math.max(mx, Number(c?.endTime ?? c?.end_sec) || 0), 0);
    const resolvedDurationSec = Math.max(effectiveDurationNum, Number(parsedTahapA?.video_duration_sec) || 0, maxClipEndA, 15);

    if (rawClipsA.length === 0) {
      rawClipsA.push({
        title: videoTitle || "Sorotan Utama",
        hookText: videoTitle || "Poin Penting",
        startTime: 0,
        endTime: Math.min(resolvedDurationSec, 45),
        viralScore: 90,
        alasan_viral: "Segmen utama pilihan AI.",
        broll_moments: [],
      });
    }

    // =========================================================================
    // TAHAP B (Ringan & Batched): Transkrip subtitle singkat untuk klip yang belum punya caption
    // =========================================================================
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

    const clipBounds = rawClipsA.map((c) => {
      const sSec = Math.max(0, Number(c?.startTime ?? c?.start_sec) || 0);
      const eSec = Math.min(resolvedDurationSec, Math.max(sSec + 12, Number(c?.endTime ?? c?.end_sec) || sSec + 30));
      return { sSec, eSec };
    });

    const preSubsByClip = clipBounds.map(({ sSec, eSec }) =>
      baseTranscriptPool
        .map((seg) => {
          const st = Math.max(0, Number(seg?.start ?? seg?.start_sec ?? seg?.startTime) || 0);
          const en = Math.max(st + 0.12, Number(seg?.end ?? seg?.end_sec ?? seg?.endTime) || st + 1.5);
          const text = String(seg?.text || "").replace(/\s+/g, " ").trim();
          if (!text || en <= sSec + 0.05 || st >= eSec - 0.05) return null;
          return {
            start_sec: Math.max(sSec, st),
            end_sec: Math.min(eSec, en),
            text,
          };
        })
        .filter(Boolean)
    );

    const missingIndices = preSubsByClip
      .map((subs, idx) => (subs.length === 0 ? idx : -1))
      .filter((idx) => idx >= 0);

    if (missingIndices.length > 0) {
      const rangeSpec = missingIndices
        .map((idx) => `- clipIndex ${idx}: ${clipBounds[idx].sSec.toFixed(2)}s s/d ${clipBounds[idx].eSec.toFixed(2)}s`)
        .join("\n");
      const tahapBBatchPrompt = `Transkripsikan ucapan pembicara pada video ini HANYA untuk daftar rentang klip berikut secara 100% VERBATIM kata-per-kata (bahasa asli pembicara, DILARANG meringkas atau mengubah kalimat):
${rangeSpec}

ATURAN KETAT:
- Untuk setiap \`clipIndex\`, kembalikan daftar \`subtitles\` berisi frasa singkat alami (2–4 kata per item) dengan timestamp absolut \`start_sec\` dan \`end_sec\` di dalam rentang klip tersebut.`;

      const subResp = await callGeminiWithFallback({
        contents: [...mediaParts, { text: tahapBBatchPrompt }],
        config: {
          temperature: 0.0,
          maxOutputTokens: 16384,
          responseMimeType: "application/json",
          responseSchema: tahapBBatchSchema,
        },
      });
      const parsedB = safeJsonParse(subResp.text, { clipTranscripts: [] });
      const entries = Array.isArray(parsedB?.clipTranscripts) ? parsedB.clipTranscripts : [];
      for (const entry of entries) {
        const cIdx = Number(entry?.clipIndex);
        if (!Number.isInteger(cIdx) || !clipBounds[cIdx]) continue;
        const { sSec, eSec } = clipBounds[cIdx];
        preSubsByClip[cIdx] = (Array.isArray(entry?.subtitles) ? entry.subtitles : [])
          .map((sg) => {
            const st = Math.max(sSec, Math.min(eSec - 0.12, Number(sg?.start_sec ?? sg?.start) || sSec));
            const en = Math.min(eSec, Math.max(st + 0.15, Number(sg?.end_sec ?? sg?.end) || st + 1.5));
            const text = String(sg?.text || "").replace(/\s+/g, " ").trim();
            return text ? { start_sec: st, end_sec: en, text } : null;
          })
          .filter(Boolean);
      }
    }

    const candidates = rawClipsA.map((c, idx) => {
      const { sSec, eSec } = clipBounds[idx];
      const clipSubs = preSubsByClip[idx] || [];
      const ytCover = !isLocalMode && resolvedVideoId
        ? `https://i.ytimg.com/vi/${resolvedVideoId}/hq${(idx % 3) + 1}.jpg`
        : "";
      const score = Math.min(98, Math.max(72, Math.round(Number(c?.viralScore) || (94 - idx * 3))));
      const hookText = String(c?.hookText || c?.hook_headline || c?.title || "Sorotan Utama").trim();

      return {
        candidate_id: `cand-${idx + 1}`,
        title: String(c?.title || hookText).trim(),
        hook_headline: hookText,
        hookText,
        startTime: Math.round(sSec * 100) / 100,
        endTime: Math.round(eSec * 100) / 100,
        start_sec: Math.round(sSec * 100) / 100,
        end_sec: Math.round(eSec * 100) / 100,
        full_transcript: clipSubs.map((sg) => sg.text).join(" ").trim(),
        subtitles: clipSubs,
        broll_moments: Array.isArray(c?.broll_moments) ? c.broll_moments : [],
        mode: isLocalMode ? "local" : "youtube",
        videoId: resolvedVideoId,
        coverImage: ytCover,
        thumbnailUrl: ytCover,
        viral_score: score,
        viralScore: score,
        score_breakdown: {
          hook: Math.max(70, score - 1),
          insight: Math.max(70, score - 3),
          flow: Math.max(70, score - 4),
          emotion: Math.max(70, score - 5),
        },
        alasan_viral: String(c?.alasan_viral || "Hook kuat dengan pemikiran lengkap dan alur retensi tinggi.").trim(),
      };
    });

    candidates.sort((a, b) => b.viral_score - a.viral_score);

    const normalizedTranscript = (
      baseTranscriptPool.length > 0
        ? baseTranscriptPool
        : candidates.flatMap((c) => c.subtitles.map((s) => ({ start: s.start_sec, end: s.end_sec, text: s.text })))
    )
      .map((s) => ({
        start: Number(s?.start ?? s?.start_sec) || 0,
        end: Number(s?.end ?? s?.end_sec) || 0,
        text: String(s?.text || "").trim(),
        words: Array.isArray(s?.words) ? s.words : [],
      }))
      .filter((s) => s.text.length > 0);

    return res.status(200).json({
      success: true,
      mode: isLocalMode ? "local" : "youtube",
      videoId: resolvedVideoId,
      videoTitle,
      title: videoTitle,
      videoDurationSec: Math.round(resolvedDurationSec * 100) / 100,
      mp4StreamUrl,
      fullTranscript: normalizedTranscript,
      clips: candidates,
    });
  } catch (err) {
    const rawMsg = String(err?.message || err || "");
    const status = Number(err?.status || err?.code) || (/429|RESOURCE_EXHAUSTED|quota/i.test(rawMsg) ? 429 : 500);
    if (status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(rawMsg)) {
      return res.status(429).json({
        success: false,
        code: "QUOTA_EXCEEDED",
        error: "Kuota API Gemini habis, coba lagi nanti.",
      });
    }
    if (status === 401 || status === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key/i.test(rawMsg)) {
      return res.status(status === 401 ? 401 : 403).json({
        success: false,
        code: "NO_API_KEY",
        error: "API Key Gemini belum diisi di Settings > Secrets atau tidak valid.",
      });
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      success: false,
      error: rawMsg || "Gagal memproses video di server",
    });
  }
}

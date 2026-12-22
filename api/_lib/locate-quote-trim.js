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

const LOCATE_QUOTE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    matchedStartSeconds: {
      type: Type.NUMBER,
      description: "Detik awal segmen ucapan yang paling cocok secara semantik dengan Kutipan Inti dalam audio ini (relatif 0 terhadap awal audio ini).",
    },
    matchedEndSeconds: {
      type: Type.NUMBER,
      description: "Detik akhir segmen ucapan tersebut secara tuntas dalam audio ini.",
    },
    confidence: {
      type: Type.NUMBER,
      description: "Skor kepercayaan kecocokan semantik antara 0.0 hingga 1.0.",
    },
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
      description: "Blok subtitle verbatim pendek (2-5 kata per blok) dengan timestamp akurat dalam detik (start, end) untuk rentang ucapan tersebut.",
    },
  },
  required: ["matchedStartSeconds", "matchedEndSeconds", "confidence", "segments"],
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
  }

  try {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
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

    const mediaParts = [];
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
Dengarkan audio/video yang diberikan dan temukan segmen ucapan yang paling cocok secara semantik dengan Kutipan Inti berikut:
"${cleanQuote}"
${durHint}

Aturan ketat:
1. Cari segmen ucapan yang secara makna (semantik) paling dekat dengan Kutipan Inti di atas — toleransi perbedaan tanda baca ASR, kata sambung, imbuhan ringan, atau parafrase wajar dari pembicara.
2. Aturan Rekaman Layar / Klip Tunggal: Jika video/audio yang diunggah sudah merupakan satu klip fokus yang membahas kutipan/gagasan tersebut dari awal hingga akhir (termasuk rekaman layar berdurasi singkat/sedang), kembalikan "matchedStartSeconds": 0, "matchedEndSeconds": ${knownDur > 1 ? knownDur.toFixed(2) : "durasi penuh ucapan dalam audio"}, dan "confidence": 0.85+.
3. Tentukan "matchedStartSeconds" (detik awal kalimat pembuka segmen, beri ruang ~0.2s sebelum kata pertama) dan "matchedEndSeconds" (detik selesainya gagasan/kalimat secara tuntas tanpa memotong kata).
4. Semua angka detik pada "matchedStartSeconds", "matchedEndSeconds", dan "segments" HARUS mengacu pada waktu di dalam media yang dikirim ini (mulai dari 0.0).
5. Isi "confidence" antara 0.0 hingga 1.0 sesuai tingkat kemiripan semantik (minimal 0.5 jika topik/makna sama).
6. Transkripsikan seluruh ucapan verbatim pada rentang [matchedStartSeconds, matchedEndSeconds] ke dalam array "segments" berisi blok subtitle pendek (2 hingga 5 kata utuh per blok dengan field start, end, text), berurutan, tanpa tumpang tindih.
7. Jangan mengembalikan segments kosong selama ada suara ucapan manusia di media ini.`;

    const candidateKeys = getOrderedGeminiApiKeys();
    const candidateModels = ["gemini-2.5-flash", "gemini-3.1-flash-lite", "gemini-4-hydrogen"];
    let resp = null;
    let lastErr = null;
    outer: for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const modelName = candidateModels[mIdx];
      const baseCfg = {
        responseMimeType: "application/json",
        responseSchema: LOCATE_QUOTE_SCHEMA,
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

    const parsed = safeJsonParse(resp.text, {});

    const offset = Math.max(0, Number(audioOffsetSeconds) || 0);
    const rawSegs = Array.isArray(parsed?.segments)
      ? parsed.segments
      : (Array.isArray(parsed?.wordSegments)
          ? parsed.wordSegments
          : (Array.isArray(parsed?.subtitles) ? parsed.subtitles : []));
    const confidence = Math.max(0, Math.min(1, Number(parsed?.confidence) || (rawSegs.length > 0 ? 0.8 : 0)));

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
      .map((s) => {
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
      .filter((s) => s && s.text.length > 0 && s.end > s.start);

    const shiftedSubtitles = wordSegments.map((w) => ({
      start_sec: w.start,
      end_sec: w.end,
      text: w.text,
    }));
    const matchedTranscript = wordSegments.map((w) => w.text).join(" ").trim();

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
        ? "Kuota API Gemini habis sementara (429). Tunggu beberapa detik lalu coba lagi."
        : rawMsg || "Gagal memindai audio untuk mencocokkan kutipan.",
    });
  }
}

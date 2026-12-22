// api/youtube-transcript.js
import { GoogleGenAI, Type } from "@google/genai";
import { safeJsonParse } from "../../lib/safeJsonParse.js";

export function extractYouTubeVideoId(rawUrl = "") {
  const match = String(rawUrl || "").match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/
  );
  return match ? match[1] : null;
}

function extractPlayerResponseFromHtml(html = "") {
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
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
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

function decodeCaptionEntities(text = "") {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 32));
}

function splitCaptionPhraseChunks(text, startSec, endSec, rawWords = []) {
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
        words: Array.isArray(rawWords) && rawWords.length > 0 ? rawWords : undefined,
      },
    ];
  }

  const chunks = [];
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

function parseTimedTextPayload(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return [];

  const rawEvents = [];

  if (trimmed.startsWith("{")) {
    try {
      const captionJson = JSON.parse(trimmed);
      const events = Array.isArray(captionJson?.events) ? captionJson.events : [];
      for (const ev of events) {
        if (!Array.isArray(ev?.segs) || typeof ev?.tStartMs !== "number") continue;
        const baseMs = Number(ev.tStartMs) || 0;
        const durMs = Math.max(180, Number(ev.dDurationMs) || 2000);
        const rawWords = [];
        const textParts = [];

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
        const rawWords = [];
        let joined = "";
        if (sMatches.length > 0) {
          const parts = [];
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

  const out = [];
  for (const ev of rawEvents) {
    const chunks = splitCaptionPhraseChunks(ev.text, ev.start, ev.end, ev.words);
    for (const c of chunks) {
      out.push(c);
    }
  }
  return out;
}

async function fetchInnerTubePlayerCaptions(videoId) {
  const clients = [
    {
      name: "ANDROID",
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
      name: "IOS",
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
      name: "WEB",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      context: {
        client: {
          clientName: "WEB",
          clientVersion: "2.20240726.00.00",
          hl: "id",
          gl: "ID",
        },
      },
    },
  ];

  let bestTitle = "";
  let bestDuration = 0;

  for (const c of clients) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": c.userAgent,
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        body: JSON.stringify({
          videoId,
          context: c.context,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) continue;
      const data = await resp.json().catch(() => null);
      if (!data) continue;
      if (data?.videoDetails?.title && !bestTitle) {
        bestTitle = String(data.videoDetails.title);
      }
      if (data?.videoDetails?.lengthSeconds && !bestDuration) {
        bestDuration = Number(data.videoDetails.lengthSeconds || 0);
      }
      const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      if (Array.isArray(tracks) && tracks.length > 0) {
        return { title: bestTitle, durationSeconds: bestDuration, tracks };
      }
    } catch {
      // try next client
    } finally {
      clearTimeout(timer);
    }
  }

  return { title: bestTitle, durationSeconds: bestDuration, tracks: [] };
}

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
    // ONLY 401 or 404 confirms genuinely private/deleted video; 403/429/timeout must fall back to Gemini
    const isPrivateOrDeleted = status === 401 || status === 404;
    let title = "";
    if (oembedRes.ok) {
      const oembedJson = await oembedRes.json().catch(() => null);
      if (oembedJson?.title) title = String(oembedJson.title);
    }
    return { ok: oembedRes.ok, status, isPrivateOrDeleted, title };
  } catch {
    return { ok: false, status: 0, isPrivateOrDeleted: false, title: "" };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTier1Captions(videoId, cleanUrl) {
  let title = "";
  let durationSeconds = 0;
  let tracks = [];
  let oembedInfo = { ok: false, status: 0, isPrivateOrDeleted: false, title: "" };

  try {
    // 1) Prioritize youtubei/v1/player + oEmbed metadata
    const [playerMeta, oembedRes] = await Promise.all([
      fetchInnerTubePlayerCaptions(videoId),
      checkYouTubeOEmbedStatus(videoId),
    ]);

    oembedInfo = oembedRes;
    if (oembedInfo.title) title = oembedInfo.title;
    if (playerMeta.title) title = playerMeta.title;
    if (playerMeta.durationSeconds) durationSeconds = playerMeta.durationSeconds;
    if (Array.isArray(playerMeta.tracks) && playerMeta.tracks.length > 0) {
      tracks = playerMeta.tracks;
    }

    // 2) Fallback to watch page HTML ytInitialPlayerResponse if InnerTube yielded no tracks
    if (tracks.length === 0 && !oembedInfo.isPrivateOrDeleted) {
      const pageRes = await fetch(`${cleanUrl}&hl=id`, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
        },
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const playerData = extractPlayerResponseFromHtml(html);
        if (playerData) {
          if (playerData?.videoDetails?.title && !title) {
            title = String(playerData.videoDetails.title);
          }
          if (playerData?.videoDetails?.lengthSeconds && !durationSeconds) {
            durationSeconds = Number(playerData.videoDetails.lengthSeconds || 0);
          }
          tracks = playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
        } else {
          const tracksMatch = html.match(/"captionTracks"\s*:\s*(\[.*?\])/);
          if (tracksMatch) {
            try {
              tracks = JSON.parse(tracksMatch[1]);
            } catch {
              tracks = [];
            }
          }
        }
      }
    }
  } catch {
    return {
      ok: false,
      fallbackToGeminiUri: !oembedInfo.isPrivateOrDeleted,
      isPrivateOrDeleted: oembedInfo.isPrivateOrDeleted,
      oembedStatus: oembedInfo.status,
      videoId,
      cleanUrl,
      title: title || `YouTube (${videoId})`,
      durationSeconds,
      segments: [],
    };
  }

  if (!Array.isArray(tracks) || tracks.length === 0) {
    return {
      ok: false,
      fallbackToGeminiUri: !oembedInfo.isPrivateOrDeleted,
      isPrivateOrDeleted: oembedInfo.isPrivateOrDeleted,
      oembedStatus: oembedInfo.status,
      videoId,
      cleanUrl,
      title: title || `YouTube (${videoId})`,
      durationSeconds,
      segments: [],
    };
  }

  const selectedTrack =
    tracks.find((t) => t?.languageCode === "id" && t?.kind !== "asr") ||
    tracks.find((t) => t?.languageCode === "id") ||
    tracks.find((t) => String(t?.languageCode || "").startsWith("en") && t?.kind !== "asr") ||
    tracks.find((t) => String(t?.languageCode || "").startsWith("en")) ||
    tracks[0];

  if (!selectedTrack?.baseUrl) {
    return {
      ok: false,
      fallbackToGeminiUri: true,
      videoId,
      cleanUrl,
      title: title || `YouTube (${videoId})`,
      durationSeconds,
      segments: [],
    };
  }

  try {
    const json3Url = `${selectedTrack.baseUrl}${selectedTrack.baseUrl.includes("?") ? "&" : "?"}fmt=json3`;
    const captionRes = await fetch(json3Url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      },
    });
    let segments = [];
    if (captionRes.ok) {
      const rawCapText = await captionRes.text();
      segments = parseTimedTextPayload(rawCapText);
    }
    if (segments.length === 0) {
      const xmlRes = await fetch(selectedTrack.baseUrl);
      if (xmlRes.ok) {
        const rawXml = await xmlRes.text();
        segments = parseTimedTextPayload(rawXml);
      }
    }

    const maxSegEnd = segments.reduce((m, s) => Math.max(m, s.end), 0);
    return {
      ok: segments.length > 0,
      fallbackToGeminiUri: segments.length === 0,
      videoId,
      cleanUrl,
      title: title || `YouTube (${videoId})`,
      durationSeconds: durationSeconds || Math.round(maxSegEnd),
      segments,
    };
  } catch {
    return {
      ok: false,
      fallbackToGeminiUri: true,
      videoId,
      cleanUrl,
      title: title || `YouTube (${videoId})`,
      durationSeconds,
      segments: [],
    };
  }
}

async function fetchTier2GeminiFileUri(videoId, cleanUrl, fallbackTitle = "") {
  const apiKey =
    (typeof process.env.GEMINI_API_KEY === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(process.env.GEMINI_API_KEY.trim()) && process.env.GEMINI_API_KEY.trim()) ||
    (typeof process.env.GEMINI_API === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(process.env.GEMINI_API.trim()) && process.env.GEMINI_API.trim()) ||
    "";

  if (!apiKey) {
    const err = new Error("API Key Gemini belum diisi di Settings > Secrets.");
    err.statusCode = 500;
    err.code = "NO_API_KEY";
    throw err;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });

  const prompt = `Transkripsikan video YouTube ini (${cleanUrl}) secara KATA DEMI KATA (100% VERBATIM) persis sesuai ucapan asli pembicara (Indonesia, Inggris, atau bahasa campuran) dari detik 0.00 hingga akhir video.

ATURAN WAJIB AKURASI TRANSKRIP:
1. DILARANG KERAS meringkas, memparafrasekan, menerjemahkan, menghilangkan kata, atau mengubah susunan kalimat pembicara. Tulis setiap kata persis seperti yang terucap di audio.
2. Catat timestamp presisi \`startTime\` dan \`endTime\` dalam DETIK DESIMAL (contoh: 12.34 dan 14.18) tepat saat kata pertama mulai terucap hingga kata terakhir selesai terucap.
3. Pecah ucapan menjadi segmen frasa singkat alami berisi 2 sampai 4 kata per segmen agar sinkron rapi di layar.
4. Kembalikan JSON murni dengan format:
   - title: judul video yang akurat
   - durationSeconds: total durasi video dalam detik
   - segments: array [{ startTime, endTime, text }]`;

  const schemaConfig = {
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
  };

  const modelsToTry = ["gemini-2.5-flash", "gemini-4-hydrogen", "gemini-3.1-flash-lite"];
  let response = null;
  let lastTier2Err = null;
  for (const modelName of modelsToTry) {
    const cfg = {
      responseMimeType: "application/json",
      responseSchema: schemaConfig,
    };
    if (!/^gemini-[34]/.test(modelName)) {
      cfg.temperature = 0.0;
    }
    try {
      response = await ai.models.generateContent({
        model: modelName,
        contents: [
          { fileData: { fileUri: cleanUrl, mimeType: "video/mp4" } },
          { text: prompt },
        ],
        config: cfg,
      });
      break;
    } catch (e) {
      lastTier2Err = e;
      const msg = String(e?.message || e || "");
      const st = Number(e?.status || e?.code || 0);
      const isAuth = st === 401 || st === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key/i.test(msg);
      if (isAuth) throw e;
      const isRateOrNotFound = st === 429 || st === 503 || st === 404 || /429|RESOURCE_EXHAUSTED|UNAVAILABLE|NOT_FOUND|quota/i.test(msg);
      if (!isRateOrNotFound) throw e;
    }
  }
  if (!response) throw lastTier2Err;

  const parsed = safeJsonParse(response.text, {});
  const rawSegs = (Array.isArray(parsed?.segments) ? parsed.segments : [])
    .map((s) => {
      const start = Math.max(0, Number(s?.startTime ?? s?.start) || 0);
      const end = Math.max(start + 0.15, Number(s?.endTime ?? s?.end) || start + 1.5);
      const text = String(s?.text || "").replace(/\s+/g, " ").trim();
      return {
        start: Number(start.toFixed(3)),
        end: Number(end.toFixed(3)),
        text,
      };
    })
    .filter((s) => s.text.length > 0)
    .sort((a, b) => a.start - b.start);

  const segments = [];
  for (const seg of rawSegs) {
    const chunks = splitCaptionPhraseChunks(seg.text, seg.start, seg.end);
    for (const c of chunks) {
      segments.push(c);
    }
  }

  const maxSegEnd = segments.reduce((m, s) => Math.max(m, s.end), 0);
  return {
    ok: segments.length > 0,
    fallbackToGeminiUri: false,
    source: "gemini_uri",
    videoId,
    cleanUrl,
    title: String(parsed?.title || fallbackTitle || `YouTube (${videoId})`).trim(),
    durationSeconds: Math.max(Number(parsed?.durationSeconds) || 0, Math.round(maxSegEnd)),
    segments,
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  try {
    const rawUrl = String(req.query?.url || req.body?.url || "").trim();
    const videoId = extractYouTubeVideoId(rawUrl);

    if (!videoId) {
      return res.status(400).json({ ok: false, error: "Link YouTube tidak valid." });
    }

    const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const wantGeminiFallback =
      req.method === "POST" ||
      req.query?.fallback === "gemini" ||
      Boolean(req.body?.useGeminiFallback);

    const tier1 = await fetchTier1Captions(videoId, cleanUrl);
    if (tier1.ok && tier1.segments.length > 0) {
      return res.status(200).json({
        ...tier1,
        source: "captions",
      });
    }

    if (tier1.isPrivateOrDeleted) {
      return res.status(tier1.oembedStatus || 404).json({
        ok: false,
        code: "VIDEO_PRIVATE_OR_DELETED",
        error: "Video bersifat pribadi atau dihapus.",
      });
    }

    if (!wantGeminiFallback) {
      return res.status(200).json(tier1);
    }

    // Tier 2: Gemini 2.5 Flash multimodal fileUri fallback
    const tier2 = await fetchTier2GeminiFileUri(videoId, cleanUrl, tier1.title);
    if (!tier2.ok || tier2.segments.length === 0) {
      return res.status(200).json({
        ok: false,
        fallbackToGeminiUri: true,
        videoId,
        cleanUrl,
        title: tier2.title || tier1.title || `YouTube (${videoId})`,
        durationSeconds: tier2.durationSeconds || tier1.durationSeconds || 0,
        segments: [],
      });
    }

    return res.status(200).json(tier2);
  } catch (err) {
    const rawMsg = String(err?.message || err || "");
    const status = Number(err?.statusCode || err?.status || err?.code) || 500;
    if (err?.code === "NO_API_KEY" || status === 401 || status === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key/i.test(rawMsg)) {
      return res.status(status === 401 ? 401 : 403).json({
        ok: false,
        code: "NO_API_KEY",
        error: "API Key Gemini belum diisi di Settings > Secrets atau tidak valid.",
      });
    }
    if (status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(rawMsg)) {
      return res.status(429).json({
        ok: false,
        code: "QUOTA_EXCEEDED",
        error: "Kuota API Gemini habis, coba lagi nanti.",
      });
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      ok: false,
      error: rawMsg || "Gagal memproses transkrip video YouTube.",
    });
  }
}
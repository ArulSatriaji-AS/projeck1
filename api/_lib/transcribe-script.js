import { GoogleGenAI } from "@google/genai";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method tidak diizinkan" });
  }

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

    const apiKey =
      (typeof process.env.GEMINI_API === "string" && process.env.GEMINI_API.trim()) ||
      (typeof process.env.GEMINI_API_KEY === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME)$/i.test(process.env.GEMINI_API_KEY.trim()) && process.env.GEMINI_API_KEY.trim()) ||
      "";
    if (!apiKey) {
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
          .map((s) => ({
            start: Math.max(0, Number(s?.start ?? s?.start_sec) || 0),
            text: String(s?.text || "").replace(/\s+/g, " ").trim(),
          }))
          .filter((s) => s.text.length > 0)
      : [];

    if (!hasAudio && !resolvedYtId && preResolvedSegs.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Kirimkan audio/video lokal atau tautan YouTube yang valid untuk disalin menjadi teks.",
      });
    }

    const normalizedFormat = format === "paragraph" ? "paragraph" : "timestamped";
    const cleanVocab = String(customVocab || "").trim();
    const vocabRule = cleanVocab
      ? `\nKAMUS ISTILAH KHUSUS WAJIB (prioritaskan ejaan tepat saat pembicara mengucapkan kata/singkatan berikut): ${cleanVocab}`
      : "";

    const langRule = language === "id"
      ? "Gunakan Bahasa Indonesia alami yang akurat sesuai KBBI/ucapan, pertahankan istilah teknis/Inggris tepat seperti diucapkan pembicara."
      : language === "en"
        ? "Transcribe 100% accurately in English preserving proper nouns and domain terms."
        : "Ikuti bahasa asli yang diucapkan pembicara (termasuk code-switching Bahasa Indonesia & Inggris) secara akurat kata demi kata.";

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

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });

    let stage1Transcript = "";

    if (!hasAudio && preResolvedSegs.length > 0) {
      const fmtMMSS = (sec) => {
        const s = Math.max(0, Math.floor(sec));
        return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
      };
      stage1Transcript = preResolvedSegs
        .map((seg) => (normalizedFormat === "timestamped" ? `[${fmtMMSS(seg.start)}] ${seg.text}` : seg.text))
        .join(normalizedFormat === "timestamped" ? "\n" : " ");
    } else {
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
          },
        });
      }

      const stage1Resp = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [...mediaParts, { text: stage1Prompt }],
        config: { temperature: 0.0 },
      });

      stage1Transcript = (stage1Resp.text || "").trim();
    }
    if (!stage1Transcript) {
      return res.status(502).json({
        success: false,
        error: "Gemini tidak mengembalikan transkrip pada tahap penyalinan suara.",
      });
    }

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

    const stage2Resp = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{ text: stage2Prompt }],
      config: { temperature: 0.0 },
    });

    const finalTranscript = (stage2Resp.text || stage1Transcript).trim();
    return res.json({
      success: true,
      format: normalizedFormat,
      transcript: finalTranscript,
      stage1Preview: stage1Transcript.slice(0, 140),
      stagesCompleted: 2,
      usedVocab: Boolean(cleanVocab),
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
    if (status === 401 || status === 403 || /API_KEY_INVALID|API key/i.test(rawMsg)) {
      return res.status(403).json({
        success: false,
        code: "NO_API_KEY",
        error: "API Key Gemini belum diisi di Settings > Secrets atau tidak valid.",
      });
    }
    return res.status(status).json({
      success: false,
      error: rawMsg || "Gagal menyalin video menjadi teks.",
    });
  }
}

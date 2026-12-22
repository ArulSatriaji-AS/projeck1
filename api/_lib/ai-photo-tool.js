import { GoogleGenAI, Type } from "@google/genai";
import { safeJsonParse } from "../../lib/safeJsonParse.js";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method tidak diizinkan" });

  try {
    const {
      action = "enhance_analyze",
      imageBase64 = "",
      maskBase64 = "",
      mimeType = "image/jpeg",
      prompt = "",
      aspectRatio = "1:1",
    } = req.body || {};

    const apiKey =
      (typeof process.env.GEMINI_API === "string" && process.env.GEMINI_API.trim()) ||
      (typeof process.env.GEMINI_API_KEY === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME)$/i.test(process.env.GEMINI_API_KEY.trim()) && process.env.GEMINI_API_KEY.trim()) ||
      "";
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        code: "NO_API_KEY",
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });

    const cleanImgB64 = typeof imageBase64 === "string"
      ? (imageBase64.includes(",") ? imageBase64.split(",")[1] : imageBase64).trim()
      : "";
    const cleanMaskB64 = typeof maskBase64 === "string"
      ? (maskBase64.includes(",") ? maskBase64.split(",")[1] : maskBase64).trim()
      : "";

    if (action === "enhance_analyze") {
      if (!cleanImgB64 || cleanImgB64.length < 40) {
        return res.status(400).json({ success: false, error: "Gambar diperlukan." });
      }
      const resp = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [
          { inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } },
          {
            text: "Analyze lighting, exposure, contrast, warmth, and sharpness of this photo. Return JSON: brightness(85-125), contrast(95-135), saturation(95-135), warmth(-25..25), sharpBlur(-35..0), note(Indonesian).",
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
      });
      return res.json({ success: true, mode: "gemini_vision", adjustments: safeJsonParse(resp.text, {}) });
    }

    const allowedAr = ["1:1", "3:4", "4:3", "9:16", "16:9"].includes(String(aspectRatio))
      ? String(aspectRatio)
      : "1:1";
    const parts = [];
    if (action === "generate_background") {
      const scenePrompt = String(prompt || "Minimalist studio backdrop with warm soft lighting").trim();
      parts.push({
        text: `Generate a clean photorealistic background scene ONLY (no text, no watermark): ${scenePrompt}.`,
      });
    } else if (action === "remove_object") {
      if (!cleanImgB64) return res.status(400).json({ success: false, error: "Gambar diperlukan." });
      parts.push({ inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } });
      if (cleanMaskB64) parts.push({ inlineData: { mimeType: "image/png", data: cleanMaskB64 } });
      parts.push({ text: "Cleanly remove the masked object from the first image seamlessly." });
    } else if (action === "replace_object") {
      if (!cleanImgB64) return res.status(400).json({ success: false, error: "Gambar diperlukan." });
      parts.push({ inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } });
      if (cleanMaskB64) parts.push({ inlineData: { mimeType: "image/png", data: cleanMaskB64 } });
      parts.push({ text: `Replace ONLY the masked region with: ${String(prompt || "clean object").trim()}.` });
    } else if (action === "outpaint") {
      if (!cleanImgB64) return res.status(400).json({ success: false, error: "Gambar diperlukan." });
      parts.push({ inlineData: { mimeType: mimeType || "image/jpeg", data: cleanImgB64 } });
      parts.push({ text: `Seamlessly outpaint the outer margins to fit ${allowedAr} ratio.` });
    } else {
      return res.status(400).json({ success: false, error: "Aksi AI Foto tidak dikenal." });
    }

    const imgResp = await ai.models.generateContent({
      model: "gemini-2.5-flash-image",
      contents: { parts },
      config: { imageConfig: { aspectRatio: allowedAr } },
    });

    const outParts = imgResp?.candidates?.[0]?.content?.parts || [];
    for (const part of outParts) {
      if (part?.inlineData?.data) {
        const outMime = part.inlineData.mimeType || "image/png";
        return res.json({
          success: true,
          mode: "gemini_image",
          imageDataUrl: `data:${outMime};base64,${part.inlineData.data}`,
        });
      }
    }
    return res.status(502).json({ success: false, error: "Model tidak mengembalikan gambar." });
  } catch (err) {
    const raw = String(err?.message || err || "");
    const is429 = /429|RESOURCE_EXHAUSTED|quota/i.test(raw);
    return res.status(is429 ? 429 : 500).json({
      success: false,
      code: is429 ? "QUOTA_EXCEEDED" : "AI_ERROR",
      error: is429
        ? "Batas kuota Gemini API (429) tercapai. Gunakan mode cadangan lokal atau tunggu beberapa saat."
        : (raw || "Gagal memproses AI Foto."),
    });
  }
}

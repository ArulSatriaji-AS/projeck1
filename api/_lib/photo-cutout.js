import { GoogleGenAI, Type } from "@google/genai";
import { safeJsonParse } from "../../lib/safeJsonParse.js";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method tidak diizinkan" });

  try {
    const { imageBase64, mimeType = "image/jpeg" } = req.body || {};
    const apiKey =
      (typeof process.env.GEMINI_API === "string" && process.env.GEMINI_API.trim()) ||
      (typeof process.env.GEMINI_API_KEY === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME)$/i.test(process.env.GEMINI_API_KEY.trim()) && process.env.GEMINI_API_KEY.trim()) ||
      "";
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
      });
    }

    const cleanB64 = typeof imageBase64 === "string"
      ? (imageBase64.includes(",") ? imageBase64.split(",")[1] : imageBase64).trim()
      : "";
    if (!cleanB64 || cleanB64.length < 50) {
      return res.status(400).json({ success: false, error: "Data gambar tidak valid." });
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });

    const resp = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        { inlineData: { mimeType: mimeType || "image/jpeg", data: cleanB64 } },
        {
          text: `Analyze this image to isolate the main foreground subject (person, product, or central object) from its background. Return JSON: subjectBox {ymin,xmin,ymax,xmax} in 0..1000, bgColors (1-3 edge hex colors), isUniformBg (boolean), subjectType ("person"|"product"|"object").`,
        },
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
            bgColors: { type: Type.ARRAY, items: { type: Type.STRING } },
            isUniformBg: { type: Type.BOOLEAN },
            subjectType: { type: Type.STRING },
          },
          required: ["subjectBox", "bgColors", "isUniformBg", "subjectType"],
        },
      },
    });

    const parsed = safeJsonParse(resp.text, {});
    const box = parsed?.subjectBox || {};
    return res.json({
      success: true,
      subjectBox: {
        ymin: Math.max(0, Math.min(950, Number(box.ymin) || 80)),
        xmin: Math.max(0, Math.min(950, Number(box.xmin) || 120)),
        ymax: Math.max(50, Math.min(1000, Number(box.ymax) || 940)),
        xmax: Math.max(50, Math.min(1000, Number(box.xmax) || 880)),
      },
      bgColors: Array.isArray(parsed?.bgColors) ? parsed.bgColors.slice(0, 3) : [],
      isUniformBg: Boolean(parsed?.isUniformBg),
      subjectType: String(parsed?.subjectType || "object"),
    });
  } catch (err) {
    const raw = String(err?.message || err || "");
    const is429 = /429|RESOURCE_EXHAUSTED|quota/i.test(raw);
    return res.status(is429 ? 429 : 500).json({
      success: false,
      error: is429 ? "Kuota API Gemini habis. Silakan coba lagi nanti." : (raw || "Gagal menganalisis subjek foto."),
    });
  }
}

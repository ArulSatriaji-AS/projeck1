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
      action = "enhance",
      imageBase64 = "",
      maskBase64 = "",
      mimeType = "image/png",
      prompt = "",
      targetRatio = "",
      targetWidth = 0,
      targetHeight = 0,
    } = req.body || {};

    const apiKey =
      (typeof process.env.GEMINI_API === "string" && process.env.GEMINI_API.trim()) ||
      (typeof process.env.GEMINI_API_KEY === "string" && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME)$/i.test(process.env.GEMINI_API_KEY.trim()) && process.env.GEMINI_API_KEY.trim()) ||
      "";

    if (!apiKey) {
      return res.status(500).json({
        success: false,
        fallbackSuggested: true,
        error: "GEMINI_API_KEY belum dikonfigurasi di server. Menggunakan pemrosesan lokal otomatis.",
      });
    }

    const cleanImg = typeof imageBase64 === "string"
      ? (imageBase64.includes(",") ? imageBase64.split(",")[1] : imageBase64).trim()
      : "";
    if (!cleanImg || cleanImg.length < 50) {
      return res.status(400).json({
        success: false,
        error: "Data gambar tidak valid untuk AI Photo Studio.",
      });
    }

    const cleanMask = typeof maskBase64 === "string" && maskBase64.length > 50
      ? (maskBase64.includes(",") ? maskBase64.split(",")[1] : maskBase64).trim()
      : "";

    let instruction = "";
    if (action === "background_generator") {
      const scenePrompt = String(prompt || "clean professional studio backdrop with soft cinematic rim light").trim();
      instruction = `Replace ONLY the background behind the main foreground subject in the first image with: "${scenePrompt}". Keep the foreground subject intact, sharp, naturally lit, and seamlessly composited with matching ambient lighting and realistic contact shadows. Return only the edited image.`;
    } else if (action === "remove_object") {
      instruction = cleanMask
        ? `Remove the object or region highlighted in white/red in the second mask image from the first image. Seamlessly inpaint the removed region so it blends naturally with surrounding textures, lighting, and perspective. Keep everything else identical.`
        : `Cleanly remove unwanted distractions or blemishes described as "${String(prompt || "unwanted foreground clutter").trim()}" and seamlessly inpaint the background texture.`;
    } else if (action === "replace_object") {
      const repPrompt = String(prompt || "modern minimalist decorative object").trim();
      instruction = cleanMask
        ? `Inside the masked region shown in the second image, replace the existing object in the first image with: "${repPrompt}". Match lighting, perspective, scale, and shadows realistically while preserving the rest of the image untouched.`
        : `Replace the targeted object in the image with: "${repPrompt}" while keeping lighting, perspective, and the rest of the scene identical.`;
    } else if (action === "outpaint") {
      const ratioDesc = targetRatio || (targetWidth && targetHeight ? `${targetWidth}x${targetHeight}` : "expanded frame");
      instruction = `Outpaint and seamlessly expand the borders of this image to fit a ${ratioDesc} composition. Extend natural background textures, lighting, environment, and perspective outward without distorting, cropping, or altering the original central subject.`;
    } else {
      instruction = `Enhance this photograph to studio quality: improve lighting balance, dynamic range, clarity, micro-contrast, sharpness, and natural vibrant color while preserving authentic skin tones, textures, and exact subject details.`;
    }

    const parts = [
      {
        inlineData: {
          mimeType: mimeType || "image/png",
          data: cleanImg,
        },
      },
    ];
    if (cleanMask) {
      parts.push({
        inlineData: {
          mimeType: "image/png",
          data: cleanMask,
        },
      });
    }
    parts.push({ text: instruction });

    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash-image",
      contents: [{ role: "user", parts }],
    });

    const respParts = response?.candidates?.[0]?.content?.parts || [];
    for (const part of respParts) {
      if (part?.inlineData?.data) {
        const outMime = part.inlineData.mimeType || "image/png";
        return res.json({
          success: true,
          imageDataUrl: `data:${outMime};base64,${part.inlineData.data}`,
        });
      }
    }

    return res.status(502).json({
      success: false,
      fallbackSuggested: true,
      error: "Model gambar Gemini tidak mengembalikan output gambar. Menggunakan pemrosesan lokal otomatis.",
    });
  } catch (err) {
    const rawMsg = String(err?.message || err || "");
    const isQuota = /429|RESOURCE_EXHAUSTED|quota/i.test(rawMsg);
    return res.status(isQuota ? 429 : 500).json({
      success: false,
      fallbackSuggested: true,
      error: isQuota
        ? "Kuota API Gemini habis sementara (429). Menggunakan pemrosesan lokal otomatis."
        : (rawMsg || "Gagal memproses AI Foto di server."),
    });
  }
}

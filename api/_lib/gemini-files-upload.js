function getOrderedGeminiApiKeys() {
  return Array.from(
    new Set(
      [process.env.GEMINI_API_KEY, process.env.GEMINI_API]
        .filter((v) => typeof v === "string" && v.trim() && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(v.trim()))
        .map((v) => v.trim())
    )
  );
}

export const config = {
  api: {
    bodyParser: false,
  },
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-File-Name");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
  }

  const apiKey = getOrderedGeminiApiKeys()[0] || "";
  if (!apiKey) {
    return res.status(500).json({
      success: false,
      code: "NO_API_KEY",
      error: "GEMINI_API_KEY belum dikonfigurasi di server (Settings > Secrets).",
    });
  }

  try {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const buf = Buffer.concat(chunks);
    if (!buf.length) {
      return res.status(400).json({ success: false, error: "Body file kosong." });
    }

    const mimeType = String(req.headers["content-type"] || "video/mp4").split(";")[0].trim() || "video/mp4";
    let displayName = String(req.headers["x-file-name"] || "clipa_media.mp4");
    try {
      displayName = decodeURIComponent(displayName);
    } catch {
      // keep raw
    }

    const startRes = await fetch("https://generativelanguage.googleapis.com/upload/v1beta/files", {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(buf.length),
        "X-Goog-Upload-Header-Content-Type": mimeType,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: displayName.slice(0, 120) } }),
    });

    if (!startRes.ok) {
      const errTxt = await startRes.text().catch(() => "");
      return res.status(startRes.status).json({
        success: false,
        error: `Gagal memulai unggahan Gemini Files (${startRes.status}): ${errTxt.slice(0, 200)}`,
      });
    }

    const uploadUrl = startRes.headers.get("x-goog-upload-url");
    if (!uploadUrl) {
      return res.status(500).json({ success: false, error: "URL unggahan Gemini Files tidak ditemukan." });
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
      return res.status(uploadRes.status).json({
        success: false,
        error: `Gagal mengunggah file ke Gemini Files (${uploadRes.status}): ${errTxt.slice(0, 200)}`,
      });
    }

    const uploadJson = await uploadRes.json().catch(() => ({}));
    let fileObj = uploadJson?.file || uploadJson;
    const geminiFileName = String(fileObj?.name || "").trim();
    let fileUri = String(fileObj?.uri || "").trim();
    let state = String(fileObj?.state || "ACTIVE").toUpperCase();

    const startedAt = Date.now();
    while (state === "PROCESSING" && Date.now() - startedAt < 60000) {
      await new Promise((r) => setTimeout(r, 1500));
      const statusRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${geminiFileName}?key=${encodeURIComponent(apiKey)}`
      );
      if (statusRes.ok) {
        const sj = await statusRes.json().catch(() => ({}));
        fileObj = sj?.file || sj;
        state = String(fileObj?.state || "ACTIVE").toUpperCase();
        if (fileObj?.uri) fileUri = String(fileObj.uri);
      } else {
        break;
      }
    }

    if (state === "FAILED" || !fileUri) {
      return res.status(500).json({ success: false, error: "Pemrosesan file di Gemini Files API gagal." });
    }

    return res.json({
      success: true,
      fileUri,
      geminiFileName,
      mimeType: String(fileObj?.mimeType || mimeType),
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: String(err?.message || err || "Gagal mengunggah media ke Gemini Files API."),
    });
  }
}

function getOrderedGeminiApiKeys() {
  return Array.from(
    new Set(
      [process.env.GEMINI_API_KEY, process.env.GEMINI_API]
        .filter((v) => typeof v === "string" && v.trim() && !/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(v.trim()))
        .map((v) => v.trim())
    )
  );
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ success: false });

  try {
    const apiKey = getOrderedGeminiApiKeys()[0] || "";
    const { geminiFileName } = req.body || {};
    const cleanName = String(geminiFileName || "").trim();
    if (apiKey && /^files\/[A-Za-z0-9._-]+$/.test(cleanName)) {
      await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${cleanName}?key=${encodeURIComponent(apiKey)}`,
        { method: "DELETE" }
      ).catch(() => {});
    }
    return res.json({ success: true });
  } catch {
    return res.json({ success: true });
  }
}

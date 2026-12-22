import autoClipHandler from "./_lib/auto-clip.js";
import generateSubtitlesHandler from "./_lib/generate-subtitles.js";
import videoAiEditHandler from "./_lib/video-ai-edit.js";
import locateQuoteTrimHandler from "./_lib/locate-quote-trim.js";
import transcribeScriptHandler from "./_lib/transcribe-script.js";
import analyzeReferenceHandler from "./_lib/analyze-reference.js";
import analyzeReferenceStyleHandler from "./_lib/analyze-reference-style.js";

function resolveAutoClipAction(req: any): string {
  const qAction = typeof req.query?.action === "string" ? req.query.action.trim().toLowerCase() : "";
  if (qAction) return qAction;

  const pathname = String(req.url || "").split("?")[0].replace(/\/+$/, "");
  if (pathname.endsWith("/api/generate-subtitles")) return "generate-subtitles";
  if (pathname.endsWith("/api/video-ai-edit")) return "video-ai-edit";
  if (pathname.endsWith("/api/locate-quote-trim")) return "locate-quote-trim";
  if (pathname.endsWith("/api/transcribe-script")) return "transcribe-script";
  if (pathname.endsWith("/api/analyze-reference-style")) return "analyze-reference-style";
  if (pathname.endsWith("/api/analyze-reference")) return "analyze-reference";
  return "auto-clip";
}

export default async function handler(req: any, res: any) {
  const action = resolveAutoClipAction(req);
  if (action === "generate-subtitles") return await generateSubtitlesHandler(req, res);
  if (action === "video-ai-edit") return await videoAiEditHandler(req, res);
  if (action === "locate-quote-trim") return await locateQuoteTrimHandler(req, res);
  if (action === "transcribe-script") return await transcribeScriptHandler(req, res);
  if (action === "analyze-reference-style") return await analyzeReferenceStyleHandler(req, res);
  if (action === "analyze-reference") return await analyzeReferenceHandler(req, res);
  return await autoClipHandler(req, res);
}

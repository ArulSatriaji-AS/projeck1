import youtubeTranscriptHandler, { extractYouTubeVideoId } from "./_lib/youtube-transcript.js";

export { extractYouTubeVideoId };

export default async function handler(req: any, res: any) {
  return await youtubeTranscriptHandler(req, res);
}

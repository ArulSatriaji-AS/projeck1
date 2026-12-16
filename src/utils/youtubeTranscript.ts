export interface YouTubeTranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface ResolvedYouTubeTranscript {
  ok: boolean;
  source: 'captions' | 'gemini_uri';
  videoId: string;
  cleanUrl: string;
  title: string;
  durationSeconds: number;
  segments: YouTubeTranscriptSegment[];
}

export interface ResolveYouTubeTranscriptOptions {
  skipGeminiFallback?: boolean;
}

export function extractYouTubeVideoId(rawInput?: string | null): string | null {
  const val = String(rawInput || '').trim();
  if (!val) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(val)) return val;
  const match = val.match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  if (match && match[1]) return match[1];
  const thumbMatch = val.match(/i\.ytimg\.com\/vi\/([A-Za-z0-9_-]{11})\//);
  return thumbMatch ? thumbMatch[1] : null;
}

export function isDirectPlayableMediaUrl(url?: string | null): boolean {
  const val = String(url || '').trim();
  if (!val) return false;
  if (val.startsWith('blob:') || val.startsWith('data:')) return true;
  if (/youtube\.com|youtu\.be/i.test(val)) return false;
  if (/commondatastorage\.googleapis\.com\/gtv-videos-bucket\/sample\/BigBuckBunny\.mp4/i.test(val)) {
    return false;
  }
  return /^https?:\/\//i.test(val) || val.startsWith('/');
}

/**
 * 2-Tier Smart YouTube Transcript Resolver:
 * - Tier 1: Fast caption track fetch via GET /api/youtube-transcript?url=...
 * - Tier 2: Gemini 2.5 Flash fileUri multimodal fallback via POST /api/youtube-transcript
 */
export async function resolveYouTubeTranscriptSmart(
  rawUrl: string,
  options?: ResolveYouTubeTranscriptOptions
): Promise<ResolvedYouTubeTranscript> {
  const videoId = extractYouTubeVideoId(rawUrl);
  if (!videoId) {
    throw new Error(
      'Link YouTube tidak valid. Gunakan format youtube.com/watch?v=..., youtu.be/..., shorts/..., atau live/...'
    );
  }

  const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
  let tier1Meta: { title?: string; durationSeconds?: number } = {};

  // Tier 1: Instant Caption Track Fetch
  try {
    const tier1Res = await fetch(
      `/api/youtube-transcript?url=${encodeURIComponent(cleanUrl)}`
    );
    const tier1Data: any = await tier1Res.json().catch(() => null);
    if (tier1Data) {
      tier1Meta = {
        title: typeof tier1Data.title === 'string' ? tier1Data.title : undefined,
        durationSeconds: Number(tier1Data.durationSeconds || 0),
      };
    }

    if (
      tier1Res.ok &&
      tier1Data?.ok === true &&
      Array.isArray(tier1Data?.segments) &&
      tier1Data.segments.length > 0
    ) {
      return {
        ok: true,
        source: 'captions',
        videoId: String(tier1Data.videoId || videoId),
        cleanUrl: String(tier1Data.cleanUrl || cleanUrl),
        title: String(tier1Data.title || `YouTube (${videoId})`),
        durationSeconds: Number(tier1Data.durationSeconds || 0),
        segments: tier1Data.segments,
      };
    }

    if (tier1Data?.code === 'VIDEO_PRIVATE_OR_DELETED') {
      const privErr: any = new Error('Video bersifat pribadi atau dihapus.');
      privErr.code = 'VIDEO_PRIVATE_OR_DELETED';
      throw privErr;
    }

    if (tier1Res.status === 400 && tier1Data?.error) {
      throw new Error(String(tier1Data.error));
    }
  } catch (tier1Err: any) {
    if (
      tier1Err?.code === 'VIDEO_PRIVATE_OR_DELETED' ||
      /Link YouTube tidak valid|Video bersifat pribadi atau dihapus/i.test(String(tier1Err?.message || ''))
    ) {
      throw tier1Err;
    }
  }

  if (options?.skipGeminiFallback) {
    return {
      ok: false,
      source: 'gemini_uri',
      videoId,
      cleanUrl,
      title: tier1Meta.title || `YouTube (${videoId})`,
      durationSeconds: tier1Meta.durationSeconds || 0,
      segments: [],
    };
  }

  // Tier 2: Gemini 2.5 Flash fileUri Fallback via server endpoint
  const tier2Res = await fetch('/api/youtube-transcript', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: cleanUrl,
      useGeminiFallback: true,
    }),
  });

  const tier2Data: any = await tier2Res.json().catch(() => null);

  if (!tier2Res.ok || !tier2Data?.ok) {
    const code = String(tier2Data?.code || '');
    const msg = String(tier2Data?.error || '');

    if (code === 'VIDEO_PRIVATE_OR_DELETED' || tier2Res.status === 404) {
      const privErr: any = new Error('Video bersifat pribadi atau dihapus.');
      privErr.code = 'VIDEO_PRIVATE_OR_DELETED';
      throw privErr;
    }

    if (
      code === 'NO_API_KEY' ||
      tier2Res.status === 401 ||
      tier2Res.status === 403 ||
      /API Key|GEMINI_API_KEY/i.test(msg)
    ) {
      const authErr: any = new Error('API Key Gemini belum diisi di Settings > Secrets.');
      authErr.code = 'NO_API_KEY';
      throw authErr;
    }
    if (
      code === 'QUOTA_EXCEEDED' ||
      tier2Res.status === 429 ||
      /429|RESOURCE_EXHAUSTED|quota|habis/i.test(msg)
    ) {
      const quotaErr: any = new Error('Kuota API Gemini habis, coba lagi nanti.');
      quotaErr.code = 'QUOTA_EXCEEDED';
      throw quotaErr;
    }
    throw new Error(
      msg ||
        'Gagal mengambil transkrip cepat YouTube.'
    );
  }

  return {
    ok: true,
    source: 'gemini_uri',
    videoId: String(tier2Data.videoId || videoId),
    cleanUrl: String(tier2Data.cleanUrl || cleanUrl),
    title: String(tier2Data.title || `YouTube (${videoId})`),
    durationSeconds: Number(tier2Data.durationSeconds || 0),
    segments: Array.isArray(tier2Data.segments) ? tier2Data.segments : [],
  };
}

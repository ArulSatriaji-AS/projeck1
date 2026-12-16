const PRIMARY_SAMPLE_RATE = 16000;
const FALLBACK_SAMPLE_RATE = 8000;
// Keep raw WAV <= 5.6 MB so Base64 inlineData stays strictly < 8 MB (~7.47 MB)
const MAX_INLINE_WAV_BYTES = 5.6 * 1024 * 1024;
const MAX_AUDIO_WINDOW_SECONDS = 340;

function encodePcm16MonoWavBlob(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export async function blobToCleanBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function renderMonoWavAtSampleRate(
  decodedBuffer: AudioBuffer,
  sampleRate: number,
  offsetSec: number,
  durationSec: number
): Promise<Blob> {
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;

  const targetFrames = Math.max(1, Math.floor(durationSec * sampleRate));
  const offlineCtx = new OfflineCtx(1, targetFrames, sampleRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = decodedBuffer;
  source.connect(offlineCtx.destination);
  source.start(0, offsetSec, durationSec);

  const renderedBuffer = await offlineCtx.startRendering();
  const monoSamples = renderedBuffer.getChannelData(0);
  return encodePcm16MonoWavBlob(monoSamples, sampleRate);
}

export interface ExtractAudioOptions {
  maxDurationSeconds?: number;
  maxWavBytes?: number;
  fallbackDuration?: number;
  mimeType?: string;
}

export type AudioExtractSource =
  | File
  | string
  | {
      file?: File | null;
      url?: string | null;
      mimeType?: string;
      fallbackDuration?: number;
    };

export interface SpeechEnergyEnvelope {
  binSec: number;
  rmsBins: number[];
  speechThreshold: number;
  durationSec: number;
}

export function analyzeAudioBufferSpeechEnvelope(
  decodedBuffer: AudioBuffer,
  binMs = 20
): SpeechEnergyEnvelope {
  const sampleRate = Math.max(8000, decodedBuffer.sampleRate || 44100);
  const binSec = Math.max(0.01, binMs / 1000);
  const stepSamples = Math.max(1, Math.round(sampleRate * binSec));
  const numChannels = Math.max(1, decodedBuffer.numberOfChannels || 1);
  const totalSamples = decodedBuffer.length || 0;
  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(decodedBuffer.getChannelData(c));
  }

  const rmsBins: number[] = [];
  for (let start = 0; start < totalSamples; start += stepSamples) {
    const end = Math.min(totalSamples, start + stepSamples);
    const count = Math.max(1, end - start);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      let s = 0;
      for (let c = 0; c < numChannels; c++) {
        s += channels[c][i];
      }
      s /= numChannels;
      sumSq += s * s;
    }
    rmsBins.push(Math.sqrt(sumSq / count));
  }

  const positive = rmsBins.filter((v) => v > 0.0005).sort((a, b) => a - b);
  const noiseFloor =
    positive.length > 0 ? positive[Math.min(positive.length - 1, Math.floor(positive.length * 0.18))] : 0.003;
  const peakRms =
    positive.length > 0 ? positive[Math.min(positive.length - 1, Math.floor(positive.length * 0.9))] : 0.08;

  const speechThreshold = Math.max(
    0.006,
    noiseFloor * 2.2,
    Math.min(peakRms * 0.2, noiseFloor + Math.max(0, peakRms - noiseFloor) * 0.14)
  );

  return {
    binSec,
    rmsBins,
    speechThreshold,
    durationSec: decodedBuffer.duration || rmsBins.length * binSec,
  };
}

export function snapSegmentsToSpeechOnsets<T extends { start: number; end: number }>(
  segments: T[],
  envelope?: SpeechEnergyEnvelope | null,
  offsetToBufferSec = 0
): T[] {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  if (!envelope || !Array.isArray(envelope.rmsBins) || envelope.rmsBins.length < 4) {
    return segments;
  }

  const { binSec, rmsBins, speechThreshold } = envelope;
  const totalBins = rmsBins.length;
  const maxBackwardBins = Math.round(0.5 / binSec);
  const maxForwardBins = Math.round(0.2 / binSec);

  const isOnsetBin = (idx: number): boolean => {
    if (idx <= 0 || idx >= totalBins) return false;
    const cur = rmsBins[idx];
    if (cur < speechThreshold) return false;
    const prevStart = Math.max(0, idx - 5);
    let prevSum = 0;
    let prevCnt = 0;
    for (let k = prevStart; k < idx; k++) {
      prevSum += rmsBins[k];
      prevCnt++;
    }
    const prevAvg = prevCnt > 0 ? prevSum / prevCnt : 0;
    return rmsBins[idx - 1] < speechThreshold * 0.85 || cur > prevAvg * 1.45;
  };

  let prevSnappedEnd = 0;
  return segments.map((seg) => {
    const rawStart = Number(seg.start) || 0;
    const rawEnd = Math.max(rawStart + 0.25, Number(seg.end) || rawStart + 1.5);
    const origDur = rawEnd - rawStart;
    const bufStart = rawStart + offsetToBufferSec;
    const centerBin = Math.max(0, Math.min(totalBins - 1, Math.round(bufStart / binSec)));

    const minBin = Math.max(0, centerBin - maxBackwardBins);
    const maxBin = Math.min(totalBins - 1, centerBin + maxForwardBins);

    let chosenBin = centerBin;
    let found = false;

    // 1) If speaker is already mid-speech at centerBin, walk back up to -0.5s to find speech burst onset
    if (rmsBins[centerBin] >= speechThreshold * 0.85) {
      let b = centerBin;
      let quietStreak = 0;
      while (b > minBin) {
        if (isOnsetBin(b)) {
          chosenBin = b;
          found = true;
        }
        if (rmsBins[b - 1] < speechThreshold * 0.65) {
          quietStreak++;
          if (quietStreak >= 2) break;
        } else {
          quietStreak = 0;
        }
        b--;
      }
    }

    // 2) Otherwise scan forward (+0.2s) then backward (-0.5s) for nearest onset jump
    if (!found) {
      let bestDist = Infinity;
      for (let b = minBin; b <= maxBin; b++) {
        if (isOnsetBin(b)) {
          const dist = Math.abs(b - centerBin) + (b > centerBin ? 0.5 : 0);
          if (dist < bestDist) {
            bestDist = dist;
            chosenBin = b;
            found = true;
          }
        }
      }
    }

    let snappedStart = found ? Math.max(0, chosenBin * binSec - offsetToBufferSec) : rawStart;
    // Clamp strictly within [-0.50s, +0.20s] of AI estimate and preserve chronological ordering
    snappedStart = Math.max(rawStart - 0.5, Math.min(rawStart + 0.2, snappedStart));
    snappedStart = Math.max(prevSnappedEnd, Math.min(rawEnd - 0.22, snappedStart));
    snappedStart = Math.round(snappedStart * 100) / 100;

    const snappedEnd = Math.round(Math.max(snappedStart + 0.25, Math.min(rawEnd, snappedStart + origDur)) * 100) / 100;
    prevSnappedEnd = snappedEnd;

    return {
      ...seg,
      start: snappedStart,
      end: snappedEnd,
    };
  });
}

export interface ExtractedWavAudioPayload {
  audioBase64: string;
  audioMimeType: string;
  audioOffsetSeconds: number;
  duration: number;
  sampleRate?: number;
  hasAudioTrack: boolean;
  isRawMediaFallback?: boolean;
  isCapturedClipMedia?: boolean;
  fallbackBlob?: Blob;
  isLargeFileFallback?: boolean;
  speechEnvelope?: SpeechEnergyEnvelope;
}

export const MAX_RAW_MEDIA_FALLBACK_BYTES = 18 * 1024 * 1024; // 18 MB

export async function uploadMediaBlobToGeminiFiles(
  blob: Blob,
  fileName = 'clipa_media.mp4',
  signal?: AbortSignal
): Promise<{ fileUri: string; geminiFileName: string; mimeType: string }> {
  const safeMime = (blob.type || 'video/mp4').split(';')[0].trim() || 'video/mp4';
  const resp = await fetch('/api/gemini-files-upload', {
    method: 'POST',
    headers: {
      'Content-Type': safeMime,
      'X-File-Name': encodeURIComponent(fileName || 'clipa_media.mp4'),
    },
    body: blob,
    signal,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.success || !data?.fileUri) {
    throw new Error(data?.error || `Gagal mengunggah media besar (${resp.status}).`);
  }
  return {
    fileUri: String(data.fileUri),
    geminiFileName: String(data.geminiFileName || ''),
    mimeType: String(data.mimeType || safeMime),
  };
}

export async function deleteGeminiTempFile(geminiFileName?: string): Promise<void> {
  if (!geminiFileName) return;
  try {
    await fetch('/api/gemini-files-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ geminiFileName }),
      keepalive: true,
    });
  } catch {
    // Best-effort cleanup
  }
}

async function captureClipAudioStreamFallback(
  mediaUrl: string,
  offsetSec: number,
  durationSec: number
): Promise<ExtractedWavAudioPayload | null> {
  if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined' || !mediaUrl) {
    return null;
  }

  return new Promise((resolve) => {
    let settled = false;
    const tempVid = document.createElement('video');
    tempVid.playsInline = true;
    tempVid.preload = 'auto';
    if (!mediaUrl.startsWith('blob:') && !mediaUrl.startsWith('data:')) {
      tempVid.crossOrigin = 'anonymous';
    }

    let recorder: MediaRecorder | null = null;
    let audioCtx: AudioContext | null = null;
    let hardTimer: number | null = null;
    let stopTimer: number | null = null;

    const cleanup = () => {
      if (hardTimer) window.clearTimeout(hardTimer);
      if (stopTimer) window.clearTimeout(stopTimer);
      try {
        tempVid.pause();
        tempVid.removeAttribute('src');
        tempVid.load();
      } catch {
        // ignore cleanup error
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {});
      }
    };

    const finish = (payload: ExtractedWavAudioPayload | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    hardTimer = window.setTimeout(() => {
      if (recorder && recorder.state === 'recording') {
        try {
          recorder.stop();
        } catch {
          finish(null);
        }
      } else {
        finish(null);
      }
    }, Math.min(48000, Math.max(8000, Math.ceil(durationSec * 1200) + 4000)));

    tempVid.onerror = () => finish(null);
    tempVid.onloadedmetadata = async () => {
      try {
        const vidDur = Number(tempVid.duration) || durationSec || 30;
        const safeStart = Math.max(0, Math.min(Math.max(0, vidDur - 0.5), offsetSec));
        const captureDur = Math.max(0.8, Math.min(45, durationSec, vidDur - safeStart));

        let stream: MediaStream | null = null;
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          try {
            audioCtx = new AudioCtx();
            const srcNode = audioCtx.createMediaElementSource(tempVid);
            const destNode = audioCtx.createMediaStreamDestination();
            srcNode.connect(destNode);
            stream = destNode.stream;
          } catch {
            stream = null;
          }
        }

        if (!stream) {
          const capVid = tempVid as HTMLVideoElement & {
            captureStream?: () => MediaStream;
            mozCaptureStream?: () => MediaStream;
          };
          tempVid.muted = true;
          stream = capVid.captureStream?.() || capVid.mozCaptureStream?.() || null;
        }

        if (!stream || stream.getTracks().length === 0) {
          finish(null);
          return;
        }

        const audioTracks = stream.getAudioTracks();
        const recStream = audioTracks.length > 0 ? new MediaStream(audioTracks) : stream;
        const mimeCandidates = [
          'audio/webm;codecs=opus',
          'audio/webm',
          'audio/mp4',
          'video/webm;codecs=vp8,opus',
          'video/webm',
        ];
        const chosenMime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
        const chunks: BlobPart[] = [];
        recorder = chosenMime
          ? new MediaRecorder(recStream, { mimeType: chosenMime, audioBitsPerSecond: 48000 })
          : new MediaRecorder(recStream);

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onstop = async () => {
          try {
            const outType = (chosenMime || recorder?.mimeType || 'audio/webm').split(';')[0];
            const blob = new Blob(chunks, { type: outType });
            if (blob.size < 120) {
              finish(null);
              return;
            }
            const b64 = await blobToCleanBase64(blob);
            finish({
              audioBase64: b64,
              audioMimeType: outType,
              audioOffsetSeconds: 0,
              duration: captureDur,
              hasAudioTrack: true,
              isCapturedClipMedia: true,
            });
          } catch {
            finish(null);
          }
        };

        try {
          tempVid.currentTime = safeStart;
        } catch {
          // ignore
        }
        await new Promise<void>((resSeek) => {
          const t = window.setTimeout(resSeek, 900);
          tempVid.onseeked = () => {
            window.clearTimeout(t);
            resSeek();
          };
        });

        recorder.start(250);
        try {
          await tempVid.play();
        } catch {
          finish(null);
          return;
        }
        stopTimer = window.setTimeout(() => {
          if (recorder && recorder.state === 'recording') {
            try {
              recorder.stop();
            } catch {
              finish(null);
            }
          }
        }, Math.round(captureDur * 1000) + 150);
      } catch {
        finish(null);
      }
    };

    tempVid.src = mediaUrl;
  });
}

function detectMediaMimeFromBytes(buf: ArrayBuffer, hint?: string): string {
  const cleanHint = typeof hint === 'string' ? hint.split(';')[0].trim().toLowerCase() : '';
  const validHint =
    cleanHint && cleanHint !== 'application/octet-stream' && /^(video|audio)\//.test(cleanHint)
      ? cleanHint
      : '';

  if (buf.byteLength >= 12) {
    const u = new Uint8Array(buf, 0, 12);
    const ascii4 = String.fromCharCode(u[0], u[1], u[2], u[3]);
    const ascii4_8 = String.fromCharCode(u[4], u[5], u[6], u[7]);
    const ascii8_12 = String.fromCharCode(u[8], u[9], u[10], u[11]);
    if (ascii4 === 'RIFF' && ascii8_12 === 'WAVE') return 'audio/wav';
    if (ascii4_8 === 'ftyp') return validHint === 'video/quicktime' ? 'video/quicktime' : 'video/mp4';
    if (u[0] === 0x1a && u[1] === 0x45 && u[2] === 0xdf && u[3] === 0xa3) return 'video/webm';
    if (ascii4.startsWith('ID3') || (u[0] === 0xff && (u[1] & 0xe0) === 0xe0)) return 'audio/mp3';
    if (ascii4 === 'OggS') return 'audio/ogg';
  }
  return validHint || 'video/mp4';
}

export function arrayBufferToCleanBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export async function extractLocalAudioWavBase64(
  source: AudioExtractSource,
  offsetSeconds = 0,
  options?: ExtractAudioOptions
): Promise<ExtractedWavAudioPayload | null> {
  if (typeof window === 'undefined') return null;

  const resolvedFile =
    typeof File !== 'undefined' && source instanceof File
      ? source
      : typeof source === 'object' && source !== null && 'file' in source
      ? source.file || null
      : null;
  const resolvedUrl =
    typeof source === 'string'
      ? source.trim()
      : typeof source === 'object' && source !== null && 'url' in source
      ? (source.url || '').trim()
      : '';
  const fallbackDuration =
    options?.fallbackDuration ||
    (typeof source === 'object' && source !== null && 'fallbackDuration' in source
      ? Number(source.fallbackDuration) || 0
      : 0);

  if (!resolvedUrl && !resolvedFile) return null;

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;

  const maxLimitBytes =
    options?.maxWavBytes && options.maxWavBytes > 0 ? options.maxWavBytes : MAX_INLINE_WAV_BYTES;

  let decodeCtx: AudioContext | null = null;
  let arrayBuffer: ArrayBuffer | null = null;
  let rawBlob: Blob | null = resolvedFile || null;
  let detectedMime =
    options?.mimeType ||
    (typeof source === 'object' && source !== null && 'mimeType' in source ? source.mimeType : '') ||
    resolvedFile?.type ||
    '';

  try {
    if (resolvedUrl) {
      try {
        const resp = await fetch(resolvedUrl);
        if (resp.ok) {
          const blob = await resp.blob();
          rawBlob = blob;
          detectedMime = blob.type || resp.headers.get('content-type') || detectedMime;
          arrayBuffer = await blob.arrayBuffer();
        }
      } catch {
        // Fall through to resolvedFile if fetch fails
      }
    }
    if (!arrayBuffer && resolvedFile) {
      rawBlob = resolvedFile;
      detectedMime = resolvedFile.type || detectedMime;
      arrayBuffer = await resolvedFile.arrayBuffer();
    }
    if (!rawBlob && arrayBuffer && arrayBuffer.byteLength > 0) {
      rawBlob = new Blob([arrayBuffer], { type: detectedMime || 'video/mp4' });
    }
    if (!arrayBuffer || arrayBuffer.byteLength === 0) {
      return {
        audioBase64: '',
        audioMimeType: 'audio/wav',
        audioOffsetSeconds: 0,
        duration: 0,
        hasAudioTrack: false,
      };
    }

    detectedMime = detectMediaMimeFromBytes(arrayBuffer, detectedMime);

    if (!AudioCtx || !OfflineCtx) {
      throw new Error('Web Audio API tidak tersedia; gunakan fallback media mentah.');
    }

    decodeCtx = new AudioCtx();
    const decodedBuffer = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
    const fullDuration = Number(decodedBuffer.duration) || 0;

    if (decodedBuffer.numberOfChannels === 0) {
      throw new Error('Track audio 0 channel; coba fallback media mentah.');
    }

    if (fullDuration < 0.8) {
      throw new Error('Durasi terdekode terlalu singkat; coba fallback MP4/stream.');
    }

    const safeOffset = Math.max(0, Math.min(Math.max(0, fullDuration - 0.5), offsetSeconds));
    const requestedMaxDur =
      options?.maxDurationSeconds && options.maxDurationSeconds > 0
        ? Math.min(MAX_AUDIO_WINDOW_SECONDS, options.maxDurationSeconds)
        : MAX_AUDIO_WINDOW_SECONDS;
    let windowDuration = Math.min(requestedMaxDur, Math.max(0.5, fullDuration - safeOffset));

    // Langkah 1: 16kHz mono WAV untuk rentang klip aktif
    let chosenRate = PRIMARY_SAMPLE_RATE;
    let wavBlob = await renderMonoWavAtSampleRate(decodedBuffer, PRIMARY_SAMPLE_RATE, safeOffset, windowDuration);

    // Fallback ke 8kHz mono WAV bila melebihi batas payload inline
    if (wavBlob.size > maxLimitBytes) {
      chosenRate = FALLBACK_SAMPLE_RATE;
      const maxDurationAt8k = Math.floor((maxLimitBytes - 1024) / (FALLBACK_SAMPLE_RATE * 2));
      windowDuration = Math.min(windowDuration, Math.max(10, maxDurationAt8k));
      wavBlob = await renderMonoWavAtSampleRate(decodedBuffer, FALLBACK_SAMPLE_RATE, safeOffset, windowDuration);
    }

    const speechEnvelope = analyzeAudioBufferSpeechEnvelope(decodedBuffer, 20);
    const audioBase64 = await blobToCleanBase64(wavBlob);

    return {
      audioBase64,
      audioMimeType: 'audio/wav',
      audioOffsetSeconds: Math.round(safeOffset * 100) / 100,
      duration: Math.round(fullDuration * 100) / 100,
      sampleRate: chosenRate,
      hasAudioTrack: true,
      speechEnvelope,
    };
  } catch (err) {
    // Langkah 2A: Kirim MP4/Blob langsung (inlineData) bila ukuran <= 18MB
    if (arrayBuffer && arrayBuffer.byteLength > 0 && arrayBuffer.byteLength <= MAX_RAW_MEDIA_FALLBACK_BYTES) {
      try {
        const rawBase64 = arrayBufferToCleanBase64(arrayBuffer);
        const safeMime = detectMediaMimeFromBytes(arrayBuffer, detectedMime);
        return {
          audioBase64: rawBase64,
          audioMimeType: safeMime,
          audioOffsetSeconds: 0,
          duration: Math.max(1.0, fallbackDuration || 30),
          hasAudioTrack: true,
          isRawMediaFallback: true,
        };
      } catch {
        // lanjut ke Langkah 2B
      }
    }

    // Langkah 2B: File > 18MB -> kembalikan Blob untuk diunggah langsung ke Gemini Files API (fileData.fileUri)
    if (rawBlob && rawBlob.size > MAX_RAW_MEDIA_FALLBACK_BYTES) {
      const safeMime = arrayBuffer
        ? detectMediaMimeFromBytes(arrayBuffer, detectedMime)
        : detectedMime || 'video/mp4';
      return {
        audioBase64: '',
        audioMimeType: safeMime,
        audioOffsetSeconds: 0,
        duration: Math.max(1.0, fallbackDuration || 30),
        hasAudioTrack: true,
        fallbackBlob: rawBlob,
        isLargeFileFallback: true,
      };
    }

    // Langkah 2C: Cadangan tambahan capture stream jika tersedia
    const captureTargetUrl = resolvedUrl || (resolvedFile ? URL.createObjectURL(resolvedFile) : '');
    const createdTempUrl = !resolvedUrl && Boolean(resolvedFile && captureTargetUrl);
    try {
      if (captureTargetUrl) {
        const captured = await captureClipAudioStreamFallback(
          captureTargetUrl,
          Math.max(0, offsetSeconds),
          Math.max(2, options?.maxDurationSeconds || fallbackDuration || 30)
        );
        if (captured && captured.audioBase64) {
          return captured;
        }
      }
    } finally {
      if (createdTempUrl && captureTargetUrl) {
        try {
          URL.revokeObjectURL(captureTargetUrl);
        } catch {
          // ignore
        }
      }
    }

    console.warn('[audioExtractor] Fallback media selesai tanpa hasil:', err);
    return {
      audioBase64: '',
      audioMimeType: 'audio/wav',
      audioOffsetSeconds: 0,
      duration: 0,
      hasAudioTrack: false,
    };
  } finally {
    if (decodeCtx) {
      decodeCtx.close().catch(() => {});
    }
  }
}

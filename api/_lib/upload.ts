import crypto from "crypto";
import fs from "fs";
import path from "path";
import { resolveAuthSession, verifyMutationOrigin } from "../../src/lib/auth";
import { getProjectById, upsertProject } from "../../src/lib/turso";

const ALLOWED_MEDIA_MIME_EXT: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-m4v": ".mp4",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
};

const EXT_TO_CONTENT_TYPE: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
};

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB per request
const UPLOAD_BASE_DIR = path.resolve(process.cwd(), "uploads");
const SAFE_UPLOAD_FILE_RE = /^upl_[a-f0-9]{24}\.(mp4|webm|mov|mp3|wav|m4a|ogg)$/;

function ensureLocalUploadDir(): void {
  if (!fs.existsSync(UPLOAD_BASE_DIR)) {
    fs.mkdirSync(UPLOAD_BASE_DIR, { recursive: true });
  }
}

function getBaseOrigin(req: any): string {
  const configured = String(process.env.APP_URL || "").trim();
  if (configured && /^https?:\/\//i.test(configured) && !configured.includes("MY_APP_URL")) {
    return configured.replace(/\/+$/, "");
  }
  const protoRaw = String(req.headers?.["x-forwarded-proto"] || "https").split(",")[0].trim();
  const proto = protoRaw === "http" ? "http" : "https";
  const host = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "").split(",")[0].trim();
  return host ? `${proto}://${host}` : "";
}

function sanitizeMime(raw: string): string {
  const clean = String(raw || "").split(";")[0].trim().toLowerCase();
  if (ALLOWED_MEDIA_MIME_EXT[clean]) return clean;
  return "";
}

async function readRawRequestBuffer(req: any): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (req.body instanceof Uint8Array) return Buffer.from(req.body);
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_UPLOAD_BYTES) {
        reject(new Error("FILE_TOO_LARGE"));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function uploadToVercelBlob(
  userId: string,
  fileName: string,
  buffer: Buffer,
  contentType: string
): Promise<string> {
  const blobToken = String(process.env.BLOB_READ_WRITE_TOKEN || "").trim();
  if (!blobToken) {
    throw new Error("NO_BLOB_TOKEN");
  }
  const safeUserDir = String(userId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "user";
  const objectPath = `clipa/${safeUserDir}/${fileName}`;
  const resp = await fetch(`https://blob.vercel-storage.com/${objectPath}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${blobToken}`,
      "Content-Type": contentType,
      "x-content-type": contentType,
      "x-add-random-suffix": "0",
      "x-cache-control-max-age": "31536000",
    },
    body: new Uint8Array(buffer),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Blob upload gagal (${resp.status}): ${errText.slice(0, 120)}`);
  }
  const data: any = await resp.json();
  if (!data?.url || typeof data.url !== "string") {
    throw new Error("Respons Blob tidak menyertakan URL.");
  }
  return data.url;
}

export async function serveLocalUpload(req: any, res: any, filename: string): Promise<void> {
  const cleanName = String(filename || "").trim();
  if (!SAFE_UPLOAD_FILE_RE.test(cleanName)) {
    res.status(404).json({ success: false, error: "File media tidak ditemukan." });
    return;
  }

  ensureLocalUploadDir();
  const resolvedPath = path.resolve(UPLOAD_BASE_DIR, cleanName);
  if (!resolvedPath.startsWith(UPLOAD_BASE_DIR + path.sep)) {
    res.status(403).json({ success: false, error: "Akses file ditolak." });
    return;
  }

  if (!fs.existsSync(resolvedPath)) {
    res.status(404).json({ success: false, error: "File media tidak tersedia di server." });
    return;
  }

  const stat = fs.statSync(resolvedPath);
  const ext = path.extname(cleanName).toLowerCase();
  const contentType = EXT_TO_CONTENT_TYPE[ext] || "application/octet-stream";

  res.setHeader("Content-Type", contentType);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "public, max-age=86400");

  const rangeHeader = req.headers?.range;
  if (typeof rangeHeader === "string" && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
    const [startStr, endStr] = rangeHeader.replace(/bytes=/i, "").split("-");
    const start = startStr ? parseInt(startStr, 10) : 0;
    const end = endStr ? Math.min(stat.size - 1, parseInt(endStr, 10)) : stat.size - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
      res.status(416).setHeader("Content-Range", `bytes */${stat.size}`).end();
      return;
    }
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
    res.setHeader("Content-Length", String(end - start + 1));
    fs.createReadStream(resolvedPath, { start, end }).pipe(res);
    return;
  }

  res.setHeader("Content-Length", String(stat.size));
  fs.createReadStream(resolvedPath).pipe(res);
}

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Gunakan metode POST untuk mengunggah media." });
  }

  try {
    if (!verifyMutationOrigin(req)) {
      return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid." });
    }

    const resolved = await resolveAuthSession(req);
    if (!resolved) {
      return res.status(401).json({
        success: false,
        code: "UNAUTHORIZED",
        error: "Silakan masuk ke akun ClipA Studio Anda sebelum mengunggah bahan ke cloud.",
      });
    }

    const user = resolved.user;
    const userRecord = resolved.userRecord;
    const reqContentType = String(req.headers?.["content-type"] || "").toLowerCase();

    let fileBuffer: Buffer;
    let mimeType = "";
    let projectId = "";

    if (reqContentType.includes("application/json")) {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const base64Raw = typeof body.base64 === "string" ? body.base64 : "";
      const cleanedBase64 = base64Raw.includes(",") ? base64Raw.split(",")[1] : base64Raw;
      mimeType = sanitizeMime(body.contentType || body.mimeType || "video/mp4");
      projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";

      if (!cleanedBase64) {
        return res.status(400).json({ success: false, error: "Data file media tidak boleh kosong." });
      }
      if (!mimeType) {
        return res.status(400).json({ success: false, error: "Format file tidak didukung. Gunakan MP4, WebM, MOV, MP3, atau WAV." });
      }
      fileBuffer = Buffer.from(cleanedBase64, "base64");
    } else {
      mimeType = sanitizeMime(reqContentType);
      projectId = String(req.headers?.["x-project-id"] || req.query?.projectId || "").trim();
      if (!mimeType) {
        return res.status(400).json({ success: false, error: "Format file tidak didukung. Gunakan MP4, WebM, MOV, MP3, atau WAV." });
      }
      fileBuffer = await readRawRequestBuffer(req);
    }

    if (!fileBuffer || fileBuffer.length === 0) {
      return res.status(400).json({ success: false, error: "File media kosong." });
    }
    if (fileBuffer.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ success: false, error: "Ukuran file melebihi batas unggah 50 MB per file." });
    }

    const sizeMb = fileBuffer.length / (1024 * 1024);
    const limitMb = Number(userRecord.storage_limit_mb) || 500;
    const usedMb = Number(userRecord.storage_used_mb) || 0;
    if (usedMb + sizeMb > limitMb) {
      return res.status(413).json({
        success: false,
        code: "STORAGE_QUOTA_EXCEEDED",
        error: `Kuota memori akun (${limitMb} MB) tidak mencukupi untuk file ini (${sizeMb.toFixed(1)} MB).`,
      });
    }

    const ext = ALLOWED_MEDIA_MIME_EXT[mimeType] || ".mp4";
    const fileName = `upl_${crypto.randomBytes(12).toString("hex")}${ext}`;

    let mediaUrl = "";
    let storageProvider: "vercel-blob" | "local-fallback" = "local-fallback";

    if (String(process.env.BLOB_READ_WRITE_TOKEN || "").trim()) {
      try {
        mediaUrl = await uploadToVercelBlob(user.id, fileName, fileBuffer, mimeType);
        storageProvider = "vercel-blob";
      } catch (blobErr: any) {
        console.warn("[Upload] Blob gagal, beralih ke penyimpanan lokal:", blobErr?.message || blobErr);
      }
    }

    if (!mediaUrl) {
      ensureLocalUploadDir();
      const targetPath = path.resolve(UPLOAD_BASE_DIR, fileName);
      if (!targetPath.startsWith(UPLOAD_BASE_DIR + path.sep)) {
        return res.status(403).json({ success: false, error: "Lokasi penyimpanan file tidak valid." });
      }
      fs.writeFileSync(targetPath, fileBuffer);
      const origin = getBaseOrigin(req);
      mediaUrl = origin ? `${origin}/api/uploads/${fileName}` : `/api/uploads/${fileName}`;
      storageProvider = "local-fallback";
    }

    if (projectId && /^[a-zA-Z0-9_-]{3,120}$/.test(projectId)) {
      const existing = await getProjectById(projectId, user.id);
      if (existing) {
        await upsertProject({
          id: existing.id,
          userId: user.id,
          title: existing.title,
          dataJson: existing.data_json,
          mediaUrl,
          status: existing.status,
          editedByAi: existing.edited_by_ai,
          sizeBytes: existing.size_bytes,
        });
      }
    }

    return res.status(201).json({
      success: true,
      mediaUrl,
      mimeType,
      sizeBytes: fileBuffer.length,
      storageProvider,
      projectId: projectId || null,
    });
  } catch (err: any) {
    if (err?.message === "FILE_TOO_LARGE") {
      return res.status(413).json({ success: false, error: "Ukuran file melebihi batas unggah 50 MB." });
    }
    console.error("[Upload API] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal mengunggah file media ke penyimpanan awan." });
  }
}

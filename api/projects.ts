import crypto from "crypto";
import {
  deleteProjectById,
  deleteReference,
  getAllReferences,
  getDb,
  getDbMode,
  getProjectById,
  getUserById,
  insertReference,
  listProjectsByUser,
  recomputeUserStorage,
  resolveAuthSession,
  sanitizeUser,
  upsertProject,
  verifyMutationOrigin,
} from "./_lib/db.js";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{3,120}$/;

function extractResourceAndId(req: any): { resource: "projects" | "references"; id: string } {
  const qResource = typeof req.query?.resource === "string" ? req.query.resource.trim().toLowerCase() : "";
  const qId = typeof req.query?.id === "string" ? req.query.id.trim() : "";
  const pathname = String(req.url || "").split("?")[0].replace(/\/+$/, "");

  if (qResource === "references" || pathname.startsWith("/api/references")) {
    const match = pathname.match(/^\/api\/references\/([^/]+)$/);
    return {
      resource: "references",
      id: qId || (match ? decodeURIComponent(match[1]) : ""),
    };
  }

  const match = pathname.match(/^\/api\/projects\/([^/]+)$/);
  return {
    resource: "projects",
    id: qId || (match ? decodeURIComponent(match[1]) : ""),
  };
}

function parseRequestBodySafe(req: any): any {
  if (!req || req.body == null) return {};
  if (typeof req.body === "string") {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof req.body === "object" ? req.body : {};
}

function serializeProjectRow(row: any, includeData: boolean) {
  let parsedData: any = null;
  if (includeData) {
    try {
      parsedData = JSON.parse(row.data_json);
    } catch {
      parsedData = null;
    }
  }
  const out: any = {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    mediaUrl: row.media_url || "",
    status: row.status || "Draft",
    editedByAi: Boolean(row.edited_by_ai),
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
  if (includeData) {
    out.data = parsedData;
    if (parsedData && typeof parsedData === "object") {
      if (typeof parsedData.mode === "string") out.mode = parsedData.mode;
      if (typeof parsedData.thumbnail === "string") out.thumbnail = parsedData.thumbnail;
      if (parsedData.duration !== undefined) out.duration = Number(parsedData.duration) || 0;
      if (parsedData.timelineState && typeof parsedData.timelineState === "object") {
        out.timelineState = parsedData.timelineState;
      }
    }
  }
  return out;
}

export default async function handler(req: any, res: any) {
  const method = String(req.method || "GET").toUpperCase();
  const { resource, id } = extractResourceAndId(req);
  const body = parseRequestBodySafe(req);

  try {
    if (!getDb()) {
      return res.status(503).json({
        success: false,
        fallbackLocal: true,
        code: "TURSO_NOT_CONFIGURED",
        error: "Database cloud belum aktif",
      });
    }
    // References resource (preserves /api/references CRUD on Vercel)
    if (resource === "references") {
      if (method === "GET") {
        const refs = await getAllReferences();
        return res.json({ success: true, references: refs });
      }
      if (!verifyMutationOrigin(req)) {
        return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid." });
      }
      if (method === "POST") {
        const typeRaw = String(body?.type || "text").trim();
        const type = (["video", "image", "text", "url"].includes(typeRaw) ? typeRaw : "text") as
          | "video"
          | "image"
          | "text"
          | "url";
        const urlOrContent = typeof body?.url_or_content === "string" ? body.url_or_content.trim() : "";
        const editingNotes = typeof body?.editing_notes === "string" ? body.editing_notes.trim() : "";
        if (!urlOrContent) {
          return res.status(400).json({ success: false, error: "Konten atau URL referensi wajib diisi." });
        }
        const refId = `ref_${crypto.randomBytes(8).toString("hex")}`;
        await insertReference({
          id: refId,
          type,
          url_or_content: urlOrContent,
          editing_notes: editingNotes,
          created_at: new Date().toISOString(),
        });
        return res.status(201).json({ success: true, id: refId });
      }
      if (method === "DELETE") {
        if (!id || !SAFE_ID_RE.test(id)) {
          return res.status(400).json({ success: false, error: "ID referensi tidak valid." });
        }
        await deleteReference(id);
        return res.json({ success: true });
      }
      return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
    }

    // Projects resource (always requires authenticated session)
    if (method !== "GET" && !verifyMutationOrigin(req)) {
      return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid (CSRF)." });
    }

    const resolved = await resolveAuthSession(req);
    if (!resolved) {
      return res.status(401).json({
        success: false,
        code: "UNAUTHORIZED",
        error: "Silakan masuk ke akun ClipA Studio Anda terlebih dahulu.",
      });
    }

    const userId = resolved.user.id;

    // GET /api/projects or GET /api/projects/:id
    if (method === "GET") {
      if (id) {
        if (!SAFE_ID_RE.test(id)) {
          return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
        }
        const row = await getProjectById(id, userId);
        if (!row) {
          return res.status(404).json({ success: false, error: "Proyek tidak ditemukan." });
        }
        return res.json({
          success: true,
          project: serializeProjectRow(row, true),
        });
      }
      const rows = await listProjectsByUser(userId);
      return res.json({
        success: true,
        projects: rows.map((row) => serializeProjectRow(row, true)),
        dbMode: getDbMode(),
      });
    }

    // POST /api/projects, PUT /api/projects, or PUT /api/projects/:id
    if (method === "POST" || method === "PUT") {
      const bodyId = typeof body?.id === "string" ? body.id.trim() : "";
      const rawId = id || bodyId;
      if (method === "PUT" && (!rawId || !SAFE_ID_RE.test(rawId))) {
        return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
      }
      const projectId = rawId && SAFE_ID_RE.test(rawId)
        ? rawId
        : `prj_${crypto.randomBytes(10).toString("hex")}`;

      const existing = await getProjectById(projectId, userId);
      let existingData: any = null;
      if (existing?.data_json) {
        try {
          existingData = JSON.parse(existing.data_json);
        } catch {
          existingData = null;
        }
      }

      const rawTitle = typeof body?.title === "string" ? body.title.trim() : "";
      const title = (rawTitle || existing?.title || "Proyek ClipA").slice(0, 120);
      const incomingData = body?.data && typeof body.data === "object" ? body.data : {};
      const mergedData: any = Object.assign({}, existingData && typeof existingData === "object" ? existingData : {}, incomingData);
      if (typeof body?.mode === "string" && body.mode.trim()) mergedData.mode = body.mode.trim().slice(0, 32);
      if (typeof body?.thumbnail === "string") {
        const t = body.thumbnail.trim();
        if (!t || /^https?:\/\//i.test(t) || (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(t) && t.length <= 120000)) {
          mergedData.thumbnail = t;
        }
      }
      if (body?.duration !== undefined && Number.isFinite(Number(body.duration))) {
        mergedData.duration = Math.max(0, Number(body.duration));
      }
      if (body?.timelineState && typeof body.timelineState === "object") {
        mergedData.timelineState = body.timelineState;
      }
      if (rawTitle) {
        if (mergedData.timelineState && typeof mergedData.timelineState === "object") {
          mergedData.timelineState.title = title;
        }
        if (mergedData.activeClip && typeof mergedData.activeClip === "object") {
          mergedData.activeClip.title = title;
        }
        if (Array.isArray(mergedData.clips) && mergedData.clips.length === 1 && mergedData.clips[0] && typeof mergedData.clips[0] === "object") {
          mergedData.clips[0].title = title;
        }
      }
      const dataJson = JSON.stringify(mergedData);
      const sizeBytes = Buffer.byteLength(dataJson, "utf8");

      if (sizeBytes > 3.5 * 1024 * 1024) {
        return res.status(413).json({
          success: false,
          code: "PROJECT_TOO_LARGE",
          error: "Ukuran metadata proyek melebihi batas maksimum 3,5 MB per proyek.",
        });
      }

      const prevBytes = existing ? existing.size_bytes : 0;
      const currentUsedBytes = Math.max(0, (Number(resolved.userRecord.storage_used_mb) || 0) * 1024 * 1024);
      const nextUsedMb = Math.max(0, currentUsedBytes - prevBytes + sizeBytes) / (1024 * 1024);
      const limitMb = Number(resolved.userRecord.storage_limit_mb) || 500;

      if (nextUsedMb > limitMb) {
        return res.status(413).json({
          success: false,
          code: "STORAGE_QUOTA_EXCEEDED",
          error: `Kuota memori akun (${limitMb} MB) sudah penuh. Hapus proyek lama atau tingkatkan ke paket Pro.`,
        });
      }

      const rawMediaUrl = typeof body?.mediaUrl === "string" ? body.mediaUrl.trim() : "";
      const safeMediaUrl =
        rawMediaUrl && (/^https?:\/\//i.test(rawMediaUrl) || rawMediaUrl.startsWith("/api/uploads/"))
          ? rawMediaUrl
          : undefined;
      const rawStatus = typeof body?.status === "string" ? body.status.trim() : "";
      const validStatus = rawStatus === "Draft" || rawStatus === "Diproses AI" || rawStatus === "Siap Diekspor"
        ? rawStatus
        : undefined;
      const editedByAi = typeof body?.editedByAi === "boolean" ? body.editedByAi : undefined;

      const saved = await upsertProject({
        id: projectId,
        userId,
        title,
        dataJson,
        mediaUrl: safeMediaUrl,
        status: validStatus,
        editedByAi,
        sizeBytes,
      });
      await recomputeUserStorage(userId);
      const updatedRaw = await getUserById(userId);

      return res.json({
        success: true,
        project: serializeProjectRow(saved, true),
        user: updatedRaw ? sanitizeUser(updatedRaw) : resolved.user,
        syncedAt: saved.updated_at,
      });
    }

    // DELETE /api/projects/:id
    if (method === "DELETE") {
      if (!id || !SAFE_ID_RE.test(id)) {
        return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
      }
      const deleted = await deleteProjectById(id, userId);
      if (!deleted) {
        return res.status(404).json({ success: false, error: "Proyek tidak ditemukan." });
      }
      await recomputeUserStorage(userId);
      const updatedRaw = await getUserById(userId);
      return res.json({
        success: true,
        user: updatedRaw ? sanitizeUser(updatedRaw) : resolved.user,
      });
    }

    return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
  } catch (err) {
    console.error("[Projects API] Error:", err);
    return res.status(500).json({ success: false, error: "Gagal memproses data proyek." });
  }
}

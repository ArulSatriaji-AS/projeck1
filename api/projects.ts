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

function serializeProjectRow(row: any, includeData: boolean) {
  const out: any = {
    id: row.id,
    title: row.title,
    mediaUrl: row.media_url || "",
    status: row.status || "Draft",
    editedByAi: Boolean(row.edited_by_ai),
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
  if (includeData) {
    try {
      out.data = JSON.parse(row.data_json);
    } catch {
      out.data = null;
    }
  }
  return out;
}

export default async function handler(req: any, res: any) {
  const method = String(req.method || "GET").toUpperCase();
  const { resource, id } = extractResourceAndId(req);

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
        const typeRaw = String(req.body?.type || "text").trim();
        const type = (["video", "image", "text", "url"].includes(typeRaw) ? typeRaw : "text") as
          | "video"
          | "image"
          | "text"
          | "url";
        const urlOrContent = typeof req.body?.url_or_content === "string" ? req.body.url_or_content.trim() : "";
        const editingNotes = typeof req.body?.editing_notes === "string" ? req.body.editing_notes.trim() : "";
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

    // POST /api/projects or PUT /api/projects/:id
    if (method === "POST" || method === "PUT") {
      if (method === "PUT" && (!id || !SAFE_ID_RE.test(id))) {
        return res.status(400).json({ success: false, error: "ID proyek tidak valid." });
      }
      const rawId = id || (typeof req.body?.id === "string" ? req.body.id.trim() : "");
      const projectId = rawId && SAFE_ID_RE.test(rawId)
        ? rawId
        : `prj_${crypto.randomBytes(10).toString("hex")}`;

      const rawTitle = typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const title = (rawTitle || "Proyek ClipA").slice(0, 120);
      const payloadData = req.body?.data && typeof req.body.data === "object" ? req.body.data : {};
      const dataJson = JSON.stringify(payloadData);
      const sizeBytes = Buffer.byteLength(dataJson, "utf8");

      if (sizeBytes > 10 * 1024 * 1024) {
        return res.status(413).json({
          success: false,
          code: "PROJECT_TOO_LARGE",
          error: "Ukuran metadata proyek melebihi batas maksimum 10 MB per proyek.",
        });
      }

      const existing = await getProjectById(projectId, userId);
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

      const rawMediaUrl = typeof req.body?.mediaUrl === "string" ? req.body.mediaUrl.trim() : "";
      const safeMediaUrl =
        rawMediaUrl && (/^https?:\/\//i.test(rawMediaUrl) || rawMediaUrl.startsWith("/api/uploads/"))
          ? rawMediaUrl
          : undefined;
      const rawStatus = typeof req.body?.status === "string" ? req.body.status.trim() : "";
      const validStatus = rawStatus === "Draft" || rawStatus === "Diproses AI" || rawStatus === "Siap Diekspor"
        ? rawStatus
        : undefined;
      const editedByAi = typeof req.body?.editedByAi === "boolean" ? req.body.editedByAi : undefined;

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
        project: serializeProjectRow(saved, false),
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

import crypto from "crypto";
import { createClient, Client } from "@libsql/client";

export interface TursoReference {
  id: string;
  type: 'video' | 'image' | 'text' | 'url';
  url_or_content: string;
  editing_notes: string;
  created_at: string;
}

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  plan: string;
  storage_used_mb: number;
  storage_limit_mb: number;
  daily_ai_credits: number;
  daily_ai_limit: number;
  credits_reset_at: string;
  mcp_token?: string | null;
  created_at: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  plan: string;
  storageUsedMb: number;
  storageLimitMb: number;
  dailyAiCredits: number;
  dailyAiLimit: number;
  creditsResetAt: string;
  hasMcpToken?: boolean;
  createdAt: string;
}

export interface SessionRecord {
  token_hash: string;
  user_id: string;
  expires_at: string;
  created_at: string;
}

export type ProjectStatus = "Draft" | "Diproses AI" | "Siap Diekspor";

export interface ProjectRecord {
  id: string;
  user_id: string;
  title: string;
  data_json: string;
  media_url: string;
  status: ProjectStatus;
  edited_by_ai: boolean;
  size_bytes: number;
  updated_at: string;
  created_at: string;
}

export interface TtsAssetRecord {
  id: string;
  user_id: string;
  text: string;
  voice_style: string;
  speed: number;
  mime_type: string;
  audio_base64: string;
  duration_sec: number;
  size_bytes: number;
  created_at: string;
}

let tursoClient: Client | null = null;
let initPromise: Promise<{ success: boolean; mode: string; error?: string }> | null = null;

// Fallback in-memory storage jika TURSO_DATABASE_URL tidak disetel
const inMemoryStore: TursoReference[] = [
  {
    id: "ref-seed-1",
    type: "video",
    url_or_content: "https://assets.clipa.ai/presets/hormozi_fast_pace.mp4",
    editing_notes: "Potong jeda nafas 100% (zero silence). Zoom 1.15x tiap punchline. Subtitle font tebal kuning dengan bayangan hitam pekat.",
    created_at: new Date().toISOString()
  },
  {
    id: "ref-seed-2",
    type: "image",
    url_or_content: "https://assets.clipa.ai/presets/cyberpunk_neon_palette.png",
    editing_notes: "Grading warna high contrast dengan bayangan kebiruan dan highlight amber hangat. Text kartu semi-transparan.",
    created_at: new Date().toISOString()
  },
  {
    id: "ref-seed-3",
    type: "text",
    url_or_content: "Formula Hook 3 Detik: Pertanyaan Kontroversial -> Eskalasi Masalah -> Solusi Inti.",
    editing_notes: "Gunakan kata pembuka provokatif. Potong durasi tepat antara 30-60 detik.",
    created_at: new Date().toISOString()
  }
];

const memUsers = new Map<string, UserRecord>();
const memUsersByEmail = new Map<string, string>();
const memSessions = new Map<string, SessionRecord>();
const memProjects = new Map<string, ProjectRecord>();
const memTtsAssets = new Map<string, TtsAssetRecord>();

export function getTodayUtcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isNewUtcDay(resetAt: string | undefined | null): boolean {
  if (!resetAt) return true;
  return String(resetAt).slice(0, 10) < getTodayUtcDateKey();
}

export function sanitizeUser(u: UserRecord): PublicUser {
  const needsReset = isNewUtcDay(u.credits_reset_at);
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    plan: u.plan || "Gratis",
    storageUsedMb: Math.round((Number(u.storage_used_mb) || 0) * 1000) / 1000,
    storageLimitMb: Number(u.storage_limit_mb) || 500,
    dailyAiCredits: needsReset ? 0 : Math.max(0, Number(u.daily_ai_credits) || 0),
    dailyAiLimit: Math.max(1, Number(u.daily_ai_limit) || 15),
    creditsResetAt: needsReset ? new Date().toISOString() : u.credits_reset_at,
    hasMcpToken: Boolean(u.mcp_token),
    createdAt: u.created_at,
  };
}

export function getTursoClient(): Client | null {
  if (tursoClient) return tursoClient;

  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;

  if (url) {
    try {
      tursoClient = createClient({
        url,
        authToken: authToken || undefined,
      });
      return tursoClient;
    } catch (err) {
      console.warn("Gagal inisialisasi Turso client, menggunakan mode in-memory fallback:", err);
    }
  }

  return null;
}

export function getDbMode(): "turso" | "in-memory" {
  return getTursoClient() ? "turso" : "in-memory";
}

export async function initDatabase(): Promise<{ success: boolean; mode: string; error?: string }> {
  const client = getTursoClient();
  if (!client) {
    return { success: true, mode: "in-memory" };
  }

  try {
    await client.execute(`
      CREATE TABLE IF NOT EXISTS "references" (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        url_or_content TEXT NOT NULL,
        editing_notes TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'Gratis',
        storage_used_mb REAL NOT NULL DEFAULT 0,
        storage_limit_mb REAL NOT NULL DEFAULT 500,
        daily_ai_credits INTEGER NOT NULL DEFAULT 0,
        daily_ai_limit INTEGER NOT NULL DEFAULT 15,
        credits_reset_at TEXT NOT NULL,
        mcp_token TEXT,
        created_at TEXT NOT NULL
      );
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        data_json TEXT NOT NULL,
        media_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Draft',
        edited_by_ai INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS tts_assets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        text TEXT NOT NULL,
        voice_style TEXT NOT NULL,
        speed REAL NOT NULL DEFAULT 1.0,
        mime_type TEXT NOT NULL DEFAULT 'audio/wav',
        audio_base64 TEXT NOT NULL,
        duration_sec REAL NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
    // Safe additive migrations for pre-existing Turso tables
    const alterStatements = [
      `ALTER TABLE users ADD COLUMN mcp_token TEXT;`,
      `ALTER TABLE projects ADD COLUMN media_url TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'Draft';`,
      `ALTER TABLE projects ADD COLUMN edited_by_ai INTEGER NOT NULL DEFAULT 0;`,
    ];
    for (const stmt of alterStatements) {
      try {
        await client.execute(stmt);
      } catch (alterErr: any) {
        if (!/duplicate column|already exists/i.test(String(alterErr?.message || ""))) {
          console.warn("[DB Migration] Peringatan ALTER:", alterErr?.message || alterErr);
        }
      }
    }
    try {
      await client.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_mcp_token ON users(mcp_token);`);
    } catch {}
    return { success: true, mode: "turso" };
  } catch (err: any) {
    console.error("Gagal menjalankan schema migration di Turso:", err);
    return { success: false, error: err.message, mode: "in-memory-fallback" };
  }
}

async function ensureDbReady(): Promise<Client | null> {
  const client = getTursoClient();
  if (!client) return null;
  if (!initPromise) {
    initPromise = initDatabase();
  }
  await initPromise;
  return client;
}

function mapUserRow(row: any): UserRecord {
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    password_hash: String(row.password_hash),
    plan: String(row.plan || "Gratis"),
    storage_used_mb: Number(row.storage_used_mb) || 0,
    storage_limit_mb: Number(row.storage_limit_mb) || 500,
    daily_ai_credits: Number(row.daily_ai_credits) || 0,
    daily_ai_limit: Number(row.daily_ai_limit) || 15,
    credits_reset_at: String(row.credits_reset_at || new Date().toISOString()),
    mcp_token: row.mcp_token ? String(row.mcp_token) : null,
    created_at: String(row.created_at || new Date().toISOString()),
  };
}

function normalizeProjectStatus(val: unknown): ProjectStatus {
  const s = String(val || "").trim();
  if (s === "Siap Diekspor" || s === "Diproses AI" || s === "Draft") return s;
  return "Draft";
}

function mapProjectRow(row: any): ProjectRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    title: String(row.title || "Proyek Tanpa Judul"),
    data_json: String(row.data_json || "{}"),
    media_url: String(row.media_url || ""),
    status: normalizeProjectStatus(row.status),
    edited_by_ai: Number(row.edited_by_ai) === 1 || row.edited_by_ai === true,
    size_bytes: Number(row.size_bytes) || 0,
    updated_at: String(row.updated_at || new Date().toISOString()),
    created_at: String(row.created_at || new Date().toISOString()),
  };
}

function mapTtsRow(row: any): TtsAssetRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    text: String(row.text || ""),
    voice_style: String(row.voice_style || "Pria Tegas"),
    speed: Number(row.speed) || 1.0,
    mime_type: String(row.mime_type || "audio/wav"),
    audio_base64: String(row.audio_base64 || ""),
    duration_sec: Number(row.duration_sec) || 0,
    size_bytes: Number(row.size_bytes) || 0,
    created_at: String(row.created_at || new Date().toISOString()),
  };
}

// ====================================================================
// References (Existing)
// ====================================================================

export async function getAllReferences(): Promise<TursoReference[]> {
  const client = await ensureDbReady();

  if (!client) {
    return [...inMemoryStore];
  }

  try {
    const result = await client.execute(`
      SELECT id, type, url_or_content, editing_notes, created_at 
      FROM "references" 
      ORDER BY created_at DESC;
    `);

    return result.rows.map(row => ({
      id: String(row.id),
      type: row.type as 'video' | 'image' | 'text' | 'url',
      url_or_content: String(row.url_or_content),
      editing_notes: String(row.editing_notes || ''),
      created_at: String(row.created_at)
    }));
  } catch (err) {
    console.warn("Gagal membaca data dari Turso, beralih ke in-memory store:", err);
    return [...inMemoryStore];
  }
}

export async function insertReference(data: {
  id?: string;
  type?: 'video' | 'image' | 'text' | 'url';
  url_or_content: string;
  editing_notes?: string;
}): Promise<TursoReference> {
  const newId = data.id || `ref-${Date.now()}`;
  const now = new Date().toISOString();
  const cleanType = data.type || "text";
  const content = data.url_or_content || "";
  const notes = data.editing_notes || "";

  const client = await ensureDbReady();

  if (!client) {
    const item: TursoReference = {
      id: newId,
      type: cleanType,
      url_or_content: content,
      editing_notes: notes,
      created_at: now
    };
    inMemoryStore.unshift(item);
    return item;
  }

  try {
    await client.execute({
      sql: `INSERT INTO "references" (id, type, url_or_content, editing_notes, created_at) VALUES (?, ?, ?, ?, ?);`,
      args: [newId, cleanType, content, notes, now]
    });

    return {
      id: newId,
      type: cleanType,
      url_or_content: content,
      editing_notes: notes,
      created_at: now
    };
  } catch (err) {
    console.warn("Gagal insert ke Turso, menyimpan ke in-memory store:", err);
    const item: TursoReference = {
      id: newId,
      type: cleanType,
      url_or_content: content,
      editing_notes: notes,
      created_at: now
    };
    inMemoryStore.unshift(item);
    return item;
  }
}

export async function deleteReference(id: string): Promise<{ success: boolean; notFound?: boolean; error?: string }> {
  const client = await ensureDbReady();

  if (!client) {
    const idx = inMemoryStore.findIndex(r => r.id === id);
    if (idx !== -1) {
      inMemoryStore.splice(idx, 1);
      return { success: true };
    }
    return { success: false, notFound: true };
  }

  try {
    await client.execute({
      sql: `DELETE FROM "references" WHERE id = ?;`,
      args: [id]
    });
    return { success: true };
  } catch (err: any) {
    console.error("Gagal menghapus dari Turso:", err);
    return { success: false, error: err.message };
  }
}

// ====================================================================
// Users & Quotas
// ====================================================================

export async function createUser(data: {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  plan?: string;
  storageLimitMb?: number;
  dailyAiLimit?: number;
}): Promise<UserRecord> {
  const now = new Date().toISOString();
  const normalizedEmail = data.email.trim().toLowerCase();
  const user: UserRecord = {
    id: data.id,
    email: normalizedEmail,
    name: data.name.trim(),
    password_hash: data.passwordHash,
    plan: data.plan || "Gratis",
    storage_used_mb: 0,
    storage_limit_mb: data.storageLimitMb ?? 500,
    daily_ai_credits: 0,
    daily_ai_limit: data.dailyAiLimit ?? 15,
    credits_reset_at: now,
    created_at: now,
  };

  const client = await ensureDbReady();
  if (!client) {
    if (memUsersByEmail.has(normalizedEmail)) {
      const err: any = new Error("Email sudah terdaftar.");
      err.code = "EMAIL_EXISTS";
      throw err;
    }
    memUsers.set(user.id, user);
    memUsersByEmail.set(normalizedEmail, user.id);
    return { ...user };
  }

  try {
    await client.execute({
      sql: `INSERT INTO users (id, email, name, password_hash, plan, storage_used_mb, storage_limit_mb, daily_ai_credits, daily_ai_limit, credits_reset_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      args: [
        user.id,
        user.email,
        user.name,
        user.password_hash,
        user.plan,
        user.storage_used_mb,
        user.storage_limit_mb,
        user.daily_ai_credits,
        user.daily_ai_limit,
        user.credits_reset_at,
        user.created_at,
      ],
    });
    return { ...user };
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (/UNIQUE|constraint/i.test(msg)) {
      const dupErr: any = new Error("Email sudah terdaftar.");
      dupErr.code = "EMAIL_EXISTS";
      throw dupErr;
    }
    throw err;
  }
}

export async function getUserByEmail(email: string): Promise<UserRecord | null> {
  const normalizedEmail = email.trim().toLowerCase();
  const client = await ensureDbReady();
  if (!client) {
    const id = memUsersByEmail.get(normalizedEmail);
    if (!id) return null;
    const u = memUsers.get(id);
    return u ? { ...u } : null;
  }

  const result = await client.execute({
    sql: `SELECT * FROM users WHERE email = ? LIMIT 1;`,
    args: [normalizedEmail],
  });
  if (result.rows.length === 0) return null;
  return mapUserRow(result.rows[0]);
}

export async function getUserById(id: string): Promise<UserRecord | null> {
  const client = await ensureDbReady();
  if (!client) {
    const u = memUsers.get(id);
    return u ? { ...u } : null;
  }

  const result = await client.execute({
    sql: `SELECT * FROM users WHERE id = ? LIMIT 1;`,
    args: [id],
  });
  if (result.rows.length === 0) return null;
  return mapUserRow(result.rows[0]);
}

function generateRawMcpToken(): string {
  return `mcp_${crypto.randomBytes(24).toString("hex")}`;
}

export async function getUserByMcpToken(token: string): Promise<UserRecord | null> {
  const clean = String(token || "").trim();
  if (!clean || clean.length < 16 || clean.length > 160) return null;

  const client = await ensureDbReady();
  let candidate: UserRecord | null = null;
  if (!client) {
    for (const u of memUsers.values()) {
      if (u.mcp_token && u.mcp_token === clean) {
        candidate = { ...u };
        break;
      }
    }
  } else {
    const result = await client.execute({
      sql: `SELECT * FROM users WHERE mcp_token = ? LIMIT 1;`,
      args: [clean],
    });
    if (result.rows.length > 0) {
      candidate = mapUserRow(result.rows[0]);
    }
  }

  if (!candidate || !candidate.mcp_token) return null;
  const a = Buffer.from(candidate.mcp_token, "utf8");
  const b = Buffer.from(clean, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return candidate;
}

export async function ensureUserMcpToken(userId: string): Promise<string> {
  const existing = await getUserById(userId);
  if (existing && existing.mcp_token) {
    return existing.mcp_token;
  }
  return regenerateUserMcpToken(userId);
}

export async function regenerateUserMcpToken(userId: string): Promise<string> {
  const nextToken = generateRawMcpToken();
  const client = await ensureDbReady();
  if (!client) {
    const u = memUsers.get(userId);
    if (u) u.mcp_token = nextToken;
    return nextToken;
  }

  await client.execute({
    sql: `UPDATE users SET mcp_token = ? WHERE id = ?;`,
    args: [nextToken, userId],
  });
  return nextToken;
}

export async function resetDailyCreditsIfNeeded(user: UserRecord): Promise<UserRecord> {
  if (!isNewUtcDay(user.credits_reset_at)) return user;
  const now = new Date().toISOString();
  const client = await ensureDbReady();
  if (!client) {
    const existing = memUsers.get(user.id);
    if (existing) {
      existing.daily_ai_credits = 0;
      existing.credits_reset_at = now;
      return { ...existing };
    }
    return { ...user, daily_ai_credits: 0, credits_reset_at: now };
  }

  await client.execute({
    sql: `UPDATE users SET daily_ai_credits = 0, credits_reset_at = ? WHERE id = ?;`,
    args: [now, user.id],
  });
  return { ...user, daily_ai_credits: 0, credits_reset_at: now };
}

export async function incrementUserDailyAiCredits(userId: string): Promise<UserRecord | null> {
  const current = await getUserById(userId);
  if (!current) return null;
  const fresh = await resetDailyCreditsIfNeeded(current);
  const nextCredits = Math.max(0, Number(fresh.daily_ai_credits) || 0) + 1;

  const client = await ensureDbReady();
  if (!client) {
    const existing = memUsers.get(userId);
    if (existing) {
      existing.daily_ai_credits = nextCredits;
      existing.credits_reset_at = fresh.credits_reset_at;
      return { ...existing };
    }
    return null;
  }

  await client.execute({
    sql: `UPDATE users SET daily_ai_credits = ?, credits_reset_at = ? WHERE id = ?;`,
    args: [nextCredits, fresh.credits_reset_at, userId],
  });
  return { ...fresh, daily_ai_credits: nextCredits };
}

export async function recomputeUserStorage(userId: string): Promise<number> {
  const client = await ensureDbReady();
  let totalBytes = 0;

  if (!client) {
    for (const p of memProjects.values()) {
      if (p.user_id === userId) totalBytes += Number(p.size_bytes) || 0;
    }
    for (const a of memTtsAssets.values()) {
      if (a.user_id === userId) totalBytes += Number(a.size_bytes) || 0;
    }
    const mb = Math.round((totalBytes / (1024 * 1024)) * 1000) / 1000;
    const u = memUsers.get(userId);
    if (u) u.storage_used_mb = mb;
    return mb;
  }

  const projRes = await client.execute({
    sql: `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM projects WHERE user_id = ?;`,
    args: [userId],
  });
  const ttsRes = await client.execute({
    sql: `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM tts_assets WHERE user_id = ?;`,
    args: [userId],
  });
  totalBytes = (Number(projRes.rows[0]?.total) || 0) + (Number(ttsRes.rows[0]?.total) || 0);
  const mb = Math.round((totalBytes / (1024 * 1024)) * 1000) / 1000;

  await client.execute({
    sql: `UPDATE users SET storage_used_mb = ? WHERE id = ?;`,
    args: [mb, userId],
  });
  return mb;
}

// ====================================================================
// Sessions
// ====================================================================

export async function createSession(session: SessionRecord): Promise<void> {
  const client = await ensureDbReady();
  if (!client) {
    memSessions.set(session.token_hash, { ...session });
    return;
  }

  await client.execute({
    sql: `INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?);`,
    args: [session.token_hash, session.user_id, session.expires_at, session.created_at],
  });
}

export async function getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
  const client = await ensureDbReady();
  if (!client) {
    const s = memSessions.get(tokenHash);
    if (!s) return null;
    if (new Date(s.expires_at).getTime() <= Date.now()) {
      memSessions.delete(tokenHash);
      return null;
    }
    return { ...s };
  }

  const result = await client.execute({
    sql: `SELECT token_hash, user_id, expires_at, created_at FROM sessions WHERE token_hash = ? LIMIT 1;`,
    args: [tokenHash],
  });
  if (result.rows.length === 0) return null;
  const s: SessionRecord = {
    token_hash: String(result.rows[0].token_hash),
    user_id: String(result.rows[0].user_id),
    expires_at: String(result.rows[0].expires_at),
    created_at: String(result.rows[0].created_at),
  };
  if (new Date(s.expires_at).getTime() <= Date.now()) {
    await deleteSession(tokenHash).catch(() => {});
    return null;
  }
  return s;
}

export async function deleteSession(tokenHash: string): Promise<void> {
  const client = await ensureDbReady();
  if (!client) {
    memSessions.delete(tokenHash);
    return;
  }

  await client.execute({
    sql: `DELETE FROM sessions WHERE token_hash = ?;`,
    args: [tokenHash],
  });
}

// ====================================================================
// Projects (Cross-Device Sync)
// ====================================================================

export async function listProjectsByUser(userId: string): Promise<ProjectRecord[]> {
  const client = await ensureDbReady();
  if (!client) {
    return Array.from(memProjects.values())
      .filter((p) => p.user_id === userId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((p) => ({ ...p }));
  }

  const result = await client.execute({
    sql: `SELECT id, user_id, title, data_json, media_url, status, edited_by_ai, size_bytes, updated_at, created_at
          FROM projects
          WHERE user_id = ?
          ORDER BY updated_at DESC;`,
    args: [userId],
  });
  return result.rows.map(mapProjectRow);
}

export async function getProjectById(id: string, userId: string): Promise<ProjectRecord | null> {
  const client = await ensureDbReady();
  if (!client) {
    const p = memProjects.get(id);
    if (!p || p.user_id !== userId) return null;
    return { ...p };
  }

  const result = await client.execute({
    sql: `SELECT id, user_id, title, data_json, media_url, status, edited_by_ai, size_bytes, updated_at, created_at
          FROM projects
          WHERE id = ? AND user_id = ?
          LIMIT 1;`,
    args: [id, userId],
  });
  if (result.rows.length === 0) return null;
  return mapProjectRow(result.rows[0]);
}

export async function findProjectByIdOrTitle(userId: string, idOrTitle: string): Promise<ProjectRecord | null> {
  const q = String(idOrTitle || "").trim();
  if (!q) return null;
  const direct = await getProjectById(q, userId);
  if (direct) return direct;
  const all = await listProjectsByUser(userId);
  const lower = q.toLowerCase();
  return (
    all.find((p) => p.title.toLowerCase() === lower) ||
    all.find((p) => p.title.toLowerCase().includes(lower)) ||
    null
  );
}

export async function upsertProject(data: {
  id: string;
  userId: string;
  title: string;
  dataJson: string;
  mediaUrl?: string;
  status?: ProjectStatus;
  editedByAi?: boolean;
  sizeBytes: number;
}): Promise<ProjectRecord> {
  const now = new Date().toISOString();
  const client = await ensureDbReady();

  if (!client) {
    const existing = memProjects.get(data.id);
    const sameOwner = existing && existing.user_id === data.userId;
    const createdAt = sameOwner ? existing.created_at : now;
    const mediaUrl = data.mediaUrl !== undefined ? data.mediaUrl : (sameOwner ? existing.media_url : "");
    const status = data.status !== undefined ? data.status : (sameOwner ? existing.status : "Draft");
    const editedByAi = data.editedByAi !== undefined ? data.editedByAi : (sameOwner ? existing.edited_by_ai : false);
    const rec: ProjectRecord = {
      id: data.id,
      user_id: data.userId,
      title: data.title,
      data_json: data.dataJson,
      media_url: mediaUrl,
      status,
      edited_by_ai: editedByAi,
      size_bytes: data.sizeBytes,
      updated_at: now,
      created_at: createdAt,
    };
    memProjects.set(data.id, rec);
    return { ...rec };
  }

  const existing = await getProjectById(data.id, data.userId);
  if (existing) {
    const mediaUrl = data.mediaUrl !== undefined ? data.mediaUrl : existing.media_url;
    const status = data.status !== undefined ? data.status : existing.status;
    const editedByAi = data.editedByAi !== undefined ? data.editedByAi : existing.edited_by_ai;
    await client.execute({
      sql: `UPDATE projects SET title = ?, data_json = ?, media_url = ?, status = ?, edited_by_ai = ?, size_bytes = ?, updated_at = ? WHERE id = ? AND user_id = ?;`,
      args: [data.title, data.dataJson, mediaUrl, status, editedByAi ? 1 : 0, data.sizeBytes, now, data.id, data.userId],
    });
    return {
      ...existing,
      title: data.title,
      data_json: data.dataJson,
      media_url: mediaUrl,
      status,
      edited_by_ai: editedByAi,
      size_bytes: data.sizeBytes,
      updated_at: now,
    };
  }

  const created: ProjectRecord = {
    id: data.id,
    user_id: data.userId,
    title: data.title,
    data_json: data.dataJson,
    media_url: data.mediaUrl || "",
    status: data.status || "Draft",
    edited_by_ai: Boolean(data.editedByAi),
    size_bytes: data.sizeBytes,
    updated_at: now,
    created_at: now,
  };
  await client.execute({
    sql: `INSERT INTO projects (id, user_id, title, data_json, media_url, status, edited_by_ai, size_bytes, updated_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    args: [
      created.id,
      created.user_id,
      created.title,
      created.data_json,
      created.media_url,
      created.status,
      created.edited_by_ai ? 1 : 0,
      created.size_bytes,
      created.updated_at,
      created.created_at,
    ],
  });
  return created;
}

export async function deleteProjectById(id: string, userId: string): Promise<boolean> {
  const client = await ensureDbReady();
  if (!client) {
    const existing = memProjects.get(id);
    if (!existing || existing.user_id !== userId) return false;
    memProjects.delete(id);
    return true;
  }

  const res = await client.execute({
    sql: `DELETE FROM projects WHERE id = ? AND user_id = ?;`,
    args: [id, userId],
  });
  return (res.rowsAffected || 0) > 0;
}

// ====================================================================
// TTS Audio Assets
// ====================================================================

export async function insertTtsAsset(asset: TtsAssetRecord): Promise<TtsAssetRecord> {
  const client = await ensureDbReady();
  if (!client) {
    memTtsAssets.set(asset.id, { ...asset });
    return { ...asset };
  }

  await client.execute({
    sql: `INSERT INTO tts_assets (id, user_id, text, voice_style, speed, mime_type, audio_base64, duration_sec, size_bytes, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    args: [
      asset.id,
      asset.user_id,
      asset.text,
      asset.voice_style,
      asset.speed,
      asset.mime_type,
      asset.audio_base64,
      asset.duration_sec,
      asset.size_bytes,
      asset.created_at,
    ],
  });
  return { ...asset };
}

export async function getTtsAssetById(id: string, userId: string): Promise<TtsAssetRecord | null> {
  const client = await ensureDbReady();
  if (!client) {
    const a = memTtsAssets.get(id);
    if (!a || a.user_id !== userId) return null;
    return { ...a };
  }

  const result = await client.execute({
    sql: `SELECT id, user_id, text, voice_style, speed, mime_type, audio_base64, duration_sec, size_bytes, created_at
          FROM tts_assets
          WHERE id = ? AND user_id = ?
          LIMIT 1;`,
    args: [id, userId],
  });
  if (result.rows.length === 0) return null;
  return mapTtsRow(result.rows[0]);
}

export async function deleteTtsAssetById(id: string, userId: string): Promise<boolean> {
  const client = await ensureDbReady();
  if (!client) {
    const existing = memTtsAssets.get(id);
    if (!existing || existing.user_id !== userId) return false;
    memTtsAssets.delete(id);
    return true;
  }

  const res = await client.execute({
    sql: `DELETE FROM tts_assets WHERE id = ? AND user_id = ?;`,
    args: [id, userId],
  });
  return (res.rowsAffected || 0) > 0;
}

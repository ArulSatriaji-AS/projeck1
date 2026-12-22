import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { createClient, type Client } from "@libsql/client/web";

export const SESSION_COOKIE_NAME = "clipa_session";
export const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 hari

export type ProjectStatus = "Draft" | "Diproses AI" | "Siap Diekspor";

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

export interface ReferenceRecord {
  id: string;
  type: "video" | "image" | "text" | "url";
  url_or_content: string;
  editing_notes: string;
  created_at: string;
}

// ============================================================================
// Lazy Turso Web Client (NO top-level createClient call — never crashes on boot)
// ============================================================================

let cachedClient: Client | null = null;
let cachedDbUrl = "";
let schemaReadyPromise: Promise<{ ok: boolean; configured: boolean; error?: string }> | null = null;

function normalizeTursoUrl(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (/^libsql:\/\//i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  // Treat bare Turso hostnames safely as libsql://
  if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(trimmed) && !trimmed.includes(" ")) {
    return `https://${trimmed}`;
  }
  return "";
}

export function getDb(): Client | null {
  try {
    const rawUrl = String(process.env.TURSO_DATABASE_URL || "").trim();
    if (!rawUrl) return null;
    const url = normalizeTursoUrl(rawUrl);
    if (!url) return null;

    if (cachedClient && cachedDbUrl === url) {
      return cachedClient;
    }

    const authToken = String(process.env.TURSO_AUTH_TOKEN || "").trim();
    cachedClient = createClient({
      url,
      authToken: authToken || undefined,
    });
    cachedDbUrl = url;
    schemaReadyPromise = null;
    return cachedClient;
  } catch (err) {
    console.warn("[DB] Gagal membuat koneksi lazy Turso:", (err as any)?.message || err);
    return null;
  }
}

export function getDbMode(): "turso" | "local-fallback" {
  return getDb() ? "turso" : "local-fallback";
}

export async function ensureDatabaseSchema(): Promise<{ ok: boolean; configured: boolean; mode: "turso" | "local-fallback"; error?: string }> {
  const client = getDb();
  if (!client) {
    return {
      ok: false,
      configured: false,
      mode: "local-fallback",
      error: "Database cloud belum aktif",
    };
  }

  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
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
        const alters = [
          `ALTER TABLE users ADD COLUMN mcp_token TEXT;`,
          `ALTER TABLE projects ADD COLUMN media_url TEXT NOT NULL DEFAULT '';`,
          `ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'Draft';`,
          `ALTER TABLE projects ADD COLUMN edited_by_ai INTEGER NOT NULL DEFAULT 0;`,
        ];
        for (const stmt of alters) {
          try {
            await client.execute(stmt);
          } catch (alterErr: any) {
            if (!/duplicate column|already exists/i.test(String(alterErr?.message || ""))) {
              console.warn("[DB Migration] ALTER warning:", alterErr?.message || alterErr);
            }
          }
        }
        try {
          await client.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_mcp_token ON users(mcp_token);`);
        } catch {}
        return { ok: true, configured: true };
      } catch (err: any) {
        schemaReadyPromise = null;
        console.error("[DB Schema] Error:", err?.message || err);
        return { ok: false, configured: true, error: err?.message || "Gagal menyiapkan tabel database." };
      }
    })();
  }

  const res = await schemaReadyPromise;
  return {
    ok: res.ok,
    configured: res.configured,
    mode: res.configured ? "turso" : "local-fallback",
    error: res.error,
  };
}

// ============================================================================
// Password, Session, Cookie & Body Helpers (Pure Node.js builtins)
// ============================================================================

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

export function hashPasswordNode(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(String(password), salt, 64);
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

export function verifyPasswordNode(password: string, storedHash: string): boolean {
  if (!storedHash || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, "hex");
    if (expected.length === 0) return false;
    const derived = scryptSync(String(password), salt, expected.length);
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function isValidEmail(email: unknown): email is string {
  if (typeof email !== "string") return false;
  const trimmed = email.trim().toLowerCase();
  if (trimmed.length < 5 || trimmed.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function setCookieCompat(res: any, cookieValue: string): void {
  if (typeof res?.getHeader === "function" && typeof res?.setHeader === "function") {
    const prev = res.getHeader("Set-Cookie");
    if (!prev) {
      res.setHeader("Set-Cookie", cookieValue);
    } else if (Array.isArray(prev)) {
      res.setHeader("Set-Cookie", [...prev, cookieValue]);
    } else {
      res.setHeader("Set-Cookie", [String(prev), cookieValue]);
    }
    return;
  }
  if (typeof res?.append === "function") {
    res.append("Set-Cookie", cookieValue);
  }
}

export function setSessionCookieCompat(res: any, token: string): void {
  const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}; HttpOnly; Secure; SameSite=None; Partitioned`;
  setCookieCompat(res, cookie);
}

export function clearSessionCookieCompat(res: any): void {
  const cookie = `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`;
  setCookieCompat(res, cookie);
}

export function extractBearerToken(req: any): string | null {
  const authHeader = req?.headers?.authorization;
  if (typeof authHeader === "string" && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    return token || null;
  }
  return null;
}

export function extractSessionToken(req: any): { token: string | null; source: "bearer" | "cookie" | null } {
  const bearer = extractBearerToken(req);
  if (bearer) return { token: bearer, source: "bearer" };
  const cookies = parseCookies(req?.headers?.cookie);
  const cookieTok = cookies[SESSION_COOKIE_NAME];
  if (cookieTok) return { token: cookieTok, source: "cookie" };
  return { token: null, source: null };
}

export function verifyMutationOrigin(req: any): boolean {
  const method = String(req?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  if (extractBearerToken(req)) return true;

  const expectedHost = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const originHeader = typeof req?.headers?.origin === "string" ? req.headers.origin.trim() : "";
  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      if (!expectedHost) return true;
      return originHost === expectedHost;
    } catch {
      return false;
    }
  }
  const xrw = String(req?.headers?.["x-requested-with"] || "").trim();
  if (xrw === "ClipAStudio") return true;
  return false;
}

export async function parseRequestBody(req: any): Promise<Record<string, any>> {
  const existing = req?.body;
  if (typeof existing === "string") {
    try {
      const parsed = JSON.parse(existing);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  if (Buffer.isBuffer(existing)) {
    try {
      const parsed = JSON.parse(existing.toString("utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  if (existing && typeof existing === "object") {
    return existing;
  }
  if (req && typeof req.on === "function" && !req.readableEnded) {
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 10 * 1024 * 1024) {
            reject(new Error("BODY_TOO_LARGE"));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
      });
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function getQueryParam(req: any, key: string): string {
  const qVal = req?.query?.[key];
  if (typeof qVal === "string") return qVal.trim();
  if (Array.isArray(qVal) && typeof qVal[0] === "string") return qVal[0].trim();
  try {
    const rawUrl = String(req?.url || "");
    const u = new URL(rawUrl, "http://localhost");
    return (u.searchParams.get(key) || "").trim();
  } catch {
    return "";
  }
}

// ============================================================================
// Row Mappers & Parameterized DB Operations
// ============================================================================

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

async function getReadyDb(): Promise<Client | null> {
  const schema = await ensureDatabaseSchema();
  if (!schema.configured || !schema.ok) return null;
  return getDb();
}

export async function createUser(data: {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  plan?: string;
  storageLimitMb?: number;
  dailyAiLimit?: number;
}): Promise<UserRecord> {
  const client = await getReadyDb();
  if (!client) {
    const err: any = new Error("Database cloud belum aktif");
    err.code = "TURSO_NOT_CONFIGURED";
    throw err;
  }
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
    return user;
  } catch (err: any) {
    if (/UNIQUE|constraint/i.test(String(err?.message || ""))) {
      const dupErr: any = new Error("Email sudah terdaftar. Silakan masuk.");
      dupErr.code = "EMAIL_EXISTS";
      throw dupErr;
    }
    throw err;
  }
}

export async function getUserByEmail(email: string): Promise<UserRecord | null> {
  const client = await getReadyDb();
  if (!client) return null;
  const result = await client.execute({
    sql: `SELECT * FROM users WHERE email = ? LIMIT 1;`,
    args: [email.trim().toLowerCase()],
  });
  return result.rows.length > 0 ? mapUserRow(result.rows[0]) : null;
}

export async function getUserById(id: string): Promise<UserRecord | null> {
  const client = await getReadyDb();
  if (!client) return null;
  const result = await client.execute({
    sql: `SELECT * FROM users WHERE id = ? LIMIT 1;`,
    args: [id],
  });
  return result.rows.length > 0 ? mapUserRow(result.rows[0]) : null;
}

export async function getUserByMcpToken(token: string): Promise<UserRecord | null> {
  const clean = String(token || "").trim();
  if (!clean || clean.length < 16 || clean.length > 160) return null;
  const client = await getReadyDb();
  if (!client) return null;
  const result = await client.execute({
    sql: `SELECT * FROM users WHERE mcp_token = ? LIMIT 1;`,
    args: [clean],
  });
  if (result.rows.length === 0) return null;
  const candidate = mapUserRow(result.rows[0]);
  if (!candidate.mcp_token) return null;
  const a = Buffer.from(candidate.mcp_token, "utf8");
  const b = Buffer.from(clean, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return candidate;
}

export async function ensureUserMcpToken(userId: string): Promise<string> {
  const existing = await getUserById(userId);
  if (existing?.mcp_token && existing.mcp_token.length >= 16) return existing.mcp_token;
  return await regenerateUserMcpToken(userId);
}

export async function regenerateUserMcpToken(userId: string): Promise<string> {
  const client = await getReadyDb();
  if (!client) {
    const err: any = new Error("Database cloud belum aktif");
    err.code = "TURSO_NOT_CONFIGURED";
    throw err;
  }
  const newToken = `mcp_${randomBytes(24).toString("hex")}`;
  await client.execute({
    sql: `UPDATE users SET mcp_token = ? WHERE id = ?;`,
    args: [newToken, userId],
  });
  return newToken;
}

export async function resetDailyCreditsIfNeeded(user: UserRecord): Promise<UserRecord> {
  if (!isNewUtcDay(user.credits_reset_at)) return user;
  const now = new Date().toISOString();
  const updated: UserRecord = { ...user, daily_ai_credits: 0, credits_reset_at: now };
  const client = await getReadyDb();
  if (client) {
    await client.execute({
      sql: `UPDATE users SET daily_ai_credits = 0, credits_reset_at = ? WHERE id = ?;`,
      args: [now, user.id],
    });
  }
  return updated;
}

export async function incrementUserDailyAiCredits(userId: string): Promise<UserRecord | null> {
  const user = await getUserById(userId);
  if (!user) return null;
  const fresh = await resetDailyCreditsIfNeeded(user);
  const nextCredits = (Number(fresh.daily_ai_credits) || 0) + 1;
  const client = await getReadyDb();
  if (client) {
    await client.execute({
      sql: `UPDATE users SET daily_ai_credits = ? WHERE id = ?;`,
      args: [nextCredits, userId],
    });
  }
  return { ...fresh, daily_ai_credits: nextCredits };
}

export async function recomputeUserStorage(userId: string): Promise<number> {
  const client = await getReadyDb();
  if (!client) return 0;
  const pRes = await client.execute({
    sql: `SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM projects WHERE user_id = ?;`,
    args: [userId],
  });
  const tRes = await client.execute({
    sql: `SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM tts_assets WHERE user_id = ?;`,
    args: [userId],
  });
  const totalBytes =
    (Number(pRes.rows[0]?.total_bytes) || 0) +
    (Number(tRes.rows[0]?.total_bytes) || 0);
  const totalMb = Math.round((totalBytes / (1024 * 1024)) * 1000) / 1000;
  await client.execute({
    sql: `UPDATE users SET storage_used_mb = ? WHERE id = ?;`,
    args: [totalMb, userId],
  });
  return totalMb;
}

export async function createSession(session: SessionRecord): Promise<void> {
  const client = await getReadyDb();
  if (!client) {
    const err: any = new Error("Database cloud belum aktif");
    err.code = "TURSO_NOT_CONFIGURED";
    throw err;
  }
  await client.execute({
    sql: `INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?);`,
    args: [session.token_hash, session.user_id, session.expires_at, session.created_at],
  });
}

export async function getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
  const client = await getReadyDb();
  if (!client) return null;
  const result = await client.execute({
    sql: `SELECT token_hash, user_id, expires_at, created_at FROM sessions WHERE token_hash = ? LIMIT 1;`,
    args: [tokenHash],
  });
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  const s: SessionRecord = {
    token_hash: String(row.token_hash),
    user_id: String(row.user_id),
    expires_at: String(row.expires_at),
    created_at: String(row.created_at),
  };
  if (new Date(s.expires_at).getTime() <= Date.now()) {
    await deleteSession(tokenHash).catch(() => {});
    return null;
  }
  return s;
}

export async function deleteSession(tokenHash: string): Promise<void> {
  const client = await getReadyDb();
  if (!client) return;
  await client.execute({
    sql: `DELETE FROM sessions WHERE token_hash = ?;`,
    args: [tokenHash],
  });
}

export async function resolveAuthSession(req: any): Promise<{
  user: PublicUser;
  userRecord: UserRecord;
  tokenHash: string;
  source: "bearer" | "cookie";
} | null> {
  const { token, source } = extractSessionToken(req);
  if (!token || !source) return null;
  const tokenHash = hashSessionToken(token);
  const session = await getSessionByTokenHash(tokenHash);
  if (!session) return null;
  const rawUser = await getUserById(session.user_id);
  if (!rawUser) return null;
  const freshUser = await resetDailyCreditsIfNeeded(rawUser);
  return {
    user: sanitizeUser(freshUser),
    userRecord: freshUser,
    tokenHash,
    source,
  };
}

export async function listProjectsByUser(userId: string): Promise<ProjectRecord[]> {
  const client = await getReadyDb();
  if (!client) return [];
  const result = await client.execute({
    sql: `SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC;`,
    args: [userId],
  });
  return result.rows.map(mapProjectRow);
}

export async function getProjectById(id: string, userId: string): Promise<ProjectRecord | null> {
  const client = await getReadyDb();
  if (!client) return null;
  const result = await client.execute({
    sql: `SELECT * FROM projects WHERE id = ? AND user_id = ? LIMIT 1;`,
    args: [id, userId],
  });
  return result.rows.length > 0 ? mapProjectRow(result.rows[0]) : null;
}

export async function findProjectByIdOrTitle(userId: string, idOrTitle: string): Promise<ProjectRecord | null> {
  const query = String(idOrTitle || "").trim();
  if (!query) return null;
  const exact = await getProjectById(query, userId);
  if (exact) return exact;
  const rows = await listProjectsByUser(userId);
  const lower = query.toLowerCase();
  return (
    rows.find((r) => r.title.toLowerCase() === lower) ||
    rows.find((r) => r.title.toLowerCase().includes(lower)) ||
    null
  );
}

export async function upsertProject(params: {
  id: string;
  userId: string;
  title: string;
  dataJson: string;
  mediaUrl?: string;
  status?: ProjectStatus;
  editedByAi?: boolean;
  sizeBytes: number;
}): Promise<ProjectRecord> {
  const client = await getReadyDb();
  if (!client) {
    const err: any = new Error("Database cloud belum aktif");
    err.code = "TURSO_NOT_CONFIGURED";
    throw err;
  }
  const existing = await getProjectById(params.id, params.userId);
  const now = new Date().toISOString();
  const merged: ProjectRecord = {
    id: params.id,
    user_id: params.userId,
    title: params.title,
    data_json: params.dataJson,
    media_url: params.mediaUrl !== undefined ? params.mediaUrl : existing?.media_url || "",
    status: params.status !== undefined ? params.status : existing?.status || "Draft",
    edited_by_ai: params.editedByAi !== undefined ? Boolean(params.editedByAi) : existing?.edited_by_ai || false,
    size_bytes: params.sizeBytes,
    updated_at: now,
    created_at: existing?.created_at || now,
  };
  await client.execute({
    sql: `INSERT INTO projects (id, user_id, title, data_json, media_url, status, edited_by_ai, size_bytes, updated_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            data_json = excluded.data_json,
            media_url = excluded.media_url,
            status = excluded.status,
            edited_by_ai = excluded.edited_by_ai,
            size_bytes = excluded.size_bytes,
            updated_at = excluded.updated_at
          WHERE projects.user_id = excluded.user_id;`,
    args: [
      merged.id,
      merged.user_id,
      merged.title,
      merged.data_json,
      merged.media_url,
      merged.status,
      merged.edited_by_ai ? 1 : 0,
      merged.size_bytes,
      merged.updated_at,
      merged.created_at,
    ],
  });
  return merged;
}

export async function deleteProjectById(id: string, userId: string): Promise<boolean> {
  const client = await getReadyDb();
  if (!client) return false;
  const result = await client.execute({
    sql: `DELETE FROM projects WHERE id = ? AND user_id = ?;`,
    args: [id, userId],
  });
  return (result.rowsAffected || 0) > 0;
}

export async function insertTtsAsset(asset: TtsAssetRecord): Promise<void> {
  const client = await getReadyDb();
  if (!client) {
    const err: any = new Error("Database cloud belum aktif");
    err.code = "TURSO_NOT_CONFIGURED";
    throw err;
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
}

export async function getTtsAssetById(id: string, userId: string): Promise<TtsAssetRecord | null> {
  const client = await getReadyDb();
  if (!client) return null;
  const result = await client.execute({
    sql: `SELECT * FROM tts_assets WHERE id = ? AND user_id = ? LIMIT 1;`,
    args: [id, userId],
  });
  return result.rows.length > 0 ? mapTtsRow(result.rows[0]) : null;
}

export async function deleteTtsAssetById(id: string, userId: string): Promise<boolean> {
  const client = await getReadyDb();
  if (!client) return false;
  const result = await client.execute({
    sql: `DELETE FROM tts_assets WHERE id = ? AND user_id = ?;`,
    args: [id, userId],
  });
  return (result.rowsAffected || 0) > 0;
}

export async function getAllReferences(): Promise<ReferenceRecord[]> {
  const client = await getReadyDb();
  if (!client) return [];
  const result = await client.execute(`
    SELECT id, type, url_or_content, editing_notes, created_at
    FROM "references"
    ORDER BY created_at DESC;
  `);
  return result.rows.map((row: any) => ({
    id: String(row.id),
    type: row.type as "video" | "image" | "text" | "url",
    url_or_content: String(row.url_or_content),
    editing_notes: String(row.editing_notes || ""),
    created_at: String(row.created_at || new Date().toISOString()),
  }));
}

export async function insertReference(ref: ReferenceRecord): Promise<void> {
  const client = await getReadyDb();
  if (!client) {
    const err: any = new Error("Database cloud belum aktif");
    err.code = "TURSO_NOT_CONFIGURED";
    throw err;
  }
  await client.execute({
    sql: `INSERT INTO "references" (id, type, url_or_content, editing_notes, created_at) VALUES (?, ?, ?, ?, ?);`,
    args: [ref.id, ref.type, ref.url_or_content, ref.editing_notes, ref.created_at],
  });
}

export async function deleteReference(id: string): Promise<boolean> {
  const client = await getReadyDb();
  if (!client) return false;
  const result = await client.execute({
    sql: `DELETE FROM "references" WHERE id = ?;`,
    args: [id],
  });
  return (result.rowsAffected || 0) > 0;
}

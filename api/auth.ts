import { randomBytes } from "node:crypto";
import {
  createSession,
  createUser,
  deleteSession,
  ensureUserMcpToken,
  getDbMode,
  getUserByEmail,
  getUserById,
  recomputeUserStorage,
  regenerateUserMcpToken,
  resetDailyCreditsIfNeeded,
  sanitizeUser,
} from "../src/lib/turso";
import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SEC,
  extractSessionToken,
  generateSessionToken,
  hashSessionToken,
  isValidEmail,
  resolveAuthSession,
  verifyMutationOrigin,
} from "../src/lib/auth";
import {
  ensureDatabaseSchema,
  hashPasswordNode,
  parseRequestBody,
  setCookieCompat,
  verifyPasswordNode,
} from "./_lib/db";

function isValidCandidateKey(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (/^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|REPLACE_ME|undefined|null)$/i.test(trimmed)) return false;
  return true;
}

function getOrderedGeminiApiKeys(): string[] {
  const candidates = [process.env.GEMINI_API_KEY, process.env.GEMINI_API].filter(isValidCandidateKey);
  return Array.from(new Set(candidates.map((k) => k.trim())));
}

function getServerPixabayApiKey(): string {
  return typeof process.env.PIXABAY_API_KEY === "string" ? process.env.PIXABAY_API_KEY.trim() : "";
}

function buildPublicMcpUrl(req: any, token: string): string {
  const configured = String(process.env.APP_URL || "").trim();
  let origin = "";
  if (configured && /^https?:\/\//i.test(configured) && !configured.includes("MY_APP_URL")) {
    origin = configured.replace(/\/+$/, "");
  } else {
    const protoRaw = String(req.headers?.["x-forwarded-proto"] || "https").split(",")[0].trim();
    const proto = protoRaw === "http" ? "http" : "https";
    const host = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "").split(",")[0].trim();
    origin = host ? `${proto}://${host}` : "";
  }
  return `${origin}/api/mcp?token=${encodeURIComponent(token)}`;
}

function writeSessionCookie(res: any, token: string): void {
  const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}; HttpOnly; Secure; SameSite=None; Partitioned`;
  setCookieCompat(res, cookie);
}

function writeClearSessionCookie(res: any): void {
  const cookie = `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`;
  setCookieCompat(res, cookie);
}

async function issueSessionForUser(res: any, userId: string): Promise<string> {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE_SEC * 1000);
  await createSession({
    token_hash: tokenHash,
    user_id: userId,
    expires_at: expiresAt.toISOString(),
    created_at: now.toISOString(),
  });
  writeSessionCookie(res, token);
  return token;
}

function resolveAuthAction(req: any): string {
  const qAction = typeof req.query?.action === "string" ? req.query.action.trim().toLowerCase() : "";
  if (qAction) return qAction;

  const rawUrl = String(req.url || "").split("?")[0].replace(/\/+$/, "");
  if (rawUrl.endsWith("/api/env-status")) return "env-status";
  if (rawUrl.endsWith("/api/config/keys")) return "config-keys";
  if (rawUrl.endsWith("/api/auth/register")) return "register";
  if (rawUrl.endsWith("/api/auth/login")) return "login";
  if (rawUrl.endsWith("/api/auth/logout")) return "logout";
  if (rawUrl.endsWith("/api/auth/quota")) return "quota";
  if (rawUrl.endsWith("/api/auth/mcp-token/regenerate")) return "mcp-token-regenerate";
  if (rawUrl.endsWith("/api/auth/mcp-token")) return "mcp-token";
  if (rawUrl.endsWith("/api/auth/me")) return "me";
  return "me";
}

export default async function handler(req: any, res: any) {
  const action = resolveAuthAction(req);
  const method = String(req.method || "GET").toUpperCase();

  try {
    // Public boolean environment status (never leaks secret values)
    if (action === "env-status") {
      if (method !== "GET") return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
      return res.json({
        hasGeminiKey: getOrderedGeminiApiKeys().length > 0,
        hasPixabayKey: Boolean(getServerPixabayApiKey()),
      });
    }

    // Config keys status for client-side B-Roll fetching
    if (action === "config-keys") {
      if (method !== "GET") return res.status(405).json({ success: false, error: "Method tidak diizinkan." });
      const pixabayApiKey = getServerPixabayApiKey();
      return res.json({
        pixabayApiKey,
        hasPixabayKey: Boolean(pixabayApiKey),
        hasGeminiKey: getOrderedGeminiApiKeys().length > 0,
      });
    }

    // POST /api/auth/logout always clears cookie cleanly even without DB
    if (action === "logout") {
      if (method !== "POST") return res.status(405).json({ success: false, error: "Gunakan metode POST." });
      try {
        const schema = await ensureDatabaseSchema();
        if (schema.ok) {
          const { token } = extractSessionToken(req);
          if (token) {
            await deleteSession(hashSessionToken(token)).catch(() => {});
          }
        }
      } finally {
        writeClearSessionCookie(res);
      }
      return res.json({ success: true });
    }

    // Ensure Turso tables exist before any SELECT/INSERT query
    const schema = await ensureDatabaseSchema();
    if (!schema.configured) {
      if (action === "me") {
        return res.status(200).json({
          success: true,
          authenticated: false,
          user: null,
          dbMode: "local-fallback",
          tursoConfigured: false,
        });
      }
      return res.status(503).json({
        success: false,
        code: "TURSO_NOT_CONFIGURED",
        error: schema.error || "Database cloud (TURSO_DATABASE_URL) belum terpasang di server.",
        dbMode: "local-fallback",
      });
    }
    if (!schema.ok) {
      return res.status(503).json({
        success: false,
        code: "DB_SCHEMA_ERROR",
        error: schema.error || "Gagal menyiapkan database akun di server. Coba lagi sebentar.",
        dbMode: schema.mode,
      });
    }

    // POST /api/auth/register
    if (action === "register") {
      if (method !== "POST") return res.status(405).json({ success: false, error: "Gunakan metode POST." });
      if (!verifyMutationOrigin(req)) {
        return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid." });
      }
      const body = await parseRequestBody(req);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const rawName = typeof body.name === "string" ? body.name.trim() : "";

      if (!email) {
        return res.status(400).json({ success: false, error: "Masukkan alamat email Anda." });
      }
      if (!isValidEmail(email)) {
        return res.status(400).json({ success: false, error: "Format alamat email tidak valid." });
      }
      if (password.length < 6) {
        return res.status(400).json({ success: false, error: "Kata sandi minimal 6 karakter." });
      }
      const name = rawName.length >= 2 ? rawName.slice(0, 60) : email.split("@")[0].slice(0, 40);

      const existing = await getUserByEmail(email);
      if (existing) {
        return res.status(400).json({ success: false, code: "EMAIL_EXISTS", error: "Email sudah terdaftar. Silakan masuk." });
      }

      const passwordHash = hashPasswordNode(password);
      const userId = `usr_${randomBytes(12).toString("hex")}`;
      const created = await createUser({
        id: userId,
        email,
        name,
        passwordHash,
        plan: "Gratis",
        storageLimitMb: 500,
        dailyAiLimit: 15,
      });
      const token = await issueSessionForUser(res, created.id);
      return res.status(201).json({
        success: true,
        user: sanitizeUser(created),
        token,
        dbMode: getDbMode(),
      });
    }

    // POST /api/auth/login
    if (action === "login") {
      if (method !== "POST") return res.status(405).json({ success: false, error: "Gunakan metode POST." });
      if (!verifyMutationOrigin(req)) {
        return res.status(403).json({ success: false, error: "Permintaan ditolak karena asal halaman tidak valid." });
      }
      const body = await parseRequestBody(req);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";

      if (!email || !password) {
        return res.status(400).json({ success: false, error: "Masukkan email dan kata sandi Anda." });
      }
      if (!isValidEmail(email)) {
        return res.status(400).json({ success: false, error: "Format alamat email tidak valid." });
      }
      if (password.length < 6) {
        return res.status(400).json({ success: false, error: "Kata sandi minimal 6 karakter." });
      }

      const user = await getUserByEmail(email);
      if (!user) {
        return res.status(401).json({ success: false, error: "Email atau kata sandi salah." });
      }
      const ok = verifyPasswordNode(password, user.password_hash);
      if (!ok) {
        return res.status(401).json({ success: false, error: "Email atau kata sandi salah." });
      }
      const freshUser = await resetDailyCreditsIfNeeded(user);
      const token = await issueSessionForUser(res, freshUser.id);
      return res.json({
        success: true,
        user: sanitizeUser(freshUser),
        token,
        dbMode: getDbMode(),
      });
    }

    // GET /api/auth/me
    if (action === "me") {
      if (method !== "GET") return res.status(405).json({ success: false, error: "Gunakan metode GET." });
      try {
        const resolved = await resolveAuthSession(req);
        if (!resolved) {
          return res.json({
            success: true,
            authenticated: false,
            user: null,
            dbMode: getDbMode(),
            tursoConfigured: true,
          });
        }
        return res.json({
          success: true,
          authenticated: true,
          user: resolved.user,
          dbMode: getDbMode(),
          tursoConfigured: true,
        });
      } catch {
        return res.json({
          success: true,
          authenticated: false,
          user: null,
          dbMode: getDbMode(),
          tursoConfigured: true,
        });
      }
    }

    // GET /api/auth/quota (authenticated)
    if (action === "quota") {
      if (method !== "GET") return res.status(405).json({ success: false, error: "Gunakan metode GET." });
      const resolved = await resolveAuthSession(req);
      if (!resolved) {
        return res.status(401).json({
          success: false,
          code: "UNAUTHORIZED",
          error: "Silakan masuk ke akun ClipA Studio Anda terlebih dahulu.",
        });
      }
      await recomputeUserStorage(resolved.user.id);
      const raw = await getUserById(resolved.user.id);
      if (!raw) {
        return res.status(404).json({ success: false, error: "Akun tidak ditemukan." });
      }
      const fresh = await resetDailyCreditsIfNeeded(raw);
      return res.json({
        success: true,
        user: sanitizeUser(fresh),
        dbMode: getDbMode(),
      });
    }

    // GET /api/auth/mcp-token (authenticated)
    if (action === "mcp-token") {
      if (method !== "GET") return res.status(405).json({ success: false, error: "Gunakan metode GET." });
      const resolved = await resolveAuthSession(req);
      if (!resolved) {
        return res.status(401).json({
          success: false,
          code: "UNAUTHORIZED",
          error: "Silakan masuk ke akun ClipA Studio Anda terlebih dahulu.",
        });
      }
      const mcpToken = await ensureUserMcpToken(resolved.user.id);
      return res.json({
        success: true,
        mcpToken,
        mcpUrl: buildPublicMcpUrl(req, mcpToken),
      });
    }

    // POST /api/auth/mcp-token/regenerate (authenticated + CSRF origin check)
    if (action === "mcp-token-regenerate") {
      if (method !== "POST") return res.status(405).json({ success: false, error: "Gunakan metode POST." });
      if (!verifyMutationOrigin(req)) {
        return res.status(403).json({
          success: false,
          error: "Permintaan ditolak karena asal halaman tidak valid (CSRF).",
        });
      }
      const resolved = await resolveAuthSession(req);
      if (!resolved) {
        return res.status(401).json({
          success: false,
          code: "UNAUTHORIZED",
          error: "Silakan masuk ke akun ClipA Studio Anda terlebih dahulu.",
        });
      }
      const mcpToken = await regenerateUserMcpToken(resolved.user.id);
      return res.json({
        success: true,
        mcpToken,
        mcpUrl: buildPublicMcpUrl(req, mcpToken),
      });
    }

    return res.status(404).json({ success: false, error: "Aksi autentikasi tidak dikenal." });
  } catch (err: any) {
    if (err?.code === "EMAIL_EXISTS") {
      return res.status(400).json({ success: false, code: "EMAIL_EXISTS", error: "Email sudah terdaftar. Silakan masuk." });
    }
    console.error("[Auth API] Error:", err);
    return res.status(500).json({
      success: false,
      error: "Terjadi kendala pada layanan autentikasi server. Silakan coba lagi.",
    });
  }
}

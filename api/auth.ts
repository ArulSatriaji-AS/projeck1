import { randomBytes } from "node:crypto";
import {
  SESSION_MAX_AGE_SEC,
  clearSessionCookieCompat,
  createSession,
  createUser,
  deleteSession,
  ensureDatabaseSchema,
  ensureUserMcpToken,
  extractSessionToken,
  generateSessionToken,
  getDb,
  getDbMode,
  getQueryParam,
  getUserByEmail,
  getUserById,
  hashPasswordNode,
  hashSessionToken,
  isValidEmail,
  parseRequestBody,
  recomputeUserStorage,
  regenerateUserMcpToken,
  resetDailyCreditsIfNeeded,
  resolveAuthSession,
  sanitizeUser,
  setSessionCookieCompat,
  verifyMutationOrigin,
  verifyPasswordNode,
} from "./_lib/db.js";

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
    const protoRaw = String(req?.headers?.["x-forwarded-proto"] || "https").split(",")[0].trim();
    const proto = protoRaw === "http" ? "http" : "https";
    const host = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "").split(",")[0].trim();
    origin = host ? `${proto}://${host}` : "";
  }
  return `${origin}/api/mcp?token=${encodeURIComponent(token)}`;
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
  setSessionCookieCompat(res, token);
  return token;
}

function resolveAuthAction(req: any): string {
  const qAction = getQueryParam(req, "action").toLowerCase();
  if (qAction) return qAction;

  const rawUrl = String(req?.url || "").split("?")[0].replace(/\/+$/, "");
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
  try {
    const action = resolveAuthAction(req);
    const method = String(req?.method || "GET").toUpperCase();

    // 1) Status endpoints ALWAYS return safe JSON 200 without touching database
    if (action === "env-status") {
      return res.status(200).json({
        success: true,
        hasGeminiKey: getOrderedGeminiApiKeys().length > 0,
        hasPixabayKey: Boolean(getServerPixabayApiKey()),
        hasDatabase: Boolean(getDb()),
      });
    }

    if (action === "config-keys") {
      const pixabayApiKey = getServerPixabayApiKey();
      return res.status(200).json({
        success: true,
        pixabayApiKey,
        hasPixabayKey: Boolean(pixabayApiKey),
        hasGeminiKey: getOrderedGeminiApiKeys().length > 0,
      });
    }

    // 2) Logout always clears cookie cleanly even without DB
    if (action === "logout") {
      try {
        if (getDb()) {
          const { token } = extractSessionToken(req);
          if (token) await deleteSession(hashSessionToken(token)).catch(() => {});
        }
      } finally {
        clearSessionCookieCompat(res);
      }
      return res.status(200).json({ success: true });
    }

    // 3) Check lazy database availability
    const db = getDb();
    if (!db) {
      if (action === "me") {
        return res.status(200).json({
          success: true,
          authenticated: false,
          user: null,
          fallbackLocal: true,
          tursoConfigured: false,
          dbMode: "local-fallback",
        });
      }
      return res.status(503).json({
        success: false,
        fallbackLocal: true,
        code: "TURSO_NOT_CONFIGURED",
        error: "Database cloud belum aktif",
        dbMode: "local-fallback",
      });
    }

    const schema = await ensureDatabaseSchema();
    if (!schema.ok) {
      if (action === "me") {
        return res.status(200).json({
          success: true,
          authenticated: false,
          user: null,
          fallbackLocal: true,
          tursoConfigured: schema.configured,
          dbMode: "local-fallback",
        });
      }
      return res.status(503).json({
        success: false,
        fallbackLocal: true,
        code: "DB_SCHEMA_ERROR",
        error: "Database cloud belum aktif",
        dbMode: "local-fallback",
      });
    }

    // 4) POST /api/auth/register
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

    // 5) POST /api/auth/login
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
      if (!verifyPasswordNode(password, user.password_hash)) {
        return res.status(401).json({ success: false, error: "Email atau kata sandi salah." });
      }
      const freshUser = await resetDailyCreditsIfNeeded(user);
      const token = await issueSessionForUser(res, freshUser.id);
      return res.status(200).json({
        success: true,
        user: sanitizeUser(freshUser),
        token,
        dbMode: getDbMode(),
      });
    }

    // 6) GET /api/auth/me
    if (action === "me") {
      try {
        const resolved = await resolveAuthSession(req);
        if (!resolved) {
          return res.status(200).json({
            success: true,
            authenticated: false,
            user: null,
            dbMode: getDbMode(),
            tursoConfigured: true,
          });
        }
        return res.status(200).json({
          success: true,
          authenticated: true,
          user: resolved.user,
          dbMode: getDbMode(),
          tursoConfigured: true,
        });
      } catch {
        return res.status(200).json({
          success: true,
          authenticated: false,
          user: null,
          dbMode: getDbMode(),
          tursoConfigured: true,
        });
      }
    }

    // 7) GET /api/auth/quota
    if (action === "quota") {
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
      return res.status(200).json({
        success: true,
        user: sanitizeUser(fresh),
        dbMode: getDbMode(),
      });
    }

    // 8) GET /api/auth/mcp-token
    if (action === "mcp-token") {
      const resolved = await resolveAuthSession(req);
      if (!resolved) {
        return res.status(401).json({
          success: false,
          code: "UNAUTHORIZED",
          error: "Silakan masuk ke akun ClipA Studio Anda terlebih dahulu.",
        });
      }
      const mcpToken = await ensureUserMcpToken(resolved.user.id);
      return res.status(200).json({
        success: true,
        mcpToken,
        mcpUrl: buildPublicMcpUrl(req, mcpToken),
      });
    }

    // 9) POST /api/auth/mcp-token/regenerate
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
      return res.status(200).json({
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
    if (err?.code === "TURSO_NOT_CONFIGURED") {
      return res.status(503).json({
        success: false,
        fallbackLocal: true,
        code: "TURSO_NOT_CONFIGURED",
        error: "Database cloud belum aktif",
        dbMode: "local-fallback",
      });
    }
    console.error("[Auth API] Error:", err?.message || err);
    return res.status(503).json({
      success: false,
      fallbackLocal: true,
      error: "Database cloud belum aktif",
    });
  }
}

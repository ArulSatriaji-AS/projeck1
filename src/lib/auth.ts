import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import {
  getSessionByTokenHash,
  getUserById,
  resetDailyCreditsIfNeeded,
  sanitizeUser,
  type PublicUser,
  type UserRecord,
} from "./turso";

export const SESSION_COOKIE_NAME = "clipa_session";
export const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 hari

export interface AuthenticatedRequest extends Request {
  authUser?: PublicUser;
  authUserRecord?: UserRecord;
  authTokenHash?: string;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, "hex");
    const derived = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, salt, expected.length, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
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

function appendSetCookieHeader(res: any, cookie: string): void {
  if (typeof res?.setHeader === "function" && typeof res?.getHeader === "function") {
    const prev = res.getHeader("Set-Cookie");
    if (!prev) {
      res.setHeader("Set-Cookie", cookie);
    } else if (Array.isArray(prev)) {
      res.setHeader("Set-Cookie", [...prev, cookie]);
    } else {
      res.setHeader("Set-Cookie", [String(prev), cookie]);
    }
    return;
  }
  if (typeof res?.append === "function") {
    res.append("Set-Cookie", cookie);
  }
}

export function setSessionCookie(res: Response, token: string): void {
  const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}; HttpOnly; Secure; SameSite=None; Partitioned`;
  appendSetCookieHeader(res, cookie);
}

export function clearSessionCookie(res: Response): void {
  const cookie = `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`;
  appendSetCookieHeader(res, cookie);
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    return token || null;
  }
  return null;
}

export function extractSessionToken(req: Request): { token: string | null; source: "bearer" | "cookie" | null } {
  const bearer = extractBearerToken(req);
  if (bearer) {
    return { token: bearer, source: "bearer" };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieTok = cookies[SESSION_COOKIE_NAME];
  if (cookieTok) {
    return { token: cookieTok, source: "cookie" };
  }
  return { token: null, source: null };
}

export function verifyMutationOrigin(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;

  // Bearer token requests are immune to ambient cookie CSRF
  if (extractBearerToken(req)) return true;

  const expectedHost = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      if (!expectedHost) return true;
      return originHost === expectedHost;
    } catch {
      return false;
    }
  }

  const xrw = String(req.headers["x-requested-with"] || "").trim();
  if (xrw === "ClipAStudio") return true;

  return false;
}

export async function resolveAuthSession(req: Request): Promise<{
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

export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!verifyMutationOrigin(req)) {
      res.status(403).json({
        success: false,
        error: "Permintaan ditolak karena asal halaman tidak valid (CSRF).",
      });
      return;
    }

    const resolved = await resolveAuthSession(req);
    if (!resolved) {
      res.status(401).json({
        success: false,
        code: "UNAUTHORIZED",
        error: "Silakan masuk ke akun ClipA Studio Anda terlebih dahulu.",
      });
      return;
    }

    req.authUser = resolved.user;
    req.authUserRecord = resolved.userRecord;
    req.authTokenHash = resolved.tokenHash;
    next();
  } catch (err) {
    console.error("[Auth Middleware] Error:", err);
    res.status(500).json({
      success: false,
      error: "Terjadi kendala saat memverifikasi sesi akun.",
    });
  }
}

export function isValidEmail(email: unknown): email is string {
  if (typeof email !== "string") return false;
  const trimmed = email.trim().toLowerCase();
  if (trimmed.length < 5 || trimmed.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

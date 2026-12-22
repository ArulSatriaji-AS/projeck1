import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { getTursoClient, initDatabase } from "../../src/lib/turso";

export interface SchemaStatus {
  ok: boolean;
  configured: boolean;
  mode: "turso" | "local-fallback";
  error?: string;
}

export async function ensureDatabaseSchema(): Promise<SchemaStatus> {
  const rawUrl = String(process.env.TURSO_DATABASE_URL || "").trim();
  if (!rawUrl) {
    return {
      ok: false,
      configured: false,
      mode: "local-fallback",
      error: "Database cloud (TURSO_DATABASE_URL) belum terpasang di server.",
    };
  }

  const client = getTursoClient();
  if (!client) {
    return {
      ok: false,
      configured: false,
      mode: "local-fallback",
      error: "Koneksi database cloud tidak dapat diinisialisasi.",
    };
  }

  try {
    // Ensure core tables exist before any SELECT/INSERT query runs on cold starts.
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
    const initRes = await initDatabase();
    if (!initRes.success) {
      return {
        ok: false,
        configured: true,
        mode: "turso",
        error: initRes.error || "Gagal menyiapkan tabel database cloud.",
      };
    }
    return {
      ok: true,
      configured: true,
      mode: "turso",
    };
  } catch (err: any) {
    console.error("[DB Schema] Error:", err);
    return {
      ok: false,
      configured: true,
      mode: "turso",
      error: err?.message || "Gagal menyiapkan struktur tabel database.",
    };
  }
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
          if (total > 1024 * 1024) {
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

export function setCookieCompat(res: any, cookieValue: string): void {
  if (typeof res?.append === "function") {
    res.append("Set-Cookie", cookieValue);
    return;
  }
  if (typeof res?.getHeader === "function" && typeof res?.setHeader === "function") {
    const prev = res.getHeader("Set-Cookie");
    if (!prev) {
      res.setHeader("Set-Cookie", cookieValue);
    } else if (Array.isArray(prev)) {
      res.setHeader("Set-Cookie", [...prev, cookieValue]);
    } else {
      res.setHeader("Set-Cookie", [String(prev), cookieValue]);
    }
  }
}

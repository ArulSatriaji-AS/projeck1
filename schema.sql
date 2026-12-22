-- ====================================================================
-- ClipA Studio - Turso (libSQL) Database Schema
-- Tables: references, users, sessions, projects, tts_assets
-- ====================================================================

CREATE TABLE IF NOT EXISTS "references" (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK(type IN ('video', 'image', 'text', 'url')),
    url_or_content TEXT NOT NULL,
    editing_notes TEXT NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_references_type ON "references"(type);
CREATE INDEX IF NOT EXISTS idx_references_created_at ON "references"(created_at DESC);

-- Akun Pengguna & Kuota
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_mcp_token ON users(mcp_token);

-- Sesi Login (hanya simpan SHA-256 hash dari token)
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

-- Proyek Sinkronisasi Lintas Perangkat (HP <-> Laptop)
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
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_projects_user_updated ON projects(user_id, updated_at DESC);

-- Aset Audio Teks ke Suara AI (TTS)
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
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tts_assets_user ON tts_assets(user_id, created_at DESC);

-- Seed Data Awal (Gaya Referensi Populer ClipA Studio)
INSERT OR IGNORE INTO "references" (id, type, url_or_content, editing_notes, created_at) VALUES 
('ref-seed-1', 'video', 'https://assets.clipa.ai/presets/hormozi_fast_pace.mp4', 'Potong jeda nafas 100% (zero silence). Zoom 1.15x tiap punchline. Subtitle font tebal kuning dengan bayangan hitam pekat.', CURRENT_TIMESTAMP),
('ref-seed-2', 'image', 'https://assets.clipa.ai/presets/cyberpunk_neon_palette.png', 'Grading warna high contrast dengan bayangan kebiruan dan highlight amber hangat. Text kartu semi-transparan.', CURRENT_TIMESTAMP),
('ref-seed-3', 'text', 'Formula Hook 3 Detik: 0-3s Pertanyaan Kontroversial -> 3-15s Eskalasi Masalah -> 15-45s Solusi Inti -> 45-60s Call to Action.', 'Gunakan kata pembuka provokatif. Potong durasi tepat antara 30-60 detik.', CURRENT_TIMESTAMP);

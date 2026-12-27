import { createClient, type Client } from "@libsql/client";
import crypto from "crypto";

let clientInstance: Client | null = null;
let schemaReadyPromise: Promise<void> | null = null;

export function getDb(): Client {
  if (!clientInstance) {
    const url = process.env.TURSO_DATABASE_URL;
    if (!url) {
      throw new Error("TURSO_DATABASE_URL is not configured in Environment Variables.");
    }
    clientInstance = createClient({
      url,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
  }
  return clientInstance;
}

export async function ensureSchema(): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      const db = getDb();
      const statements = [
        `CREATE TABLE IF NOT EXISTS developers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          plan TEXT DEFAULT 'free',
          is_banned INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          dev_id TEXT NOT NULL,
          name TEXT NOT NULL,
          api_key TEXT UNIQUE NOT NULL,
          storage_mode TEXT DEFAULT 'shared',
          custom_tg_token_enc TEXT,
          custom_tg_chat TEXT,
          db_public_read INTEGER DEFAULT 0,
          used_bytes INTEGER DEFAULT 0,
          db_used_bytes INTEGER DEFAULT 0,
          storage_limit_bytes INTEGER DEFAULT 5368709120,
          is_active INTEGER DEFAULT 1,
          created_at INTEGER NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS kv_store (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          path TEXT NOT NULL,
          value_json TEXT NOT NULL,
          size_bytes INTEGER DEFAULT 0,
          updated_at INTEGER NOT NULL,
          UNIQUE(project_id, path)
        )`,
        `CREATE TABLE IF NOT EXISTS files (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          folder_path TEXT DEFAULT '/',
          file_name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          file_size INTEGER DEFAULT 0,
          storage_mode TEXT DEFAULT 'single',
          tg_refs_json TEXT DEFAULT '[]',
          is_public INTEGER DEFAULT 1,
          downloads_count INTEGER DEFAULT 0,
          status TEXT DEFAULT 'ready',
          created_at INTEGER NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS api_logs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          action TEXT NOT NULL,
          bytes INTEGER DEFAULT 0,
          status_code INTEGER DEFAULT 200,
          created_at INTEGER NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS system_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS idx_kv_project_path ON kv_store(project_id, path)`,
        `CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id, created_at)`,
        `CREATE INDEX IF NOT EXISTS idx_logs_project ON api_logs(project_id, created_at)`,
      ];
      for (const sql of statements) {
        await db.execute(sql);
      }
      await db.execute({
        sql: `INSERT OR IGNORE INTO system_settings (key, value) VALUES ('maintenance_mode', 'false')`,
        args: [],
      });
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  await schemaReadyPromise;
}

export function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

export function genApiKey(): string {
  return `km_live_${crypto.randomBytes(20).toString("hex")}`;
}

// --- AES-256-GCM Encryption for BYO Telegram Bot Tokens ---
function getEncKey(): Buffer {
  const raw = process.env.ENCRYPTION_KEY || process.env.JWT_SECRET || "kurmurya-default-32-byte-secret-key!!";
  return crypto.createHash("sha256").update(raw).digest();
}

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptSecret(payload: string): string {
  const [ivHex, tagHex, encHex] = payload.split(":");
  if (!ivHex || !tagHex || !encHex) throw new Error("Invalid encrypted secret format");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getEncKey(),
    Buffer.from(ivHex, "hex")
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

// --- Zero-Dependency HS256 JWT (HTTP-Only Cookie Auth) ---
export interface SessionPayload {
  sub: string;
  email: string;
  name: string;
  exp: number;
}

function b64url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function getJwtSecret(): string {
  return process.env.JWT_SECRET || "kurmurya-fallback-jwt-secret-change-me";
}

export function signJwt(payload: Omit<SessionPayload, "exp">, days = 7): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const fullPayload: SessionPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + days * 86400,
  };
  const body = b64url(JSON.stringify(fullPayload));
  const sig = b64url(
    crypto.createHmac("sha256", getJwtSecret()).update(`${header}.${body}`).digest()
  );
  return `${header}.${body}.${sig}`;
}

export function verifyJwt(token: string): SessionPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expected = b64url(
      crypto.createHmac("sha256", getJwtSecret()).update(`${header}.${body}`).digest()
    );
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const decoded = JSON.parse(
      Buffer.from(body.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    ) as SessionPayload;
    if (decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function isAdminEmail(email: string): boolean {
  const adminEnv = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!adminEnv) return false;
  return email.trim().toLowerCase() === adminEnv;
}

export async function logApiEvent(
  projectId: string,
  action: string,
  bytes: number,
  statusCode: number
): Promise<void> {
  try {
    const db = getDb();
    await db.execute({
      sql: `INSERT INTO api_logs (id, project_id, action, bytes, status_code, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [genId("log"), projectId, action, Math.max(0, Math.floor(bytes)), statusCode, Date.now()],
    });
  } catch {
    // Non-blocking audit log
  }
}

export function normalizeDbPath(raw: string): string {
  return raw
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("/");
}

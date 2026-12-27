const { createClient } = require("@libsql/client");
const bcrypt = require("bcryptjs");
const Busboy = require("busboy");
const crypto = require("crypto");

let clientInstance = null;
let schemaReadyPromise = null;
let rrCounter = 0;
const filePathCache = new Map();
const COOKIE_NAME = "km_session";

function getDb() {
  if (!clientInstance) {
    const url = process.env.TURSO_DATABASE_URL;
    if (!url) throw new Error("TURSO_DATABASE_URL is missing in Vercel Environment Variables.");
    clientInstance = createClient({
      url,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
  }
  return clientInstance;
}

async function ensureSchema() {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      const db = getDb();
      const queries = [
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
        `CREATE INDEX IF NOT EXISTS idx_logs_project ON api_logs(project_id, created_at)`
      ];
      for (const sql of queries) await db.execute(sql);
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

function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function genApiKey() {
  return `km_live_${crypto.randomBytes(20).toString("hex")}`;
}

function getEncKey() {
  const raw = process.env.ENCRYPTION_KEY || process.env.JWT_SECRET || "kurmurya-default-32-byte-secret-key!!";
  return crypto.createHash("sha256").update(raw).digest();
}

function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptSecret(payload) {
  const [ivHex, tagHex, encHex] = String(payload).split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getEncKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
}

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function getJwtSecret() {
  return process.env.JWT_SECRET || "kurmurya-fallback-jwt-secret";
}

function signJwt(payload, days = 7) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + days * 86400 }));
  const sig = b64url(crypto.createHmac("sha256", getJwtSecret()).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token) {
  try {
    const parts = String(token).split(".");
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expected = b64url(crypto.createHmac("sha256", getJwtSecret()).update(`${header}.${body}`).digest());
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return null;
    }
    const decoded = JSON.parse(Buffer.from(body.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    if (decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > -1) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function setSessionCookie(res, token, maxAgeSec) {
  const secure = process.env.NODE_ENV === "production" || process.env.VERCEL ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`
  );
}

function isAdminEmail(email) {
  const adminEnv = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return Boolean(adminEnv && String(email).trim().toLowerCase() === adminEnv);
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key, Authorization");
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const bb = Busboy({ headers: req.headers });
    const fields = {};
    const files = {};
    bb.on("field", (name, val) => {
      fields[name] = val;
    });
    bb.on("file", (name, file, info) => {
      const bufs = [];
      file.on("data", (d) => bufs.push(d));
      file.on("end", () => {
        files[name] = {
          buffer: Buffer.concat(bufs),
          filename: info.filename || "file.bin",
          mimeType: info.mimeType || "application/octet-stream",
        };
      });
    });
    bb.on("finish", () => resolve({ fields, files }));
    bb.on("error", reject);
    req.pipe(bb);
  });
}

// --- TELEGRAM STORAGE ENGINE ---
function getMasterTokens() {
  return (process.env.TG_BOT_TOKENS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function resolveTelegramTarget(project, forcedBotIndex) {
  if (project.storage_mode === "custom" && project.custom_tg_token_enc && project.custom_tg_chat) {
    return {
      token: decryptSecret(project.custom_tg_token_enc),
      chatId: project.custom_tg_chat,
      botIndex: -1,
    };
  }
  const tokens = getMasterTokens();
  const chatId = (process.env.TG_MASTER_CHANNEL_ID || "").trim();
  if (!tokens.length || !chatId) {
    throw new Error("TG_BOT_TOKENS or TG_MASTER_CHANNEL_ID not configured in Vercel.");
  }
  const idx =
    typeof forcedBotIndex === "number" && forcedBotIndex >= 0 && forcedBotIndex < tokens.length
      ? forcedBotIndex
      : rrCounter++ % tokens.length;
  return { token: tokens[idx], chatId, botIndex: idx };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function tgFetchWithRetry(url, init, maxRetries = 3) {
  let lastErr = null;
  for (let i = 0; i <= maxRetries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        const waitSec = (body?.parameters?.retry_after ?? 2) + 1;
        await sleep(Math.min(waitSec, 25) * 1000);
        continue;
      }
      if (res.status >= 500 && i < maxRetries) {
        await sleep((i + 1) * 1000);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (i < maxRetries) {
        await sleep((i + 1) * 1000);
        continue;
      }
    }
  }
  throw lastErr || new Error("Telegram request failed");
}

async function uploadBufferToTelegram(project, buffer, fileName, partIndex = 0) {
  const { token, chatId, botIndex } = resolveTelegramTarget(project);
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("document", new Blob([buffer], { type: "application/octet-stream" }), fileName);

  const res = await tgFetchWithRetry(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok || !data.result?.document?.file_id) {
    throw new Error(`Telegram upload failed: ${data.description || res.statusText}`);
  }
  return {
    part_index: partIndex,
    file_id: data.result.document.file_id,
    message_id: data.result.message_id,
    size: buffer.byteLength,
    bot_index: botIndex,
  };
}

async function getFreshFilePath(token, tgFileId) {
  const cacheKey = `${token.slice(0, 12)}:${tgFileId}`;
  const cached = filePathCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.path;

  const res = await tgFetchWithRetry(
    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(tgFileId)}`,
    { method: "GET" }
  );
  const data = await res.json();
  if (!data.ok || !data.result?.file_path) {
    throw new Error(`Telegram getFile failed: ${data.description || "missing file_path"}`);
  }
  filePathCache.set(cacheKey, { path: data.result.file_path, expiresAt: Date.now() + 25 * 60 * 1000 });
  return data.result.file_path;
}

async function deleteTelegramChunks(project, chunks) {
  for (const chunk of chunks) {
    try {
      const { token, chatId } = resolveTelegramTarget(project, chunk.bot_index);
      await tgFetchWithRetry(
        `https://api.telegram.org/bot${token}/deleteMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: chunk.message_id }),
        },
        1
      );
    } catch {
      // Ignore Telegram 48h delete restriction
    }
  }
}

async function testTelegramConnection(token, chatId) {
  try {
    const me = await fetch(`https://api.telegram.org/bot${token}/getMe`).then((r) => r.json());
    if (!me.ok) return { ok: false, error: me.description || "Invalid Bot Token" };
    const chat = await fetch(
      `https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(chatId)}`
    ).then((r) => r.json());
    if (!chat.ok) return { ok: false, error: chat.description || "Bot must be Admin in Channel" };
    return { ok: true, botUsername: me.result?.username, chatTitle: chat.result?.title || chatId };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// --- DB HELPERS ---
async function logApiEvent(projectId, action, bytes, statusCode) {
  try {
    await getDb().execute({
      sql: `INSERT INTO api_logs (id, project_id, action, bytes, status_code, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      args: [genId("log"), projectId, action, Math.max(0, Math.floor(bytes || 0)), statusCode, Date.now()],
    });
  } catch {}
}

function mapProject(r) {
  return {
    id: String(r.id),
    dev_id: String(r.dev_id),
    name: String(r.name),
    api_key: String(r.api_key),
    storage_mode: String(r.storage_mode || "shared"),
    custom_tg_token_enc: r.custom_tg_token_enc ? String(r.custom_tg_token_enc) : null,
    custom_tg_chat: r.custom_tg_chat ? String(r.custom_tg_chat) : null,
    db_public_read: Number(r.db_public_read || 0),
    used_bytes: Number(r.used_bytes || 0),
    db_used_bytes: Number(r.db_used_bytes || 0),
    storage_limit_bytes: Number(r.storage_limit_bytes || 5368709120),
    is_active: Number(r.is_active ?? 1),
    created_at: Number(r.created_at || 0),
  };
}

async function getSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const payload = verifyJwt(token);
  if (!payload) return null;
  const res = await getDb().execute({
    sql: `SELECT id, name, email, plan, is_banned FROM developers WHERE id = ?`,
    args: [payload.sub],
  });
  const dev = res.rows[0];
  if (!dev || Number(dev.is_banned) === 1) return null;
  return {
    id: String(dev.id),
    name: String(dev.name),
    email: String(dev.email),
    plan: String(dev.plan),
    is_admin: isAdminEmail(dev.email),
  };
}

async function isMaintenanceOn() {
  const r = await getDb().execute({
    sql: `SELECT value FROM system_settings WHERE key = 'maintenance_mode'`,
    args: [],
  });
  return String(r.rows[0]?.value || "false") === "true";
}

async function resolveProjectFromApiKey(req, searchParams) {
  const key =
    req.headers["x-api-key"] ||
    searchParams.get("key") ||
    (req.headers.authorization || "").replace(/^Bearer\s+/i, "") ||
    "";
  if (!key) return null;
  const res = await getDb().execute({
    sql: `SELECT p.*, d.is_banned FROM projects p JOIN developers d ON p.dev_id = d.id WHERE p.api_key = ?`,
    args: [String(key).trim()],
  });
  const row = res.rows[0];
  if (!row || Number(row.is_active) === 0 || Number(row.is_banned) === 1) return null;
  return mapProject(row);
}

function normalizeDbPath(raw) {
  return String(raw || "").split("/").map((s) => s.trim()).filter(Boolean).join("/");
}

function buildNestedTree(rows, basePath) {
  const exact = rows.find((r) => r.path === basePath);
  const prefix = basePath ? `${basePath}/` : "";
  const children = rows.filter((r) => (prefix ? r.path.startsWith(prefix) : r.path !== ""));
  if (children.length === 0) return exact ? JSON.parse(exact.value_json) : null;

  const parsedExact = exact ? JSON.parse(exact.value_json) : null;
  const root = parsedExact && typeof parsedExact === "object" && !Array.isArray(parsedExact) ? parsedExact : {};

  for (const child of children) {
    const rel = prefix ? child.path.slice(prefix.length) : child.path;
    const parts = rel.split("/").filter(Boolean);
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (typeof cursor[seg] !== "object" || cursor[seg] === null || Array.isArray(cursor[seg])) {
        cursor[seg] = {};
      }
      cursor = cursor[seg];
    }
    const last = parts[parts.length - 1];
    if (last) cursor[last] = JSON.parse(child.value_json);
  }
  return root;
}

function getAppOrigin(req) {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "");
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "kurmurya.vercel.app";
  return `${proto}://${host}`;
}

// --- MAIN VERCEL SERVERLESS HANDLER ---
module.exports = async (req, res) => {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key, Authorization");
    return res.end();
  }

  try {
    await ensureSchema();
    const db = getDb();
    const urlObj = new URL(req.url, "http://localhost");
    const routeParam = urlObj.searchParams.get("__route");
    const route = (routeParam !== null ? routeParam : urlObj.pathname.replace(/^\/api\/?/, "")).replace(/^\/+|\/+$/g, "");
    const segments = route ? route.split("/") : [];
    const method = req.method.toUpperCase();

    // ==================== 1. AUTH ====================
    if (route === "auth/signup" && method === "POST") {
      const { name, email, password } = await readJsonBody(req);
      if (!name?.trim() || !email?.trim() || !password || password.length < 6) {
        return sendJson(res, 400, { ok: false, error: "Name, valid email, and password (min 6 chars) required." });
      }
      const cleanEmail = email.trim().toLowerCase();
      const exists = await db.execute({ sql: `SELECT id FROM developers WHERE email = ?`, args: [cleanEmail] });
      if (exists.rows.length > 0) return sendJson(res, 409, { ok: false, error: "Email already registered." });

      const id = genId("dev");
      const hash = await bcrypt.hash(password, 10);
      await db.execute({
        sql: `INSERT INTO developers (id, name, email, password_hash, plan, is_banned, created_at) VALUES (?, ?, ?, ?, 'free', 0, ?)`,
        args: [id, name.trim(), cleanEmail, hash, Date.now()],
      });
      setSessionCookie(res, signJwt({ sub: id, email: cleanEmail, name: name.trim() }), 7 * 86400);
      return sendJson(res, 200, {
        ok: true,
        user: { id, name: name.trim(), email: cleanEmail, plan: "free", is_admin: isAdminEmail(cleanEmail) },
      });
    }

    if (route === "auth/login" && method === "POST") {
      const { email, password } = await readJsonBody(req);
      if (!email || !password) return sendJson(res, 400, { ok: false, error: "Email and password required." });
      const cleanEmail = email.trim().toLowerCase();
      const r = await db.execute({ sql: `SELECT * FROM developers WHERE email = ?`, args: [cleanEmail] });
      const dev = r.rows[0];
      if (!dev) return sendJson(res, 401, { ok: false, error: "Invalid email or password." });
      if (Number(dev.is_banned) === 1) return sendJson(res, 403, { ok: false, error: "Account suspended by admin." });
      const valid = await bcrypt.compare(password, String(dev.password_hash));
      if (!valid) return sendJson(res, 401, { ok: false, error: "Invalid email or password." });

      setSessionCookie(res, signJwt({ sub: String(dev.id), email: cleanEmail, name: String(dev.name) }), 7 * 86400);
      return sendJson(res, 200, {
        ok: true,
        user: { id: String(dev.id), name: String(dev.name), email: cleanEmail, plan: String(dev.plan), is_admin: isAdminEmail(cleanEmail) },
      });
    }

    if (route === "auth/logout" && method === "POST") {
      setSessionCookie(res, "", 0);
      return sendJson(res, 200, { ok: true });
    }

    if (route === "auth/me" && method === "GET") {
      const user = await getSession(req);
      const maintenance = await isMaintenanceOn();
      return sendJson(res, 200, { ok: true, user, maintenance });
    }

    // ==================== 2. PROJECTS ====================
    if (route === "projects" && method === "GET") {
      const user = await getSession(req);
      if (!user) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
      const rows = await db.execute({
        sql: `SELECT p.*,
                (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.status = 'ready') AS file_count,
                (SELECT COUNT(*) FROM kv_store k WHERE k.project_id = p.id) AS db_keys_count
              FROM projects p WHERE p.dev_id = ? ORDER BY p.created_at DESC`,
        args: [user.id],
      });
      const projects = rows.rows.map((r) => ({
        ...mapProject(r),
        custom_tg_token_enc: undefined,
        has_custom_tg: Boolean(r.custom_tg_token_enc),
        file_count: Number(r.file_count || 0),
        db_keys_count: Number(r.db_keys_count || 0),
      }));
      return sendJson(res, 200, { ok: true, projects });
    }

    if (route === "projects" && method === "POST") {
      const user = await getSession(req);
      if (!user) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
      const { name } = await readJsonBody(req);
      if (!name?.trim()) return sendJson(res, 400, { ok: false, error: "Project name required." });
      const id = genId("prj");
      const apiKey = genApiKey();
      await db.execute({
        sql: `INSERT INTO projects (id, dev_id, name, api_key, storage_mode, db_public_read, used_bytes, db_used_bytes, storage_limit_bytes, is_active, created_at)
              VALUES (?, ?, ?, ?, 'shared', 0, 0, 0, ?, 1, ?)`,
        args: [id, user.id, name.trim(), apiKey, 5 * 1024 * 1024 * 1024, Date.now()],
      });
      return sendJson(res, 200, { ok: true, id, api_key: apiKey });
    }

    if (segments[0] === "projects" && segments[1]) {
      const user = await getSession(req);
      if (!user) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
      const projectId = segments[1];
      const pr = await db.execute({ sql: `SELECT * FROM projects WHERE id = ? AND dev_id = ?`, args: [projectId, user.id] });
      if (!pr.rows[0]) return sendJson(res, 404, { ok: false, error: "Project not found." });
      const proj = mapProject(pr.rows[0]);

      if (segments.length === 2 && method === "PATCH") {
        const body = await readJsonBody(req);
        const newName = body.name?.trim() || proj.name;
        const newMode = body.storage_mode === "custom" ? "custom" : "shared";
        const newTok = body.custom_tg_token?.trim() ? encryptSecret(body.custom_tg_token.trim()) : proj.custom_tg_token_enc;
        const newChat = body.custom_tg_chat !== undefined ? String(body.custom_tg_chat).trim() : proj.custom_tg_chat;
        const newPub = body.db_public_read !== undefined ? (body.db_public_read ? 1 : 0) : proj.db_public_read;
        await db.execute({
          sql: `UPDATE projects SET name = ?, storage_mode = ?, custom_tg_token_enc = ?, custom_tg_chat = ?, db_public_read = ? WHERE id = ?`,
          args: [newName, newMode, newTok, newChat, newPub, projectId],
        });
        return sendJson(res, 200, { ok: true });
      }

      if (segments.length === 2 && method === "DELETE") {
        await db.execute({ sql: `DELETE FROM kv_store WHERE project_id = ?`, args: [projectId] });
        await db.execute({ sql: `DELETE FROM files WHERE project_id = ?`, args: [projectId] });
        await db.execute({ sql: `DELETE FROM api_logs WHERE project_id = ?`, args: [projectId] });
        await db.execute({ sql: `DELETE FROM projects WHERE id = ?`, args: [projectId] });
        return sendJson(res, 200, { ok: true });
      }

      if (segments[2] === "regen-key" && method === "POST") {
        const newKey = genApiKey();
        await db.execute({ sql: `UPDATE projects SET api_key = ? WHERE id = ?`, args: [newKey, projectId] });
        return sendJson(res, 200, { ok: true, api_key: newKey });
      }

      if (segments[2] === "test-tg" && method === "POST") {
        const { token, chat_id } = await readJsonBody(req);
        if (!token || !chat_id) return sendJson(res, 400, { ok: false, error: "Token & Channel ID required." });
        const test = await testTelegramConnection(token.trim(), chat_id.trim());
        return sendJson(res, test.ok ? 200 : 400, test);
      }

      if (segments[2] === "logs" && method === "GET") {
        const logs = await db.execute({
          sql: `SELECT * FROM api_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 50`,
          args: [projectId],
        });
        return sendJson(res, 200, { ok: true, logs: logs.rows });
      }
    }

    // ==================== 3. SUPER ADMIN PANEL ====================
    if (segments[0] === "admin") {
      const user = await getSession(req);
      if (!user || !user.is_admin) return sendJson(res, 403, { ok: false, error: "Admin access required." });

      if (segments[1] === "overview" && method === "GET") {
        const devs = await db.execute(`SELECT id, name, email, plan, is_banned, created_at FROM developers ORDER BY created_at DESC`);
        const projs = await db.execute(
          `SELECT p.id, p.name, p.dev_id, d.email AS dev_email, p.storage_mode, p.used_bytes, p.db_used_bytes, p.storage_limit_bytes, p.is_active, p.created_at,
                  (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.status = 'ready') AS file_count,
                  (SELECT COUNT(*) FROM kv_store k WHERE k.project_id = p.id) AS db_keys
           FROM projects p JOIN developers d ON p.dev_id = d.id ORDER BY p.created_at DESC`
        );
        return sendJson(res, 200, {
          ok: true,
          maintenance: await isMaintenanceOn(),
          bot_pool_count: getMasterTokens().length,
          developers: devs.rows,
          projects: projs.rows,
        });
      }

      if (segments[1] === "maintenance" && method === "POST") {
        const { enabled } = await readJsonBody(req);
        await db.execute({
          sql: `INSERT INTO system_settings (key, value) VALUES ('maintenance_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          args: [enabled ? "true" : "false"],
        });
        return sendJson(res, 200, { ok: true, maintenance: Boolean(enabled) });
      }

      if (segments[1] === "user-status" && method === "POST") {
        const { dev_id, is_banned } = await readJsonBody(req);
        await db.execute({ sql: `UPDATE developers SET is_banned = ? WHERE id = ?`, args: [is_banned ? 1 : 0, dev_id] });
        return sendJson(res, 200, { ok: true });
      }

      if (segments[1] === "project-update" && method === "POST") {
        const { project_id, is_active, limit_gb } = await readJsonBody(req);
        if (typeof is_active === "boolean") {
          await db.execute({ sql: `UPDATE projects SET is_active = ? WHERE id = ?`, args: [is_active ? 1 : 0, project_id] });
        }
        if (typeof limit_gb === "number" && limit_gb > 0) {
          await db.execute({
            sql: `UPDATE projects SET storage_limit_bytes = ? WHERE id = ?`,
            args: [Math.floor(limit_gb * 1024 * 1024 * 1024), project_id],
          });
        }
        return sendJson(res, 200, { ok: true });
      }
    }

    // ==================== 4. PUBLIC BaaS API (/api/v1/*) ====================
    if (segments[0] === "v1") {
      if (await isMaintenanceOn()) {
        const session = await getSession(req);
        if (!session?.is_admin) return sendJson(res, 503, { ok: false, error: "Platform under maintenance." });
      }

      // 4A. FILE PROXY DOWNLOAD / VISIBILITY / DELETE
      if (segments[1] === "file" && segments[2]) {
        const fileId = segments[2];
        const fRes = await db.execute({ sql: `SELECT * FROM files WHERE id = ?`, args: [fileId] });
        const fileRow = fRes.rows[0];
        if (!fileRow) return sendJson(res, 404, { ok: false, error: "File not found." });

        const pRes = await db.execute({ sql: `SELECT * FROM projects WHERE id = ?`, args: [String(fileRow.project_id)] });
        if (!pRes.rows[0]) return sendJson(res, 404, { ok: false, error: "Project not found." });
        const proj = mapProject(pRes.rows[0]);

        if (method === "GET") {
          if (Number(fileRow.is_public) === 0) {
            const apiProj = await resolveProjectFromApiKey(req, urlObj.searchParams);
            const session = await getSession(req);
            if (apiProj?.id !== proj.id && session?.id !== proj.dev_id) {
              return sendJson(res, 401, { ok: false, error: "Private file. Valid API key required." });
            }
          }
          const chunks = JSON.parse(String(fileRow.tg_refs_json || "[]")).sort((a, b) => a.part_index - b.part_index);
          if (!chunks.length) return sendJson(res, 404, { ok: false, error: "File chunks missing." });

          const fileSize = Number(fileRow.file_size || 0);
          const fileName = String(fileRow.file_name || "download");
          const mimeType = String(fileRow.mime_type || "application/octet-stream");
          const dl = urlObj.searchParams.get("download") === "1";

          await db.execute({ sql: `UPDATE files SET downloads_count = downloads_count + 1 WHERE id = ?`, args: [fileId] });
          await logApiEvent(proj.id, "file_download", fileSize, 200);

          res.statusCode = 200;
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Content-Type", mimeType);
          if (fileSize > 0) res.setHeader("Content-Length", String(fileSize));
          res.setHeader("Content-Disposition", `${dl ? "attachment" : "inline"}; filename="${fileName.replace(/"/g, "")}"`);
          res.setHeader("Cache-Control", "public, max-age=3600");

          for (const chunk of chunks) {
            const { token } = resolveTelegramTarget(proj, chunk.bot_index);
            const filePath = await getFreshFilePath(token, chunk.file_id);
            const tgRes = await tgFetchWithRetry(`https://api.telegram.org/file/bot${token}/${filePath}`, { method: "GET" });
            if (!tgRes.ok || !tgRes.body) throw new Error("Failed fetching chunk from Telegram");
            const reader = tgRes.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) res.write(Buffer.from(value));
            }
          }
          return res.end();
        }

        if (method === "PATCH") {
          const apiProj = await resolveProjectFromApiKey(req, urlObj.searchParams);
          const session = await getSession(req);
          if (apiProj?.id !== proj.id && session?.id !== proj.dev_id) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
          const { is_public } = await readJsonBody(req);
          await db.execute({ sql: `UPDATE files SET is_public = ? WHERE id = ?`, args: [is_public ? 1 : 0, fileId] });
          return sendJson(res, 200, { ok: true, is_public: Boolean(is_public) });
        }

        if (method === "DELETE") {
          const apiProj = await resolveProjectFromApiKey(req, urlObj.searchParams);
          const session = await getSession(req);
          if (apiProj?.id !== proj.id && session?.id !== proj.dev_id) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
          const chunks = JSON.parse(String(fileRow.tg_refs_json || "[]"));
          await deleteTelegramChunks(proj, chunks);
          await db.execute({ sql: `DELETE FROM files WHERE id = ?`, args: [fileId] });
          await db.execute({
            sql: `UPDATE projects SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?`,
            args: [Number(fileRow.file_size || 0), proj.id],
          });
          await logApiEvent(proj.id, "file_delete", Number(fileRow.file_size || 0), 200);
          return sendJson(res, 200, { ok: true, deleted: fileId });
        }
      }

      // AUTH PROJECT FOR OTHER /api/v1/* ROUTES
      let project = await resolveProjectFromApiKey(req, urlObj.searchParams);
      if (!project && segments[1] === "db" && method === "GET") {
        const pid = urlObj.searchParams.get("project");
        if (pid) {
          const pr = await db.execute({ sql: `SELECT * FROM projects WHERE id = ?`, args: [pid] });
          if (pr.rows[0] && Number(pr.rows[0].db_public_read) === 1) project = mapProject(pr.rows[0]);
        }
      }
      if (!project) return sendJson(res, 401, { ok: false, error: "Invalid or missing x-api-key header." });

      // 4B. FIREBASE-STYLE JSON DATA STORE (/api/v1/db/*)
      if (segments[1] === "db") {
        const dbPath = normalizeDbPath(segments.slice(2).join("/"));

        if (method === "GET") {
          const rowsRes = dbPath
            ? await db.execute({
                sql: `SELECT path, value_json, updated_at FROM kv_store WHERE project_id = ? AND (path = ? OR path LIKE ?)`,
                args: [project.id, dbPath, `${dbPath}/%`],
              })
            : await db.execute({
                sql: `SELECT path, value_json, updated_at FROM kv_store WHERE project_id = ? ORDER BY path ASC`,
                args: [project.id],
              });

          if (urlObj.searchParams.get("flat") === "1") {
            return sendJson(res, 200, {
              ok: true,
              items: rowsRes.rows.map((r) => ({
                path: String(r.path),
                value: JSON.parse(String(r.value_json)),
                updated_at: Number(r.updated_at),
              })),
            });
          }

          const tree = buildNestedTree(
            rowsRes.rows.map((r) => ({ path: String(r.path), value_json: String(r.value_json) })),
            dbPath
          );
          await logApiEvent(project.id, `db_read:${dbPath || "/"}`, 0, 200);
          return sendJson(res, 200, { ok: true, path: `/${dbPath}`, data: tree });
        }

        if (method === "PUT" || method === "POST") {
          const body = await readJsonBody(req);
          const finalPath = method === "POST" ? normalizeDbPath(`${dbPath}/${genId("rec")}`) : dbPath;
          if (!finalPath) return sendJson(res, 400, { ok: false, error: "Specify path like /api/v1/db/users/u1" });

          const serialized = JSON.stringify(body);
          const bytes = Buffer.byteLength(serialized, "utf8");
          await db.execute({
            sql: `INSERT INTO kv_store (id, project_id, path, value_json, size_bytes, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(project_id, path) DO UPDATE SET value_json = excluded.value_json, size_bytes = excluded.size_bytes, updated_at = excluded.updated_at`,
            args: [genId("kv"), project.id, finalPath, serialized, bytes, Date.now()],
          });
          await db.execute({
            sql: `UPDATE projects SET db_used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM kv_store WHERE project_id = ?) WHERE id = ?`,
            args: [project.id, project.id],
          });
          await logApiEvent(project.id, `db_write:${finalPath}`, bytes, 200);
          return sendJson(res, 200, { ok: true, path: `/${finalPath}`, data: body, bytes });
        }

        if (method === "PATCH") {
          if (!dbPath) return sendJson(res, 400, { ok: false, error: "Path required for PATCH." });
          const patchData = await readJsonBody(req);
          const cur = await db.execute({
            sql: `SELECT value_json FROM kv_store WHERE project_id = ? AND path = ?`,
            args: [project.id, dbPath],
          });
          const existing = cur.rows[0] ? JSON.parse(String(cur.rows[0].value_json)) : {};
          const merged =
            typeof existing === "object" && existing !== null && !Array.isArray(existing)
              ? { ...existing, ...patchData }
              : patchData;
          const serialized = JSON.stringify(merged);
          const bytes = Buffer.byteLength(serialized, "utf8");
          await db.execute({
            sql: `INSERT INTO kv_store (id, project_id, path, value_json, size_bytes, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(project_id, path) DO UPDATE SET value_json = excluded.value_json, size_bytes = excluded.size_bytes, updated_at = excluded.updated_at`,
            args: [genId("kv"), project.id, dbPath, serialized, bytes, Date.now()],
          });
          await db.execute({
            sql: `UPDATE projects SET db_used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM kv_store WHERE project_id = ?) WHERE id = ?`,
            args: [project.id, project.id],
          });
          await logApiEvent(project.id, `db_patch:${dbPath}`, bytes, 200);
          return sendJson(res, 200, { ok: true, path: `/${dbPath}`, data: merged });
        }

        if (method === "DELETE") {
          if (!dbPath) return sendJson(res, 400, { ok: false, error: "Path required for DELETE." });
          await db.execute({
            sql: `DELETE FROM kv_store WHERE project_id = ? AND (path = ? OR path LIKE ?)`,
            args: [project.id, dbPath, `${dbPath}/%`],
          });
          await db.execute({
            sql: `UPDATE projects SET db_used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM kv_store WHERE project_id = ?) WHERE id = ?`,
            args: [project.id, project.id],
          });
          await logApiEvent(project.id, `db_delete:${dbPath}`, 0, 200);
          return sendJson(res, 200, { ok: true, deleted: `/${dbPath}` });
        }
      }

      // 4C. SINGLE UPLOAD (<= 4 MB)
      if (route === "v1/upload" && method === "POST") {
        const { fields, files } = await parseMultipart(req);
        const file = files.file;
        if (!file) return sendJson(res, 400, { ok: false, error: "Missing 'file' field in multipart form." });
        if (project.used_bytes + file.buffer.byteLength > project.storage_limit_bytes) {
          return sendJson(res, 413, { ok: false, error: "Project storage quota exceeded." });
        }
        const folder = (fields.folder || "/").trim() || "/";
        const isPublic = fields.is_public === "0" ? 0 : 1;
        const ref = await uploadBufferToTelegram(project, file.buffer, file.filename, 0);
        const fileId = genId("fil");

        await db.execute({
          sql: `INSERT INTO files (id, project_id, folder_path, file_name, mime_type, file_size, storage_mode, tg_refs_json, is_public, downloads_count, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'single', ?, ?, 0, 'ready', ?)`,
          args: [fileId, project.id, folder, file.filename, file.mimeType, file.buffer.byteLength, JSON.stringify([ref]), isPublic, Date.now()],
        });
        await db.execute({
          sql: `UPDATE projects SET used_bytes = used_bytes + ? WHERE id = ?`,
          args: [file.buffer.byteLength, project.id],
        });
        await logApiEvent(project.id, "upload_single", file.buffer.byteLength, 200);

        return sendJson(res, 200, {
          ok: true,
          file_id: fileId,
          file_name: file.filename,
          size: file.buffer.byteLength,
          url: `${getAppOrigin(req)}/api/v1/file/${fileId}`,
        });
      }

      // 4D. CHUNKED UPLOAD (UNLIMITED SIZE)
      if (route === "v1/upload/init" && method === "POST") {
        const { file_name, mime_type, total_size, folder, is_public } = await readJsonBody(req);
        if (!file_name || !total_size) return sendJson(res, 400, { ok: false, error: "file_name and total_size required." });
        if (project.used_bytes + Number(total_size) > project.storage_limit_bytes) {
          return sendJson(res, 413, { ok: false, error: "Project storage quota exceeded." });
        }
        const uploadId = genId("fil");
        await db.execute({
          sql: `INSERT INTO files (id, project_id, folder_path, file_name, mime_type, file_size, storage_mode, tg_refs_json, is_public, downloads_count, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'chunked', '[]', ?, 0, 'uploading', ?)`,
          args: [uploadId, project.id, folder || "/", file_name, mime_type || "application/octet-stream", Number(total_size), is_public === false ? 0 : 1, Date.now()],
        });
        return sendJson(res, 200, { ok: true, upload_id: uploadId });
      }

      if (route === "v1/upload/chunk" && method === "POST") {
        const { fields, files } = await parseMultipart(req);
        const uploadId = fields.upload_id || "";
        const partIndex = Number(fields.part_index || 0);
        const totalParts = Number(fields.total_parts || 1);
        const chunk = files.chunk;
        if (!uploadId || !chunk) return sendJson(res, 400, { ok: false, error: "upload_id and chunk required." });

        const fRes = await db.execute({ sql: `SELECT * FROM files WHERE id = ? AND project_id = ?`, args: [uploadId, project.id] });
        const row = fRes.rows[0];
        if (!row) return sendJson(res, 404, { ok: false, error: "Upload session not found." });

        const partName = `${String(row.file_name)}.part${partIndex + 1}of${totalParts}`;
        const ref = await uploadBufferToTelegram(project, chunk.buffer, partName, partIndex);
        const refs = JSON.parse(String(row.tg_refs_json || "[]")).filter((c) => c.part_index !== partIndex);
        refs.push(ref);
        refs.sort((a, b) => a.part_index - b.part_index);

        await db.execute({ sql: `UPDATE files SET tg_refs_json = ? WHERE id = ?`, args: [JSON.stringify(refs), uploadId] });
        return sendJson(res, 200, { ok: true, part_index: partIndex, received_bytes: chunk.buffer.byteLength });
      }

      if (route === "v1/upload/complete" && method === "POST") {
        const { upload_id } = await readJsonBody(req);
        const fRes = await db.execute({ sql: `SELECT * FROM files WHERE id = ? AND project_id = ?`, args: [upload_id, project.id] });
        const row = fRes.rows[0];
        if (!row) return sendJson(res, 404, { ok: false, error: "Upload session not found." });

        const refs = JSON.parse(String(row.tg_refs_json || "[]"));
        const actualSize = refs.reduce((a, c) => a + Number(c.size || 0), 0);
        await db.execute({ sql: `UPDATE files SET status = 'ready', file_size = ? WHERE id = ?`, args: [actualSize, upload_id] });
        await db.execute({ sql: `UPDATE projects SET used_bytes = used_bytes + ? WHERE id = ?`, args: [actualSize, project.id] });
        await logApiEvent(project.id, "upload_chunked_complete", actualSize, 200);

        return sendJson(res, 200, {
          ok: true,
          file_id: upload_id,
          file_name: String(row.file_name),
          size: actualSize,
          chunks: refs.length,
          url: `${getAppOrigin(req)}/api/v1/file/${upload_id}`,
        });
      }

      // 4E. LIST FILES
      if (route === "v1/files" && method === "GET") {
        const search = (urlObj.searchParams.get("search") || "").trim().toLowerCase();
        const type = urlObj.searchParams.get("type") || "all";
        const limit = Math.min(100, Math.max(1, Number(urlObj.searchParams.get("limit") || 50)));
        const r = await db.execute({
          sql: `SELECT id, folder_path, file_name, mime_type, file_size, storage_mode, is_public, downloads_count, created_at
                FROM files WHERE project_id = ? AND status = 'ready' ORDER BY created_at DESC LIMIT ?`,
          args: [project.id, limit],
        });
        const origin = getAppOrigin(req);
        let list = r.rows.map((f) => ({
          id: String(f.id),
          folder_path: String(f.folder_path),
          file_name: String(f.file_name),
          mime_type: String(f.mime_type),
          file_size: Number(f.file_size),
          storage_mode: String(f.storage_mode),
          is_public: Number(f.is_public) === 1,
          downloads_count: Number(f.downloads_count),
          created_at: Number(f.created_at),
          url: `${origin}/api/v1/file/${String(f.id)}`,
        }));
        if (search) list = list.filter((f) => f.file_name.toLowerCase().includes(search));
        if (type === "image") list = list.filter((f) => f.mime_type.startsWith("image/"));
        if (type === "video") list = list.filter((f) => f.mime_type.startsWith("video/"));
        if (type === "docs") list = list.filter((f) => !f.mime_type.startsWith("image/") && !f.mime_type.startsWith("video/"));
        return sendJson(res, 200, { ok: true, count: list.length, files: list });
      }

      // 4F. STATS
      if (route === "v1/stats" && method === "GET") {
        const fc = await db.execute({
          sql: `SELECT COUNT(*) AS c, COALESCE(SUM(downloads_count), 0) AS dl FROM files WHERE project_id = ? AND status = 'ready'`,
          args: [project.id],
        });
        const kc = await db.execute({ sql: `SELECT COUNT(*) AS c FROM kv_store WHERE project_id = ?`, args: [project.id] });
        return sendJson(res, 200, {
          ok: true,
          project_id: project.id,
          name: project.name,
          storage_used_bytes: project.used_bytes,
          storage_limit_bytes: project.storage_limit_bytes,
          db_used_bytes: project.db_used_bytes,
          total_files: Number(fc.rows[0]?.c || 0),
          total_downloads: Number(fc.rows[0]?.dl || 0),
          total_db_nodes: Number(kc.rows[0]?.c || 0),
        });
      }
    }

    return sendJson(res, 404, { ok: false, error: `API route /api/${route} not found.` });
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { ok: false, error: err.message || "Internal Server Error" });
  }
};

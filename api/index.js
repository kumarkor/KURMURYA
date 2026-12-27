const { createClient } = require("@libsql/client");
const bcrypt = require("bcryptjs");
const Busboy = require("busboy");
const crypto = require("crypto");

let dbClient = null;
let schemaPromise = null;
let nodeCounter = 0;
const streamPathCache = new Map();

const SESSION_COOKIE = "km_session";
const OAUTH_STATE_COOKIE = "km_oauth_state";
const DEFAULT_LIMIT_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB default

function getDb() {
  if (!dbClient) {
    const url = process.env.TURSO_DATABASE_URL;
    if (!url) throw new Error("Database service is not configured.");
    dbClient = createClient({
      url,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
  }
  return dbClient;
}

async function safeAlter(db, sql) {
  try {
    await db.execute(sql);
  } catch {
    // Column already exists
  }
}

async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const db = getDb();
      const tables = [
        `CREATE TABLE IF NOT EXISTS developers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT UNIQUE NOT NULL,
          password_hash TEXT DEFAULT '',
          avatar_url TEXT DEFAULT '',
          birthday TEXT DEFAULT '',
          gender TEXT DEFAULT '',
          auth_provider TEXT DEFAULT 'email',
          plan TEXT DEFAULT 'free',
          is_banned INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_login_at INTEGER DEFAULT 0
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
      for (const sql of tables) await db.execute(sql);

      // Safe auto-migration for existing installations
      await safeAlter(db, `ALTER TABLE developers ADD COLUMN avatar_url TEXT DEFAULT ''`);
      await safeAlter(db, `ALTER TABLE developers ADD COLUMN birthday TEXT DEFAULT ''`);
      await safeAlter(db, `ALTER TABLE developers ADD COLUMN gender TEXT DEFAULT ''`);
      await safeAlter(db, `ALTER TABLE developers ADD COLUMN auth_provider TEXT DEFAULT 'email'`);
      await safeAlter(db, `ALTER TABLE developers ADD COLUMN last_login_at INTEGER DEFAULT 0`);

      await db.execute({
        sql: `INSERT OR IGNORE INTO system_settings (key, value) VALUES ('maintenance_mode', 'false')`,
        args: [],
      });
      await db.execute({
        sql: `INSERT OR IGNORE INTO system_settings (key, value) VALUES ('global_notice', '')`,
        args: [],
      });
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  await schemaPromise;
}

function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function genApiKey() {
  return `km_live_${crypto.randomBytes(20).toString("hex")}`;
}

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function getJwtSecret() {
  return process.env.JWT_SECRET || "kurmurya-vault-jwt-secret";
}

function signJwt(payload, days = 14) {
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
  const map = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > -1) {
      map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return map;
}

function appendCookie(res, cookieStr) {
  const prev = res.getHeader("Set-Cookie");
  if (!prev) {
    res.setHeader("Set-Cookie", [cookieStr]);
  } else if (Array.isArray(prev)) {
    res.setHeader("Set-Cookie", [...prev, cookieStr]);
  } else {
    res.setHeader("Set-Cookie", [String(prev), cookieStr]);
  }
}

function setCookie(res, name, val, maxAgeSec) {
  const secure = process.env.NODE_ENV === "production" || process.env.VERCEL ? "; Secure" : "";
  appendCookie(
    res,
    `${name}=${encodeURIComponent(val)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`
  );
}

function isAdminEmail(email) {
  const adminEnv = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return Boolean(adminEnv && String(email).trim().toLowerCase() === adminEnv);
}

function getAppOrigin(req) {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "");
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "kurmurya.vercel.app";
  return `${proto}://${host}`;
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key, Authorization");
  res.end(JSON.stringify(data));
}

function redirectTo(res, location) {
  res.statusCode = 302;
  res.setHeader("Location", location);
  res.end();
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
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

// ==================== INTERNAL VAULT ENGINE (100% HIDDEN FROM CLIENTS) ====================
function getVaultNodes() {
  return (process.env.TG_BOT_TOKENS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function pickVaultNode(forcedIndex) {
  const nodes = getVaultNodes();
  const bucketId = (process.env.TG_MASTER_CHANNEL_ID || "").trim();
  if (!nodes.length || !bucketId) {
    throw new Error("Kurmurya Vault storage node is not configured on server.");
  }
  const idx =
    typeof forcedIndex === "number" && forcedIndex >= 0 && forcedIndex < nodes.length
      ? forcedIndex
      : nodeCounter++ % nodes.length;
  return { token: nodes[idx], bucketId, nodeIndex: idx };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function vaultFetch(url, init, retries = 3) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        const waitSec = (body?.parameters?.retry_after ?? 2) + 1;
        await sleep(Math.min(waitSec, 20) * 1000);
        continue;
      }
      if (res.status >= 500 && i < retries) {
        await sleep((i + 1) * 1000);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (i < retries) {
        await sleep((i + 1) * 1000);
        continue;
      }
    }
  }
  throw lastErr || new Error("Kurmurya Vault network busy. Please retry.");
}

async function vaultUploadChunk(buffer, fileName, partIndex = 0) {
  const { token, bucketId, nodeIndex } = pickVaultNode();
  const form = new FormData();
  form.append("chat_id", bucketId);
  form.append("document", new Blob([buffer], { type: "application/octet-stream" }), fileName);

  const res = await vaultFetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok || !data.result?.document?.file_id) {
    throw new Error("Kurmurya Vault storage is temporarily busy. Please retry.");
  }
  return {
    part_index: partIndex,
    file_id: data.result.document.file_id,
    message_id: data.result.message_id,
    size: buffer.byteLength,
    bot_index: nodeIndex,
  };
}

async function vaultResolvePath(token, refId) {
  const key = `${token.slice(0, 10)}:${refId}`;
  const cached = streamPathCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.path;

  const res = await vaultFetch(
    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(refId)}`,
    { method: "GET" }
  );
  const data = await res.json().catch(() => ({}));
  if (!data.ok || !data.result?.file_path) {
    throw new Error("Vault file stream temporarily unavailable.");
  }
  streamPathCache.set(key, { path: data.result.file_path, expiresAt: Date.now() + 25 * 60 * 1000 });
  return data.result.file_path;
}

async function vaultDeleteChunks(chunks) {
  for (const chunk of chunks) {
    try {
      const { token, bucketId } = pickVaultNode(chunk.bot_index);
      await vaultFetch(
        `https://api.telegram.org/bot${token}/deleteMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: bucketId, message_id: chunk.message_id }),
        },
        1
      );
    } catch {
      // Ignore silent purge failures
    }
  }
}

// ==================== SYSTEM & DATA HELPERS ====================
async function getSetting(key, fallback = "") {
  const r = await getDb().execute({ sql: `SELECT value FROM system_settings WHERE key = ?`, args: [key] });
  return r.rows[0] ? String(r.rows[0].value) : fallback;
}

async function setSetting(key, value) {
  await getDb().execute({
    sql: `INSERT INTO system_settings (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [key, String(value)],
  });
}

async function logApiEvent(projectId, action, bytes, statusCode) {
  try {
    await getDb().execute({
      sql: `INSERT INTO api_logs (id, project_id, action, bytes, status_code, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      args: [genId("log"), projectId, action, Math.max(0, Math.floor(bytes || 0)), statusCode, Date.now()],
    });
  } catch {}
}

function mapProject(r) {
  const limit = Number(r.storage_limit_bytes);
  return {
    id: String(r.id),
    dev_id: String(r.dev_id),
    name: String(r.name),
    api_key: String(r.api_key),
    db_public_read: Number(r.db_public_read || 0),
    used_bytes: Number(r.used_bytes || 0),
    db_used_bytes: Number(r.db_used_bytes || 0),
    storage_limit_bytes: Number.isNaN(limit) ? DEFAULT_LIMIT_BYTES : limit,
    is_unlimited: limit < 0,
    is_active: Number(r.is_active ?? 1),
    created_at: Number(r.created_at || 0),
  };
}

async function getSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const payload = verifyJwt(token);
  if (!payload) return null;
  const r = await getDb().execute({
    sql: `SELECT id, name, email, avatar_url, birthday, gender, auth_provider, plan, is_banned FROM developers WHERE id = ?`,
    args: [payload.sub],
  });
  const dev = r.rows[0];
  if (!dev || Number(dev.is_banned) === 1) return null;
  return {
    id: String(dev.id),
    name: String(dev.name),
    email: String(dev.email),
    avatar_url: String(dev.avatar_url || ""),
    birthday: String(dev.birthday || ""),
    gender: String(dev.gender || ""),
    auth_provider: String(dev.auth_provider || "email"),
    plan: String(dev.plan || "free"),
    is_admin: isAdminEmail(dev.email),
  };
}

async function resolveProjectFromApiKey(req, searchParams) {
  const key =
    req.headers["x-api-key"] ||
    searchParams.get("key") ||
    (req.headers.authorization || "").replace(/^Bearer\s+/i, "") ||
    "";
  if (!key) return null;
  const r = await getDb().execute({
    sql: `SELECT p.*, d.is_banned FROM projects p JOIN developers d ON p.dev_id = d.id WHERE p.api_key = ?`,
    args: [String(key).trim()],
  });
  const row = r.rows[0];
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

function formatGoogleBirthday(peopleJson) {
  const list = Array.isArray(peopleJson?.birthdays) ? peopleJson.birthdays : [];
  const item = list.find((b) => b?.date?.year) || list.find((b) => b?.date?.month && b?.date?.day);
  if (!item?.date) return "";
  const d = String(item.date.day || "").padStart(2, "0");
  const m = String(item.date.month || "").padStart(2, "0");
  const y = item.date.year ? String(item.date.year) : "";
  if (d && m && y) return `${d}/${m}/${y}`;
  if (d && m) return `${d}/${m}`;
  return "";
}

function formatGoogleGender(peopleJson) {
  const list = Array.isArray(peopleJson?.genders) ? peopleJson.genders : [];
  const item = list.find((g) => g?.formattedValue || g?.value);
  return item ? String(item.formattedValue || item.value) : "";
}

// ==================== MAIN ROUTER ====================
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

    // ==================== 1. GOOGLE OAUTH LOGIN ====================
    if (route === "auth/google" && method === "GET") {
      const clientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
      const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
      if (!clientId || !clientSecret) {
        return redirectTo(res, "/?auth_error=" + encodeURIComponent("Google Login is not configured yet."));
      }
      const state = crypto.randomBytes(16).toString("hex");
      setCookie(res, OAUTH_STATE_COOKIE, state, 600);

      const redirectUri = `${getAppOrigin(req)}/api/auth/google/callback`;
      const scopes = [
        "openid",
        "email",
        "profile",
        "https://www.googleapis.com/auth/user.birthday.read",
        "https://www.googleapis.com/auth/user.gender.read",
      ].join(" ");

      const authUrl =
        "https://accounts.google.com/o/oauth2/v2/auth?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: scopes,
          access_type: "online",
          prompt: "select_account consent",
          state,
        }).toString();

      return redirectTo(res, authUrl);
    }

    if (route === "auth/google/callback" && method === "GET") {
      const errParam = urlObj.searchParams.get("error");
      if (errParam) {
        return redirectTo(res, "/?auth_error=" + encodeURIComponent("Google sign-in was cancelled."));
      }
      const code = urlObj.searchParams.get("code") || "";
      const state = urlObj.searchParams.get("state") || "";
      const cookies = parseCookies(req);
      if (!code || !state || cookies[OAUTH_STATE_COOKIE] !== state) {
        return redirectTo(res, "/?auth_error=" + encodeURIComponent("Invalid Google login session. Please try again."));
      }
      setCookie(res, OAUTH_STATE_COOKIE, "", 0);

      const clientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
      const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
      const redirectUri = `${getAppOrigin(req)}/api/auth/google/callback`;

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenData.access_token) {
        return redirectTo(res, "/?auth_error=" + encodeURIComponent("Google authentication failed. Check OAuth credentials."));
      }

      // Fetch Name, Gmail, Photo
      const userInfo = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      }).then((r) => r.json());

      if (!userInfo.email) {
        return redirectTo(res, "/?auth_error=" + encodeURIComponent("Could not retrieve Gmail address from Google."));
      }

      // Fetch Birthday & Gender via Google People API (gracefully optional)
      let birthday = "";
      let gender = "";
      try {
        const people = await fetch(
          "https://people.googleapis.com/v1/people/me?personFields=birthdays,genders",
          { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
        ).then((r) => r.json());
        birthday = formatGoogleBirthday(people);
        gender = formatGoogleGender(people);
      } catch {
        // People API optional fallback
      }

      const cleanEmail = String(userInfo.email).trim().toLowerCase();
      const fullName = String(userInfo.name || cleanEmail.split("@")[0]).trim();
      const avatarUrl = String(userInfo.picture || "");
      const now = Date.now();

      const existing = await db.execute({ sql: `SELECT * FROM developers WHERE email = ?`, args: [cleanEmail] });
      let devId = "";

      if (existing.rows[0]) {
        const dev = existing.rows[0];
        if (Number(dev.is_banned) === 1) {
          return redirectTo(res, "/?auth_error=" + encodeURIComponent("Your account has been suspended by administrator."));
        }
        devId = String(dev.id);
        await db.execute({
          sql: `UPDATE developers
                SET name = ?, avatar_url = ?, birthday = CASE WHEN ? != '' THEN ? ELSE birthday END,
                    gender = CASE WHEN ? != '' THEN ? ELSE gender END,
                    auth_provider = 'google', last_login_at = ?
                WHERE id = ?`,
          args: [fullName, avatarUrl, birthday, birthday, gender, gender, now, devId],
        });
      } else {
        devId = genId("dev");
        await db.execute({
          sql: `INSERT INTO developers (id, name, email, password_hash, avatar_url, birthday, gender, auth_provider, plan, is_banned, created_at, last_login_at)
                VALUES (?, ?, ?, '', ?, ?, ?, 'google', 'free', 0, ?, ?)`,
          args: [devId, fullName, cleanEmail, avatarUrl, birthday, gender, now, now],
        });
      }

      setCookie(res, SESSION_COOKIE, signJwt({ sub: devId, email: cleanEmail, name: fullName }), 14 * 86400);
      return redirectTo(res, "/");
    }

    // ==================== 2. EMAIL AUTH ====================
    if (route === "auth/signup" && method === "POST") {
      const { name, email, password, birthday, gender } = await readJsonBody(req);
      if (!name?.trim() || !email?.trim() || !password || password.length < 6) {
        return sendJson(res, 400, { ok: false, error: "Name, valid email, and password (min 6 chars) required." });
      }
      const cleanEmail = email.trim().toLowerCase();
      const exists = await db.execute({ sql: `SELECT id FROM developers WHERE email = ?`, args: [cleanEmail] });
      if (exists.rows.length > 0) return sendJson(res, 409, { ok: false, error: "Email already registered. Please login." });

      const id = genId("dev");
      const hash = await bcrypt.hash(password, 10);
      const now = Date.now();
      await db.execute({
        sql: `INSERT INTO developers (id, name, email, password_hash, avatar_url, birthday, gender, auth_provider, plan, is_banned, created_at, last_login_at)
              VALUES (?, ?, ?, ?, '', ?, ?, 'email', 'free', 0, ?, ?)`,
        args: [id, name.trim(), cleanEmail, hash, String(birthday || "").trim(), String(gender || "").trim(), now, now],
      });
      setCookie(res, SESSION_COOKIE, signJwt({ sub: id, email: cleanEmail, name: name.trim() }), 14 * 86400);
      return sendJson(res, 200, {
        ok: true,
        user: {
          id,
          name: name.trim(),
          email: cleanEmail,
          avatar_url: "",
          birthday: String(birthday || ""),
          gender: String(gender || ""),
          auth_provider: "email",
          plan: "free",
          is_admin: isAdminEmail(cleanEmail),
        },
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
      if (!dev.password_hash) {
        return sendJson(res, 401, { ok: false, error: "This account uses Google Sign-In. Click 'Continue with Google'." });
      }
      const valid = await bcrypt.compare(password, String(dev.password_hash));
      if (!valid) return sendJson(res, 401, { ok: false, error: "Invalid email or password." });

      await db.execute({ sql: `UPDATE developers SET last_login_at = ? WHERE id = ?`, args: [Date.now(), String(dev.id)] });
      setCookie(res, SESSION_COOKIE, signJwt({ sub: String(dev.id), email: cleanEmail, name: String(dev.name) }), 14 * 86400);
      return sendJson(res, 200, {
        ok: true,
        user: {
          id: String(dev.id),
          name: String(dev.name),
          email: cleanEmail,
          avatar_url: String(dev.avatar_url || ""),
          birthday: String(dev.birthday || ""),
          gender: String(dev.gender || ""),
          auth_provider: String(dev.auth_provider || "email"),
          plan: String(dev.plan || "free"),
          is_admin: isAdminEmail(cleanEmail),
        },
      });
    }

    if (route === "auth/logout" && method === "POST") {
      setCookie(res, SESSION_COOKIE, "", 0);
      return sendJson(res, 200, { ok: true });
    }

    if (route === "auth/me" && method === "GET") {
      const user = await getSession(req);
      const maintenance = (await getSetting("maintenance_mode", "false")) === "true";
      const global_notice = await getSetting("global_notice", "");
      const google_enabled = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
      return sendJson(res, 200, { ok: true, user, maintenance, global_notice, google_enabled });
    }

    // ==================== 3. PROJECTS CONSOLE ====================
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
      const initialLimit = user.plan === "unlimited" ? -1 : DEFAULT_LIMIT_BYTES;
      await db.execute({
        sql: `INSERT INTO projects (id, dev_id, name, api_key, storage_mode, db_public_read, used_bytes, db_used_bytes, storage_limit_bytes, is_active, created_at)
              VALUES (?, ?, ?, ?, 'shared', 0, 0, 0, ?, 1, ?)`,
        args: [id, user.id, name.trim(), apiKey, initialLimit, Date.now()],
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
        const newPub = body.db_public_read !== undefined ? (body.db_public_read ? 1 : 0) : proj.db_public_read;
        await db.execute({
          sql: `UPDATE projects SET name = ?, db_public_read = ? WHERE id = ?`,
          args: [newName, newPub, projectId],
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

      if (segments[2] === "logs" && method === "GET") {
        const logs = await db.execute({
          sql: `SELECT * FROM api_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 50`,
          args: [projectId],
        });
        return sendJson(res, 200, { ok: true, logs: logs.rows });
      }
    }

    // ==================== 4. SUPER ADMIN PANEL ====================
    if (segments[0] === "admin") {
      const user = await getSession(req);
      if (!user || !user.is_admin) return sendJson(res, 403, { ok: false, error: "Admin access required." });

      if (segments[1] === "overview" && method === "GET") {
        const devs = await db.execute(
          `SELECT id, name, email, avatar_url, birthday, gender, auth_provider, plan, is_banned, created_at, last_login_at
           FROM developers ORDER BY created_at DESC`
        );
        const projs = await db.execute(
          `SELECT p.id, p.name, p.dev_id, d.email AS dev_email, d.name AS dev_name,
                  p.used_bytes, p.db_used_bytes, p.storage_limit_bytes, p.is_active, p.created_at,
                  (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.status = 'ready') AS file_count,
                  (SELECT COUNT(*) FROM kv_store k WHERE k.project_id = p.id) AS db_keys
           FROM projects p JOIN developers d ON p.dev_id = d.id ORDER BY p.created_at DESC`
        );
        const totals = await db.execute(
          `SELECT (SELECT COUNT(*) FROM files WHERE status = 'ready') AS total_files,
                  (SELECT COALESCE(SUM(used_bytes), 0) FROM projects) AS total_storage,
                  (SELECT COALESCE(SUM(db_used_bytes), 0) FROM projects) AS total_db,
                  (SELECT COUNT(*) FROM kv_store) AS total_nodes`
        );
        const logs = await db.execute(
          `SELECT l.*, p.name AS project_name FROM api_logs l LEFT JOIN projects p ON l.project_id = p.id ORDER BY l.created_at DESC LIMIT 40`
        );

        const t = totals.rows[0] || {};
        return sendJson(res, 200, {
          ok: true,
          maintenance: (await getSetting("maintenance_mode", "false")) === "true",
          global_notice: await getSetting("global_notice", ""),
          stats: {
            total_users: devs.rows.length,
            total_projects: projs.rows.length,
            total_files: Number(t.total_files || 0),
            total_storage_bytes: Number(t.total_storage || 0),
            total_db_bytes: Number(t.total_db || 0),
            total_db_nodes: Number(t.total_nodes || 0),
            active_vault_nodes: getVaultNodes().length,
          },
          developers: devs.rows,
          projects: projs.rows,
          logs: logs.rows,
        });
      }

      if (segments[1] === "maintenance" && method === "POST") {
        const { enabled } = await readJsonBody(req);
        await setSetting("maintenance_mode", enabled ? "true" : "false");
        return sendJson(res, 200, { ok: true, maintenance: Boolean(enabled) });
      }

      if (segments[1] === "notice" && method === "POST") {
        const { notice } = await readJsonBody(req);
        await setSetting("global_notice", String(notice || "").trim());
        return sendJson(res, 200, { ok: true });
      }

      if (segments[1] === "user-update" && method === "POST") {
        const { dev_id, is_banned, plan, apply_unlimited_projects } = await readJsonBody(req);
        if (!dev_id) return sendJson(res, 400, { ok: false, error: "dev_id required." });
        if (typeof is_banned === "boolean") {
          await db.execute({ sql: `UPDATE developers SET is_banned = ? WHERE id = ?`, args: [is_banned ? 1 : 0, dev_id] });
        }
        if (typeof plan === "string" && ["free", "pro", "vip", "unlimited"].includes(plan)) {
          await db.execute({ sql: `UPDATE developers SET plan = ? WHERE id = ?`, args: [plan, dev_id] });
          if (plan === "unlimited" && apply_unlimited_projects) {
            await db.execute({ sql: `UPDATE projects SET storage_limit_bytes = -1 WHERE dev_id = ?`, args: [dev_id] });
          } else if (plan === "free" && apply_unlimited_projects) {
            await db.execute({ sql: `UPDATE projects SET storage_limit_bytes = ? WHERE dev_id = ?`, args: [DEFAULT_LIMIT_BYTES, dev_id] });
          }
        }
        return sendJson(res, 200, { ok: true });
      }

      if (segments[1] === "project-update" && method === "POST") {
        const { project_id, is_active, is_unlimited, limit_gb } = await readJsonBody(req);
        if (!project_id) return sendJson(res, 400, { ok: false, error: "project_id required." });
        if (typeof is_active === "boolean") {
          await db.execute({ sql: `UPDATE projects SET is_active = ? WHERE id = ?`, args: [is_active ? 1 : 0, project_id] });
        }
        if (is_unlimited === true) {
          await db.execute({ sql: `UPDATE projects SET storage_limit_bytes = -1 WHERE id = ?`, args: [project_id] });
        } else if (typeof limit_gb === "number" && limit_gb > 0) {
          await db.execute({
            sql: `UPDATE projects SET storage_limit_bytes = ? WHERE id = ?`,
            args: [Math.floor(limit_gb * 1024 * 1024 * 1024), project_id],
          });
        }
        return sendJson(res, 200, { ok: true });
      }
    }

    // ==================== 5. PUBLIC API (/api/v1/*) ====================
    if (segments[0] === "v1") {
      if ((await getSetting("maintenance_mode", "false")) === "true") {
        const session = await getSession(req);
        if (!session?.is_admin) return sendJson(res, 503, { ok: false, error: "KURMURYA STOREGE is under maintenance." });
      }

      // 5A. STREAM FILE / PRIVACY / DELETE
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
              return sendJson(res, 401, { ok: false, error: "Private file. Valid x-api-key required." });
            }
          }
          const chunks = JSON.parse(String(fileRow.tg_refs_json || "[]")).sort((a, b) => a.part_index - b.part_index);
          if (!chunks.length) return sendJson(res, 404, { ok: false, error: "File stream unavailable." });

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
            const { token } = pickVaultNode(chunk.bot_index);
            const filePath = await vaultResolvePath(token, chunk.file_id);
            const streamRes = await vaultFetch(`https://api.telegram.org/file/bot${token}/${filePath}`, { method: "GET" });
            if (!streamRes.ok || !streamRes.body) throw new Error("Vault chunk read error");
            const reader = streamRes.body.getReader();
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
          await vaultDeleteChunks(chunks);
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

      // 5B. REALTIME-STYLE JSON DATA STORE (/api/v1/db/*)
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

      // 5C. SINGLE UPLOAD
      if (route === "v1/upload" && method === "POST") {
        const { fields, files } = await parseMultipart(req);
        const file = files.file;
        if (!file) return sendJson(res, 400, { ok: false, error: "Missing 'file' field." });
        if (!project.is_unlimited && project.used_bytes + file.buffer.byteLength > project.storage_limit_bytes) {
          return sendJson(res, 413, { ok: false, error: "Storage limit reached. Contact Admin to upgrade quota." });
        }
        const folder = (fields.folder || "/").trim() || "/";
        const isPublic = fields.is_public === "0" ? 0 : 1;
        const ref = await vaultUploadChunk(file.buffer, file.filename, 0);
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

      // 5D. CHUNKED UPLOAD (UNLIMITED SIZE)
      if (route === "v1/upload/init" && method === "POST") {
        const { file_name, mime_type, total_size, folder, is_public } = await readJsonBody(req);
        if (!file_name || !total_size) return sendJson(res, 400, { ok: false, error: "file_name and total_size required." });
        if (!project.is_unlimited && project.used_bytes + Number(total_size) > project.storage_limit_bytes) {
          return sendJson(res, 413, { ok: false, error: "Storage limit reached. Contact Admin to upgrade quota." });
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
        const ref = await vaultUploadChunk(chunk.buffer, partName, partIndex);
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

      // 5E. LIST FILES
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

      // 5F. STATS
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
          is_unlimited: project.is_unlimited,
          db_used_bytes: project.db_used_bytes,
          total_files: Number(fc.rows[0]?.c || 0),
          total_downloads: Number(fc.rows[0]?.dl || 0),
          total_db_nodes: Number(kc.rows[0]?.c || 0),
        });
      }
    }

    return sendJson(res, 404, { ok: false, error: `Endpoint /api/${route} not found.` });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      return sendJson(res, 500, { ok: false, error: "Server busy or unexpected error. Please try again." });
    }
    res.end();
  }
};

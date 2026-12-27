import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import {
  ensureSchema,
  getDb,
  genId,
  genApiKey,
  signJwt,
  verifyJwt,
  encryptSecret,
  isAdminEmail,
  logApiEvent,
  normalizeDbPath,
} from "@/lib/db";
import {
  uploadBufferToTelegram,
  createTelegramProxyStream,
  deleteTelegramChunks,
  testTelegramConnection,
  type TgChunkRef,
} from "@/lib/telegramStorage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const COOKIE_NAME = "km_session";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-api-key, Authorization",
};

function jsonRes(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return NextResponse.json(data, {
    status,
    headers: { ...CORS_HEADERS, ...extraHeaders },
  });
}

async function getSession(req: NextRequest) {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  if (!token) return null;
  const payload = verifyJwt(token);
  if (!payload) return null;
  const db = getDb();
  const res = await db.execute({
    sql: `SELECT id, name, email, plan, is_banned, created_at FROM developers WHERE id = ?`,
    args: [payload.sub],
  });
  const dev = res.rows[0];
  if (!dev || Number(dev.is_banned) === 1) return null;
  return {
    id: String(dev.id),
    name: String(dev.name),
    email: String(dev.email),
    plan: String(dev.plan),
    is_admin: isAdminEmail(String(dev.email)),
  };
}

async function isMaintenanceOn(): Promise<boolean> {
  const db = getDb();
  const res = await db.execute({
    sql: `SELECT value FROM system_settings WHERE key = 'maintenance_mode'`,
    args: [],
  });
  return String(res.rows[0]?.value || "false") === "true";
}

interface ProjectRow {
  id: string;
  dev_id: string;
  name: string;
  api_key: string;
  storage_mode: string;
  custom_tg_token_enc: string | null;
  custom_tg_chat: string | null;
  db_public_read: number;
  used_bytes: number;
  db_used_bytes: number;
  storage_limit_bytes: number;
  is_active: number;
  created_at: number;
}

function mapProject(r: Record<string, unknown>): ProjectRow {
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

async function resolveProjectFromApiKey(req: NextRequest): Promise<ProjectRow | null> {
  const key =
    req.headers.get("x-api-key") ||
    req.nextUrl.searchParams.get("key") ||
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ||
    "";
  if (!key) return null;
  const db = getDb();
  const res = await db.execute({
    sql: `SELECT p.*, d.is_banned FROM projects p JOIN developers d ON p.dev_id = d.id WHERE p.api_key = ?`,
    args: [key.trim()],
  });
  const row = res.rows[0];
  if (!row || Number(row.is_active) === 0 || Number(row.is_banned) === 1) return null;
  return mapProject(row as Record<string, unknown>);
}

// Reconstruct nested Firebase-style JSON tree from flat kv_store rows
function buildNestedTree(rows: Array<{ path: string; value_json: string }>, basePath: string) {
  const exact = rows.find((r) => r.path === basePath);
  const prefix = basePath ? `${basePath}/` : "";
  const children = rows.filter((r) => (prefix ? r.path.startsWith(prefix) : r.path !== ""));

  if (children.length === 0) {
    return exact ? JSON.parse(exact.value_json) : null;
  }

  const root: Record<string, unknown> =
    exact && typeof JSON.parse(exact.value_json) === "object" && JSON.parse(exact.value_json) !== null
      ? JSON.parse(exact.value_json)
      : {};

  for (const child of children) {
    const rel = prefix ? child.path.slice(prefix.length) : child.path;
    const parts = rel.split("/").filter(Boolean);
    let cursor: Record<string, unknown> = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (typeof cursor[seg] !== "object" || cursor[seg] === null || Array.isArray(cursor[seg])) {
        cursor[seg] = {};
      }
      cursor = cursor[seg] as Record<string, unknown>;
    }
    const lastKey = parts[parts.length - 1];
    if (lastKey) {
      cursor[lastKey] = JSON.parse(child.value_json);
    }
  }
  return root;
}

async function handleRequest(
  req: NextRequest,
  context: { params: Promise<{ path?: string[] }> | { path?: string[] } }
) {
  if (req.method === "OPTIONS") {
    return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    await ensureSchema();
    const resolved = await Promise.resolve(context.params);
    const segments = resolved.path || [];
    const route = segments.join("/");
    const db = getDb();

    // ==================== 1. AUTH ROUTES ====================
    if (route === "auth/signup" && req.method === "POST") {
      const { name, email, password } = (await req.json()) as {
        name?: string;
        email?: string;
        password?: string;
      };
      if (!name?.trim() || !email?.trim() || !password || password.length < 6) {
        return jsonRes({ ok: false, error: "Name, valid email, and password (min 6 chars) required." }, 400);
      }
      const cleanEmail = email.trim().toLowerCase();
      const existing = await db.execute({
        sql: `SELECT id FROM developers WHERE email = ?`,
        args: [cleanEmail],
      });
      if (existing.rows.length > 0) {
        return jsonRes({ ok: false, error: "Email already registered. Please login." }, 409);
      }
      const id = genId("dev");
      const hash = await bcrypt.hash(password, 10);
      await db.execute({
        sql: `INSERT INTO developers (id, name, email, password_hash, plan, is_banned, created_at)
              VALUES (?, ?, ?, ?, 'free', 0, ?)`,
        args: [id, name.trim(), cleanEmail, hash, Date.now()],
      });
      const token = signJwt({ sub: id, email: cleanEmail, name: name.trim() });
      const res = jsonRes({
        ok: true,
        user: { id, name: name.trim(), email: cleanEmail, plan: "free", is_admin: isAdminEmail(cleanEmail) },
      });
      res.cookies.set(COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
        maxAge: 7 * 86400,
      });
      return res;
    }

    if (route === "auth/login" && req.method === "POST") {
      const { email, password } = (await req.json()) as { email?: string; password?: string };
      if (!email || !password) {
        return jsonRes({ ok: false, error: "Email and password required." }, 400);
      }
      const cleanEmail = email.trim().toLowerCase();
      const resDb = await db.execute({
        sql: `SELECT * FROM developers WHERE email = ?`,
        args: [cleanEmail],
      });
      const dev = resDb.rows[0];
      if (!dev) return jsonRes({ ok: false, error: "Invalid email or password." }, 401);
      if (Number(dev.is_banned) === 1) {
        return jsonRes({ ok: false, error: "Account suspended by administrator." }, 403);
      }
      const valid = await bcrypt.compare(password, String(dev.password_hash));
      if (!valid) return jsonRes({ ok: false, error: "Invalid email or password." }, 401);

      const token = signJwt({
        sub: String(dev.id),
        email: cleanEmail,
        name: String(dev.name),
      });
      const res = jsonRes({
        ok: true,
        user: {
          id: String(dev.id),
          name: String(dev.name),
          email: cleanEmail,
          plan: String(dev.plan),
          is_admin: isAdminEmail(cleanEmail),
        },
      });
      res.cookies.set(COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
        maxAge: 7 * 86400,
      });
      return res;
    }

    if (route === "auth/logout" && req.method === "POST") {
      const res = jsonRes({ ok: true });
      res.cookies.set(COOKIE_NAME, "", { httpOnly: true, path: "/", maxAge: 0 });
      return res;
    }

    if (route === "auth/me" && req.method === "GET") {
      const user = await getSession(req);
      const maintenance = await isMaintenanceOn();
      return jsonRes({ ok: true, user, maintenance });
    }

    // ==================== 2. PROJECTS CONSOLE ROUTES ====================
    if (route === "projects" && req.method === "GET") {
      const user = await getSession(req);
      if (!user) return jsonRes({ ok: false, error: "Unauthorized" }, 401);
      const rows = await db.execute({
        sql: `SELECT p.*,
                (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.status = 'ready') AS file_count,
                (SELECT COUNT(*) FROM kv_store k WHERE k.project_id = p.id) AS db_keys_count
              FROM projects p WHERE p.dev_id = ? ORDER BY p.created_at DESC`,
        args: [user.id],
      });
      const projects = rows.rows.map((r) => ({
        ...mapProject(r as Record<string, unknown>),
        custom_tg_token_enc: undefined,
        has_custom_tg: Boolean(r.custom_tg_token_enc),
        file_count: Number(r.file_count || 0),
        db_keys_count: Number(r.db_keys_count || 0),
      }));
      return jsonRes({ ok: true, projects });
    }

    if (route === "projects" && req.method === "POST") {
      const user = await getSession(req);
      if (!user) return jsonRes({ ok: false, error: "Unauthorized" }, 401);
      const { name } = (await req.json()) as { name?: string };
      if (!name?.trim()) return jsonRes({ ok: false, error: "Project name is required." }, 400);
      const id = genId("prj");
      const apiKey = genApiKey();
      const limitBytes = 5 * 1024 * 1024 * 1024; // 5 GB default quota
      await db.execute({
        sql: `INSERT INTO projects (id, dev_id, name, api_key, storage_mode, db_public_read, used_bytes, db_used_bytes, storage_limit_bytes, is_active, created_at)
              VALUES (?, ?, ?, ?, 'shared', 0, 0, 0, ?, 1, ?)`,
        args: [id, user.id, name.trim(), apiKey, limitBytes, Date.now()],
      });
      return jsonRes({ ok: true, id, api_key: apiKey });
    }

    if (segments[0] === "projects" && segments[1]) {
      const user = await getSession(req);
      if (!user) return jsonRes({ ok: false, error: "Unauthorized" }, 401);
      const projectId = segments[1];
      const pRes = await db.execute({
        sql: `SELECT * FROM projects WHERE id = ? AND dev_id = ?`,
        args: [projectId, user.id],
      });
      if (!pRes.rows[0]) return jsonRes({ ok: false, error: "Project not found." }, 404);
      const proj = mapProject(pRes.rows[0] as Record<string, unknown>);

      if (segments.length === 2 && req.method === "PATCH") {
        const body = (await req.json()) as {
          name?: string;
          storage_mode?: string;
          custom_tg_token?: string;
          custom_tg_chat?: string;
          db_public_read?: boolean;
        };
        const newName = body.name?.trim() || proj.name;
        const newMode = body.storage_mode === "custom" ? "custom" : "shared";
        const newTokenEnc = body.custom_tg_token?.trim()
          ? encryptSecret(body.custom_tg_token.trim())
          : proj.custom_tg_token_enc;
        const newChat =
          body.custom_tg_chat !== undefined ? body.custom_tg_chat.trim() : proj.custom_tg_chat;
        const newPubRead =
          body.db_public_read !== undefined ? (body.db_public_read ? 1 : 0) : proj.db_public_read;

        await db.execute({
          sql: `UPDATE projects SET name = ?, storage_mode = ?, custom_tg_token_enc = ?, custom_tg_chat = ?, db_public_read = ? WHERE id = ?`,
          args: [newName, newMode, newTokenEnc, newChat, newPubRead, projectId],
        });
        return jsonRes({ ok: true });
      }

      if (segments.length === 2 && req.method === "DELETE") {
        await db.execute({ sql: `DELETE FROM kv_store WHERE project_id = ?`, args: [projectId] });
        await db.execute({ sql: `DELETE FROM files WHERE project_id = ?`, args: [projectId] });
        await db.execute({ sql: `DELETE FROM api_logs WHERE project_id = ?`, args: [projectId] });
        await db.execute({ sql: `DELETE FROM projects WHERE id = ?`, args: [projectId] });
        return jsonRes({ ok: true });
      }

      if (segments[2] === "regen-key" && req.method === "POST") {
        const newKey = genApiKey();
        await db.execute({
          sql: `UPDATE projects SET api_key = ? WHERE id = ?`,
          args: [newKey, projectId],
        });
        return jsonRes({ ok: true, api_key: newKey });
      }

      if (segments[2] === "test-tg" && req.method === "POST") {
        const { token, chat_id } = (await req.json()) as { token?: string; chat_id?: string };
        if (!token || !chat_id) {
          return jsonRes({ ok: false, error: "Bot token and Channel ID required." }, 400);
        }
        const test = await testTelegramConnection(token.trim(), chat_id.trim());
        return jsonRes(test, test.ok ? 200 : 400);
      }

      if (segments[2] === "logs" && req.method === "GET") {
        const logs = await db.execute({
          sql: `SELECT * FROM api_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 50`,
          args: [projectId],
        });
        return jsonRes({ ok: true, logs: logs.rows });
      }
    }

    // ==================== 3. SUPER ADMIN PANEL ROUTES ====================
    if (segments[0] === "admin") {
      const user = await getSession(req);
      if (!user || !user.is_admin) {
        return jsonRes({ ok: false, error: "Admin access required." }, 403);
      }

      if (segments[1] === "overview" && req.method === "GET") {
        const devs = await db.execute(
          `SELECT id, name, email, plan, is_banned, created_at FROM developers ORDER BY created_at DESC`
        );
        const projs = await db.execute(
          `SELECT p.id, p.name, p.dev_id, d.email AS dev_email, p.storage_mode, p.used_bytes, p.db_used_bytes, p.storage_limit_bytes, p.is_active, p.created_at,
                  (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.status = 'ready') AS file_count,
                  (SELECT COUNT(*) FROM kv_store k WHERE k.project_id = p.id) AS db_keys
           FROM projects p JOIN developers d ON p.dev_id = d.id ORDER BY p.created_at DESC`
        );
        const logs = await db.execute(
          `SELECT l.*, p.name AS project_name FROM api_logs l LEFT JOIN projects p ON l.project_id = p.id ORDER BY l.created_at DESC LIMIT 60`
        );
        const maintenance = await isMaintenanceOn();
        const botCount = (process.env.TG_BOT_TOKENS || "").split(",").filter((s) => s.trim()).length;
        return jsonRes({
          ok: true,
          maintenance,
          bot_pool_count: botCount,
          developers: devs.rows,
          projects: projs.rows,
          logs: logs.rows,
        });
      }

      if (segments[1] === "maintenance" && req.method === "POST") {
        const { enabled } = (await req.json()) as { enabled?: boolean };
        await db.execute({
          sql: `INSERT INTO system_settings (key, value) VALUES ('maintenance_mode', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          args: [enabled ? "true" : "false"],
        });
        return jsonRes({ ok: true, maintenance: Boolean(enabled) });
      }

      if (segments[1] === "user-status" && req.method === "POST") {
        const { dev_id, is_banned } = (await req.json()) as { dev_id: string; is_banned: boolean };
        await db.execute({
          sql: `UPDATE developers SET is_banned = ? WHERE id = ?`,
          args: [is_banned ? 1 : 0, dev_id],
        });
        return jsonRes({ ok: true });
      }

      if (segments[1] === "project-update" && req.method === "POST") {
        const { project_id, is_active, limit_gb } = (await req.json()) as {
          project_id: string;
          is_active?: boolean;
          limit_gb?: number;
        };
        if (typeof is_active === "boolean") {
          await db.execute({
            sql: `UPDATE projects SET is_active = ? WHERE id = ?`,
            args: [is_active ? 1 : 0, project_id],
          });
        }
        if (typeof limit_gb === "number" && limit_gb > 0) {
          await db.execute({
            sql: `UPDATE projects SET storage_limit_bytes = ? WHERE id = ?`,
            args: [Math.floor(limit_gb * 1024 * 1024 * 1024), project_id],
          });
        }
        return jsonRes({ ok: true });
      }
    }

    // ==================== 4. PUBLIC BaaS API (/api/v1/*) ====================
    if (segments[0] === "v1") {
      if (await isMaintenanceOn()) {
        const session = await getSession(req);
        if (!session?.is_admin) {
          return jsonRes({ ok: false, error: "Platform is under scheduled maintenance." }, 503);
        }
      }

      // ---- 4A. SECURE FILE STREAMING PROXY & DELETE (/api/v1/file/[file_id]) ----
      if (segments[1] === "file" && segments[2]) {
        const fileId = segments[2];
        const fRes = await db.execute({
          sql: `SELECT * FROM files WHERE id = ?`,
          args: [fileId],
        });
        const fileRow = fRes.rows[0];
        if (!fileRow) return jsonRes({ ok: false, error: "File not found." }, 404);

        const pRes = await db.execute({
          sql: `SELECT * FROM projects WHERE id = ?`,
          args: [String(fileRow.project_id)],
        });
        if (!pRes.rows[0]) return jsonRes({ ok: false, error: "Project not found." }, 404);
        const proj = mapProject(pRes.rows[0] as Record<string, unknown>);

        if (req.method === "GET") {
          if (Number(fileRow.is_public) === 0) {
            const apiProj = await resolveProjectFromApiKey(req);
            const session = await getSession(req);
            const allowed = apiProj?.id === proj.id || session?.id === proj.dev_id;
            if (!allowed) return jsonRes({ ok: false, error: "Private file. Valid API key required." }, 401);
          }

          const chunks = JSON.parse(String(fileRow.tg_refs_json || "[]")) as TgChunkRef[];
          if (!chunks.length) return jsonRes({ ok: false, error: "File chunks missing." }, 404);

          const stream = createTelegramProxyStream(proj, chunks);
          const fileSize = Number(fileRow.file_size || 0);
          const fileName = String(fileRow.file_name || "download");
          const mimeType = String(fileRow.mime_type || "application/octet-stream");
          const downloadParam = req.nextUrl.searchParams.get("download");

          await db.execute({
            sql: `UPDATE files SET downloads_count = downloads_count + 1 WHERE id = ?`,
            args: [fileId],
          });
          await logApiEvent(proj.id, "file_download", fileSize, 200);

          return new NextResponse(stream, {
            status: 200,
            headers: {
              ...CORS_HEADERS,
              "Content-Type": mimeType,
              ...(fileSize > 0 ? { "Content-Length": String(fileSize) } : {}),
              "Content-Disposition": `${downloadParam === "1" ? "attachment" : "inline"}; filename="${fileName.replace(/"/g, "")}"`,
              "Cache-Control": "public, max-age=3600",
            },
          });
        }

        if (req.method === "PATCH") {
          const apiProj = await resolveProjectFromApiKey(req);
          const session = await getSession(req);
          if (apiProj?.id !== proj.id && session?.id !== proj.dev_id) {
            return jsonRes({ ok: false, error: "Unauthorized" }, 401);
          }
          const { is_public } = (await req.json()) as { is_public?: boolean };
          await db.execute({
            sql: `UPDATE files SET is_public = ? WHERE id = ?`,
            args: [is_public ? 1 : 0, fileId],
          });
          return jsonRes({ ok: true, is_public: Boolean(is_public) });
        }

        if (req.method === "DELETE") {
          const apiProj = await resolveProjectFromApiKey(req);
          const session = await getSession(req);
          if (apiProj?.id !== proj.id && session?.id !== proj.dev_id) {
            return jsonRes({ ok: false, error: "Unauthorized" }, 401);
          }
          const chunks = JSON.parse(String(fileRow.tg_refs_json || "[]")) as TgChunkRef[];
          await deleteTelegramChunks(proj, chunks);
          await db.execute({ sql: `DELETE FROM files WHERE id = ?`, args: [fileId] });
          await db.execute({
            sql: `UPDATE projects SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?`,
            args: [Number(fileRow.file_size || 0), proj.id],
          });
          await logApiEvent(proj.id, "file_delete", Number(fileRow.file_size || 0), 200);
          return jsonRes({ ok: true, deleted: fileId });
        }
      }

      // ---- AUTHENTICATE PROJECT FOR ALL OTHER /api/v1/* ROUTES ----
      let project = await resolveProjectFromApiKey(req);
      // Allow public GET on DB if ?project=prj_xxx is provided and db_public_read = 1
      if (!project && segments[1] === "db" && req.method === "GET") {
        const pid = req.nextUrl.searchParams.get("project");
        if (pid) {
          const pr = await db.execute({ sql: `SELECT * FROM projects WHERE id = ?`, args: [pid] });
          if (pr.rows[0] && Number(pr.rows[0].db_public_read) === 1) {
            project = mapProject(pr.rows[0] as Record<string, unknown>);
          }
        }
      }
      if (!project) {
        return jsonRes({ ok: false, error: "Invalid or missing x-api-key header." }, 401);
      }

      // ---- 4B. FIREBASE-STYLE JSON DATA STORE (/api/v1/db/[...path]) ----
      if (segments[1] === "db") {
        const dbPath = normalizeDbPath(segments.slice(2).join("/"));

        if (req.method === "GET") {
          const rowsRes = dbPath
            ? await db.execute({
                sql: `SELECT path, value_json, updated_at FROM kv_store WHERE project_id = ? AND (path = ? OR path LIKE ?)`,
                args: [project.id, dbPath, `${dbPath}/%`],
              })
            : await db.execute({
                sql: `SELECT path, value_json, updated_at FROM kv_store WHERE project_id = ? ORDER BY path ASC`,
                args: [project.id],
              });

          const rawMode = req.nextUrl.searchParams.get("flat") === "1";
          if (rawMode) {
            return jsonRes({
              ok: true,
              items: rowsRes.rows.map((r) => ({
                path: String(r.path),
                value: JSON.parse(String(r.value_json)),
                updated_at: Number(r.updated_at),
              })),
            });
          }

          const tree = buildNestedTree(
            rowsRes.rows.map((r) => ({
              path: String(r.path),
              value_json: String(r.value_json),
            })),
            dbPath
          );
          await logApiEvent(project.id, `db_read:${dbPath || "/"}`, 0, 200);
          return jsonRes({ ok: true, path: `/${dbPath}`, data: tree });
        }

        if (req.method === "PUT" || req.method === "POST") {
          const body = await req.json();
          const finalPath =
            req.method === "POST"
              ? normalizeDbPath(`${dbPath}/${genId("rec")}`)
              : dbPath;
          if (!finalPath) {
            return jsonRes({ ok: false, error: "Specify a node path, e.g. /api/v1/db/users/u1" }, 400);
          }
          const serialized = JSON.stringify(body);
          const bytes = Buffer.byteLength(serialized, "utf8");
          const now = Date.now();

          await db.execute({
            sql: `INSERT INTO kv_store (id, project_id, path, value_json, size_bytes, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(project_id, path) DO UPDATE SET
                    value_json = excluded.value_json,
                    size_bytes = excluded.size_bytes,
                    updated_at = excluded.updated_at`,
            args: [genId("kv"), project.id, finalPath, serialized, bytes, now],
          });

          await db.execute({
            sql: `UPDATE projects SET db_used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM kv_store WHERE project_id = ?) WHERE id = ?`,
            args: [project.id, project.id],
          });
          await logApiEvent(project.id, `db_write:${finalPath}`, bytes, 200);
          return jsonRes({ ok: true, path: `/${finalPath}`, data: body, bytes });
        }

        if (req.method === "PATCH") {
          if (!dbPath) return jsonRes({ ok: false, error: "Path required for PATCH." }, 400);
          const patchData = (await req.json()) as Record<string, unknown>;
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
                  ON CONFLICT(project_id, path) DO UPDATE SET
                    value_json = excluded.value_json,
                    size_bytes = excluded.size_bytes,
                    updated_at = excluded.updated_at`,
            args: [genId("kv"), project.id, dbPath, serialized, bytes, Date.now()],
          });
          await db.execute({
            sql: `UPDATE projects SET db_used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM kv_store WHERE project_id = ?) WHERE id = ?`,
            args: [project.id, project.id],
          });
          await logApiEvent(project.id, `db_patch:${dbPath}`, bytes, 200);
          return jsonRes({ ok: true, path: `/${dbPath}`, data: merged });
        }

        if (req.method === "DELETE") {
          if (!dbPath) return jsonRes({ ok: false, error: "Path required for DELETE." }, 400);
          await db.execute({
            sql: `DELETE FROM kv_store WHERE project_id = ? AND (path = ? OR path LIKE ?)`,
            args: [project.id, dbPath, `${dbPath}/%`],
          });
          await db.execute({
            sql: `UPDATE projects SET db_used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM kv_store WHERE project_id = ?) WHERE id = ?`,
            args: [project.id, project.id],
          });
          await logApiEvent(project.id, `db_delete:${dbPath}`, 0, 200);
          return jsonRes({ ok: true, deleted: `/${dbPath}` });
        }
      }

      // ---- 4C. SINGLE FILE UPLOAD (<= 4 MB) ----
      if (route === "v1/upload" && req.method === "POST") {
        const form = await req.formData();
        const file = form.get("file") as File | null;
        if (!file) return jsonRes({ ok: false, error: "Missing 'file' field in multipart/form-data." }, 400);

        const folder = String(form.get("folder") || "/").trim() || "/";
        const isPublic = String(form.get("is_public") ?? "1") === "0" ? 0 : 1;
        const arrayBuf = await file.arrayBuffer();
        const bytes = new Uint8Array(arrayBuf);

        if (project.used_bytes + bytes.byteLength > project.storage_limit_bytes) {
          return jsonRes({ ok: false, error: "Project storage quota exceeded." }, 413);
        }

        const chunkRef = await uploadBufferToTelegram(project, bytes, file.name, 0);
        const fileId = genId("fil");

        await db.execute({
          sql: `INSERT INTO files (id, project_id, folder_path, file_name, mime_type, file_size, storage_mode, tg_refs_json, is_public, downloads_count, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'single', ?, ?, 0, 'ready', ?)`,
          args: [
            fileId,
            project.id,
            folder,
            file.name,
            file.type || "application/octet-stream",
            bytes.byteLength,
            JSON.stringify([chunkRef]),
            isPublic,
            Date.now(),
          ],
        });
        await db.execute({
          sql: `UPDATE projects SET used_bytes = used_bytes + ? WHERE id = ?`,
          args: [bytes.byteLength, project.id],
        });
        await logApiEvent(project.id, "upload_single", bytes.byteLength, 200);

        const origin = process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin;
        return jsonRes({
          ok: true,
          file_id: fileId,
          file_name: file.name,
          size: bytes.byteLength,
          mime_type: file.type || "application/octet-stream",
          url: `${origin}/api/v1/file/${fileId}`,
        });
      }

      // ---- 4D. CHUNKED UPLOAD INIT / CHUNK / COMPLETE (> 4 MB, UNLIMITED SIZE) ----
      if (route === "v1/upload/init" && req.method === "POST") {
        const { file_name, mime_type, total_size, folder, is_public } = (await req.json()) as {
          file_name?: string;
          mime_type?: string;
          total_size?: number;
          folder?: string;
          is_public?: boolean;
        };
        if (!file_name || !total_size) {
          return jsonRes({ ok: false, error: "file_name and total_size are required." }, 400);
        }
        if (project.used_bytes + total_size > project.storage_limit_bytes) {
          return jsonRes({ ok: false, error: "Project storage quota exceeded." }, 413);
        }
        const uploadId = genId("fil");
        await db.execute({
          sql: `INSERT INTO files (id, project_id, folder_path, file_name, mime_type, file_size, storage_mode, tg_refs_json, is_public, downloads_count, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'chunked', '[]', ?, 0, 'uploading', ?)`,
          args: [
            uploadId,
            project.id,
            folder || "/",
            file_name,
            mime_type || "application/octet-stream",
            total_size,
            is_public === false ? 0 : 1,
            Date.now(),
          ],
        });
        return jsonRes({ ok: true, upload_id: uploadId });
      }

      if (route === "v1/upload/chunk" && req.method === "POST") {
        const form = await req.formData();
        const uploadId = String(form.get("upload_id") || "");
        const partIndex = Number(form.get("part_index") ?? 0);
        const totalParts = Number(form.get("total_parts") ?? 1);
        const chunkFile = form.get("chunk") as File | null;

        if (!uploadId || !chunkFile) {
          return jsonRes({ ok: false, error: "upload_id and chunk file are required." }, 400);
        }
        const fRes = await db.execute({
          sql: `SELECT * FROM files WHERE id = ? AND project_id = ?`,
          args: [uploadId, project.id],
        });
        const row = fRes.rows[0];
        if (!row) return jsonRes({ ok: false, error: "Upload session not found." }, 404);

        const bytes = new Uint8Array(await chunkFile.arrayBuffer());
        const partName = `${String(row.file_name)}.part${partIndex + 1}of${totalParts}`;
        const chunkRef = await uploadBufferToTelegram(project, bytes, partName, partIndex);

        const existingRefs = JSON.parse(String(row.tg_refs_json || "[]")) as TgChunkRef[];
        const filtered = existingRefs.filter((c) => c.part_index !== partIndex);
        filtered.push(chunkRef);
        filtered.sort((a, b) => a.part_index - b.part_index);

        await db.execute({
          sql: `UPDATE files SET tg_refs_json = ? WHERE id = ?`,
          args: [JSON.stringify(filtered), uploadId],
        });
        return jsonRes({ ok: true, part_index: partIndex, received_bytes: bytes.byteLength });
      }

      if (route === "v1/upload/complete" && req.method === "POST") {
        const { upload_id } = (await req.json()) as { upload_id?: string };
        if (!upload_id) return jsonRes({ ok: false, error: "upload_id required." }, 400);

        const fRes = await db.execute({
          sql: `SELECT * FROM files WHERE id = ? AND project_id = ?`,
          args: [upload_id, project.id],
        });
        const row = fRes.rows[0];
        if (!row) return jsonRes({ ok: false, error: "Upload session not found." }, 404);

        const refs = JSON.parse(String(row.tg_refs_json || "[]")) as TgChunkRef[];
        const actualSize = refs.reduce((acc, c) => acc + c.size, 0);

        await db.execute({
          sql: `UPDATE files SET status = 'ready', file_size = ? WHERE id = ?`,
          args: [actualSize, upload_id],
        });
        await db.execute({
          sql: `UPDATE projects SET used_bytes = used_bytes + ? WHERE id = ?`,
          args: [actualSize, project.id],
        });
        await logApiEvent(project.id, "upload_chunked_complete", actualSize, 200);

        const origin = process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin;
        return jsonRes({
          ok: true,
          file_id: upload_id,
          file_name: String(row.file_name),
          size: actualSize,
          chunks: refs.length,
          url: `${origin}/api/v1/file/${upload_id}`,
        });
      }

      // ---- 4E. LIST FILES (/api/v1/files) ----
      if (route === "v1/files" && req.method === "GET") {
        const folder = req.nextUrl.searchParams.get("folder");
        const search = req.nextUrl.searchParams.get("search")?.trim().toLowerCase() || "";
        const type = req.nextUrl.searchParams.get("type") || "all";
        const limit = Math.min(100, Math.max(1, Number(req.nextUrl.searchParams.get("limit") || 50)));

        const res = await db.execute({
          sql: `SELECT id, folder_path, file_name, mime_type, file_size, storage_mode, is_public, downloads_count, created_at
                FROM files WHERE project_id = ? AND status = 'ready' ORDER BY created_at DESC LIMIT ?`,
          args: [project.id, limit],
        });

        const origin = process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin;
        let files = res.rows.map((r) => ({
          id: String(r.id),
          folder_path: String(r.folder_path),
          file_name: String(r.file_name),
          mime_type: String(r.mime_type),
          file_size: Number(r.file_size),
          storage_mode: String(r.storage_mode),
          is_public: Number(r.is_public) === 1,
          downloads_count: Number(r.downloads_count),
          created_at: Number(r.created_at),
          url: `${origin}/api/v1/file/${String(r.id)}`,
        }));

        if (folder && folder !== "*") {
          files = files.filter((f) => f.folder_path === folder);
        }
        if (search) {
          files = files.filter((f) => f.file_name.toLowerCase().includes(search));
        }
        if (type === "image") files = files.filter((f) => f.mime_type.startsWith("image/"));
        if (type === "video") files = files.filter((f) => f.mime_type.startsWith("video/"));
        if (type === "docs") {
          files = files.filter(
            (f) => !f.mime_type.startsWith("image/") && !f.mime_type.startsWith("video/")
          );
        }

        return jsonRes({ ok: true, count: files.length, files });
      }

      // ---- 4F. PROJECT STATS (/api/v1/stats) ----
      if (route === "v1/stats" && req.method === "GET") {
        const fCount = await db.execute({
          sql: `SELECT COUNT(*) AS c, COALESCE(SUM(downloads_count), 0) AS dl FROM files WHERE project_id = ? AND status = 'ready'`,
          args: [project.id],
        });
        const kCount = await db.execute({
          sql: `SELECT COUNT(*) AS c FROM kv_store WHERE project_id = ?`,
          args: [project.id],
        });
        return jsonRes({
          ok: true,
          project_id: project.id,
          name: project.name,
          storage_used_bytes: project.used_bytes,
          storage_limit_bytes: project.storage_limit_bytes,
          db_used_bytes: project.db_used_bytes,
          total_files: Number(fCount.rows[0]?.c || 0),
          total_downloads: Number(fCount.rows[0]?.dl || 0),
          total_db_nodes: Number(kCount.rows[0]?.c || 0),
        });
      }
    }

    return jsonRes({ ok: false, error: `Route /api/${route} not found.` }, 404);
  } catch (err) {
    console.error("API Error:", err);
    return jsonRes(
      { ok: false, error: err instanceof Error ? err.message : "Internal Server Error" },
      500
    );
  }
}

export const GET = handleRequest;
export const POST = handleRequest;
export const PUT = handleRequest;
export const PATCH = handleRequest;
export const DELETE = handleRequest;
export const OPTIONS = handleRequest;

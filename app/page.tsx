"use client";

import React, { useState, useEffect, useCallback } from "react";
import {
  Database,
  HardDrive,
  Key,
  Shield,
  Terminal,
  Upload,
  Trash2,
  Copy,
  Check,
  LogOut,
  Plus,
  RefreshCw,
  Lock,
  Unlock,
  Eye,
  Activity,
  Zap,
  Settings,
  Users,
  Ban,
  Power,
  X,
  ArrowLeft,
  FileText,
  Image as ImageIcon,
  Film,
  Search,
} from "lucide-react";

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks (bypasses Vercel 4.5MB & Telegram 20MB limits)

interface User {
  id: string;
  name: string;
  email: string;
  plan: string;
  is_admin: boolean;
}

interface Project {
  id: string;
  name: string;
  api_key: string;
  storage_mode: string;
  has_custom_tg?: boolean;
  custom_tg_chat?: string | null;
  db_public_read: number;
  used_bytes: number;
  db_used_bytes: number;
  storage_limit_bytes: number;
  is_active: number;
  file_count: number;
  db_keys_count: number;
  created_at: number;
}

interface CloudFile {
  id: string;
  folder_path: string;
  file_name: string;
  mime_type: string;
  file_size: number;
  storage_mode: string;
  is_public: boolean;
  downloads_count: number;
  created_at: number;
  url: string;
}

interface DbNode {
  path: string;
  value: unknown;
  updated_at: number;
}

interface ApiLog {
  id: string;
  project_id: string;
  project_name?: string;
  action: string;
  bytes: number;
  status_code: number;
  created_at: number;
}

function fmtBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

export default function KurmuryaTeleCloudApp() {
  const [user, setUser] = useState<User | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [view, setView] = useState<"landing" | "auth" | "dashboard" | "project" | "admin">("landing");
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");

  // Auth form
  const [authName, setAuthName] = useState("");
  const [authEmail, setAuthEmail] = useState("");
  const [authPass, setAuthPass] = useState("");
  const [authErr, setAuthErr] = useState("");
  const [busy, setBusy] = useState(false);

  // Projects
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProj, setActiveProj] = useState<Project | null>(null);
  const [newProjName, setNewProjName] = useState("");
  const [showNewProj, setShowNewProj] = useState(false);

  // Project Console Tabs
  const [tab, setTab] = useState<"database" | "storage" | "keys" | "sdk" | "logs">("database");
  const [sdkLang, setSdkLang] = useState<"android" | "js" | "curl">("android");
  const [copiedId, setCopiedId] = useState("");
  const [toast, setToast] = useState("");

  // Database Tab state
  const [dbNodes, setDbNodes] = useState<DbNode[]>([]);
  const [dbPathInput, setDbPathInput] = useState("users/user_1");
  const [dbJsonInput, setDbJsonInput] = useState('{\n  "name": "Kunal",\n  "coins": 500,\n  "vip": true\n}');
  const [dbLoading, setDbLoading] = useState(false);

  // Storage Tab state
  const [files, setFiles] = useState<CloudFile[]>([]);
  const [fileSearch, setFileSearch] = useState("");
  const [fileTypeFilter, setFileTypeFilter] = useState("all");
  const [uploadFolder, setUploadFolder] = useState("/");
  const [uploadPublic, setUploadPublic] = useState(true);
  const [uploadProgress, setUploadProgress] = useState<{
    active: boolean;
    name: string;
    pct: number;
    loaded: number;
    total: number;
    speed: string;
  } | null>(null);
  const [previewFile, setPreviewFile] = useState<CloudFile | null>(null);

  // Settings Tab state
  const [showFullKey, setShowFullKey] = useState(false);
  const [byoMode, setByoMode] = useState<"shared" | "custom">("shared");
  const [byoToken, setByoToken] = useState("");
  const [byoChat, setByoChat] = useState("");
  const [byoStatus, setByoStatus] = useState("");

  // Logs Tab
  const [projLogs, setProjLogs] = useState<ApiLog[]>([]);

  // Admin Panel state
  const [adminData, setAdminData] = useState<{
    maintenance: boolean;
    bot_pool_count: number;
    developers: Array<{ id: string; name: string; email: string; plan: string; is_banned: number; created_at: number }>;
    projects: Array<{
      id: string;
      name: string;
      dev_email: string;
      storage_mode: string;
      used_bytes: number;
      db_used_bytes: number;
      storage_limit_bytes: number;
      is_active: number;
      file_count: number;
      db_keys: number;
    }>;
    logs: ApiLog[];
  } | null>(null);

  const originUrl =
    typeof window !== "undefined" ? window.location.origin : "https://kurmurya.vercel.app";

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3200);
  };

  const copyText = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    notify("Copied to clipboard!");
    setTimeout(() => setCopiedId(""), 1800);
  };

  const loadProjects = useCallback(async () => {
    const res = await fetch("/api/projects");
    const data = await res.json();
    if (data.ok) {
      setProjects(data.projects);
      setActiveProj((prev) =>
        prev ? data.projects.find((p: Project) => p.id === prev.id) || prev : null
      );
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/auth/me");
        const data = await res.json();
        if (data.user) {
          setUser(data.user);
          setView("dashboard");
          await loadProjects();
        }
      } finally {
        setLoadingAuth(false);
      }
    })();
  }, [loadProjects]);

  const loadDatabase = useCallback(async (proj: Project) => {
    setDbLoading(true);
    try {
      const res = await fetch("/api/v1/db?flat=1", {
        headers: { "x-api-key": proj.api_key },
      });
      const data = await res.json();
      if (data.ok) setDbNodes(data.items || []);
    } finally {
      setDbLoading(false);
    }
  }, []);

  const loadFiles = useCallback(
    async (proj: Project) => {
      const q = new URLSearchParams({
        type: fileTypeFilter,
        ...(fileSearch ? { search: fileSearch } : {}),
      });
      const res = await fetch(`/api/v1/files?${q.toString()}`, {
        headers: { "x-api-key": proj.api_key },
      });
      const data = await res.json();
      if (data.ok) setFiles(data.files || []);
    },
    [fileSearch, fileTypeFilter]
  );

  const loadLogs = useCallback(async (proj: Project) => {
    const res = await fetch(`/api/projects/${proj.id}/logs`);
    const data = await res.json();
    if (data.ok) setProjLogs(data.logs || []);
  }, []);

  const loadAdmin = useCallback(async () => {
    const res = await fetch("/api/admin/overview");
    const data = await res.json();
    if (data.ok) setAdminData(data);
  }, []);

  useEffect(() => {
    if (view === "project" && activeProj) {
      if (tab === "database") loadDatabase(activeProj);
      if (tab === "storage") loadFiles(activeProj);
      if (tab === "logs") loadLogs(activeProj);
      if (tab === "keys") {
        setByoMode(activeProj.storage_mode === "custom" ? "custom" : "shared");
        setByoChat(activeProj.custom_tg_chat || "");
      }
    }
  }, [view, activeProj, tab, loadDatabase, loadFiles, loadLogs]);

  // --- Auth Handlers ---
  async function handleAuth(e: React.FormEvent) {
    e.preventDefault();
    setAuthErr("");
    setBusy(true);
    try {
      const endpoint = authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: authName, email: authEmail, password: authPass }),
      });
      const data = await res.json();
      if (!data.ok) {
        setAuthErr(data.error || "Authentication failed");
      } else {
        setUser(data.user);
        setView("dashboard");
        await loadProjects();
        notify(`Welcome, ${data.user.name}!`);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    setUser(null);
    setActiveProj(null);
    setView("landing");
  }

  // --- Project Handlers ---
  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    if (!newProjName.trim()) return;
    setBusy(true);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newProjName }),
      });
      const data = await res.json();
      if (data.ok) {
        setNewProjName("");
        setShowNewProj(false);
        await loadProjects();
        notify("Project created!");
      } else {
        notify(data.error || "Failed to create project");
      }
    } finally {
      setBusy(false);
    }
  }

  // --- Database Handlers ---
  async function handleSaveDbNode(e: React.FormEvent) {
    e.preventDefault();
    if (!activeProj) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dbJsonInput);
    } catch {
      notify("Invalid JSON format!");
      return;
    }
    const cleanPath = dbPathInput.replace(/^\/+/, "");
    const res = await fetch(`/api/v1/db/${cleanPath}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": activeProj.api_key,
      },
      body: JSON.stringify(parsed),
    });
    const data = await res.json();
    if (data.ok) {
      notify(`Saved at /${cleanPath}`);
      await loadDatabase(activeProj);
      await loadProjects();
    } else {
      notify(data.error || "Write failed");
    }
  }

  async function handleDeleteDbNode(path: string) {
    if (!activeProj || !confirm(`Delete /${path}?`)) return;
    const res = await fetch(`/api/v1/db/${path}`, {
      method: "DELETE",
      headers: { "x-api-key": activeProj.api_key },
    });
    if ((await res.json()).ok) {
      notify(`Deleted /${path}`);
      await loadDatabase(activeProj);
      await loadProjects();
    }
  }

  // --- Chunked & Direct Upload Handler ---
  async function handleFileUpload(fileList: FileList | null) {
    if (!fileList || !fileList[0] || !activeProj) return;
    const file = fileList[0];
    const startTime = Date.now();

    try {
      if (file.size <= CHUNK_SIZE) {
        // Direct Single Upload
        setUploadProgress({
          active: true,
          name: file.name,
          pct: 35,
          loaded: 0,
          total: file.size,
          speed: "Uploading...",
        });
        const fd = new FormData();
        fd.append("file", file);
        fd.append("folder", uploadFolder);
        fd.append("is_public", uploadPublic ? "1" : "0");
        const res = await fetch("/api/v1/upload", {
          method: "POST",
          headers: { "x-api-key": activeProj.api_key },
          body: fd,
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || "Upload failed");
        notify(`Uploaded ${file.name}!`);
      } else {
        // Unlimited 4 MB Chunked Upload Engine
        const totalParts = Math.ceil(file.size / CHUNK_SIZE);
        setUploadProgress({
          active: true,
          name: file.name,
          pct: 2,
          loaded: 0,
          total: file.size,
          speed: "Initializing...",
        });

        const initRes = await fetch("/api/v1/upload/init", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": activeProj.api_key,
          },
          body: JSON.stringify({
            file_name: file.name,
            mime_type: file.type || "application/octet-stream",
            total_size: file.size,
            folder: uploadFolder,
            is_public: uploadPublic,
          }),
        });
        const initData = await initRes.json();
        if (!initData.ok) throw new Error(initData.error || "Init failed");

        let uploadedBytes = 0;
        for (let i = 0; i < totalParts; i++) {
          const start = i * CHUNK_SIZE;
          const end = Math.min(file.size, start + CHUNK_SIZE);
          const blob = file.slice(start, end);

          const fd = new FormData();
          fd.append("upload_id", initData.upload_id);
          fd.append("part_index", String(i));
          fd.append("total_parts", String(totalParts));
          fd.append("chunk", blob, `${file.name}.part${i + 1}`);

          const cRes = await fetch("/api/v1/upload/chunk", {
            method: "POST",
            headers: { "x-api-key": activeProj.api_key },
            body: fd,
          });
          const cData = await cRes.json();
          if (!cData.ok) throw new Error(cData.error || `Chunk ${i + 1} failed`);

          uploadedBytes += end - start;
          const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
          const bps = uploadedBytes / elapsedSec;
          setUploadProgress({
            active: true,
            name: file.name,
            pct: Math.round((uploadedBytes / file.size) * 100),
            loaded: uploadedBytes,
            total: file.size,
            speed: `${fmtBytes(bps)}/s`,
          });
        }

        const compRes = await fetch("/api/v1/upload/complete", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": activeProj.api_key,
          },
          body: JSON.stringify({ upload_id: initData.upload_id }),
        });
        const compData = await compRes.json();
        if (!compData.ok) throw new Error(compData.error || "Finalize failed");
        notify(`Chunked upload complete (${totalParts} parts)!`);
      }

      await loadFiles(activeProj);
      await loadProjects();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Upload error");
    } finally {
      setUploadProgress(null);
    }
  }

  async function toggleFileVisibility(file: CloudFile) {
    if (!activeProj) return;
    const res = await fetch(`/api/v1/file/${file.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": activeProj.api_key,
      },
      body: JSON.stringify({ is_public: !file.is_public }),
    });
    if ((await res.json()).ok) {
      await loadFiles(activeProj);
      notify(file.is_public ? "File locked (Private)" : "File set to Public");
    }
  }

  async function deleteFile(file: CloudFile) {
    if (!activeProj || !confirm(`Permanently delete ${file.file_name} from Telegram & DB?`)) return;
    const res = await fetch(`/api/v1/file/${file.id}`, {
      method: "DELETE",
      headers: { "x-api-key": activeProj.api_key },
    });
    if ((await res.json()).ok) {
      await loadFiles(activeProj);
      await loadProjects();
      notify("File deleted.");
    }
  }

  // --- SDK Code Snippets (Auto-filled with active Project API Key) ---
  function getSdkCode(lang: "android" | "js" | "curl", proj: Project): string {
    const key = proj.api_key;
    const base = originUrl;
    if (lang === "android") {
      return `// Pure Android Java (Zero Gradle Dependencies - Build Studio / Sketchware Ready)
import java.io.*;
import java.net.*;

public class KurmuryaCloud {
    private static final String BASE_URL = "${base}";
    private static final String API_KEY  = "${key}";

    // 1. SAVE JSON DATA (Firebase-Style PUT)
    public static String saveData(String path, String jsonBody) throws Exception {
        URL url = new URL(BASE_URL + "/api/v1/db/" + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("PUT");
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("x-api-key", API_KEY);
        conn.setDoOutput(true);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(jsonBody.getBytes("UTF-8"));
        }
        return readStream(conn);
    }

    // 2. READ JSON DATA (GET)
    public static String getData(String path) throws Exception {
        URL url = new URL(BASE_URL + "/api/v1/db/" + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("GET");
        conn.setRequestProperty("x-api-key", API_KEY);
        return readStream(conn);
    }

    // 3. UPLOAD FILE TO TELEGRAM CLOUD (<= 4 MB Single Request)
    public static String uploadFile(File file) throws Exception {
        String boundary = "===Kurmurya" + System.currentTimeMillis() + "===";
        URL url = new URL(BASE_URL + "/api/v1/upload");
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("POST");
        conn.setRequestProperty("x-api-key", API_KEY);
        conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
        conn.setDoOutput(true);

        try (DataOutputStream out = new DataOutputStream(conn.getOutputStream());
             FileInputStream fis = new FileInputStream(file)) {
            out.writeBytes("--" + boundary + "\\r\\n");
            out.writeBytes("Content-Disposition: form-data; name=\\"file\\"; filename=\\"" + file.getName() + "\\"\\r\\n");
            out.writeBytes("Content-Type: application/octet-stream\\r\\n\\r\\n");
            byte[] buf = new byte[8192];
            int len;
            while ((len = fis.read(buf)) != -1) out.write(buf, 0, len);
            out.writeBytes("\\r\\n--" + boundary + "--\\r\\n");
        }
        return readStream(conn);
    }

    private static String readStream(HttpURLConnection conn) throws Exception {
        InputStream is = conn.getResponseCode() < 400 ? conn.getInputStream() : conn.getErrorStream();
        BufferedReader br = new BufferedReader(new InputStreamReader(is));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = br.readLine()) != null) sb.append(line);
        br.close();
        return sb.toString();
    }
}`;
    }

    if (lang === "js") {
      return `// JavaScript / React / Next.js Integration
const BASE_URL = "${base}";
const API_KEY  = "${key}";

// 1. Save JSON Data (Firebase-Style)
await fetch(\`\${BASE_URL}/api/v1/db/users/u1\`, {
  method: "PUT",
  headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
  body: JSON.stringify({ name: "Kunal", score: 1200, pro: true })
});

// 2. Read JSON Data
const dbRes = await fetch(\`\${BASE_URL}/api/v1/db/users/u1\`, {
  headers: { "x-api-key": API_KEY }
}).then(r => r.json());
console.log(dbRes.data);

// 3. Upload File to TeleCloud (<= 4MB)
async function uploadToTeleCloud(file) {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(\`\${BASE_URL}/api/v1/upload\`, {
    method: "POST",
    headers: { "x-api-key": API_KEY },
    body: form
  });
  return res.json(); // { ok, file_id, url }
}`;
    }

    return `# 1. Save JSON to Database
curl -X PUT "${base}/api/v1/db/users/u1" \\
  -H "x-api-key: ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"Kunal","coins":500}'

# 2. Read JSON from Database
curl "${base}/api/v1/db/users/u1" \\
  -H "x-api-key: ${key}"

# 3. Upload File to Telegram Storage
curl -X POST "${base}/api/v1/upload" \\
  -H "x-api-key: ${key}" \\
  -F "file=@photo.jpg"

# 4. Project Storage & DB Stats
curl "${base}/api/v1/stats" \\
  -H "x-api-key: ${key}"`;
  }

  if (loadingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center space-y-3">
          <div className="w-12 h-12 rounded-full border-2 border-[#00E5FF] border-t-transparent animate-spin mx-auto" />
          <p className="text-sm text-[#00E5FF] tracking-widest uppercase">Loading Kurmurya Cloud...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 px-5 py-3 rounded-xl bg-[#130D2B] border border-[#00E5FF] text-[#00E5FF] shadow-cyanGlow text-sm font-semibold animate-bounce">
          {toast}
        </div>
      )}

      {/* Top Navigation */}
      <header className="sticky top-0 z-40 border-b border-[#3E2E78]/80 bg-[#070512]/90 backdrop-blur-md">
        <div className="max-w-7xl mx-auto px-4 h-16 flex items-center justify-between">
          <button
            onClick={() => setView(user ? "dashboard" : "landing")}
            className="flex items-center gap-2.5 group"
          >
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-[#00E5FF] to-[#FF24A6] flex items-center justify-center shadow-cyanGlow">
              <Zap className="w-5 h-5 text-[#070512]" />
            </div>
            <div className="text-left">
              <div className="font-extrabold tracking-tight text-white text-base leading-none">
                KURMURYA <span className="text-[#00E5FF]">CLOUD</span>
              </div>
              <div className="text-[10px] text-[#FF24A6] tracking-widest uppercase font-semibold">
                Firebase DB + TeleCloud BaaS
              </div>
            </div>
          </button>

          <div className="flex items-center gap-3">
            {user ? (
              <>
                {user.is_admin && (
                  <button
                    onClick={() => {
                      setView("admin");
                      loadAdmin();
                    }}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 border transition ${
                      view === "admin"
                        ? "bg-[#FF24A6] text-white border-[#FF24A6]"
                        : "border-[#FF24A6]/60 text-[#FF24A6] hover:bg-[#FF24A6]/15"
                    }`}
                  >
                    <Shield className="w-3.5 h-3.5" /> Admin Panel
                  </button>
                )}
                <button
                  onClick={() => {
                    setView("dashboard");
                    loadProjects();
                  }}
                  className="hidden sm:inline-flex px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-200 border border-[#3E2E78] hover:border-[#00E5FF]"
                >
                  Console
                </button>
                <div className="hidden md:block text-xs text-slate-400">
                  {user.name}
                </div>
                <button
                  onClick={handleLogout}
                  className="p-2 rounded-lg border border-[#3E2E78] text-slate-300 hover:text-[#FF24A6] hover:border-[#FF24A6]"
                  title="Logout"
                >
                  <LogOut className="w-4 h-4" />
                </button>
              </>
            ) : (
              <>
                <button
                  onClick={() => {
                    setAuthMode("login");
                    setView("auth");
                  }}
                  className="px-4 py-2 rounded-lg text-sm font-semibold text-slate-200 border border-[#3E2E78] hover:border-[#00E5FF]"
                >
                  Login
                </button>
                <button
                  onClick={() => {
                    setAuthMode("signup");
                    setView("auth");
                  }}
                  className="px-4 py-2 rounded-lg text-sm neon-btn-cyan"
                >
                  Start Free
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      {/* ==================== VIEW 1: LANDING PAGE ==================== */}
      {view === "landing" && (
        <main className="flex-1 max-w-6xl mx-auto px-4 py-14 space-y-16">
          <section className="text-center space-y-6 max-w-3xl mx-auto">
            <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-[#130D2B] border border-[#00E5FF]/50 text-[#00E5FF] text-xs font-bold tracking-wider uppercase">
              <Zap className="w-3.5 h-3.5" /> Powered by Turso SQLite + Private Telegram Channels
            </div>
            <h1 className="text-4xl sm:text-6xl font-black tracking-tight text-white leading-tight">
              Your Own{" "}
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-[#00E5FF] to-[#FF24A6]">
                Firebase-Style
              </span>{" "}
              Database &amp; Unlimited Cloud Storage
            </h1>
            <p className="text-slate-300 text-base sm:text-lg leading-relaxed">
              Sign up, generate an API Key, and store JSON app data + unlimited files (APK, MP4,
              JPG, ZIP) directly from your Android Java (Build Studio / Sketchware) or Web apps —
              with zero leaked Telegram tokens.
            </p>
            <div className="flex flex-wrap justify-center gap-4 pt-2">
              <button
                onClick={() => {
                  setAuthMode("signup");
                  setView("auth");
                }}
                className="px-7 py-3.5 rounded-xl text-sm neon-btn-cyan"
              >
                Create Free Developer Account
              </button>
              <button
                onClick={() => {
                  setAuthMode("login");
                  setView("auth");
                }}
                className="px-7 py-3.5 rounded-xl text-sm neon-btn-pink"
              >
                Open Developer Console
              </button>
            </div>
          </section>

          <section className="grid md:grid-cols-3 gap-5">
            {[
              {
                icon: Database,
                title: "Firebase-Style JSON Store",
                desc: "Store & query nested JSON paths (/users/u1, /scores) with Turso LibSQL speed and simple REST PUT/GET/PATCH/DELETE.",
                color: "text-[#00E5FF]",
              },
              {
                icon: HardDrive,
                title: "Unlimited Telegram Storage",
                desc: "Auto 4 MB chunk splitting bypasses Vercel & Telegram limits. Stream merged files securely without exposing Bot Tokens.",
                color: "text-[#FF24A6]",
              },
              {
                icon: Key,
                title: "Zero-SDK Android & Web API",
                desc: "Ready-to-paste Pure Java HttpURLConnection, JS fetch, and cURL code auto-filled with your project's km_live_ API key.",
                color: "text-purple-400",
              },
            ].map((f) => (
              <div key={f.title} className="neon-card rounded-2xl p-6 space-y-3 hover:border-[#00E5FF]/80 transition">
                <f.icon className={`w-8 h-8 ${f.color}`} />
                <h3 className="text-lg font-bold text-white">{f.title}</h3>
                <p className="text-sm text-slate-300 leading-relaxed">{f.desc}</p>
              </div>
            ))}
          </section>

          <section className="neon-card rounded-2xl p-6 border-[#00E5FF]/40">
            <div className="flex items-center justify-between mb-3">
              <span className="text-xs font-bold uppercase tracking-widest text-[#00E5FF] flex items-center gap-2">
                <Terminal className="w-4 h-4" /> Live REST API Preview
              </span>
              <span className="text-xs text-slate-400">{originUrl}</span>
            </div>
            <pre className="text-xs sm:text-sm text-cyan-200 bg-[#070512] p-4 rounded-xl overflow-x-auto border border-[#3E2E78]">
{`// Save user data like Firebase
PUT  ${originUrl}/api/v1/db/users/kunal   [x-api-key: km_live_xxx]

// Upload unlimited files to Telegram Cloud
POST ${originUrl}/api/v1/upload           [x-api-key: km_live_xxx]
GET  ${originUrl}/api/v1/file/fil_98a7b6  -> Streams directly from Telegram`}
            </pre>
          </section>
        </main>
      )}

      {/* ==================== VIEW 2: LOGIN / SIGNUP ==================== */}
      {view === "auth" && (
        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <form onSubmit={handleAuth} className="neon-card w-full max-w-md rounded-2xl p-7 space-y-5 shadow-cyanGlow">
            <div className="text-center space-y-1">
              <h2 className="text-2xl font-black text-white">
                {authMode === "signup" ? "Create Developer Account" : "Developer Login"}
              </h2>
              <p className="text-xs text-slate-400">
                Access your projects, JSON database &amp; Telegram file storage
              </p>
            </div>

            {authErr && (
              <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/50 text-red-300 text-xs">
                {authErr}
              </div>
            )}

            {authMode === "signup" && (
              <div>
                <label className="block text-xs text-slate-300 mb-1.5 font-semibold">Full Name</label>
                <input
                  type="text"
                  required
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  placeholder="Kunal Kor"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#070512] border border-[#3E2E78] focus:border-[#00E5FF] outline-none text-sm"
                />
              </div>
            )}

            <div>
              <label className="block text-xs text-slate-300 mb-1.5 font-semibold">Email</label>
              <input
                type="email"
                required
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#070512] border border-[#3E2E78] focus:border-[#00E5FF] outline-none text-sm"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-300 mb-1.5 font-semibold">Password</label>
              <input
                type="password"
                required
                minLength={6}
                value={authPass}
                onChange={(e) => setAuthPass(e.target.value)}
                placeholder="Minimum 6 characters"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#070512] border border-[#3E2E78] focus:border-[#00E5FF] outline-none text-sm"
              />
            </div>

            <button disabled={busy} className="w-full py-3 rounded-xl text-sm neon-btn-cyan disabled:opacity-60">
              {busy ? "Please wait..." : authMode === "signup" ? "Create Account" : "Sign In"}
            </button>

            <div className="text-center text-xs text-slate-400">
              {authMode === "signup" ? "Already have an account?" : "New developer?"}{" "}
              <button
                type="button"
                onClick={() => {
                  setAuthMode(authMode === "signup" ? "login" : "signup");
                  setAuthErr("");
                }}
                className="text-[#00E5FF] font-bold hover:underline"
              >
                {authMode === "signup" ? "Login" : "Sign Up"}
              </button>
            </div>
          </form>
        </main>
      )}

      {/* ==================== VIEW 3: PROJECTS DASHBOARD ==================== */}
      {view === "dashboard" && user && (
        <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-black text-white">Your Cloud Projects</h1>
              <p className="text-xs text-slate-400">
                Select a project to manage Firebase-style JSON data, Telegram files &amp; API keys
              </p>
            </div>
            <button
              onClick={() => setShowNewProj(true)}
              className="px-4 py-2.5 rounded-xl text-sm neon-btn-cyan flex items-center gap-2"
            >
              <Plus className="w-4 h-4" /> New Project
            </button>
          </div>

          {showNewProj && (
            <form onSubmit={handleCreateProject} className="neon-card p-5 rounded-2xl flex flex-wrap gap-3 items-end border-[#00E5FF]">
              <div className="flex-1 min-w-[220px]">
                <label className="block text-xs text-[#00E5FF] font-bold mb-1">Project Name</label>
                <input
                  value={newProjName}
                  onChange={(e) => setNewProjName(e.target.value)}
                  placeholder="e.g. My Android Game Backend"
                  required
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#070512] border border-[#3E2E78] focus:border-[#00E5FF] outline-none text-sm"
                />
              </div>
              <button disabled={busy} className="px-5 py-2.5 rounded-xl text-sm neon-btn-cyan">
                Create
              </button>
              <button
                type="button"
                onClick={() => setShowNewProj(false)}
                className="px-4 py-2.5 rounded-xl text-sm border border-[#3E2E78] text-slate-300"
              >
                Cancel
              </button>
            </form>
          )}

          {projects.length === 0 ? (
            <div className="neon-card rounded-2xl p-12 text-center space-y-3">
              <Database className="w-12 h-12 text-[#00E5FF] mx-auto opacity-70" />
              <h3 className="text-lg font-bold text-white">No projects yet</h3>
              <p className="text-sm text-slate-400">
                Create your first project to get an API key for Android &amp; Web apps.
              </p>
            </div>
          ) : (
            <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-5">
              {projects.map((p) => {
                const pct = Math.min(100, Math.round((p.used_bytes / p.storage_limit_bytes) * 100));
                return (
                  <div
                    key={p.id}
                    onClick={() => {
                      setActiveProj(p);
                      setTab("database");
                      setView("project");
                    }}
                    className="neon-card rounded-2xl p-5 space-y-4 cursor-pointer hover:border-[#00E5FF] hover:shadow-cyanGlow transition group"
                  >
                    <div className="flex items-start justify-between">
                      <div>
                        <h3 className="font-bold text-lg text-white group-hover:text-[#00E5FF] transition">
                          {p.name}
                        </h3>
                        <p className="text-[11px] font-mono text-slate-400">{p.id}</p>
                      </div>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          p.is_active
                            ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                            : "bg-red-500/20 text-red-300 border border-red-500/40"
                        }`}
                      >
                        {p.is_active ? "Active" : "Suspended"}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <div className="bg-[#070512] p-2.5 rounded-xl border border-[#3E2E78]/60">
                        <div className="text-slate-400">DB Nodes</div>
                        <div className="font-bold text-[#00E5FF] text-sm">
                          {p.db_keys_count} ({fmtBytes(p.db_used_bytes)})
                        </div>
                      </div>
                      <div className="bg-[#070512] p-2.5 rounded-xl border border-[#3E2E78]/60">
                        <div className="text-slate-400">Cloud Files</div>
                        <div className="font-bold text-[#FF24A6] text-sm">{p.file_count} files</div>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex justify-between text-[11px] text-slate-400">
                        <span>Storage: {fmtBytes(p.used_bytes)}</span>
                        <span>{fmtBytes(p.storage_limit_bytes)}</span>
                      </div>
                      <div className="h-2 rounded-full bg-[#070512] overflow-hidden border border-[#3E2E78]/50">
                        <div
                          className="h-full bg-gradient-to-r from-[#00E5FF] to-[#FF24A6]"
                          style={{ width: `${Math.max(pct, 2)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </main>
      )}

      {/* ==================== VIEW 4: PROJECT CONSOLE ==================== */}
      {view === "project" && activeProj && (
        <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-6 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <button
                onClick={() => {
                  setView("dashboard");
                  loadProjects();
                }}
                className="p-2 rounded-xl border border-[#3E2E78] hover:border-[#00E5FF]"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <div>
                <h1 className="text-xl font-black text-white">{activeProj.name}</h1>
                <div className="text-xs text-slate-400 font-mono">
                  {activeProj.id} • {fmtBytes(activeProj.used_bytes)} /{" "}
                  {fmtBytes(activeProj.storage_limit_bytes)}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              {(
                [
                  ["database", "JSON Database", Database],
                  ["storage", "TeleCloud Files", HardDrive],
                  ["keys", "API Keys & TG", Key],
                  ["sdk", "SDK & Usage Code", Terminal],
                  ["logs", "Logs", Activity],
                ] as const
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  onClick={() => setTab(id)}
                  className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${
                    tab === id
                      ? "bg-[#00E5FF] text-[#070512] shadow-cyanGlow"
                      : "neon-card text-slate-300 hover:border-[#00E5FF]"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" /> {label}
                </button>
              ))}
            </div>
          </div>

          {/* TAB 1: FIREBASE-STYLE JSON DATABASE */}
          {tab === "database" && (
            <div className="grid lg:grid-cols-12 gap-5">
              <form onSubmit={handleSaveDbNode} className="lg:col-span-5 neon-card rounded-2xl p-5 space-y-4">
                <h2 className="font-bold text-white flex items-center gap-2">
                  <Database className="w-4 h-4 text-[#00E5FF]" /> Write / Update JSON Node
                </h2>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Node Path (like Firebase)</label>
                  <input
                    value={dbPathInput}
                    onChange={(e) => setDbPathInput(e.target.value)}
                    placeholder="users/u1"
                    required
                    className="w-full px-3 py-2 rounded-xl bg-[#070512] border border-[#3E2E78] focus:border-[#00E5FF] font-mono text-sm outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">JSON Value</label>
                  <textarea
                    rows={8}
                    value={dbJsonInput}
                    onChange={(e) => setDbJsonInput(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-[#070512] border border-[#3E2E78] focus:border-[#00E5FF] font-mono text-xs text-cyan-200 outline-none"
                  />
                </div>
                <button className="w-full py-2.5 rounded-xl text-sm neon-btn-cyan">
                  Save to Database (PUT)
                </button>
              </form>

              <div className="lg:col-span-7 neon-card rounded-2xl p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-bold text-white">Live Data Explorer ({dbNodes.length} nodes)</h2>
                  <button
                    onClick={() => loadDatabase(activeProj)}
                    className="p-2 rounded-lg border border-[#3E2E78] hover:border-[#00E5FF]"
                  >
                    <RefreshCw className={`w-4 h-4 ${dbLoading ? "animate-spin" : ""}`} />
                  </button>
                </div>

                {dbNodes.length === 0 ? (
                  <div className="text-center py-12 text-sm text-slate-400">
                    Database empty. Save a JSON node on the left or call <code className="text-[#00E5FF]">PUT /api/v1/db/users/1</code>.
                  </div>
                ) : (
                  <div className="space-y-3 max-h-[480px] overflow-y-auto pr-1">
                    {dbNodes.map((n) => (
                      <div key={n.path} className="bg-[#070512] border border-[#3E2E78] rounded-xl p-3.5 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs font-bold text-[#00E5FF]">/{n.path}</span>
                          <div className="flex items-center gap-1.5">
                            <button
                              onClick={() => {
                                setDbPathInput(n.path);
                                setDbJsonInput(JSON.stringify(n.value, null, 2));
                              }}
                              className="px-2 py-1 rounded-md text-[11px] border border-[#3E2E78] text-slate-300 hover:border-[#00E5FF]"
                            >
                              Edit
                            </button>
                            <button
                              onClick={() => handleDeleteDbNode(n.path)}
                              className="p-1.5 rounded-md text-red-400 hover:bg-red-500/15"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                        <pre className="text-[11px] font-mono text-slate-300 overflow-x-auto">
                          {JSON.stringify(n.value, null, 2)}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: TELECLOUD FILE STORAGE */}
          {tab === "storage" && (
            <div className="space-y-5">
              {/* Drag & Drop Upload Box */}
              <div className="neon-card rounded-2xl p-6 border-dashed border-2 border-[#00E5FF]/50 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-sm font-bold text-white">
                    <Upload className="w-5 h-5 text-[#00E5FF]" /> Upload Any File (Auto 4 MB Chunk Engine for Unlimited Size)
                  </div>
                  <div className="flex items-center gap-3 text-xs">
                    <input
                      value={uploadFolder}
                      onChange={(e) => setUploadFolder(e.target.value)}
                      className="w-28 px-2.5 py-1.5 rounded-lg bg-[#070512] border border-[#3E2E78] font-mono"
                      placeholder="/"
                    />
                    <button
                      type="button"
                      onClick={() => setUploadPublic(!uploadPublic)}
                      className={`px-3 py-1.5 rounded-lg border font-semibold flex items-center gap-1 ${
                        uploadPublic
                          ? "border-emerald-500/50 text-emerald-300"
                          : "border-[#FF24A6]/50 text-[#FF24A6]"
                      }`}
                    >
                      {uploadPublic ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                      {uploadPublic ? "Public URL" : "Private (Key)"}
                    </button>
                  </div>
                </div>

                <label className="block cursor-pointer rounded-xl bg-[#070512]/80 hover:bg-[#070512] border border-[#3E2E78] p-7 text-center transition">
                  <input
                    type="file"
                    className="hidden"
                    disabled={Boolean(uploadProgress?.active)}
                    onChange={(e) => handleFileUpload(e.target.files)}
                  />
                  <p className="text-sm font-semibold text-slate-200">
                    Click to select file (JPG, PNG, MP4, PDF, APK, ZIP — any size)
                  </p>
                  <p className="text-xs text-slate-400 mt-1">
                    Files &gt; 4 MB automatically split into 4 MB chunks &amp; store safely in Telegram Private Channel
                  </p>
                </label>

                {uploadProgress && (
                  <div className="space-y-1.5 bg-[#070512] p-4 rounded-xl border border-[#00E5FF]">
                    <div className="flex justify-between text-xs font-semibold">
                      <span className="text-white truncate">{uploadProgress.name}</span>
                      <span className="text-[#00E5FF]">
                        {uploadProgress.pct}% • {fmtBytes(uploadProgress.loaded)} / {fmtBytes(uploadProgress.total)} • {uploadProgress.speed}
                      </span>
                    </div>
                    <div className="h-2.5 rounded-full bg-[#130D2B] overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-[#00E5FF] to-[#FF24A6] transition-all"
                        style={{ width: `${uploadProgress.pct}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Filter & Search Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 bg-[#130D2B] border border-[#3E2E78] rounded-xl px-3 py-2 flex-1 min-w-[200px]">
                  <Search className="w-4 h-4 text-slate-400" />
                  <input
                    value={fileSearch}
                    onChange={(e) => setFileSearch(e.target.value)}
                    placeholder="Search files..."
                    className="bg-transparent text-sm outline-none w-full"
                  />
                </div>
                <div className="flex gap-1.5">
                  {["all", "image", "video", "docs"].map((t) => (
                    <button
                      key={t}
                      onClick={() => setFileTypeFilter(t)}
                      className={`px-3 py-2 rounded-xl text-xs font-bold uppercase ${
                        fileTypeFilter === t
                          ? "bg-[#FF24A6] text-white"
                          : "neon-card text-slate-300"
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>

              {/* Files Grid */}
              {files.length === 0 ? (
                <div className="neon-card rounded-2xl p-10 text-center text-sm text-slate-400">
                  No files uploaded yet.
                </div>
              ) : (
                <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {files.map((f) => {
                    const isImg = f.mime_type.startsWith("image/");
                    const isVid = f.mime_type.startsWith("video/");
                    return (
                      <div key={f.id} className="neon-card rounded-2xl p-4 space-y-3 flex flex-col justify-between">
                        <div className="flex items-start gap-3">
                          <div className="w-10 h-10 rounded-xl bg-[#070512] border border-[#3E2E78] flex items-center justify-center shrink-0">
                            {isImg ? (
                              <ImageIcon className="w-5 h-5 text-[#00E5FF]" />
                            ) : isVid ? (
                              <Film className="w-5 h-5 text-[#FF24A6]" />
                            ) : (
                              <FileText className="w-5 h-5 text-purple-400" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-bold text-white truncate" title={f.file_name}>
                              {f.file_name}
                            </div>
                            <div className="text-[11px] text-slate-400">
                              {fmtBytes(f.file_size)} • {f.storage_mode} • {f.downloads_count} dl
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-1.5 pt-2 border-t border-[#3E2E78]/50">
                          <button
                            onClick={() => copyText(f.url, f.id)}
                            className="flex-1 py-1.5 rounded-lg bg-[#070512] border border-[#3E2E78] hover:border-[#00E5FF] text-xs font-semibold flex items-center justify-center gap-1"
                          >
                            {copiedId === f.id ? <Check className="w-3.5 h-3.5 text-[#00E5FF]" /> : <Copy className="w-3.5 h-3.5" />}
                            Copy URL
                          </button>
                          {(isImg || isVid) && (
                            <button
                              onClick={() => setPreviewFile(f)}
                              className="p-1.5 rounded-lg border border-[#3E2E78] hover:border-[#00E5FF]"
                              title="Preview"
                            >
                              <Eye className="w-4 h-4 text-[#00E5FF]" />
                            </button>
                          )}
                          <button
                            onClick={() => toggleFileVisibility(f)}
                            className="p-1.5 rounded-lg border border-[#3E2E78] hover:border-[#FF24A6]"
                            title={f.is_public ? "Public (click to lock)" : "Private (click to unlock)"}
                          >
                            {f.is_public ? (
                              <Unlock className="w-4 h-4 text-emerald-400" />
                            ) : (
                              <Lock className="w-4 h-4 text-[#FF24A6]" />
                            )}
                          </button>
                          <button
                            onClick={() => deleteFile(f)}
                            className="p-1.5 rounded-lg border border-[#3E2E78] hover:border-red-500 text-red-400"
                            title="Delete"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: API KEYS & BYO TELEGRAM SETTINGS */}
          {tab === "keys" && (
            <div className="grid lg:grid-cols-2 gap-6">
              <div className="neon-card rounded-2xl p-6 space-y-5">
                <h2 className="font-bold text-white flex items-center gap-2">
                  <Key className="w-4 h-4 text-[#00E5FF]" /> API Credentials &amp; DB Rules
                </h2>

                <div className="space-y-1.5">
                  <label className="text-xs text-slate-400">Project API Key (`x-api-key`)</label>
                  <div className="flex gap-2">
                    <input
                      readOnly
                      value={
                        showFullKey
                          ? activeProj.api_key
                          : `${activeProj.api_key.slice(0, 14)}••••••••••••••••••`
                      }
                      className="flex-1 px-3 py-2 rounded-xl bg-[#070512] border border-[#3E2E78] font-mono text-xs text-[#00E5FF]"
                    />
                    <button
                      onClick={() => setShowFullKey(!showFullKey)}
                      className="px-3 rounded-xl border border-[#3E2E78] text-xs"
                    >
                      {showFullKey ? "Hide" : "Show"}
                    </button>
                    <button
                      onClick={() => copyText(activeProj.api_key, "apikey")}
                      className="px-3 rounded-xl neon-btn-cyan text-xs"
                    >
                      Copy
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap gap-3">
                  <button
                    onClick={async () => {
                      if (!confirm("Regenerate API Key? Old key will stop working immediately.")) return;
                      const res = await fetch(`/api/projects/${activeProj.id}/regen-key`, { method: "POST" });
                      if ((await res.json()).ok) {
                        await loadProjects();
                        notify("New API Key generated!");
                      }
                    }}
                    className="px-4 py-2 rounded-xl text-xs font-bold border border-[#FF24A6]/60 text-[#FF24A6] hover:bg-[#FF24A6]/15"
                  >
                    Regenerate API Key
                  </button>

                  <button
                    onClick={async () => {
                      const next = activeProj.db_public_read === 1 ? false : true;
                      const res = await fetch(`/api/projects/${activeProj.id}`, {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ db_public_read: next }),
                      });
                      if ((await res.json()).ok) {
                        await loadProjects();
                        notify(next ? "DB Public Read Enabled" : "DB locked to API Key Only");
                      }
                    }}
                    className="px-4 py-2 rounded-xl text-xs font-bold border border-[#00E5FF]/60 text-[#00E5FF]"
                  >
                    DB Rule: {activeProj.db_public_read ? "Public Read + Key Write" : "API Key Only"}
                  </button>
                </div>

                <div className="pt-4 border-t border-[#3E2E78]/60">
                  <button
                    onClick={async () => {
                      if (!confirm("Delete this entire project, database, and metadata?")) return;
                      await fetch(`/api/projects/${activeProj.id}`, { method: "DELETE" });
                      setActiveProj(null);
                      setView("dashboard");
                      await loadProjects();
                      notify("Project deleted.");
                    }}
                    className="px-4 py-2 rounded-xl text-xs font-bold bg-red-500/20 border border-red-500/50 text-red-300"
                  >
                    Delete Project Permanently
                  </button>
                </div>
              </div>

              {/* BYO Telegram Channel Settings */}
              <div className="neon-card rounded-2xl p-6 space-y-4">
                <h2 className="font-bold text-white flex items-center gap-2">
                  <Settings className="w-4 h-4 text-[#FF24A6]" /> Storage Engine Mode
                </h2>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setByoMode("shared")}
                    className={`p-3 rounded-xl text-xs font-bold border text-left ${
                      byoMode === "shared"
                        ? "border-[#00E5FF] bg-[#00E5FF]/15 text-[#00E5FF]"
                        : "border-[#3E2E78] text-slate-300"
                    }`}
                  >
                    Master Shared Cloud
                    <div className="text-[10px] font-normal opacity-80 mt-0.5">Default free platform channel</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setByoMode("custom")}
                    className={`p-3 rounded-xl text-xs font-bold border text-left ${
                      byoMode === "custom"
                        ? "border-[#FF24A6] bg-[#FF24A6]/15 text-[#FF24A6]"
                        : "border-[#3E2E78] text-slate-300"
                    }`}
                  >
                    BYO Telegram Channel
                    <div className="text-[10px] font-normal opacity-80 mt-0.5">AES-256 encrypted bot token</div>
                  </button>
                </div>

                {byoMode === "custom" && (
                  <div className="space-y-3">
                    <input
                      value={byoToken}
                      onChange={(e) => setByoToken(e.target.value)}
                      placeholder={
                        activeProj.has_custom_tg
                          ? "Leave blank to keep saved encrypted token"
                          : "Bot Token (123456:ABC...)"
                      }
                      className="w-full px-3 py-2 rounded-xl bg-[#070512] border border-[#3E2E78] text-xs font-mono"
                    />
                    <input
                      value={byoChat}
                      onChange={(e) => setByoChat(e.target.value)}
                      placeholder="Private Channel ID (-100xxxxxxxxxx)"
                      className="w-full px-3 py-2 rounded-xl bg-[#070512] border border-[#3E2E78] text-xs font-mono"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        setByoStatus("Testing...");
                        const res = await fetch(`/api/projects/${activeProj.id}/test-tg`, {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ token: byoToken, chat_id: byoChat }),
                        });
                        const data = await res.json();
                        setByoStatus(
                          data.ok
                            ? `Connected! @${data.botUsername} -> ${data.chatTitle}`
                            : `Error: ${data.error}`
                        );
                      }}
                      className="px-3.5 py-2 rounded-xl text-xs border border-[#00E5FF] text-[#00E5FF] font-bold"
                    >
                      Test Connection
                    </button>
                    {byoStatus && <div className="text-xs text-cyan-300">{byoStatus}</div>}
                  </div>
                )}

                <button
                  onClick={async () => {
                    const res = await fetch(`/api/projects/${activeProj.id}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        storage_mode: byoMode,
                        custom_tg_token: byoToken || undefined,
                        custom_tg_chat: byoChat || undefined,
                      }),
                    });
                    if ((await res.json()).ok) {
                      setByoToken("");
                      await loadProjects();
                      notify("Storage settings saved!");
                    }
                  }}
                  className="w-full py-2.5 rounded-xl text-sm neon-btn-pink"
                >
                  Save Storage Settings
                </button>
              </div>
            </div>
          )}

          {/* TAB 4: AUTO-FILLED SDK & USAGE DOCS */}
          {tab === "sdk" && (
            <div className="neon-card rounded-2xl p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex gap-2">
                  {(
                    [
                      ["android", "Android Java (Zero Gradle)"],
                      ["js", "JavaScript (fetch)"],
                      ["curl", "cURL"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      onClick={() => setSdkLang(id)}
                      className={`px-3.5 py-2 rounded-xl text-xs font-bold ${
                        sdkLang === id ? "bg-[#FF24A6] text-white" : "bg-[#070512] border border-[#3E2E78]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => copyText(getSdkCode(sdkLang, activeProj), "sdkcode")}
                  className="px-4 py-2 rounded-xl text-xs neon-btn-cyan flex items-center gap-1.5"
                >
                  <Copy className="w-3.5 h-3.5" /> Copy Ready Code
                </button>
              </div>

              <pre className="p-4 rounded-xl bg-[#070512] border border-[#3E2E78] text-xs font-mono text-cyan-200 overflow-x-auto leading-relaxed">
                {getSdkCode(sdkLang, activeProj)}
              </pre>
            </div>
          )}

          {/* TAB 5: ANALYTICS & LOGS */}
          {tab === "logs" && (
            <div className="neon-card rounded-2xl p-5 overflow-x-auto">
              <h2 className="font-bold text-white mb-4">Recent API Activity</h2>
              <table className="w-full text-xs text-left">
                <thead className="text-slate-400 border-b border-[#3E2E78]">
                  <tr>
                    <th className="py-2 pr-4">Action</th>
                    <th className="py-2 pr-4">Data Size</th>
                    <th className="py-2 pr-4">Status</th>
                    <th className="py-2">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#3E2E78]/40">
                  {projLogs.map((l) => (
                    <tr key={l.id}>
                      <td className="py-2.5 pr-4 font-mono text-[#00E5FF]">{l.action}</td>
                      <td className="py-2.5 pr-4">{fmtBytes(l.bytes)}</td>
                      <td className="py-2.5 pr-4 text-emerald-400">{l.status_code}</td>
                      <td className="py-2.5 text-slate-400">
                        {new Date(l.created_at).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </main>
      )}

      {/* ==================== VIEW 5: SUPER ADMIN PANEL ==================== */}
      {view === "admin" && user?.is_admin && adminData && (
        <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-black text-white flex items-center gap-2">
                <Shield className="w-6 h-6 text-[#FF24A6]" /> Super Admin Control Center
              </h1>
              <p className="text-xs text-slate-400">
                Bot Pool Active: {adminData.bot_pool_count} bots • Manage users, quotas &amp; maintenance mode
              </p>
            </div>

            <button
              onClick={async () => {
                const next = !adminData.maintenance;
                await fetch("/api/admin/maintenance", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ enabled: next }),
                });
                await loadAdmin();
                notify(next ? "Maintenance Mode ENABLED" : "Maintenance Mode OFF");
              }}
              className={`px-4 py-2.5 rounded-xl text-xs font-bold flex items-center gap-2 ${
                adminData.maintenance
                  ? "bg-red-500 text-white"
                  : "border border-[#00E5FF] text-[#00E5FF]"
              }`}
            >
              <Power className="w-4 h-4" />
              Maintenance Mode: {adminData.maintenance ? "ON" : "OFF"}
            </button>
          </div>

          <div className="grid md:grid-cols-2 gap-6">
            {/* Users Moderation */}
            <div className="neon-card rounded-2xl p-5 space-y-3">
              <h2 className="font-bold text-white flex items-center gap-2">
                <Users className="w-4 h-4 text-[#00E5FF]" /> Registered Developers ({adminData.developers.length})
              </h2>
              <div className="space-y-2 max-h-80 overflow-y-auto">
                {adminData.developers.map((d) => (
                  <div
                    key={d.id}
                    className="flex items-center justify-between bg-[#070512] p-3 rounded-xl border border-[#3E2E78]/60 text-xs"
                  >
                    <div>
                      <div className="font-bold text-white">{d.name}</div>
                      <div className="text-slate-400">{d.email}</div>
                    </div>
                    <button
                      onClick={async () => {
                        await fetch("/api/admin/user-status", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ dev_id: d.id, is_banned: d.is_banned === 0 }),
                        });
                        await loadAdmin();
                        notify("User status updated");
                      }}
                      className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1 ${
                        d.is_banned
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-red-500/20 text-red-300"
                      }`}
                    >
                      <Ban className="w-3 h-3" /> {d.is_banned ? "Unban" : "Ban"}
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* All Projects Control */}
            <div className="neon-card rounded-2xl p-5 space-y-3">
              <h2 className="font-bold text-white flex items-center gap-2">
                <Database className="w-4 h-4 text-[#FF24A6]" /> All Projects ({adminData.projects.length})
              </h2>
              <div className="space-y-2 max-h-80 overflow-y-auto">
                {adminData.projects.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-2 bg-[#070512] p-3 rounded-xl border border-[#3E2E78]/60 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-white truncate">{p.name}</div>
                      <div className="text-slate-400 truncate">
                        {p.dev_email} • {fmtBytes(p.used_bytes)} / {fmtBytes(p.storage_limit_bytes)}
                      </div>
                    </div>
                    <div className="flex gap-1.5 shrink-0">
                      <button
                        onClick={async () => {
                          const gb = prompt("Set new Storage Limit in GB:", "10");
                          if (!gb) return;
                          await fetch("/api/admin/project-update", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ project_id: p.id, limit_gb: Number(gb) }),
                          });
                          await loadAdmin();
                          notify("Quota updated!");
                        }}
                        className="px-2.5 py-1 rounded-lg border border-[#00E5FF]/50 text-[#00E5FF]"
                      >
                        Quota
                      </button>
                      <button
                        onClick={async () => {
                          await fetch("/api/admin/project-update", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ project_id: p.id, is_active: p.is_active === 0 }),
                          });
                          await loadAdmin();
                        }}
                        className={`px-2.5 py-1 rounded-lg font-bold ${
                          p.is_active ? "bg-red-500/20 text-red-300" : "bg-emerald-500/20 text-emerald-300"
                        }`}
                      >
                        {p.is_active ? "Suspend" : "Activate"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </main>
      )}

      {/* Preview Modal */}
      {previewFile && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setPreviewFile(null)}
        >
          <div
            className="neon-card max-w-3xl w-full rounded-2xl p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center">
              <span className="text-sm font-bold text-white truncate">{previewFile.file_name}</span>
              <button onClick={() => setPreviewFile(null)} className="p-1 text-slate-300">
                <X className="w-5 h-5" />
              </button>
            </div>
            {previewFile.mime_type.startsWith("image/") ? (
              <img
                src={`${previewFile.url}?key=${activeProj?.api_key || ""}`}
                alt={previewFile.file_name}
                className="max-h-[70vh] mx-auto rounded-xl object-contain"
              />
            ) : (
              <video
                src={`${previewFile.url}?key=${activeProj?.api_key || ""}`}
                controls
                className="max-h-[70vh] w-full rounded-xl"
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

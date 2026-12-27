import { decryptSecret } from "./db";

export interface TgChunkRef {
  part_index: number;
  file_id: string;
  message_id: number;
  size: number;
  bot_index: number; // Tracks which bot uploaded this chunk (Telegram file_ids are bot-specific)
}

export interface ProjectStorageConfig {
  storage_mode: string;
  custom_tg_token_enc?: string | null;
  custom_tg_chat?: string | null;
}

let rrCounter = 0;
const filePathCache = new Map<string, { path: string; expiresAt: number }>();

function getMasterBotTokens(): string[] {
  return (process.env.TG_BOT_TOKENS || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

export function resolveTelegramTarget(
  project: ProjectStorageConfig,
  forcedBotIndex?: number
): { token: string; chatId: string; botIndex: number } {
  if (project.storage_mode === "custom" && project.custom_tg_token_enc && project.custom_tg_chat) {
    return {
      token: decryptSecret(project.custom_tg_token_enc),
      chatId: project.custom_tg_chat,
      botIndex: -1,
    };
  }
  const tokens = getMasterBotTokens();
  const chatId = (process.env.TG_MASTER_CHANNEL_ID || "").trim();
  if (!tokens.length || !chatId) {
    throw new Error("Master Telegram Bot Pool (TG_BOT_TOKENS & TG_MASTER_CHANNEL_ID) is not configured.");
  }
  const idx =
    typeof forcedBotIndex === "number" && forcedBotIndex >= 0 && forcedBotIndex < tokens.length
      ? forcedBotIndex
      : rrCounter++ % tokens.length;
  return { token: tokens[idx], chatId, botIndex: idx };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function tgFetchWithRetry(
  url: string,
  init: RequestInit,
  maxRetries = 3
): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, init);
      if (res.status === 429) {
        const body = (await res.json().catch(() => ({}))) as {
          parameters?: { retry_after?: number };
        };
        const waitSec = (body?.parameters?.retry_after ?? 2) + 1;
        await sleep(Math.min(waitSec, 30) * 1000);
        continue;
      }
      if (res.status >= 500 && attempt < maxRetries) {
        await sleep((attempt + 1) * 1000);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await sleep((attempt + 1) * 1000);
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Telegram network request failed");
}

export async function uploadBufferToTelegram(
  project: ProjectStorageConfig,
  buffer: Uint8Array,
  fileName: string,
  partIndex = 0
): Promise<TgChunkRef> {
  const { token, chatId, botIndex } = resolveTelegramTarget(project);
  const url = `https://api.telegram.org/bot${token}/sendDocument`;

  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("document", new Blob([buffer], { type: "application/octet-stream" }), fileName);

  const res = await tgFetchWithRetry(url, { method: "POST", body: form });
  const data = (await res.json()) as {
    ok: boolean;
    description?: string;
    result?: {
      message_id: number;
      document?: { file_id: string; file_size?: number };
    };
  };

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

export async function getFreshFilePath(token: string, tgFileId: string): Promise<string> {
  const cacheKey = `${token.slice(0, 12)}:${tgFileId}`;
  const cached = filePathCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.path;
  }

  const url = `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(tgFileId)}`;
  const res = await tgFetchWithRetry(url, { method: "GET" });
  const data = (await res.json()) as {
    ok: boolean;
    description?: string;
    result?: { file_path?: string };
  };

  if (!data.ok || !data.result?.file_path) {
    throw new Error(`Telegram getFile failed: ${data.description || "file_path missing"}`);
  }

  // Telegram file_path expires after ~1 hour; cache safely for 25 minutes
  filePathCache.set(cacheKey, {
    path: data.result.file_path,
    expiresAt: Date.now() + 25 * 60 * 1000,
  });

  return data.result.file_path;
}

export function createTelegramProxyStream(
  project: ProjectStorageConfig,
  chunks: TgChunkRef[]
): ReadableStream<Uint8Array> {
  const ordered = [...chunks].sort((a, b) => a.part_index - b.part_index);

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const chunk of ordered) {
          const { token } = resolveTelegramTarget(project, chunk.bot_index);
          const filePath = await getFreshFilePath(token, chunk.file_id);
          const fileUrl = `https://api.telegram.org/file/bot${token}/${filePath}`;
          const res = await tgFetchWithRetry(fileUrl, { method: "GET" });
          if (!res.ok || !res.body) {
            throw new Error(`Failed to fetch chunk ${chunk.part_index} from Telegram`);
          }
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) controller.enqueue(value);
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}

export async function deleteTelegramChunks(
  project: ProjectStorageConfig,
  chunks: TgChunkRef[]
): Promise<void> {
  for (const chunk of chunks) {
    try {
      const { token, chatId } = resolveTelegramTarget(project, chunk.bot_index);
      const url = `https://api.telegram.org/bot${token}/deleteMessage`;
      await tgFetchWithRetry(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: chunk.message_id }),
        },
        1
      );
    } catch {
      // Telegram restricts deleting messages older than 48h for some channels; ignore gracefully
    }
  }
}

export async function testTelegramConnection(
  token: string,
  chatId: string
): Promise<{ ok: boolean; botUsername?: string; chatTitle?: string; error?: string }> {
  try {
    const meRes = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const meData = (await meRes.json()) as {
      ok: boolean;
      result?: { username?: string };
      description?: string;
    };
    if (!meData.ok) return { ok: false, error: meData.description || "Invalid Bot Token" };

    const chatRes = await fetch(
      `https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(chatId)}`
    );
    const chatData = (await chatRes.json()) as {
      ok: boolean;
      result?: { title?: string };
      description?: string;
    };
    if (!chatData.ok) {
      return {
        ok: false,
        error: chatData.description || "Bot cannot access Channel. Make sure Bot is Admin.",
      };
    }

    return {
      ok: true,
      botUsername: meData.result?.username,
      chatTitle: chatData.result?.title || chatId,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Connection failed" };
  }
}

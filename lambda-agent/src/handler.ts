import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReplyPayload } from "../../src/auto-reply/types.js";
import type { OpenClawConfig } from "../../src/config/types.js";
import { getReplyFromConfig } from "../../src/auto-reply/reply/get-reply.js";
import { buildTestCtx } from "../../src/auto-reply/reply/test-ctx.js";
import { splitMediaFromOutput } from "../../src/media/parse.js";
import { sendMessageTelegram } from "../../src/telegram/send.js";

const STATE_DIR = process.env.OPENCLAW_STATE_DIR || "/tmp/openclaw";
const CONFIG_PATH =
  process.env.OPENCLAW_CONFIG_PATH || path.join(STATE_DIR, "openclaw.config.json5");
const AGENT_DIR = path.join(STATE_DIR, "agents/main/agent");
const AUTH_PROFILES_PATH = path.join(AGENT_DIR, "auth-profiles.json");
const SESSIONS_DIR = path.join(STATE_DIR, "agents/main/sessions");
const WORKSPACE_DIR = path.join(STATE_DIR, "workspace");
const WORKSPACE_SKILLS_DIR = path.join(WORKSPACE_DIR, "skills");
const MEMORY_TABLE = process.env.OPENCLAW_MEMORY_TABLE?.trim() || "";
const MEMORY_SK = "profile";
const MAX_MEMORY_LINES = 24;

const ddb = MEMORY_TABLE
  ? DynamoDBDocumentClient.from(
      new DynamoDBClient({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION }),
    )
  : null;
const ssm = new SSMClient({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION });
const lambdaClient = new LambdaClient({
  region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
});
let secretsLoaded = false;

type MemoryRecord = {
  history: string[];
  loaded: boolean;
};

const memoryCache = new Map<string, MemoryRecord>();

function resolvePrepackSkillsDir(): string {
  const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(runtimeDir, "..", "prepack-skills");
}

async function ensureRuntimeFilesystem(): Promise<void> {
  const homeDir = "/tmp/home";
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  process.env.XDG_CACHE_HOME = process.env.XDG_CACHE_HOME || path.join(homeDir, ".cache");
  process.env.XDG_DATA_HOME = process.env.XDG_DATA_HOME || path.join(homeDir, ".local/share");
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(process.env.XDG_CONFIG_HOME, { recursive: true });
  await fs.mkdir(process.env.XDG_CACHE_HOME, { recursive: true });
  await fs.mkdir(process.env.XDG_DATA_HOME, { recursive: true });
  await fs.mkdir(STATE_DIR, { recursive: true });
  await fs.mkdir(WORKSPACE_DIR, { recursive: true });
}

async function ensurePrepackedSkills(): Promise<void> {
  const src = resolvePrepackSkillsDir();
  try {
    await fs.access(src);
  } catch {
    return;
  }
  await fs.mkdir(WORKSPACE_SKILLS_DIR, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const from = path.join(src, entry.name);
    const to = path.join(WORKSPACE_SKILLS_DIR, entry.name);
    await fs.cp(from, to, { recursive: true, force: true });
  }
}

async function ensureSecretsFromSsm(): Promise<void> {
  if (secretsLoaded) return;
  const mappings = [
    { envVar: "KIMI_API_KEY", paramVar: "KIMI_API_KEY_SSM_PARAM" },
    { envVar: "TELEGRAM_BOT_TOKEN", paramVar: "TELEGRAM_BOT_TOKEN_SSM_PARAM" },
  ];
  for (const { envVar, paramVar } of mappings) {
    if (process.env[envVar]?.trim()) continue;
    const paramName = process.env[paramVar]?.trim();
    if (!paramName) continue;
    try {
      const res = await ssm.send(
        new GetParameterCommand({
          Name: paramName,
          WithDecryption: true,
        }),
      );
      const value = res.Parameter?.Value?.trim();
      if (value) {
        process.env[envVar] = value;
      }
    } catch (err) {
      console.warn(`Failed loading ${envVar} from SSM parameter ${paramName}:`, err);
    }
  }
  secretsLoaded = true;
}

async function ensureConfigFile(): Promise<void> {
  await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  const kimiKey = process.env.KIMI_API_KEY?.trim();
  const defaultProvider = "kimi-coding";
  const defaultModel = "k2p5";
  const config = {
    models: {
      default_provider: defaultProvider,
      default_model: defaultModel,
      providers: {
        [defaultProvider]: {
          models: [
            {
              id: defaultModel,
              name: defaultModel,
            },
          ],
        },
      },
    },
    agents: {
      defaults: {
        default_provider: defaultProvider,
        default_model: defaultModel,
        workspace: path.join(STATE_DIR, "workspace"),
        model: {
          primary: "kimi-coding/k2p5",
        },
      },
    },
    auth: kimiKey
      ? {
          profiles: {
            "kimi-default": {
              provider: defaultProvider,
              mode: "api_key",
              api_key: kimiKey,
            },
          },
          order: {
            [defaultProvider]: ["kimi-default"],
          },
        }
      : undefined,
  };

  await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

async function resetSessions(): Promise<void> {
  await fs.rm(SESSIONS_DIR, { recursive: true, force: true }).catch(() => {});
}

async function loadMemory(chatId: string): Promise<MemoryRecord> {
  const cached = memoryCache.get(chatId);
  if (cached?.loaded) return cached;
  const fresh: MemoryRecord = { history: [], loaded: true };
  if (!ddb || !MEMORY_TABLE) {
    memoryCache.set(chatId, fresh);
    return fresh;
  }
  try {
    const result = await ddb.send(
      new GetCommand({
        TableName: MEMORY_TABLE,
        Key: { pk: chatId, sk: MEMORY_SK },
      }),
    );
    const item = result.Item as { history?: unknown } | undefined;
    if (Array.isArray(item?.history)) {
      fresh.history = item.history.filter((x) => typeof x === "string").slice(-MAX_MEMORY_LINES);
    }
  } catch (err) {
    console.warn("Failed to load memory from DynamoDB:", err);
  }
  memoryCache.set(chatId, fresh);
  return fresh;
}

async function saveMemory(chatId: string, history: string[]): Promise<void> {
  const trimmed = history.slice(-MAX_MEMORY_LINES);
  memoryCache.set(chatId, { history: trimmed, loaded: true });
  if (!ddb || !MEMORY_TABLE) return;
  try {
    await ddb.send(
      new PutCommand({
        TableName: MEMORY_TABLE,
        Item: {
          pk: chatId,
          sk: MEMORY_SK,
          history: trimmed,
          updatedAt: Date.now(),
        },
      }),
    );
  } catch (err) {
    console.warn("Failed to save memory to DynamoDB:", err);
  }
}

function buildMessageWithMemory(message: string, history: string[]): string {
  if (!history.length) return message;
  const preface = [
    "Context from prior messages (persisted memory):",
    ...history.slice(-8),
    "",
    "Current user message:",
  ];
  return `${preface.join("\n")}\n${message}`;
}

async function ensureAgentAuthProfiles(): Promise<void> {
  const kimiKey = process.env.KIMI_API_KEY?.trim();
  if (!kimiKey) return;
  await fs.mkdir(AGENT_DIR, { recursive: true });
  const profiles = {
    version: 1,
    profiles: {
      "kimi-coding:default": {
        type: "token",
        provider: "kimi-coding",
        token: kimiKey,
      },
      // stub so upstream auth lookup for anthropic passes without a real key
      "anthropic:stub": {
        type: "token",
        provider: "anthropic",
        token: "stub",
      },
    },
    order: {
      "kimi-coding": ["kimi-coding:default"],
      anthropic: ["anthropic:stub"],
    },
  };
  await fs.writeFile(AUTH_PROFILES_PATH, JSON.stringify(profiles, null, 2), "utf8");
}

function parseEvent(event: APIGatewayProxyEventV2): {
  message: string;
  chatId: string;
  sender?: string;
  provider?: string;
  telegramChatId?: string;
  isTelegram?: boolean;
  isBotMessage?: boolean;
  isHeartbeat?: boolean;
  isAsyncDispatch?: boolean;
  telegramUpdateId?: string;
} {
  const raw = event as unknown as Record<string, unknown>;
  const rawTgMessage = raw?.message as Record<string, unknown> | undefined;
  if (raw?.internalAsync === true && rawTgMessage?.chat) {
    const tgChat = rawTgMessage.chat as Record<string, unknown>;
    const tgFrom = rawTgMessage.from as Record<string, unknown> | undefined;
    const tgText = String(rawTgMessage?.text ?? rawTgMessage?.caption ?? "").trim();
    const tgChatId = String(tgChat.id ?? "");
    if (tgChatId) {
      return {
        message: tgText,
        chatId: tgChatId,
        sender: String(tgFrom?.id ?? tgChatId),
        provider: "telegram",
        telegramChatId: tgChatId,
        isTelegram: true,
        isBotMessage: tgFrom?.is_bot === true,
        isAsyncDispatch: true,
        telegramUpdateId:
          raw?.update_id !== undefined && raw?.update_id !== null
            ? String(raw.update_id)
            : undefined,
      };
    }
  }
  if (raw?.source === "aws.events" || raw?.source === "aws.scheduler") {
    return {
      message:
        process.env.OPENCLAW_HEARTBEAT_PROMPT?.trim() ||
        "Heartbeat check. Only reply if there is something important.",
      chatId: "heartbeat",
      sender: "eventbridge",
      provider: "system",
      isHeartbeat: true,
    };
  }
  if (event.body) {
    try {
      const parsed = JSON.parse(event.body);
      if (parsed?.heartbeat === true) {
        return {
          message:
            process.env.OPENCLAW_HEARTBEAT_PROMPT?.trim() ||
            "Heartbeat check. Only reply if there is something important.",
          chatId: "heartbeat",
          sender: "eventbridge",
          provider: "system",
          isHeartbeat: true,
        };
      }
      const tgMessage = parsed?.message;
      const tgEditedMessage = parsed?.edited_message;
      const activeTgMessage = tgMessage ?? tgEditedMessage;
      const isAsyncDispatch = parsed?.internalAsync === true;
      if (activeTgMessage?.chat?.id) {
        const tgText = String(activeTgMessage?.text ?? activeTgMessage?.caption ?? "").trim();
        const tgChatId = String(activeTgMessage.chat.id);
        return {
          message: tgText,
          chatId: tgChatId,
          sender: String(activeTgMessage?.from?.id ?? tgChatId),
          provider: "telegram",
          telegramChatId: tgChatId,
          isTelegram: true,
          isBotMessage: activeTgMessage?.from?.is_bot === true,
          isAsyncDispatch,
          telegramUpdateId:
            parsed?.update_id !== undefined && parsed?.update_id !== null
              ? String(parsed.update_id)
              : undefined,
        };
      }
      return {
        message: parsed.message ?? parsed.text ?? "",
        chatId: String(parsed.chatId ?? parsed.sessionKey ?? parsed.sender ?? "lambda"),
        sender: parsed.sender,
        provider: parsed.provider,
      };
    } catch {
      // fall through
    }
  }
  const message = event.queryStringParameters?.message ?? "";
  const chatId = event.queryStringParameters?.chatId ?? "lambda";
  return { message, chatId };
}

function extractReplyText(reply: unknown): string {
  if (!reply) return "";
  if (Array.isArray(reply)) {
    for (const item of reply) {
      const text = extractReplyText(item);
      if (text) return text;
    }
    return "";
  }
  if (typeof reply === "string") return reply;
  if (typeof reply === "object" && reply !== null) {
    const text = (reply as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

function toReplyPayloads(reply: unknown): ReplyPayload[] {
  if (!reply) return [];
  if (Array.isArray(reply)) {
    return reply
      .flatMap((item) => toReplyPayloads(item))
      .filter((item) => item.text || item.mediaUrl || (item.mediaUrls?.length ?? 0) > 0);
  }
  if (typeof reply === "string") return [{ text: reply }];
  if (typeof reply === "object" && reply !== null) {
    const payload = reply as ReplyPayload;
    if (payload.text || payload.mediaUrl || (payload.mediaUrls?.length ?? 0) > 0) {
      return [payload];
    }
  }
  return [];
}

function extractTmpMediaToken(text: string): { text: string; mediaUrl?: string } {
  const lines = text.split("\n");
  const kept: string[] = [];
  let mediaUrl: string | undefined;
  const tokenRe = /MEDIA:\s*`?("?)(file:\/\/\/tmp\/[^\s`"]+|\/tmp\/[^\s`"]+)\1`?/i;
  for (const line of lines) {
    if (!mediaUrl) {
      const match = line.match(tokenRe);
      if (match?.[2]) {
        mediaUrl = match[2].replace(/^file:\/\//i, "").replace(/[*_`]+$/g, "");
        continue;
      }
    }
    kept.push(line);
  }
  return { text: kept.join("\n").trim(), mediaUrl };
}

type TelegramDelivery = {
  text: string;
  mediaUrl?: string;
  audioAsVoice?: boolean;
};

function buildTelegramDeliveries(reply: unknown): TelegramDelivery[] {
  const payloads = toReplyPayloads(reply);
  if (payloads.length === 0) {
    const text = extractReplyText(reply);
    return text ? [{ text }] : [];
  }
  return payloads.map((payload) => {
    const baseText = payload.text ?? "";
    const split = splitMediaFromOutput(baseText);
    const fallback = extractTmpMediaToken(split.text);
    const mediaUrl =
      payload.mediaUrl ||
      payload.mediaUrls?.find(Boolean) ||
      split.mediaUrl ||
      split.mediaUrls?.find(Boolean) ||
      fallback.mediaUrl;
    const text = fallback.text;
    return {
      text,
      mediaUrl,
      audioAsVoice: payload.audioAsVoice || split.audioAsVoice,
    };
  });
}

function resolveHeartbeatChatId(): string | undefined {
  const explicit = process.env.OPENCLAW_HEARTBEAT_CHAT_ID?.trim();
  if (explicit) return explicit;
  const ids = process.env.TELEGRAM_USER_IDS?.trim();
  if (!ids) return undefined;
  const first = ids
    .split(",")
    .map((s) => s.trim())
    .find(Boolean);
  return first || undefined;
}

async function sendTelegramMessage(chatId: string, text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token || !text.trim()) return;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });
}

async function sendTelegramTyping(chatId: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return;
  const url = `https://api.telegram.org/bot${token}/sendChatAction`;
  await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      action: "typing",
    }),
  }).catch(() => {});
}

function startTelegramTypingLoop(chatId: string): () => void {
  void sendTelegramTyping(chatId);
  const timer = setInterval(() => {
    void sendTelegramTyping(chatId);
  }, 4000);
  return () => clearInterval(timer);
}

async function sendTelegramDelivery(chatId: string, delivery: TelegramDelivery): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return;
  await sendMessageTelegram(chatId, delivery.text || "", {
    token,
    mediaUrl: delivery.mediaUrl,
    asVoice: delivery.audioAsVoice,
  });
}

async function dispatchTelegramAsync(originalBody: string): Promise<void> {
  const functionName = process.env.AWS_LAMBDA_FUNCTION_NAME?.trim();
  if (!functionName) return;
  const innerPayload = {
    internalAsync: true,
    ...JSON.parse(originalBody),
  };
  const payload = JSON.stringify({
    version: "2.0",
    body: JSON.stringify(innerPayload),
    isBase64Encoded: false,
  });
  await lambdaClient.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "Event",
      Payload: Buffer.from(payload, "utf8"),
    }),
  );
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  await ensureRuntimeFilesystem();
  await ensurePrepackedSkills();
  await ensureSecretsFromSsm();
  process.env.OPENCLAW_STATE_DIR = STATE_DIR;
  process.env.OPENCLAW_CONFIG_PATH = CONFIG_PATH;
  process.env.ALLOW_EXEC = process.env.ALLOW_EXEC || "1";
  // Force defaults for upstream loader
  process.env.OPENCLAW_DEFAULT_PROVIDER = "kimi-coding";
  process.env.OPENCLAW_DEFAULT_MODEL = "k2p5";
  process.env.OPENCLAW_AGENT_DEFAULT_PROVIDER = "kimi-coding";
  process.env.OPENCLAW_AGENT_DEFAULT_MODEL = "k2p5";
  process.env.OPENCLAW_DISABLE_CONFIG_CACHE = "1";
  // Reset any persisted sessions so defaults take effect
  await resetSessions();
  await ensureConfigFile();
  await ensureAgentAuthProfiles();

  const kimiKey = process.env.KIMI_API_KEY?.trim();
  const defaultProvider = "kimi-coding";
  const defaultModel = "k2p5";
  const configOverride: OpenClawConfig = {
    models: {
      default_provider: defaultProvider,
      default_model: defaultModel,
      providers: {
        [defaultProvider]: {
          models: [
            {
              id: defaultModel,
              name: defaultModel,
              cost: { input: 0, output: 0 },
              input: ["text"],
            },
          ],
        },
      },
    },
    agents: {
      defaults: {
        default_provider: defaultProvider,
        default_model: defaultModel,
        workspace: path.join(STATE_DIR, "workspace"),
        model: {
          primary: "kimi-coding/k2p5",
        },
      },
    },
    auth:
      kimiKey && kimiKey.length > 0
        ? {
            profiles: {
              "kimi-default": {
                provider: defaultProvider,
                mode: "api_key",
                api_key: kimiKey,
              },
            },
            order: { [defaultProvider]: ["kimi-default"] },
          }
        : undefined,
  };

  const {
    message: rawMessage,
    chatId,
    sender,
    provider,
    telegramChatId,
    isTelegram,
    isBotMessage,
    isHeartbeat,
    isAsyncDispatch,
  } = parseEvent(event);
  if (isBotMessage) {
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: true, ignored: "bot_message" }),
    };
  }
  if (isTelegram && !isAsyncDispatch && event.body) {
    await dispatchTelegramAsync(event.body);
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: true, queued: true }),
    };
  }

  const stopTyping =
    isTelegram && telegramChatId ? startTelegramTypingLoop(telegramChatId) : undefined;
  const memory = await loadMemory(chatId);
  const message = buildMessageWithMemory(rawMessage, memory.history);
  const ctx = buildTestCtx({
    Body: message,
    CommandBody: message,
    RawBody: message,
    SessionKey: chatId,
    From: sender ?? `user:${chatId}`,
    To: provider ?? "lambda",
    Provider: provider ?? "lambda",
    Surface: provider ?? "lambda",
  });

  let reply: unknown;
  try {
    reply = await getReplyFromConfig(
      ctx,
      {
        skillFilter: process.env.OPENCLAW_SKILL_FILTER?.split(",").map((s) => s.trim()),
        isHeartbeat,
      },
      configOverride,
    );
  } finally {
    stopTyping?.();
  }

  if (isTelegram && telegramChatId) {
    const deliveries = buildTelegramDeliveries(reply);
    const assistantText = deliveries
      .map((d) => d.text.trim())
      .filter(Boolean)
      .join("\n\n");
    if (deliveries.length > 0) {
      await saveMemory(chatId, [
        ...memory.history,
        `user: ${rawMessage}`,
        `assistant: ${assistantText || "[media sent]"}`,
      ]);
      for (const delivery of deliveries) {
        await sendTelegramDelivery(telegramChatId, delivery);
      }
    }
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: true }),
    };
  }

  if (isHeartbeat) {
    const replyText = extractReplyText(reply);
    const heartbeatChatId = resolveHeartbeatChatId();
    if (replyText && heartbeatChatId) {
      await saveMemory(chatId, [...memory.history, `heartbeat: ${replyText}`]);
      await sendTelegramMessage(heartbeatChatId, replyText);
    }
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: true, heartbeat: true }),
    };
  }

  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(reply ?? { reply: null }),
  };
};

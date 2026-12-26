/**
 * telegram-adapter.ts — 官方 Telegram ingress adapter
 *
 * 宿主侧负责：
 * - 建立 mtcute 连接
 * - 监听 Telegram 消息并标准化后推入 NotificationCenter
 * - 通过 host-call 为 sandbox 提供 telegram 代码接口
 */

import type { NotificationCenter } from "../event/notification-center.js";
import { loadConfig, type TelegramConfig } from "../core/config.js";
import type { AdapterConnectionStatus, BackfillOptions, BackfillResult, PlatformAdapter } from "./platform-adapter.js";
import { ConnectionTracker } from "./connection-tracker.js";
import { BACKFILL_FLAG, BACKFILL_STALE_FLAG, isNewerThanWatermark, resolveBackfillConfig, summarizeBackfillNotes } from "./backfill.js";
import { composeChatId, parseChatId, isTelegram, isValidCompositeChatId, ensureCompositeId, getPlatform } from "../core/chat-id.js";
import { createLogger } from "../core/logger.js";
import { shouldDropInbound } from "../core/inbound-filter.js";
import { userGate } from "./user-gate.js";
import type { MediaDownloader } from "../core/media-downloader.js";
import type { StickerSendPolicy } from "../core/sticker-send-policy.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Long } from "@mtcute/node";
import { TelegramBotApiClient } from "./telegram-bot-api-client.js";
import { isAllowedTelegramMtcutePassthroughMethod, isBlockedTelegramMtcuteNativeMethod } from "../core/telegram-mtcute-passthrough.js";

const log = createLogger("telegram-adapter");
const BOT_API_METHODS = new Set([
    "telegram.getMe", "telegram.getChat", "telegram.sendText", "telegram.sendMedia",
    "telegram.sendFile", "telegram.sendSticker", "telegram.sendTyping", "telegram.downloadMedia",
    "telegram.searchStickers",
]);

/** 白名单条目：去掉 `telegram:` 前缀并 trim，便于与 composite chatId 比对 */
function normalizeWhitelistId(raw: string): string {
    let s = raw.trim();
    if (s.startsWith("telegram:")) s = s.slice("telegram:".length);
    return s;
}

// ─── 常量 ───

const DEFAULT_MEDIA_CACHE_DIR = "workspace/media-cache";
const OUTGOING_MEDIA_FILE_EXTENSIONS = new Set([
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif", ".heic", ".heif",
    ".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi",
    ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".wav", ".flac",
    ".pdf", ".txt", ".zip", ".rar", ".7z",
]);

// ─── 媒体文件缓存 ───

class MediaFileCache {
    private readonly dir: string;

    constructor(cacheDir: string = DEFAULT_MEDIA_CACHE_DIR) {
        this.dir = cacheDir;
        try {
            fs.mkdirSync(this.dir, { recursive: true });
        } catch { /* ignore */ }
    }

    get(uniqueFileId: string): Buffer | null {
        try {
            const filePath = path.join(this.dir, uniqueFileId);
            if (fs.existsSync(filePath)) {
                return fs.readFileSync(filePath);
            }
        } catch { /* miss */ }
        return null;
    }

    set(uniqueFileId: string, buffer: Buffer): void {
        try {
            const filePath = path.join(this.dir, uniqueFileId);
            fs.writeFileSync(filePath, buffer);
        } catch (err) {
            log.warn("MediaFileCache: 写入缓存失败", { uniqueFileId, error: String(err) });
        }
    }
}

interface PromptHandler {
    (prompt: string): Promise<string>;
}

interface PrintHandler {
    (message: string): void;
}

interface TelegramClientLike {
    start(params: Record<string, unknown>): Promise<unknown>;
    onNewMessage: {
        add(handler: (msg: unknown) => void | Promise<void>): void;
        remove(handler: (msg: unknown) => void | Promise<void>): void;
    };
    destroy?(): Promise<void>;
    getMe?(): Promise<unknown>;
    sendText?(chatId: unknown, text: unknown, opts?: unknown): Promise<unknown>;
    sendMedia?(chatId: unknown, media: unknown, opts?: unknown): Promise<unknown>;
    getChat?(chatId: unknown): Promise<unknown>;
    getUser?(userId: unknown): Promise<unknown>;
    getChatMembers?(chatId: unknown, params?: unknown): Promise<unknown[]>;
    getHistory?(chatId: unknown, params?: unknown): Promise<unknown[]>;
    iterDialogs?(params?: unknown): AsyncIterable<unknown>;
    readHistory?(chatId: unknown): Promise<void>;
    sendTyping?(chatId: unknown): Promise<void>;
    joinChat?(chatId: unknown): Promise<unknown>;
    leaveChat?(chatId: unknown): Promise<unknown>;
    downloadAsBuffer?(location: unknown): Promise<Uint8Array>;
    getMessages?(chatId: unknown, messageIds: number[]): Promise<unknown[]>;
    findDialogs?(peers: unknown): Promise<unknown[]>;
    _normalizeInputFile?(input: unknown, params: { fileName?: string; fileMime?: string; fileSize?: number }): Promise<unknown>;
    // ─── 扩展方法 ───
    getFullUser?(userId: unknown): Promise<unknown>;
    getFullChat?(chatId: unknown): Promise<unknown>;
    getForumTopics?(chatId: unknown, params?: unknown): Promise<unknown>;
    searchMessages?(params: unknown): Promise<unknown>;
    sendMediaGroup?(chatId: unknown, medias: unknown[], opts?: unknown): Promise<unknown[]>;
    forwardMessagesById?(params: unknown): Promise<unknown[]>;
    sendReaction?(params: unknown): Promise<unknown>;
    editMessage?(params: unknown): Promise<unknown>;
    deleteMessagesById?(chatId: unknown, ids: number[], params?: unknown): Promise<void>;
    pinMessage?(params: unknown): Promise<unknown>;
    unpinMessage?(params: unknown): Promise<void>;
    getMessageReactionsById?(chatId: unknown, messageIds: number[]): Promise<unknown[]>;
    closePoll?(params: unknown): Promise<unknown>;
    resolvePeer?(peer: unknown): Promise<unknown>;
    resolvePhoneNumber?(phone: string, force?: boolean): Promise<unknown>;
    getInputEntity?(peer: unknown): Promise<unknown>;
    joinChannel?(peer: unknown): Promise<unknown>;
    leaveChannel?(peer: unknown): Promise<unknown>;
    resolveUser?(peer: unknown, force?: boolean): Promise<unknown>;
    call?(request: unknown, params?: unknown): Promise<unknown>;
    canSendStory?(peer: unknown): Promise<unknown>;
    sendStory?(params: unknown): Promise<unknown>;
    sendStoryReaction?(params: unknown): Promise<unknown>;
}

type TelegramClientFactory = (config: TelegramConfig) => Promise<TelegramClientLike>;

/** 构造与实时入站完全一致的 NC 消息载荷（补抓路径复用，避免两套字段漂移） */
function buildTelegramNcMessage(normalized: NormalizedIncomingMessage): Record<string, unknown> {
    const source = {
        scene: "telegram",
        platform: "telegram",
        chatId: normalized.chatId,
        userId: normalized.userId,
        chatType: normalized.chatType,
        messageId: normalized.messageId,
        replyToMessageId: normalized.replyToMessageId,
    };
    const core = {
        chatId: normalized.chatId,
        userId: normalized.userId,
        displayName: normalized.displayName,
        username: normalized.username,
        text: normalized.text,
        timestamp: normalized.timestamp,
        messageId: normalized.messageId,
        replyToMessageId: normalized.replyToMessageId,
        chatTitle: normalized.chatTitle,
        chatType: normalized.chatType,
        isDirectMessage: normalized.isDirectMessage,
        mentionsAgent: normalized.mentionsAgent,
        mediaInfo: normalized.mediaInfo,
    };

    return {
        type: "nc.message",
        scene: "telegram",
        source,
        ...core,
        payload: {
            scene: "telegram",
            ...core,
            source,
            platformData: {
                originalType: "telegram.message",
            },
        },
        _urgent: normalized.isDirectMessage || normalized.mentionsAgent || normalized.replyToMessageId ? true : false,
    };
}

interface PlainUser {
    id: string;
    displayName?: string;
    title?: string;
    username?: string;
    firstName?: string;
    lastName?: string;
    isBot: boolean;
}

interface PlainChat {
    id: string;
    title?: string;
    username?: string;
    type: "private" | "group" | "supergroup" | "channel";
}

/** 结构化媒体元数据（从 mtcute msg.media 提取） */
export interface MediaInfo {
    type: "photo" | "sticker" | "video" | "document" | "animation" | "audio" | "other";
    rawType?: string;
    fileId?: string;
    uniqueFileId?: string;
    emoji?: string;
    mimeType?: string;
    fileName?: string;
    width?: number;
    height?: number;
    fileSize?: number;
    /** 入站时自动下载到本地后的绝对路径（20MB 内） */
    filePath?: string;
    /** 下载状态。too_large / skipped_backfill 时需要 sandbox 手动调用 downloadMedia/getMessage 再自行处理。 */
    downloadStatus?: "downloaded" | "cached" | "too_large" | "failed" | "skipped_backfill";
    downloadError?: string;
}

interface PlainMessage {
    id: string;
    text: string;
    date: string;
    chat: PlainChat;
    sender: PlainUser | null;
    isMention: boolean;
    replyToMessage?: { id: string } | null;
    media?: unknown;
    mediaInfo?: MediaInfo;
    forwardFrom?: string;
    forwardFromUrl?: string;
}

interface PlainDialog {
    peer: PlainUser | PlainChat;
    lastMessage?: PlainMessage;
    unreadCount: number;
}

interface MeetPeerOptions {
    kind?: "id" | "username" | "phone";
    /** Optional source chat + message IDs to fetch first, so mtcute can cache sender access hashes. */
    chatId?: unknown;
    messageIds?: number[];
    dialogsLimit?: number;
    force?: boolean;
}

type NormalizedIncomingMessage = {
    chatId: string;
    userId: string;
    displayName: string;
    username?: string;
    text: string;
    timestamp: string;
    messageId?: string;
    replyToMessageId?: string;
    chatTitle?: string;
    chatType?: string;
    isDirectMessage?: boolean;
    mentionsAgent?: boolean;
    mediaInfo?: MediaInfo;
};

type PreparedTelegramSticker =
    | { kind: "static"; path: string; buffer: Buffer; fileName: string; mimeType: "image/webp" }
    | { kind: "video"; path: string; fileName: string; mimeType: "video/webm" }
    | { kind: "animated"; path: string; fileName: string; mimeType: "application/x-tgsticker" };

interface MtcuteObjectRefRecord {
    value: object;
    createdAt: number;
    lastAccessAt: number;
    type?: string;
}

const MTCUTE_OBJECT_REF_KEY = "__mtcuteRef";
const MTCUTE_OBJECT_TYPE_KEY = "__mtcuteType";
const MTCUTE_BYTES_KEY = "__mtcuteBytes";
const MTCUTE_LONG_KEY = "__mtcuteLong";
const MAX_MTCUTE_OBJECT_REFS = 1000;

export class TelegramAdapter implements PlatformAdapter {
    readonly platform = "telegram";

    private static readonly RECONNECT_BASE_MS = 2000;
    private static readonly RECONNECT_MAX_MS = 60_000;
    /** mtcute 卡在 connecting/offline 超过该时长即重建 client */
    private static readonly OFFLINE_RECOVERY_TIMEOUT_MS = 120_000;

    private client: any | null = null;
    private selfUser: PlainUser | null = null;
    private messageHandler: ((msg: any) => Promise<void>) | null = null;
    private readonly connection = new ConnectionTracker("telegram");
    private stopRequested = false;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private offlineWatchdog: NodeJS.Timeout | null = null;
    private startInFlight: Promise<void> | null = null;
    /** mtcute 正在 catch-up（补齐离线期间的更新）；期间到达的消息按 backfill 处理 */
    private catchingUp = false;
    private catchUpDelivered = 0;
    /** client 世代号：连接状态监听器在 start() 之前订阅，用它判断是否仍属当前 client */
    private clientGeneration = 0;
    private mediaCache = new MediaFileCache();
    private mtcuteObjectRefCounter = 0;
    private mtcuteObjectRefs = new Map<string, MtcuteObjectRefRecord>();
    private mtcuteObjectRefByValue = new WeakMap<object, string>();

    // ─── 拟人化延迟状态 ───
    private lastSendTimes = new Map<string, number>();

    // ─── /mute 状态（invisible/blocked 已迁移到跨平台 userGate） ───
    private mutedChats: Map<string, number> = new Map();  // chatId → expiry timestamp (ms)

    /** 旧白名单群组仍可作为 bot 模式 pts 预热来源。 */
    private readonly legacyPrewarmGroupIds: Set<string>;

    constructor(
        private config: TelegramConfig,
        private nc: NotificationCenter,
        private promptUser: PromptHandler,
        private print: PrintHandler = console.log,
        private createClient: TelegramClientFactory = defaultTelegramClientFactory,
        private mediaDownloader?: MediaDownloader,
        private stickerPolicy?: StickerSendPolicy,
    ) {
        this.legacyPrewarmGroupIds = new Set((config.whitelist?.groups ?? []).map(normalizeWhitelistId));
    }

    async start(): Promise<void> {
        if (this.client) return;
        if (this.startInFlight) return this.startInFlight;

        this.stopRequested = false;
        this.startInFlight = this.doStart().finally(() => {
            this.startInFlight = null;
        });

        try {
            await this.startInFlight;
        } catch (err) {
            // mtcute 只在建连之后自己重连；首次 start 失败必须由我们排程重试，
            // 否则 adapter 会一直保持死状态直到人工重启进程。
            this.connection.markDisconnected(String(err));
            this.scheduleReconnect(String(err));
            throw err;
        }
    }

    getConnectionStatus(): AdapterConnectionStatus {
        return this.connection.snapshot();
    }

    /** 手动重连：销毁 client 并重建，重置退避计数 */
    async reconnect(): Promise<void> {
        log.info("TelegramAdapter 手动重连");
        this.clearReconnectTimer();
        this.reconnectAttempts = 0;
        this.connection.resetAttempts();
        await this.teardownClient("manual reconnect");
        this.stopRequested = false;
        await this.start();
    }

    private async doStart(): Promise<void> {
        this.validateConfig();
        this.connection.markConnecting(`mode=${this.config.mode ?? "userbot"}`);

        const client = await this.createClient(this.config);

        // 必须在 client.start() 之前订阅连接状态：mtcute 的 catchUp 是在
        // start() 内部的 startUpdatesLoop() 里启动的，"updating" 事件会在 start()
        // 返回之前就发出。订阅晚了就收不到，catch-up 补回来的历史消息会被误判为新消息。
        const generation = ++this.clientGeneration;
        this.attachConnectionListeners(client, generation);

        const self = this.config.mode !== "userbot"
            ? await client.start({ botToken: this.config.botToken })
            : await client.start({
                phone: () => this.config.phone,
                code: async () => this.promptUser("请输入 Telegram 验证码: "),
                password: async () => this.promptUser("请输入 Telegram 两步验证密码: "),
                codeSentCallback: (sentCode: { type?: string }) => {
                    this.print(`📱 Telegram 验证码已发送 (${sentCode?.type ?? "unknown"})`);
                },
            });

        // mtcute 有已保存的授权时直接沿用，不看本次传入的 botToken / phone：
        // 切换 mode 后会静默登录成另一种账号，这里必须明确失败。
        const isBot = (self as { isBot?: unknown }).isBot;
        const expectBot = this.config.mode !== "userbot";
        if (this.config.mode !== "bot_api" && typeof isBot === "boolean" && isBot !== expectBot) {
            await client.destroy?.();
            throw new Error(
                `会话 workspace/tg-session/account 里登录的是${isBot ? "机器人" : "用户"}账号，与 telegram.mode=${this.config.mode} 不符。`
                + "请先移走该会话文件（及同名的 -wal / -shm），再重新启动。",
            );
        }

        this.client = client;
        this.selfUser = this.normalizeUser(self);
        this.rememberPeerObject(self);
        this.reconnectAttempts = 0;
        this.connection.markConnected(
            `${this.selfUser.displayName ?? this.selfUser.firstName ?? this.selfUser.id} (${this.selfUser.id}), mode=${this.config.mode ?? "userbot"}`,
        );

        // Bot mode: mtcute lazily registers channel pts/cpts. Pre-warm known groups
        // via getChat so the update loop sees their pts before any messages arrive.
        // Use prewarm.groups if configured (independent of whitelist), else fall back to whitelist.groups.
        if (this.config.mode === "bot" && typeof client.getChat === "function") {
            const prewarmIds = this.config.prewarm?.groups?.length
                ? new Set(this.config.prewarm.groups.map(normalizeWhitelistId))
                : this.legacyPrewarmGroupIds;
            for (const rawId of prewarmIds) {
                const numericId = Number(rawId);
                if (!Number.isSafeInteger(numericId)) continue;
                try {
                    await client.getChat(numericId);
                    log.debug("bot 模式预热群组 pts", { rawId });
                } catch (err) {
                    log.warn("bot 模式预热群组 pts 失败（非关键）", { rawId, error: String(err).slice(0, 100) });
                }
            }
        }

        this.messageHandler = async (msg: any) => {
            // mtcute 在 catch-up（updates.getDifference 补齐离线期间的更新）期间
            // 走的也是这个回调。此时把消息标记为 backfill，让下游只落盘 + 聚类，
            // 不逐条唤醒 agent 去回复几小时前的消息。
            const isCatchUp = this.catchingUp;
            const normalized = await this.normalizeIncomingMessage(msg, {
                skipMediaDownload: isCatchUp && !this.backfillDownloadMedia(),
            });
            if (!normalized || !normalized.messageId || !normalized.text) return;

            // Commands are consumed inside the adapter before nc.message reaches the
            // coordinator. A blocked command must not execute, but the original
            // message still has to reach the coordinator so it can be persisted and
            // shown in Dashboard without entering any processing pipeline.
            const accessControlBlocked = shouldDropInbound(loadConfig().chatFilter, {
                chatId: normalized.chatId,
                userId: ensureCompositeId("telegram", normalized.userId),
            });

            // ─── /invisible & /mute 命令拦截 ───
            // 补抓的历史命令不再执行（几小时前的 /mute 现在执行毫无意义），只当普通消息落盘。
            if (!isCatchUp && !accessControlBlocked) {
                const cmdHandled = await this.handleBotCommand(normalized, msg);
                if (cmdHandled) return;  // 命令消息不进入 NC
            }

            // invisible / 紧急拉黑用户的消息由 main.ts 的 userGate 统一丢弃（跨平台）。

            log.debug("接收 Telegram 消息", {
                messageId: normalized.messageId,
                chatId: normalized.chatId,
                userId: normalized.userId,
                chatType: normalized.chatType,
                isDirectMessage: normalized.isDirectMessage,
                mentionsAgent: normalized.mentionsAgent,
                textPreview: normalized.text.slice(0, 80),
                mediaType: normalized.mediaInfo?.type,
                backfill: isCatchUp,
            });

            const payload = buildTelegramNcMessage(normalized);
            if (isCatchUp) {
                this.catchUpDelivered++;
                // mtcute 的 getDifference 不受我们的 max_age / 条数上限约束：
                // 离线几天回来可能一次涌入几千条。过旧或超量的部分标记为 stale ——
                // 仍然落盘（不丢数据），但跳过要调 LLM 的 RecordingPipeline。
                this.nc.push({
                    ...payload,
                    [BACKFILL_FLAG]: true,
                    ...(this.isStaleCatchUp(normalized.timestamp) ? { [BACKFILL_STALE_FLAG]: true } : {}),
                } as never);
            } else {
                this.nc.push(payload as never);
            }
        };

        client.onNewMessage.add(this.messageHandler);
        this.print(`✅ TelegramAdapter 已启动: ${this.selfUser.displayName ?? this.selfUser.firstName ?? this.selfUser.id} (${this.selfUser.id})`);
    }

    async stop(): Promise<void> {
        this.stopRequested = true;
        this.clearReconnectTimer();
        this.clearOfflineWatchdog();
        this.connection.markStopped();
        if (!this.client) return;

        if (this.messageHandler) {
            this.client.onNewMessage.remove(this.messageHandler);
            this.messageHandler = null;
        }

        if (typeof this.client.destroy === "function") {
            await this.client.destroy();
        }

        this.client = null;
        this.selfUser = null;
    }

    /**
     * 订阅 mtcute 的连接状态。
     *
     * mtcute 自己会在传输层重连，我们只做两件事：
     * 1. 把状态暴露出去（dashboard 显示）
     * 2. 长时间回不到 connected 时重建 client——mtcute 偶尔会卡在
     *    connecting/offline 再也不恢复，这时只有重建才能救
     */
    private attachConnectionListeners(client: any, generation: number): void {
        // 用 generation 而不是 this.client 做归属判断：订阅发生在 start() 之前，
        // 那时 this.client 还没赋值。teardown / 重连会 bump generation 让旧监听器失效。
        const isCurrent = () => this.clientGeneration === generation && !this.stopRequested;

        const onState = (state: string) => {
            if (!isCurrent()) return;
            switch (state) {
                case "updating":
                    // mtcute 开始 catch-up：接下来到达的消息是离线期间漏掉的历史消息
                    this.clearOfflineWatchdog();
                    this.connection.markConnected();
                    if (!this.catchingUp) {
                        this.catchingUp = true;
                        this.catchUpDelivered = 0;
                        log.info("Telegram 开始 catch-up，补抓离线期间的消息");
                    }
                    break;
                case "connected":
                    this.clearOfflineWatchdog();
                    this.connection.markConnected();
                    if (this.catchingUp) {
                        this.catchingUp = false;
                        log.info("Telegram catch-up 结束", { backfilled: this.catchUpDelivered });
                    }
                    break;
                case "connecting":
                    this.connection.markConnecting();
                    this.armOfflineWatchdog(client, state);
                    break;
                case "offline":
                default:
                    this.connection.markDisconnected(`mtcute state=${state}`);
                    this.armOfflineWatchdog(client, state);
                    break;
            }
            log.debug("Telegram 连接状态变化", { state });
        };

        try {
            client.onConnectionState?.add?.(onState);
        } catch (err) {
            log.warn("订阅 Telegram 连接状态失败（不影响收发）", { error: String(err) });
        }

        try {
            client.onError?.add?.((err: unknown) => {
                if (!isCurrent()) return;
                this.connection.noteError(String(err));
                log.warn("Telegram client error", { error: String(err) });
            });
        } catch {
            // 老版本没有 onError，忽略
        }
    }

    private armOfflineWatchdog(client: any, state: string): void {
        if (this.offlineWatchdog) return;
        this.offlineWatchdog = setTimeout(() => {
            this.offlineWatchdog = null;
            if (this.stopRequested || (this.client && this.client !== client)) return;
            log.warn("Telegram 长时间未恢复连接，重建 client", {
                state,
                timeoutMs: TelegramAdapter.OFFLINE_RECOVERY_TIMEOUT_MS,
            });
            void this.rebuildAfterStall();
        }, TelegramAdapter.OFFLINE_RECOVERY_TIMEOUT_MS);
        if (this.offlineWatchdog.unref) this.offlineWatchdog.unref();
    }

    private clearOfflineWatchdog(): void {
        if (!this.offlineWatchdog) return;
        clearTimeout(this.offlineWatchdog);
        this.offlineWatchdog = null;
    }

    private backfillDownloadMedia(): boolean {
        try {
            return resolveBackfillConfig(loadConfig().backfill).downloadMedia;
        } catch {
            return false;
        }
    }

    /** catch-up 消息是否"过旧或超量"（需要跳过 LLM 参与的聚类环节） */
    private isStaleCatchUp(timestamp: string): boolean {
        let budget: ReturnType<typeof resolveBackfillConfig>;
        try {
            budget = resolveBackfillConfig(loadConfig().backfill);
        } catch {
            return false;
        }

        const recordingBudget = budget.maxChats * budget.maxMessagesPerChat;
        if (this.catchUpDelivered > recordingBudget) return true;

        const ts = Date.parse(timestamp);
        if (!Number.isFinite(ts)) return false;
        return Date.now() - ts > budget.maxAgeMinutes * 60_000;
    }

    /**
     * 补抓离线期间漏掉的消息（catch-up 的兜底）。
     *
     * mtcute 的 catchUp 已能覆盖大部分场景，但 gap 太大时服务端会返回
     * differenceTooLong，逐条更新就拿不到了。此时对 userbot 用
     * iterDialogs（带 unreadCount）+ getHistory 精确补齐。
     *
     * bot 模式无法调用 messages.getHistory（Telegram 禁止 bot 读历史），
     * 只能依赖 catchUp，这里直接返回并说明原因。
     */
    async fetchMissedMessages(options: BackfillOptions): Promise<BackfillResult> {
        if (!this.client) {
            return { chats: 0, messages: 0, notes: ["telegram adapter 未连接"] };
        }
        if (this.config.mode === "bot_api") {
            return { chats: 0, messages: 0, notes: ["Bot API 无历史查询；仅接收 Telegram 保留的待处理更新（最长 24 小时）"] };
        }
        if (this.config.mode === "bot") {
            return {
                chats: 0,
                messages: 0,
                notes: ["bot 模式无历史读取权限（Telegram 禁止 bot 调 messages.getHistory），仅依赖 catchUp"],
            };
        }
        if (typeof this.client.iterDialogs !== "function" || typeof this.client.getHistory !== "function") {
            return { chats: 0, messages: 0, notes: ["当前 client 不支持 iterDialogs/getHistory"] };
        }

        const notes: string[] = [];
        const skipMediaDownload = !this.backfillDownloadMedia();
        const selfCompositeId = this.selfUser?.id
            ? composeChatId("telegram", String(this.selfUser.id))
            : "";
        let chatsTouched = 0;
        let delivered = 0;

        // 1. 找出候选会话：有未读的对话 + 本地已知的会话（两者取并集，按上限截断）
        const candidates = new Map<string, { rawId: string; unread: number }>();
        try {
            for await (const dialog of this.client.iterDialogs({ limit: Math.max(options.maxChats * 2, 20) })) {
                const peer = (dialog as { peer?: { id?: unknown } })?.peer;
                const rawId = String(peer?.id ?? "");
                if (!rawId) continue;
                const unread = Number((dialog as { unreadCount?: unknown })?.unreadCount ?? 0);
                const chatId = composeChatId("telegram", rawId);
                if (unread > 0 || options.knownChatIds.includes(chatId)) {
                    candidates.set(chatId, { rawId, unread });
                }
                if (candidates.size >= options.maxChats) break;
            }
        } catch (err) {
            notes.push(`iterDialogs 失败: ${String(err).slice(0, 120)}`);
        }

        // 2. 逐个会话拉历史，只投递水位线之后的消息
        for (const [chatId, info] of candidates) {
            const watermark = options.getWatermark(chatId);
            let chatDelivered = 0;

            try {
                const limit = Math.min(
                    options.maxMessagesPerChat,
                    // 有未读数时按未读数多取一点，避免边界漏掉
                    info.unread > 0 ? info.unread + 5 : options.maxMessagesPerChat,
                );
                const history = await this.client.getHistory(Number(info.rawId) || info.rawId, { limit });
                if (!Array.isArray(history)) continue;

                // getHistory 返回新→旧，反转成时间正序投递
                for (const raw of [...history].reverse()) {
                    const normalized = await this.normalizeIncomingMessage(raw, { skipMediaDownload });
                    if (!normalized || !normalized.messageId || !normalized.text) continue;
                    if (normalized.chatId !== chatId) continue;
                    // 自己发的消息不需要补抓
                    if (selfCompositeId && normalized.userId === selfCompositeId) continue;
                    if (!isNewerThanWatermark(
                        { messageId: normalized.messageId, timestamp: normalized.timestamp },
                        watermark,
                        "numeric-id",
                        options.since,
                    )) continue;

                    options.deliver(buildTelegramNcMessage(normalized));
                    chatDelivered++;
                    if (chatDelivered >= options.maxMessagesPerChat) break;
                }
            } catch (err) {
                notes.push(`${chatId} getHistory 失败: ${String(err).slice(0, 120)}`);
                continue;
            }

            if (chatDelivered > 0) {
                chatsTouched++;
                delivered += chatDelivered;
                log.info("Telegram 补抓会话", { chatId, delivered: chatDelivered, unread: info.unread });
            }
        }

        return { chats: chatsTouched, messages: delivered, notes: summarizeBackfillNotes(notes) };
    }

    private async rebuildAfterStall(): Promise<void> {
        try {
            await this.teardownClient("offline recovery timeout");
            await this.start();
        } catch (err) {
            log.warn("Telegram 重建 client 失败，等待自动重连", { error: String(err) });
        }
    }

    /** 销毁当前 client，但不进入 stopped 状态（用于重连） */
    private async teardownClient(reason: string): Promise<void> {
        this.clearOfflineWatchdog();
        // bump 世代号：旧 client 的连接状态监听器立即失效
        this.clientGeneration++;
        this.catchingUp = false;
        const client = this.client;
        this.client = null;
        this.selfUser = null;
        if (!client) return;

        try {
            if (this.messageHandler) {
                client.onNewMessage?.remove?.(this.messageHandler);
            }
            await client.destroy?.();
        } catch (err) {
            log.warn("Telegram client 销毁失败", { reason, error: String(err) });
        }
        this.messageHandler = null;
    }

    private scheduleReconnect(reason: string): void {
        if (this.stopRequested || this.reconnectTimer) return;
        this.reconnectAttempts++;
        const delay = Math.min(
            TelegramAdapter.RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1),
            TelegramAdapter.RECONNECT_MAX_MS,
        );
        this.connection.markRetryScheduled(this.reconnectAttempts, delay);
        log.info(`TelegramAdapter 将在 ${delay}ms 后重连 (第 ${this.reconnectAttempts} 次)`, { reason });
        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            if (this.stopRequested) return;
            try {
                await this.teardownClient("reconnect");
                await this.start();
            } catch (err) {
                log.warn("TelegramAdapter 重连失败", { error: String(err) });
            }
        }, delay);
        if (this.reconnectTimer.unref) this.reconnectTimer.unref();
    }

    private clearReconnectTimer(): void {
        if (!this.reconnectTimer) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
    }

    canHandle(method: string): boolean {
        return method.startsWith("telegram.");
    }

    getWriteMethods(): string[] {
        return [
            "telegram.sendText",
            "telegram.sendMedia",
            "telegram.sendFile",
            "telegram.sendSticker",
            "telegram.sendTyping",
            "telegram.sendMediaGroup",
            "telegram.forwardMessage",
            "telegram.sendPoll",
            "telegram.sendInlineBotResult",
            "telegram.sendReaction",
            "telegram.editMessage",
            "telegram.deleteMessages",
            "telegram.pinMessage",
            "telegram.unpinMessage",
            "telegram.sendStory",
            "telegram.sendStoryReaction",
        ];
    }

    formatMention(_rawUserId: string, username?: string): string | undefined {
        return username ? `@${username}` : undefined;
    }

    getSceneTypeDefs(scene: string, baseTypeDefs: string): string | undefined {
        if (scene !== "telegram") return undefined;

        const filtered = this.config.mode === "userbot"
            ? baseTypeDefs.replace(/^\s*\/\/ \[USERBOT_ONLY_BEGIN\]\s*$/gm, "").replace(/^\s*\/\/ \[USERBOT_ONLY_END\]\s*$/gm, "")
            : baseTypeDefs.replace(/^\s*\/\/ \[USERBOT_ONLY_BEGIN\]\s*$[\s\S]*?^\s*\/\/ \[USERBOT_ONLY_END\]\s*$/gm, "");

        const modeNote = this.config.mode === "bot_api"
            ? `// 当前 Telegram adapter 模式: bot_api (HTTP Bot API)\n// 仅支持: ${[...BOT_API_METHODS].join(", ")}。其他方法及 mtcute 透传不可用。\n`
            : this.config.mode === "bot"
            ? "// 当前 Telegram adapter 模式: bot\n// 注意: bot mode 下不应使用历史读取、对话遍历、读回执、成员枚举等受限 API。\n"
            : "// 当前 Telegram adapter 模式: userbot\n// 可使用完整的 Telegram host proxy 能力面。\n";

        return `${modeNote}\n${filtered}`.trim();
    }

    async handleCall(method: string, args: unknown[]): Promise<unknown> {
        if (!this.client) {
            throw new Error("TelegramAdapter is not started");
        }

        if (this.config.mode === "bot_api" && !BOT_API_METHODS.has(method)) {
            throw new Error(`${method} is not supported in Telegram Bot API mode; MTProto methods require bot or userbot mode`);
        }

        // ─── /mute 写操作拦截 ───
        const MUTE_BLOCKED_METHODS = ["telegram.sendText", "telegram.sendMedia", "telegram.sendFile", "telegram.sendSticker", "telegram.sendTyping", "telegram.sendInlineBotResult", "telegram.forwardMessage"];
        if (MUTE_BLOCKED_METHODS.includes(method)) {
            // args[0] 可能是 raw ID（来自 sandbox）或 composite key，统一为 composite key 再查 mute 状态
            const chatId = ensureCompositeId("telegram", String(args[0] ?? ""));
            if (this.isChatMuted(chatId)) {
                const remaining = this.getMuteRemainingHours(chatId);
                const msg = `[禁言中] 你在该聊天已被 /mute，剩余 ${remaining}。所有发送操作已被抑制。`;
                log.info("mute 拦截写操作", { method, chatId, remaining });
                throw new Error(msg);
            }
        }

        switch (method) {
            case "telegram.getMe":
                return this.selfUser ?? this.normalizeUser(await this.client.getMe());
            case "telegram.sendText": {
                const peer = await this.ensurePeerCached(args[0]);
                const opts = this.normalizeReplyOpts(args[2]);
                const textLen = this.telegramInputTextLength(args[1]);
                await this.applyHumanizedDelay(String(args[0] ?? ""), textLen);
                return this.normalizeMessage(
                    await this.client.sendText(peer, args[1], opts),
                );
            }
            case "telegram.sendMedia": {
                const peer = await this.ensurePeerCached(args[0]);
                const opts = this.normalizeReplyOpts(args[2]);
                const mediaArg = this.prepareOutgoingMediaForSend(
                    "telegram.sendMedia",
                    this.checkOutgoingStickerMedia("telegram.sendMedia", args[1]),
                );

                const captionLen = mediaArg
                    && typeof mediaArg === "object"
                    && "caption" in mediaArg
                    && typeof (mediaArg as { caption?: unknown }).caption === "string"
                    ? (mediaArg as { caption: string }).caption.length
                    : 0;
                log.info("telegram.sendMedia:start", {
                    target: String(args[0] ?? ""),
                    captionLen,
                    media: this.describeOutgoingMediaForLog(mediaArg),
                });
                await this.applyHumanizedDelay(String(args[0] ?? ""), captionLen);
                try {
                    const sent = await this.client.sendMedia(peer, mediaArg, opts);
                    log.info("telegram.sendMedia:success", {
                        target: String(args[0] ?? ""),
                        messageId: this.readMessageId(sent),
                    });
                    return this.normalizeMessage(sent);
                } catch (err) {
                    log.warn("telegram.sendMedia:failed", {
                        target: String(args[0] ?? ""),
                        error: err instanceof Error ? err.message : String(err),
                        stack: err instanceof Error ? err.stack : undefined,
                    });
                    throw err;
                }
            }
            case "telegram.sendFile": {
                // args: [chatId, filePath, opts?]
                // opts: { caption?, replyTo?, fileName?, mimeType? }
                const peer = await this.ensurePeerCached(args[0]);
                const filePath = String(args[1] ?? "");
                const fileOpts = (args[2] ?? {}) as Record<string, unknown>;
                const sendOpts = this.normalizeReplyOpts(fileOpts);

                // 读取文件到 Buffer（host 侧完成，避免 IPC 序列化问题）
                const { readFileSync, existsSync, statSync } = await import("node:fs");
                const pathMod = await import("node:path");
                // 相对路径基于 workspace 目录解析（与 sandbox worker CWD 一致）
                const workspaceDir = pathMod.join(process.cwd(), "workspace");
                const resolvedPath = filePath.startsWith("/") ? pathMod.resolve(filePath) : pathMod.resolve(workspaceDir, filePath);

                if (!existsSync(resolvedPath)) {
                    throw new Error(`sendFile: 文件不存在: ${resolvedPath}`);
                }
                const stat = statSync(resolvedPath);
                if (!stat.isFile()) {
                    throw new Error(`sendFile: 路径不是文件: ${resolvedPath}`);
                }

                const buffer = readFileSync(resolvedPath);
                const fileName = typeof fileOpts.fileName === "string"
                    ? fileOpts.fileName
                    : pathMod.basename(resolvedPath);

                const media: Record<string, unknown> = {
                    type: "document",
                    file: buffer,
                    fileName,
                };
                if (typeof fileOpts.mimeType === "string") {
                    media.fileMime = fileOpts.mimeType;
                }
                if (typeof fileOpts.caption === "string") {
                    media.caption = fileOpts.caption;
                }

                const fileCaptionLen = typeof fileOpts.caption === "string" ? (fileOpts.caption as string).length : 0;
                await this.applyHumanizedDelay(String(args[0] ?? ""), fileCaptionLen);
                return this.normalizeMessage(
                    await this.client.sendMedia(peer, media, sendOpts),
                );
            }
            case "telegram.getChat": {
                const peer = await this.ensurePeerCached(args[0]);
                return this.normalizeChat(await this.client.getChat(peer));
            }
            case "telegram.getUser": {
                const peer = await this.ensurePeerCached(args[0]);
                return this.normalizeUser(await this.client.getUser(peer));
            }
            case "telegram.getChatMembers": {
                const peer = await this.ensurePeerCached(args[0]);
                const peers = await this.client.getChatMembers(peer, args[1]);
                // mtcute ChatMember 的 id/username 在 .user 子对象里，展平后才能拿到
                return peers.map((p: any) => this.normalizePeer(p?.user ?? p));
            }
            case "telegram.getHistory": {
                try {
                    const peer = await this.ensurePeerCached(args[0]);
                    const messages = await this.client.getHistory(peer, args[1]);
                    return messages.map((message: any) => this.normalizeMessage(message));
                } catch (err) {
                    const errMsg = err instanceof Error ? err.message : String(err);
                    // 提供可操作的错误信息，让 agent 不要反复重试 getHistory
                    if (errMsg.includes("inputPeer") || errMsg.includes("PEER") || errMsg.includes("resolve")) {
                        throw new Error(
                            `getHistory 失败 (peer 未解析): ${errMsg}. ` +
                            `请直接使用 telegram.sendText(chatId, text) 发送消息，不需要先获取历史消息。`
                        );
                    }
                    throw err;
                }
            }
            case "telegram.getDialogs": {
                const limit = this.readLimit(args[0], 20);
                const dialogs: PlainDialog[] = [];
                for await (const dialog of this.client.iterDialogs({ limit })) {
                    dialogs.push(this.normalizeDialog(dialog));
                }
                return dialogs;
            }
            case "telegram.findDialogs": {
                const limit = this.readLimit(args[1], 200);
                const dialogs = await this.findDialogsForPeers(args[0], limit);
                return dialogs.map((dialog: any) => this.normalizeDialog(dialog));
            }
            case "telegram.meetPeer":
            case "telegram.resolvePeer":
                return this.meetPeerForAgent(args[0], args[1]);
            case "telegram.queryInlineBot": {
                if (typeof this.client.call !== "function") {
                    throw new Error("queryInlineBot requires mtcute client.call support");
                }
                const inlineBot = await this.resolveInputUser(args[0]);
                const query = String(args[1] ?? "");
                const inlineOpts = (args[2] ?? {}) as Record<string, unknown>;
                const inlinePeer = await this.ensurePeerCached(inlineOpts.peer ?? "me");
                const raw = await this.client.call({
                    _: "messages.getInlineBotResults",
                    bot: inlineBot,
                    peer: inlinePeer,
                    query,
                    offset: typeof inlineOpts.offset === "string" ? inlineOpts.offset : "",
                });
                return this.normalizeInlineBotResults(raw);
            }
            case "telegram.sendInlineBotResult": {
                if (typeof this.client.call !== "function") {
                    throw new Error("sendInlineBotResult requires mtcute client.call support");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const queryId = this.toTelegramLong(args[1], "queryId");
                const resultId = String(args[2] ?? "");
                if (!resultId) throw new Error("sendInlineBotResult: resultId is required");
                const inlineSendOpts = (args[3] ?? {}) as Record<string, unknown>;
                const replyTo = this.buildInputReplyTo(inlineSendOpts);
                await this.applyHumanizedDelay(String(args[0] ?? ""), 0);
                const result = await this.client.call({
                    _: "messages.sendInlineBotResult",
                    peer,
                    queryId,
                    id: resultId,
                    randomId: this.randomLong(),
                    silent: inlineSendOpts.silent === true,
                    hideVia: inlineSendOpts.hideVia === true,
                    clearDraft: inlineSendOpts.clearDraft === true,
                    replyTo,
                });
                return this.toPlainTelegramValue(result);
            }
            case "telegram.mtcute":
                return this.handleMtcutePassthrough(args);
            case "telegram.readHistory": {
                const peer = await this.ensurePeerCached(args[0]);
                await this.client.readHistory(peer);
                return null;
            }
            case "telegram.sendTyping": {
                const peer = await this.ensurePeerCached(args[0]);
                await this.client.sendTyping(peer);
                return null;
            }
            case "telegram.joinChat": {
                const peer = await this.ensurePeerCached(args[0]);
                if (typeof this.client.joinChannel === "function") {
                    await this.client.joinChannel(peer);
                } else if (typeof this.client.joinChat === "function") {
                    await this.client.joinChat(peer);
                } else {
                    throw new Error("joinChat is not supported by the current Telegram client");
                }
                return null;
            }
            case "telegram.leaveChat": {
                const peer = await this.ensurePeerCached(args[0]);
                if (typeof this.client.leaveChannel === "function") {
                    await this.client.leaveChannel(peer);
                } else if (typeof this.client.leaveChat === "function") {
                    await this.client.leaveChat(peer);
                } else {
                    throw new Error("leaveChat is not supported by the current Telegram client");
                }
                return null;
            }
            case "telegram.downloadMedia": {
                // args[0] = fileId, args[1] = chatId, args[2] = messageId, args[3] = uniqueFileId
                const fileIdOrMedia = args[0];
                if (!fileIdOrMedia) throw new Error("downloadMedia: fileId is required");
                const uniqueFileId = typeof args[3] === "string" ? args[3] : undefined;
                const normalized = this.normalizeDownloadMediaInput(fileIdOrMedia, uniqueFileId);
                const buffer = await this.downloadMediaBuffer(normalized.location, args[1], args[2], normalized.uniqueFileId);
                return { buffer: buffer.toString("base64"), size: buffer.length };
            }
            case "telegram.sendSticker": {
                // args: [chatId, uniqueFileId, opts?]
                // Sticker file lookup + buffer read + sendMedia
                if (!this.mediaDownloader) {
                    throw new Error("sendSticker: mediaDownloader not injected into TelegramAdapter");
                }
                const stickerTarget = String(args[0] ?? "");
                const uniqueFileId = String(args[1] ?? "");
                if (!uniqueFileId) throw new Error("sendSticker: uniqueFileId 为空");
                this.stickerPolicy?.assertSendAllowed(uniqueFileId, {
                    method: "telegram.sendSticker",
                    searchApi: "telegram.searchStickers",
                });
                const stickerPath = this.mediaDownloader.getExistingPath(uniqueFileId);
                if (!stickerPath) throw new Error(`sendSticker: 未找到贴纸文件 uniqueFileId=${uniqueFileId}`);
                if (!fs.existsSync(stickerPath)) throw new Error(`sendSticker: 文件不存在 ${stickerPath}`);
                const preparedSticker = this.prepareOutgoingStickerForTelegram(stickerPath);
                const stickerOpts = args[2] ?? undefined;
                if (preparedSticker.kind === "video" || preparedSticker.kind === "animated") {
                    try {
                        const dynamicStickerMedia = await this.buildTelegramDynamicStickerMedia(preparedSticker);
                        return this.handleCall("telegram.sendMedia", [
                            stickerTarget,
                            { ...dynamicStickerMedia, uniqueFileId },
                            stickerOpts,
                        ]);
                    } catch (err) {
                        log.warn("sendSticker: 动态贴纸发送失败，降级为静态 webp", {
                            stickerPath,
                            kind: preparedSticker.kind,
                            error: String(err).slice(0, 200),
                        });
                        const fallbackSticker = await this.prepareOutgoingStaticStickerFallbackForTelegram(stickerPath);
                        return this.handleCall("telegram.sendMedia", [
                            stickerTarget,
                            {
                                type: "sticker",
                                file: fallbackSticker.buffer,
                                fileName: fallbackSticker.fileName,
                                fileMime: fallbackSticker.mimeType,
                                uniqueFileId,
                            },
                            stickerOpts,
                        ]);
                    }
                }
                return this.handleCall("telegram.sendMedia", [
                    stickerTarget,
                    {
                        type: "sticker",
                        file: preparedSticker.buffer,
                        fileName: preparedSticker.fileName,
                        fileMime: preparedSticker.mimeType,
                        uniqueFileId,
                    },
                    stickerOpts,
                ]);
            }
            case "telegram.searchStickers": {
                if (!this.stickerPolicy) throw new Error("telegram.searchStickers: stickerPolicy not injected into TelegramAdapter");
                const query = (args[0] ?? {}) as Record<string, unknown>;
                return this.stickerPolicy.searchStickers({
                    emoji: typeof query.emoji === "string" || Array.isArray(query.emoji) ? (query.emoji as string | string[]) : undefined,
                    keywords: typeof query.keywords === "string" || Array.isArray(query.keywords) ? (query.keywords as string | string[]) : undefined,
                    limit: typeof query.limit === "number" && Number.isFinite(query.limit) ? query.limit : undefined,
                });
            }
            // ─── 扩展: 主动拉取 ───
            case "telegram.getFullUser": {
                if (typeof this.client.getFullUser !== "function") {
                    throw new Error("getFullUser is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const fullUser = await this.client.getFullUser(peer);
                return this.normalizeFullUser(fullUser);
            }
            case "telegram.getFullChat": {
                if (typeof this.client.getFullChat !== "function") {
                    throw new Error("getFullChat is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const fullChat = await this.client.getFullChat(peer);
                return this.normalizeFullChat(fullChat);
            }
            case "telegram.getForumTopics": {
                if (typeof this.client.getForumTopics !== "function") {
                    throw new Error("getForumTopics is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const topicOpts = (args[1] ?? {}) as Record<string, unknown>;
                const limit = typeof topicOpts.limit === "number" ? topicOpts.limit : 100;
                const topics = await this.client.getForumTopics(peer, { limit });
                // getForumTopics returns ArrayPaginated which is array-like
                const topicArr = Array.isArray(topics) ? topics : (topics as any);
                return Array.isArray(topicArr) ? topicArr.map((t: any) => this.normalizeForumTopic(t)) : [];
            }
            case "telegram.getMessages": {
                if (typeof this.client.getMessages !== "function") {
                    throw new Error("getMessages is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const msgIds = args[1] as number[];
                const msgs = await this.client.getMessages(peer, msgIds);
                return msgs.map((m: any) => m ? this.normalizeMessage(m) : null);
            }
            case "telegram.searchMessages": {
                if (typeof this.client.searchMessages !== "function") {
                    throw new Error("searchMessages is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const query = String(args[1] ?? "");
                const searchOpts = (args[2] ?? {}) as Record<string, unknown>;
                const searchLimit = typeof searchOpts.limit === "number" ? searchOpts.limit : 50;
                const result = await this.client.searchMessages({ chatId: peer, query, limit: searchLimit });
                // searchMessages returns ArrayPaginated which is array-like
                const resultArr = Array.isArray(result) ? result : (result as any);
                return Array.isArray(resultArr) ? resultArr.map((m: any) => this.normalizeMessage(m)) : [];
            }
            case "telegram.getPollResults": {
                // 获取投票结果: 通过重新获取包含投票的消息来提取 poll media
                if (typeof this.client.getMessages !== "function") {
                    throw new Error("getPollResults requires getMessages support");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const pollMsgId = Number(args[1]);
                const msgs = await this.client.getMessages(peer, [pollMsgId]);
                const pollMsg = msgs?.[0];
                if (!pollMsg) return null;
                const media = (pollMsg as any)?.media;
                if (!media || media.type !== "poll") return null;
                return this.normalizePoll(media);
            }
            case "telegram.getMessageReactions": {
                if (typeof this.client.getMessageReactionsById !== "function") {
                    throw new Error("getMessageReactions is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const reactionMsgIds = args[1] as number[];
                const reactionsArr = await this.client.getMessageReactionsById(peer, reactionMsgIds);
                // Flatten all MessageReactions into a simple Reaction[] summary
                const result: Array<{ emoji: string; count: number }> = [];
                for (const mr of reactionsArr) {
                    if (!mr) continue;
                    const reactions = (mr as any)?.reactions ?? [];
                    for (const rc of reactions) {
                        const emoji = typeof rc?.emoji === "string" ? rc.emoji
                            : typeof rc?.emoji?.emoji === "string" ? rc.emoji.emoji
                            : String(rc?.emoji ?? "?");
                        result.push({ emoji, count: Number(rc?.count ?? 0) });
                    }
                }
                return result;
            }

            // ─── 扩展: 发送与交互 ───
            case "telegram.sendMediaGroup": {
                if (typeof this.client.sendMediaGroup !== "function") {
                    throw new Error("sendMediaGroup is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                let medias = args[1] as any[];
                const sendOpts = this.normalizeReplyOpts(args[2]);

                // 处理本地文件路径，避免底层上传流异步 open 失败后触发未处理 error 事件。
                medias = medias.map((m: any, index) => this.prepareOutgoingMediaForSend("telegram.sendMediaGroup", m, index));

                log.info("telegram.sendMediaGroup:start", {
                    target: String(args[0] ?? ""),
                    count: medias.length,
                    medias: medias.map((media) => this.describeOutgoingMediaForLog(media)),
                });
                await this.applyHumanizedDelay(String(args[0] ?? ""), 0);
                try {
                    const sentMsgs = await this.client.sendMediaGroup(peer, medias, sendOpts);
                    log.info("telegram.sendMediaGroup:success", {
                        target: String(args[0] ?? ""),
                        count: sentMsgs.length,
                        messageIds: sentMsgs.map((m: unknown) => this.readMessageId(m)),
                    });
                    return sentMsgs.map((m: any) => this.normalizeMessage(m));
                } catch (err) {
                    log.warn("telegram.sendMediaGroup:failed", {
                        target: String(args[0] ?? ""),
                        count: medias.length,
                        error: err instanceof Error ? err.message : String(err),
                        stack: err instanceof Error ? err.stack : undefined,
                    });
                    throw err;
                }
            }
            case "telegram.forwardMessage": {
                if (typeof this.client.forwardMessagesById !== "function") {
                    throw new Error("forwardMessage is not supported by the current Telegram client");
                }
                const toChatId = await this.ensurePeerCached(args[0]);
                const fromChatId = await this.ensurePeerCached(args[1]);
                const messageIds = this.normalizeMessageIds(args[2]);
                const forwardOpts = await this.normalizeForwardMessageOpts(args[3]);
                await this.applyHumanizedDelay(String(args[0] ?? ""), 0);
                const sentMsgs = await this.client.forwardMessagesById({
                    ...forwardOpts,
                    toChatId,
                    fromChatId,
                    messages: messageIds,
                });
                const normalized = Array.isArray(sentMsgs)
                    ? sentMsgs.map((m: any) => this.normalizeMessage(m))
                    : [];
                return Array.isArray(args[2]) ? normalized : normalized[0] ?? null;
            }
            case "telegram.sendPoll": {
                // sendPoll 通过 sendMedia + InputMedia.poll 实现
                const peer = await this.ensurePeerCached(args[0]);
                const question = String(args[1] ?? "");
                const options = args[2] as string[];
                const pollOpts = (args[3] ?? {}) as Record<string, unknown>;
                const sendOpts = this.normalizeReplyOpts(pollOpts);

                // 构造 InputMedia.poll 参数
                const pollMedia: Record<string, unknown> = {
                    type: "poll",
                    question,
                    answers: options.map(opt => ({ text: opt })),
                };
                if (typeof pollOpts.isAnonymous === "boolean") pollMedia.isAnonymous = pollOpts.isAnonymous;
                if (pollOpts.type === "quiz") {
                    pollMedia.quiz = true;
                    if (typeof pollOpts.correctOptionId === "number") pollMedia.correctOptionId = pollOpts.correctOptionId;
                    if (typeof pollOpts.explanation === "string") pollMedia.solution = pollOpts.explanation;
                }
                if (pollOpts.allowsMultipleAnswers === true) pollMedia.allowMultipleAnswers = true;

                await this.applyHumanizedDelay(String(args[0] ?? ""), question.length);
                return this.normalizeMessage(
                    await this.client.sendMedia(peer, pollMedia, sendOpts),
                );
            }
            case "telegram.sendReaction": {
                if (typeof this.client.sendReaction !== "function") {
                    throw new Error("sendReaction is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const reactionMsgId = Number(args[1]);
                const emoji = args[2];
                await this.client.sendReaction({
                    chatId: peer,
                    message: reactionMsgId,
                    emoji: emoji === null ? null : emoji,
                });
                return null;
            }
            case "telegram.editMessage": {
                if (typeof this.client.editMessage !== "function") {
                    throw new Error("editMessage is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const editMsgId = Number(args[1]);
                const newText = String(args[2] ?? "");
                const edited = await this.client.editMessage({
                    chatId: peer,
                    message: editMsgId,
                    text: newText,
                });
                return this.normalizeMessage(edited);
            }
            case "telegram.deleteMessages": {
                if (typeof this.client.deleteMessagesById !== "function") {
                    throw new Error("deleteMessages is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const deleteIds = args[1] as number[];
                await this.client.deleteMessagesById(peer, deleteIds, { revoke: true });
                return null;
            }
            case "telegram.pinMessage": {
                if (typeof this.client.pinMessage !== "function") {
                    throw new Error("pinMessage is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const pinMsgId = Number(args[1]);
                const pinOpts = (args[2] ?? {}) as Record<string, unknown>;
                await this.client.pinMessage({
                    chatId: peer,
                    message: pinMsgId,
                    notify: pinOpts.silent !== true,
                });
                return null;
            }
            case "telegram.unpinMessage": {
                if (typeof this.client.unpinMessage !== "function") {
                    throw new Error("unpinMessage is not supported by the current Telegram client");
                }
                const peer = await this.ensurePeerCached(args[0]);
                const unpinMsgId = Number(args[1]);
                await this.client.unpinMessage({
                    chatId: peer,
                    message: unpinMsgId,
                });
                return null;
            }
            case "telegram.canSendStory": {
                return this.handleMtcutePassthrough(["canSendStory", ...args]);
            }
            case "telegram.sendStory": {
                return this.handleMtcutePassthrough(["sendStory", ...args]);
            }
            case "telegram.sendStoryReaction": {
                return this.handleMtcutePassthrough(["sendStoryReaction", ...args]);
            }
            default:
                if (method.startsWith("telegram.")) {
                    const methodName = method.slice("telegram.".length);
                    if (methodName && methodName !== "mtcute") {
                        return this.handleMtcutePassthrough([methodName, ...args], { allowAnyNativeMethod: true });
                    }
                }
                throw new Error(`Unsupported TelegramAdapter call: ${method}`);
        }
    }

    private telegramInputTextLength(value: unknown): number {
        if (typeof value === "string") return value.length;
        if (value && typeof value === "object" && typeof (value as { text?: unknown }).text === "string") {
            return (value as { text: string }).text.length;
        }
        return 0;
    }

    private async resolveInputUser(peer: unknown): Promise<unknown> {
        if (peer && typeof peer === "object") {
            const raw = peer as Record<string, unknown>;
            if (typeof raw._ === "string" && raw._.startsWith("inputUser")) return peer;
        }
        if (typeof this.client.resolveUser !== "function") {
            throw new Error("resolveInputUser requires mtcute client.resolveUser support");
        }
        return this.client.resolveUser(this.normalizePeerArg(peer));
    }

    private async handleMtcutePassthrough(args: unknown[], opts: { allowAnyNativeMethod?: boolean } = {}): Promise<unknown> {
        const methodName = String(args[0] ?? "");
        if (isBlockedTelegramMtcuteNativeMethod(methodName)) {
            throw new Error(`telegram.${methodName || "(empty)"} is not exposed through built-in guides or sandbox policy`);
        }
        if (!opts.allowAnyNativeMethod && !isAllowedTelegramMtcutePassthroughMethod(methodName)) {
            throw new Error(`telegram.${methodName || "(empty)"} is not exposed through built-in guides`);
        }

        const fn = (this.client as Record<string, unknown>)[methodName];
        if (typeof fn !== "function") {
            throw new Error(`mtcute client does not support ${methodName}`);
        }

        const rawArgs = args.slice(1);
        const primaryArgs = rawArgs.map(arg => this.hydrateMtcuteArg(arg));

        try {
            const result = await this.invokeMtcuteMethod(fn as (...callArgs: unknown[]) => unknown, primaryArgs);
            return this.toSandboxMtcuteValue(result);
        } catch (primaryErr) {
            const fallbackArgs = await Promise.all(
                rawArgs.map(arg => this.prepareMtcutePassthroughArg(arg, undefined, methodName)),
            );
            try {
                const result = await this.invokeMtcuteMethod(fn as (...callArgs: unknown[]) => unknown, fallbackArgs);
                return this.toSandboxMtcuteValue(result);
            } catch (fallbackErr) {
                const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
                const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
                throw new Error(`${fallbackMsg}\n\n[原始 mtcute 调用错误] ${primaryMsg}`);
            }
        }
    }

    private async invokeMtcuteMethod(fn: (...callArgs: unknown[]) => unknown, callArgs: unknown[]): Promise<unknown> {
        const result = fn.apply(this.client, callArgs);
        return this.materializeMtcutePassthroughResult(result);
    }

    private async materializeMtcutePassthroughResult(result: unknown): Promise<unknown> {
        const awaited = await result;
        if (!awaited || typeof awaited !== "object") return awaited;
        const maybeAsyncIterable = awaited as { [Symbol.asyncIterator]?: () => AsyncIterator<unknown> };
        if (typeof maybeAsyncIterable[Symbol.asyncIterator] !== "function") return awaited;

        const items: unknown[] = [];
        for await (const item of awaited as AsyncIterable<unknown>) {
            items.push(item);
            if (items.length >= 500) break;
        }
        return items;
    }

    private hydrateMtcuteArg(value: unknown, key?: string): unknown {
        if (!value || typeof value !== "object") return value;
        if (value instanceof Date || Buffer.isBuffer(value) || value instanceof Uint8Array || Long.isLong(value)) {
            return value;
        }
        if (Array.isArray(value)) {
            let changed = false;
            const hydrated = value.map((item) => {
                const next = this.hydrateMtcuteArg(item, key);
                if (next !== item) changed = true;
                return next;
            });
            return changed ? hydrated : value;
        }

        const raw = value as Record<string, unknown>;
        const ref = raw[MTCUTE_OBJECT_REF_KEY];
        if (typeof ref === "string") {
            const found = this.mtcuteObjectRefs.get(ref);
            if (!found) {
                throw new Error(`mtcute object ref expired or unknown: ${ref}`);
            }
            found.lastAccessAt = Date.now();
            return found.value;
        }

        const bytes = raw[MTCUTE_BYTES_KEY];
        if (typeof bytes === "string") {
            return Buffer.from(bytes, "base64");
        }
        if (
            typeof raw.buffer === "string"
            && (key === "fileReference" || key === "bytes")
            && (raw.size == null || Number(raw.size) === Buffer.from(raw.buffer, "base64").length)
        ) {
            return Buffer.from(raw.buffer, "base64");
        }

        const longString = raw[MTCUTE_LONG_KEY];
        if (typeof longString === "string" && longString.trim()) {
            return Long.fromString(longString.trim(), false, 10);
        }
        if (
            typeof raw.low === "number"
            && typeof raw.high === "number"
            && Object.keys(raw).every(k => k === "low" || k === "high" || k === "unsigned")
        ) {
            return Long.fromBits(raw.low, raw.high, raw.unsigned === true);
        }

        let changed = false;
        const output: Record<string, unknown> = {};
        for (const [childKey, childValue] of Object.entries(raw)) {
            const next = this.hydrateMtcuteArg(childValue, childKey);
            if (next !== childValue) changed = true;
            output[childKey] = next;
        }
        return changed ? output : value;
    }

    private async prepareMtcutePassthroughArg(value: unknown, key?: string, methodName = "mtcute"): Promise<unknown> {
        const hydrated = this.hydrateMtcuteArg(value, key);
        if (
            value
            && typeof value === "object"
            && !Array.isArray(value)
            && typeof (value as Record<string, unknown>)[MTCUTE_OBJECT_REF_KEY] === "string"
        ) {
            return hydrated;
        }
        value = hydrated;

        if (typeof value === "string") {
            const normalized = this.normalizeMtcuteStringArg(value, key);
            return this.isFileLikeKey(key) ? this.prepareMtcuteFileLike(normalized, methodName, key) : normalized;
        }
        if (Array.isArray(value)) {
            return Promise.all(value.map(item => this.prepareMtcutePassthroughArg(item, key, methodName)));
        }
        if (!value || typeof value !== "object") return value;
        if (value instanceof Date || Buffer.isBuffer(value) || value instanceof Uint8Array || Long.isLong(value)) {
            return value;
        }
        const raw = value as Record<string, unknown>;

        const output: Record<string, unknown> = {};
        for (const [childKey, childValue] of Object.entries(raw)) {
            output[childKey] = await this.prepareMtcutePassthroughArg(childValue, childKey, methodName);
        }
        return output;
    }

    private normalizeMtcuteStringArg(value: string, key?: string): string | number {
        const trimmed = value.trim();
        const stripped = trimmed.startsWith("telegram:") ? trimmed.slice("telegram:".length) : trimmed;
        if (this.isPeerLikeKey(key) && /^-?\d+$/.test(stripped)) {
            const asNumber = Number(stripped);
            if (Number.isSafeInteger(asNumber)) return asNumber;
        }
        return stripped;
    }

    private isPeerLikeKey(key?: string): boolean {
        if (!key) return false;
        return /^(chat|chatId|peer|peerId|user|userId|fromChatId|toChatId|participantId|owner|asPeer|sendAs)$/i.test(key);
    }

    private isFileLikeKey(key?: string): boolean {
        if (!key) return false;
        return /^(file|media|thumb|thumbnail|videoCover|sticker|photo)$/i.test(key);
    }

    private normalizeInlineBotResults(raw: unknown): Record<string, unknown> {
        const source = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
        const rawResults = Array.isArray(source.results) ? source.results : [];
        return {
            queryId: this.longToString(source.queryId),
            nextOffset: typeof source.nextOffset === "string" ? source.nextOffset : undefined,
            results: rawResults.map((item) => this.normalizeInlineBotResult(item)),
            raw: this.toPlainTelegramValue(raw),
        };
    }

    private normalizeInlineBotResult(raw: unknown): Record<string, unknown> {
        const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
        const title = typeof item.title === "string" ? item.title : undefined;
        const description = typeof item.description === "string" ? item.description : undefined;
        return {
            id: String(item.id ?? ""),
            type: typeof item.type === "string" ? item.type : typeof item._ === "string" ? item._ : undefined,
            title,
            description,
            sendMessage: this.toPlainTelegramValue(item.sendMessage),
            raw: this.toPlainTelegramValue(raw),
        };
    }

    private buildInputReplyTo(opts: Record<string, unknown>): unknown {
        if (!("replyTo" in opts) || opts.replyTo == null) return undefined;
        const replyToMsgId = Number(opts.replyTo);
        if (!Number.isFinite(replyToMsgId)) return undefined;
        const topMsgId = Number(opts.topMsgId);
        return {
            _: "inputReplyToMessage",
            replyToMsgId,
            ...(Number.isFinite(topMsgId) ? { topMsgId } : {}),
        };
    }

    private toTelegramLong(value: unknown, label: string): Long {
        if (Long.isLong(value)) return value;
        if (typeof value === "number" && Number.isFinite(value)) {
            return Long.fromNumber(value);
        }
        if (typeof value === "string" && value.trim()) {
            return Long.fromString(value.trim(), false, 10);
        }
        if (value && typeof value === "object") {
            const raw = value as Record<string, unknown>;
            if (typeof raw.low === "number" && typeof raw.high === "number") {
                return Long.fromBits(raw.low, raw.high, raw.unsigned === true);
            }
        }
        throw new Error(`${label} must be a Telegram Long-compatible string, number, or { low, high } object`);
    }

    private randomLong(): Long {
        const buf = randomBytes(8);
        return Long.fromBits(buf.readInt32LE(0), buf.readInt32LE(4), false);
    }

    private longToString(value: unknown): string {
        if (Long.isLong(value)) return value.toString();
        if (typeof value === "bigint") return value.toString();
        if (typeof value === "number" || typeof value === "string") return String(value);
        if (value && typeof value === "object") {
            const raw = value as Record<string, unknown>;
            if (typeof raw.low === "number" && typeof raw.high === "number") {
                return Long.fromBits(raw.low, raw.high, raw.unsigned === true).toString();
            }
        }
        return "";
    }

    /**
     * sendMedia 的贴纸策略校验：type=sticker 时按 sticker_sending_mode 拦截，
     * 校验通过后剥掉策略用的 uniqueFileId 标记，避免透传给 mtcute。
     */
    private checkOutgoingStickerMedia(method: string, media: unknown): unknown {
        if (!this.stickerPolicy || !media || typeof media !== "object" || Array.isArray(media)) return media;
        const record = media as Record<string, unknown>;
        if (record.type !== "sticker") return media;
        this.stickerPolicy.assertSendAllowed(
            typeof record.uniqueFileId === "string" && record.uniqueFileId ? record.uniqueFileId : undefined,
            { method, searchApi: "telegram.searchStickers" },
        );
        if ("uniqueFileId" in record) {
            const { uniqueFileId: _policyMarker, ...rest } = record;
            return rest;
        }
        return media;
    }

    private prepareOutgoingMediaForSend(method: string, media: unknown, mediaIndex?: number): unknown {
        if (typeof media === "string") {
            const prepared = this.prepareOutgoingLocalMediaFile(method, media, mediaIndex);
            return prepared
                ? { type: "auto", file: prepared.buffer, fileName: prepared.fileName, fileSize: prepared.fileSize }
                : media;
        }
        if (!media || typeof media !== "object" || Array.isArray(media)) return media;
        if (media instanceof Date || Buffer.isBuffer(media) || media instanceof Uint8Array || Long.isLong(media)) return media;

        const record = media as Record<string, unknown>;
        const prepared = this.prepareOutgoingLocalMediaFile(method, record.file, mediaIndex);
        if (!prepared) return media;
        return {
            ...record,
            file: prepared.buffer,
            fileName: typeof record.fileName === "string" && record.fileName.trim() ? record.fileName : prepared.fileName,
            fileSize: typeof record.fileSize === "number" && Number.isFinite(record.fileSize) ? record.fileSize : prepared.fileSize,
        };
    }

    private prepareOutgoingLocalMediaFile(
        method: string,
        source: unknown,
        mediaIndex?: number,
    ): { buffer: Buffer; fileName: string; fileSize: number } | null {
        if (typeof source !== "string") return null;
        const raw = source.trim();
        if (!raw || /^(https?:|data:)/i.test(raw)) return null;

        const hasFileScheme = /^file:/i.test(raw);
        const localPath = hasFileScheme ? this.localPathFromFileUri(raw) : raw;
        if (!localPath.trim()) {
            log.warn(`${method}:localFileResolveFailed`, {
                source: this.truncateForLog(raw),
                mediaIndex,
                error: "empty file path",
            });
            throw new Error(`${method}: 本地媒体路径为空: ${this.truncateForLog(raw)}`);
        }
        if (!hasFileScheme && !this.isLikelyOutgoingLocalMediaPath(localPath)) return null;

        const candidates = this.localUploadPathCandidates(localPath);
        log.info(`${method}:localFileResolveStart`, {
            source: this.truncateForLog(raw),
            mediaIndex,
            candidates,
        });

        let resolvedPath: string;
        try {
            resolvedPath = this.resolveExistingMtcuteUploadPath(localPath, true);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log.warn(`${method}:localFileResolveFailed`, {
                source: this.truncateForLog(raw),
                mediaIndex,
                candidates,
                error: message,
            });
            throw new Error(`${method}: 本地媒体文件不可用: ${this.truncateForLog(raw)}: ${message}`);
        }

        try {
            const buffer = fs.readFileSync(resolvedPath);
            const fileName = path.basename(resolvedPath);
            log.info(`${method}:localFileBuffered`, {
                source: this.truncateForLog(raw),
                mediaIndex,
                resolvedPath,
                fileName,
                fileSize: buffer.length,
            });
            return { buffer, fileName, fileSize: buffer.length };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log.warn(`${method}:localFileReadFailed`, {
                source: this.truncateForLog(raw),
                mediaIndex,
                resolvedPath,
                error: message,
            });
            throw new Error(`${method}: 读取本地媒体失败: ${resolvedPath}: ${message}`);
        }
    }

    private isLikelyOutgoingLocalMediaPath(filePath: string): boolean {
        const trimmed = filePath.trim();
        if (!trimmed || /^(https?:|data:)/i.test(trimmed)) return false;
        if (path.isAbsolute(trimmed)) return true;
        if (trimmed.startsWith("./") || trimmed.startsWith("../")) return true;
        if (/[\\/]/.test(trimmed)) return true;
        return OUTGOING_MEDIA_FILE_EXTENSIONS.has(path.extname(trimmed).toLowerCase());
    }

    private describeOutgoingMediaForLog(media: unknown): Record<string, unknown> {
        if (media == null) return { kind: "null" };
        if (typeof media === "string") return { kind: "string", value: this.truncateForLog(media) };
        if (Buffer.isBuffer(media)) return { kind: "buffer", fileSize: media.length };
        if (media instanceof Uint8Array) return { kind: "uint8array", fileSize: media.byteLength };
        if (Array.isArray(media)) return { kind: "array", length: media.length };
        if (typeof media !== "object") return { kind: typeof media };

        const record = media as Record<string, unknown>;
        const file = record.file;
        const fileInfo = Buffer.isBuffer(file)
            ? { kind: "buffer", fileSize: file.length }
            : file instanceof Uint8Array
                ? { kind: "uint8array", fileSize: file.byteLength }
                : typeof file === "string"
                    ? { kind: "string", value: this.truncateForLog(file) }
                    : file == null
                        ? { kind: "missing" }
                        : { kind: typeof file };

        return {
            kind: "object",
            type: typeof record.type === "string" ? record.type : undefined,
            file: fileInfo,
            fileName: typeof record.fileName === "string" ? record.fileName : undefined,
            hasCaption: typeof record.caption === "string" && record.caption.length > 0,
        };
    }

    private readMessageId(message: unknown): string | undefined {
        if (!message || typeof message !== "object") return undefined;
        const raw = message as Record<string, unknown>;
        const id = raw.id ?? raw.messageId;
        return id == null ? undefined : String(id);
    }

    private truncateForLog(value: string, maxLength = 240): string {
        return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
    }

    private prepareMtcuteFileLike(file: unknown, methodName = "mtcute", key?: string): unknown {
        if (typeof file !== "string") return file;
        const trimmed = file.trim();
        if (!trimmed) return file;
        if (/^(https?:|data:)/i.test(trimmed)) return trimmed;

        if (/^file:/i.test(trimmed)) {
            const localPath = this.localPathFromFileUri(trimmed);
            if (!localPath) {
                throw new Error("mtcute 文件路径为空: file:");
            }
            const existing = this.resolveMtcuteFileLikePath(localPath, true, methodName, key, trimmed);
            return `file:${existing}`;
        }

        if (!this.isLikelyOutgoingLocalMediaPath(trimmed)) return file;

        const existing = this.resolveMtcuteFileLikePath(trimmed, true, methodName, key, trimmed);
        return existing ? `file:${existing}` : file;
    }

    private resolveMtcuteFileLikePath(
        filePath: string,
        requireExists: true,
        methodName: string,
        key: string | undefined,
        source: string,
    ): string;
    private resolveMtcuteFileLikePath(
        filePath: string,
        requireExists: false,
        methodName: string,
        key: string | undefined,
        source: string,
    ): string | null;
    private resolveMtcuteFileLikePath(
        filePath: string,
        requireExists: boolean,
        methodName: string,
        key: string | undefined,
        source: string,
    ): string | null;
    private resolveMtcuteFileLikePath(
        filePath: string,
        requireExists: boolean,
        methodName: string,
        key: string | undefined,
        source: string,
    ): string | null {
        const candidates = this.localUploadPathCandidates(filePath);
        log.info("telegram.mtcute:fileLikeResolveStart", {
            methodName,
            key,
            source: this.truncateForLog(source),
            requireExists,
            candidates,
        });
        try {
            const existing = requireExists
                ? this.resolveExistingMtcuteUploadPath(filePath, true)
                : this.resolveExistingMtcuteUploadPath(filePath, false);
            if (existing) {
                log.info("telegram.mtcute:fileLikeResolved", {
                    methodName,
                    key,
                    source: this.truncateForLog(source),
                    resolvedPath: existing,
                });
            }
            return existing;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log.warn("telegram.mtcute:fileLikeResolveFailed", {
                methodName,
                key,
                source: this.truncateForLog(source),
                requireExists,
                candidates,
                error: message,
            });
            throw err;
        }
    }

    private localPathFromFileUri(fileUri: string): string {
        if (/^file:\/\//i.test(fileUri)) {
            try {
                return fileURLToPath(fileUri);
            } catch {
                // Fall through to the plain file: stripping path below.
            }
        }
        return fileUri.replace(/^file:/i, "");
    }

    private resolveExistingMtcuteUploadPath(filePath: string, requireExists: true): string;
    private resolveExistingMtcuteUploadPath(filePath: string, requireExists: false): string | null;
    private resolveExistingMtcuteUploadPath(filePath: string, requireExists: boolean): string | null {
        const candidates = this.localUploadPathCandidates(filePath);
        const existing = candidates.find(candidate => fs.existsSync(candidate));
        if (!existing) {
            if (requireExists) {
                throw new Error(`mtcute 文件不存在: ${filePath} (尝试: ${candidates.join(", ")})`);
            }
            return null;
        }
        const stat = fs.statSync(existing);
        if (!stat.isFile()) {
            throw new Error(`mtcute 文件路径不是文件: ${existing}`);
        }
        try {
            fs.accessSync(existing, fs.constants.R_OK);
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            throw new Error(`mtcute 文件不可读: ${existing}: ${reason}`);
        }
        return existing;
    }

    private localUploadPathCandidates(filePath: string): string[] {
        const candidates = [
            path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(process.cwd(), filePath),
            path.resolve(process.cwd(), "workspace", filePath),
        ];
        return [...new Set(candidates)];
    }

    private rememberMtcuteObjectRef(value: object): string {
        const existing = this.mtcuteObjectRefByValue.get(value);
        if (existing && this.mtcuteObjectRefs.has(existing)) {
            const found = this.mtcuteObjectRefs.get(existing);
            if (found) found.lastAccessAt = Date.now();
            return existing;
        }
        if (existing) this.mtcuteObjectRefByValue.delete(value);

        this.pruneMtcuteObjectRefs();
        const ref = `mtcute_${Date.now().toString(36)}_${++this.mtcuteObjectRefCounter}`;
        const now = Date.now();
        this.mtcuteObjectRefByValue.set(value, ref);
        this.mtcuteObjectRefs.set(ref, {
            value,
            createdAt: now,
            lastAccessAt: now,
            type: this.describeMtcuteObjectType(value),
        });
        return ref;
    }

    private pruneMtcuteObjectRefs(): void {
        if (this.mtcuteObjectRefs.size < MAX_MTCUTE_OBJECT_REFS) return;
        const overflow = this.mtcuteObjectRefs.size - MAX_MTCUTE_OBJECT_REFS + 100;
        const oldest = [...this.mtcuteObjectRefs.entries()]
            .sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt)
            .slice(0, Math.max(overflow, 1));
        for (const [ref] of oldest) {
            this.mtcuteObjectRefs.delete(ref);
        }
    }

    private describeMtcuteObjectType(value: object): string | undefined {
        const raw = value as Record<string, unknown>;
        if (typeof raw.type === "string") return raw.type;
        if (typeof raw._ === "string") return raw._;
        const ctorName = value.constructor?.name;
        return ctorName && ctorName !== "Object" ? ctorName : undefined;
    }

    private toSandboxMtcuteValue(value: unknown, seen = new WeakMap<object, string>()): unknown {
        if (value == null) return value;
        if (Long.isLong(value)) {
            const text = value.toString();
            return { [MTCUTE_LONG_KEY]: text, value: text };
        }
        if (typeof value === "bigint") return value.toString();
        if (typeof value !== "object") return value;
        if (value instanceof Date) return value.toISOString();
        if (Buffer.isBuffer(value)) {
            const text = value.toString("base64");
            return { [MTCUTE_BYTES_KEY]: text, buffer: text, size: value.length };
        }
        if (value instanceof Uint8Array) {
            const buffer = Buffer.from(value);
            const text = buffer.toString("base64");
            return { [MTCUTE_BYTES_KEY]: text, buffer: text, size: value.byteLength };
        }
        if (Array.isArray(value)) {
            return value.map(item => this.toSandboxMtcuteValue(item, seen));
        }

        const circularRef = seen.get(value);
        if (circularRef) {
            return { [MTCUTE_OBJECT_REF_KEY]: circularRef, circular: true };
        }

        const ref = this.rememberMtcuteObjectRef(value);
        seen.set(value, ref);
        const output: Record<string, unknown> = {
            [MTCUTE_OBJECT_REF_KEY]: ref,
        };
        const type = this.mtcuteObjectRefs.get(ref)?.type;
        if (type) output[MTCUTE_OBJECT_TYPE_KEY] = type;

        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (typeof item === "function" || typeof item === "symbol") continue;
            output[key] = this.toSandboxMtcuteValue(item, seen);
        }
        return output;
    }

    private toPlainTelegramValue(value: unknown, seen = new WeakSet<object>()): unknown {
        if (value == null) return value;
        if (Long.isLong(value)) return value.toString();
        if (typeof value === "bigint") return value.toString();
        if (typeof value !== "object") return value;
        if (value instanceof Date) return value.toISOString();
        if (Buffer.isBuffer(value)) {
            return { buffer: value.toString("base64"), size: value.length };
        }
        if (value instanceof Uint8Array) {
            return { buffer: Buffer.from(value).toString("base64"), size: value.byteLength };
        }
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
        if (Array.isArray(value)) {
            return value.map(item => this.toPlainTelegramValue(item, seen));
        }

        const output: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (typeof item === "function" || typeof item === "symbol") continue;
            output[key] = this.toPlainTelegramValue(item, seen);
        }
        return output;
    }

    private validateConfig(): void {
        if (!["bot", "bot_api", "userbot"].includes(this.config.mode)) {
            throw new Error("telegram.mode must be bot, bot_api, or userbot");
        }
        if (this.config.mode === "bot_api") {
            if (!this.config.botToken?.trim()) throw new Error("telegram.bot_token is required in bot_api mode");
            return;
        }
        if (!this.config.apiId || !this.config.apiHash) {
            throw new Error("Telegram API credentials are missing in config.yaml (telegram.api_id / telegram.api_hash)");
        }

        if (this.config.mode === "bot" && !this.config.botToken) {
            throw new Error("telegram.bot_token is required in bot mode");
        }

        if (this.config.mode === "userbot" && !this.config.phone) {
            throw new Error("telegram.phone is required in userbot mode");
        }
    }

    private prepareOutgoingStickerForTelegram(sourcePath: string): PreparedTelegramSticker {
        const lowerPath = sourcePath.toLowerCase();
        if (lowerPath.endsWith(".tgs")) {
            return {
                kind: "animated",
                path: sourcePath,
                fileName: this.ensureFileNameExtension(path.basename(sourcePath), ".tgs"),
                mimeType: "application/x-tgsticker",
            };
        }
        if (lowerPath.endsWith(".webm")) {
            return {
                kind: "video",
                path: sourcePath,
                fileName: this.ensureFileNameExtension(path.basename(sourcePath), ".webm"),
                mimeType: "video/webm",
            };
        }
        if (lowerPath.endsWith(".webp")) {
            return {
                kind: "static",
                path: sourcePath,
                buffer: fs.readFileSync(sourcePath),
                fileName: this.ensureFileNameExtension(path.basename(sourcePath), ".webp"),
                mimeType: "image/webp",
            };
        }

        if (this.isAnimatedStickerSource(sourcePath)) {
            try {
                const webmPath = this.convertStickerAnimationToTelegramWebm(sourcePath);
                return {
                    kind: "video",
                    path: webmPath,
                    fileName: path.basename(webmPath),
                    mimeType: "video/webm",
                };
            } catch (err) {
                log.warn("sendSticker: GIF 转 webm 失败，降级为静态 webp", {
                    sourcePath,
                    error: String(err).slice(0, 200),
                });
            }
        }

        const webpPath = this.convertStickerImageToTelegramWebp(sourcePath);
        return {
            kind: "static",
            path: webpPath,
            buffer: fs.readFileSync(webpPath),
            fileName: path.basename(webpPath),
            mimeType: "image/webp",
        };
    }

    private async prepareOutgoingStaticStickerFallbackForTelegram(sourcePath: string): Promise<Extract<PreparedTelegramSticker, { kind: "static" }>> {
        const fallbackSourcePath = sourcePath.toLowerCase().endsWith(".tgs")
            ? await this.renderTgsStickerFirstFrameToPng(sourcePath)
            : sourcePath;
        const webpPath = this.convertStickerImageToTelegramWebp(fallbackSourcePath);
        return {
            kind: "static",
            path: webpPath,
            buffer: fs.readFileSync(webpPath),
            fileName: path.basename(webpPath),
            mimeType: "image/webp",
        };
    }

    private convertStickerImageToTelegramWebp(sourcePath: string): string {
        const outPath = this.outgoingTelegramStickerPath(sourcePath, "static-webp-v1", ".webp");
        if (this.hasUsableFile(outPath)) return outPath;

        const attempts = [
            { size: 512, quality: 90 },
            { size: 512, quality: 80 },
            { size: 384, quality: 80 },
            { size: 320, quality: 75 },
        ];
        let lastError: unknown;
        for (const attempt of attempts) {
            try {
                execFileSync("ffmpeg", [
                    "-hide_banner", "-loglevel", "error",
                    "-y",
                    "-i", sourcePath,
                    "-vf", `scale=${attempt.size}:${attempt.size}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba`,
                    "-frames:v", "1",
                    "-an",
                    "-c:v", "libwebp",
                    "-quality", String(attempt.quality),
                    "-compression_level", "6",
                    outPath,
                ], {
                    timeout: 15000,
                    maxBuffer: 20 * 1024 * 1024,
                });
                if (this.hasUsableFile(outPath)) {
                    if (fs.statSync(outPath).size <= 512 * 1024 || attempt === attempts.at(-1)) {
                        return outPath;
                    }
                }
            } catch (err) {
                lastError = err;
            }
        }
        throw new Error(`sendSticker: 贴纸转 WebP 失败: ${String(lastError ?? "unknown error").slice(0, 200)}`);
    }

    private convertStickerAnimationToTelegramWebm(sourcePath: string): string {
        const outPath = this.outgoingTelegramStickerPath(sourcePath, "animated-webm-v1", ".webm");
        if (this.hasUsableFile(outPath)) return outPath;

        const attempts = [
            { size: 512, fps: 30, crf: 34 },
            { size: 384, fps: 24, crf: 40 },
            { size: 320, fps: 20, crf: 46 },
        ];
        let lastError: unknown;
        for (const attempt of attempts) {
            try {
                const filter = [
                    `fps=${attempt.fps}`,
                    `scale=${attempt.size}:${attempt.size}:force_original_aspect_ratio=decrease:flags=lanczos`,
                    "scale=max(2\\,trunc(iw/2)*2):max(2\\,trunc(ih/2)*2)",
                    "format=yuva420p",
                ].join(",");
                execFileSync("ffmpeg", [
                    "-hide_banner", "-loglevel", "error",
                    "-y",
                    "-t", "3",
                    "-i", sourcePath,
                    "-an",
                    "-vf", filter,
                    "-c:v", "libvpx-vp9",
                    "-pix_fmt", "yuva420p",
                    "-b:v", "0",
                    "-crf", String(attempt.crf),
                    "-deadline", "good",
                    "-cpu-used", "4",
                    outPath,
                ], {
                    timeout: 20000,
                    maxBuffer: 20 * 1024 * 1024,
                });
                if (this.hasUsableFile(outPath)) {
                    if (fs.statSync(outPath).size <= 512 * 1024 || attempt === attempts.at(-1)) {
                        return outPath;
                    }
                }
            } catch (err) {
                lastError = err;
            }
        }
        throw new Error(`sendSticker: GIF 贴纸转 WebM 失败: ${String(lastError ?? "unknown error").slice(0, 200)}`);
    }

    private async buildTelegramDynamicStickerMedia(sticker: Extract<PreparedTelegramSticker, { kind: "video" | "animated" }>): Promise<Record<string, unknown>> {
        const normalizeInputFile = this.client?._normalizeInputFile?.bind(this.client);
        if (typeof normalizeInputFile !== "function") {
            throw new Error("sendSticker: 当前 Telegram client 不支持上传动态贴纸");
        }

        const stat = fs.statSync(sticker.path);
        const inputFile = await normalizeInputFile(`file:${sticker.path}`, {
            fileName: sticker.fileName,
            fileMime: sticker.mimeType,
            fileSize: stat.size,
        });
        const attributes: Array<Record<string, unknown>> = [
            { _: "documentAttributeFilename", fileName: sticker.fileName },
            {
                _: "documentAttributeSticker",
                stickerset: { _: "inputStickerSetEmpty" },
                alt: "",
            },
        ];
        if (sticker.kind === "video") {
            const metadata = this.probeVideoMetadata(sticker.path);
            attributes.push({
                _: "documentAttributeVideo",
                duration: metadata.duration ?? 0,
                w: metadata.width ?? 512,
                h: metadata.height ?? 512,
                supportsStreaming: true,
            });
        }

        const media: Record<string, unknown> = {
            _: "inputMediaUploadedDocument",
            file: inputFile,
            mimeType: sticker.mimeType,
            attributes,
        };
        if (sticker.kind === "video") {
            media.nosoundVideo = true;
        }
        return media;
    }

    private outgoingTelegramStickerPath(sourcePath: string, variant: string, ext: ".webp" | ".webm" | ".png"): string {
        const stat = fs.statSync(sourcePath);
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:${variant}`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "tg-converted");
        fs.mkdirSync(outDir, { recursive: true });
        const rawBase = path.basename(sourcePath, path.extname(sourcePath));
        const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "sticker";
        return path.join(outDir, `${safeBase}_${hash}${ext}`);
    }

    private async renderTgsStickerFirstFrameToPng(sourcePath: string): Promise<string> {
        const outPath = this.outgoingTelegramStickerPath(sourcePath, "tgs-first-frame-v1", ".png");
        if (this.hasUsableFile(outPath)) return outPath;

        const { createCanvas, LottieAnimation } = await import("@napi-rs/canvas");
        const { gunzipSync } = await import("node:zlib");
        const lottieJson = gunzipSync(fs.readFileSync(sourcePath)).toString("utf-8");
        const anim = LottieAnimation.loadFromData(lottieJson);
        const canvas = createCanvas(anim.width || 512, anim.height || 512);
        const ctx = canvas.getContext("2d");
        anim.seekFrame(0);
        anim.render(ctx as any);
        fs.writeFileSync(outPath, Buffer.from(canvas.toBuffer("image/png")));
        return outPath;
    }

    private isAnimatedStickerSource(sourcePath: string): boolean {
        try {
            const raw = execFileSync("ffprobe", [
                "-v", "error",
                "-select_streams", "v:0",
                "-count_frames",
                "-show_entries", "stream=nb_read_frames",
                "-of", "default=nokey=1:noprint_wrappers=1",
                sourcePath,
            ], {
                timeout: 5000,
                maxBuffer: 1024 * 1024,
            }).toString().trim();
            const frames = Number(raw.split(/\s+/)[0]);
            return Number.isFinite(frames) ? frames > 1 : sourcePath.toLowerCase().endsWith(".gif");
        } catch {
            return sourcePath.toLowerCase().endsWith(".gif");
        }
    }

    private probeVideoMetadata(filePath: string): { width?: number; height?: number; duration?: number } {
        try {
            const raw = execFileSync("ffprobe", [
                "-v", "error",
                "-select_streams", "v:0",
                "-show_entries", "stream=width,height,duration",
                "-of", "json",
                filePath,
            ], {
                timeout: 5000,
                maxBuffer: 1024 * 1024,
            }).toString();
            const parsed = JSON.parse(raw) as { streams?: Array<{ width?: number; height?: number; duration?: string | number }> };
            const stream = parsed.streams?.[0];
            if (!stream) return {};
            const duration = Number(stream.duration);
            return {
                width: typeof stream.width === "number" ? stream.width : undefined,
                height: typeof stream.height === "number" ? stream.height : undefined,
                duration: Number.isFinite(duration) ? Math.ceil(duration) : undefined,
            };
        } catch {
            return {};
        }
    }

    private ensureFileNameExtension(fileName: string, ext: ".webp" | ".webm" | ".tgs"): string {
        return fileName.toLowerCase().endsWith(ext) ? fileName : `${fileName}${ext}`;
    }

    private hasUsableFile(filePath: string): boolean {
        try {
            return fs.existsSync(filePath) && fs.statSync(filePath).isFile() && fs.statSync(filePath).size > 0;
        } catch {
            return false;
        }
    }

    // ─── /mute 公开查询方法（invisible/blocked 已迁移到跨平台 userGate） ───

    /** 检查聊天是否被 mute（未过期） */
    isChatMuted(chatId: string): boolean {
        const expiry = this.mutedChats.get(chatId);
        if (expiry === undefined) return false;
        if (Date.now() >= expiry) {
            this.mutedChats.delete(chatId);
            return false;
        }
        return true;
    }

    /** 获取 mute 剩余时间的可读字符串 */
    private getMuteRemainingHours(chatId: string): string {
        const expiry = this.mutedChats.get(chatId);
        if (!expiry) return "0 小时";
        const remainMs = Math.max(0, expiry - Date.now());
        const remainMin = Math.ceil(remainMs / 60_000);
        if (remainMin < 60) return `${remainMin} 分钟`;
        const remainH = (remainMs / 3_600_000).toFixed(1);
        return `${remainH} 小时`;
    }

    /** 外部设置 mute（Dashboard 用） */
    muteChat(chatId: string, hours: number): void {
        const h = Math.max(0.1, Math.min(24, hours));
        const expiryMs = Date.now() + h * 3_600_000;
        this.mutedChats.set(chatId, expiryMs);
        log.info("muteChat (external)", { chatId, hours: h, expiryMs });
    }

    /** 外部解除 mute（Dashboard 用） */
    unmuteChat(chatId: string): void {
        this.mutedChats.delete(chatId);
        log.info("unmuteChat (external)", { chatId });
    }

    /** 获取所有被禁言的聊天 */
    getMutedChats(): Array<{ chatId: string; expiry: number; remaining: string }> {
        const result: Array<{ chatId: string; expiry: number; remaining: string }> = [];
        for (const [chatId, expiry] of this.mutedChats) {
            if (Date.now() >= expiry) {
                this.mutedChats.delete(chatId);
                continue;
            }
            result.push({ chatId, expiry, remaining: this.getMuteRemainingHours(chatId) });
        }
        return result;
    }

    /** 将指定聊天标记为已读（通过 Telegram readHistory） */
    async markAsRead(chatId: string): Promise<void> {
        try {
            await this.handleCall("telegram.readHistory", [chatId]);
        } catch (e) {
            log.debug("markAsRead 失败（非关键）", { chatId, error: String(e).slice(0, 100) });
        }
    }

    // ─── /invisible & /mute 命令处理 ───

    /**
     * 处理 /invisible 和 /mute 命令。
     * 返回 true 表示消息是命令且已处理，调用者应跳过 NC push。
     */
    private async handleBotCommand(
        normalized: NormalizedIncomingMessage,
        _rawMsg: any,
    ): Promise<boolean> {
        const text = normalized.text.trim();

        // ── 检查命令目标：若带 @username，必须与自己的用户名匹配 ──
        const cmdMentionMatch = text.match(/^\/(\S+?)@(\S+)/);
        if (cmdMentionMatch) {
            const mentionedUsername = cmdMentionMatch[2].toLowerCase();
            const selfUsername = this.selfUser?.username?.toLowerCase();
            if (selfUsername && mentionedUsername !== selfUsername) {
                return false;
            }
        }

        // ── /invisible ──（跨平台 userGate 统一维护隐身集）
        if (/^\/invisible(?:@\S+)?$/i.test(text)) {
            const userId = normalized.userId;
            const nowInvisible = userGate.toggleInvisible(userId);
            if (nowInvisible) {
                log.info("/invisible ON", { userId, chatId: normalized.chatId });
                await this.replySafe(normalized.chatId, `🫥 你已开启隐身。你的所有消息将对 Bot 完全不可见（不处理、不记录）。再次发送 /invisible 可取消。`, 8000);
            } else {
                log.info("/invisible OFF", { userId, chatId: normalized.chatId });
                await this.replySafe(normalized.chatId, `👁 你已取消隐身。Bot 将正常处理你的消息。`, 8000);
            }
            return true;
        }

        // ── /mute [hours] （toggle：无参数时切换；有参数时设置/重置时长） ──
        const muteMatch = text.match(/^\/mute(?:@\S+)?(?:\s+(\d+(?:\.\d+)?))?$/i);
        if (muteMatch) {
            // 无参数 + 已在 mute 中 → 解除禁言（toggle）
            if (!muteMatch[1] && this.isChatMuted(normalized.chatId)) {
                this.mutedChats.delete(normalized.chatId);
                log.info("/mute OFF (toggle)", { chatId: normalized.chatId });
                await this.replySafe(normalized.chatId, `🔊 Bot 禁言已解除。`);
                return true;
            }
            let hours = muteMatch[1] ? parseFloat(muteMatch[1]) : 1;
            hours = Math.max(1, Math.min(24, hours));  // clamp [1, 24]
            const expiryMs = Date.now() + hours * 3_600_000;
            this.mutedChats.set(normalized.chatId, expiryMs);
            log.info("/mute ON", { chatId: normalized.chatId, hours, expiryMs });
            await this.replySafe(normalized.chatId, `🔇 Bot 已在本聊天禁言 ${hours} 小时。期间消息仍会被记录和处理，但 Bot 不会发送任何消息。再次发送 /mute 可解除。`);
            return true;
        }

        // ── /unmute ──
        if (/^\/unmute(?:@\S+)?$/i.test(text)) {
            if (this.mutedChats.has(normalized.chatId)) {
                this.mutedChats.delete(normalized.chatId);
                log.info("/unmute", { chatId: normalized.chatId });
                await this.replySafe(normalized.chatId, `🔊 Bot 禁言已解除。`);
            } else {
                await this.replySafe(normalized.chatId, `ℹ️ Bot 当前未被禁言。`);
            }
            return true;
        }

        return false;
    }

    /**
     * 安全回复：尝试用 client.sendText 发送确认消息，失败时只记日志不抛异常。
     * @param autoDeleteMs 若指定，则在该毫秒数后自动删除所发送的消息（适用于临时提示）。
     */
    private async replySafe(chatId: string, text: string, autoDeleteMs?: number): Promise<void> {
        try {
            if (this.client?.sendText) {
                const peer = await this.ensurePeerCached(chatId);
                const sent = await this.client.sendText(peer, text);
                if (autoDeleteMs && autoDeleteMs > 0 && typeof this.client.deleteMessagesById === "function") {
                    const msgId = Number((sent as any)?.id);
                    if (Number.isFinite(msgId) && msgId > 0) {
                        setTimeout(async () => {
                            try {
                                await this.client!.deleteMessagesById!(peer, [msgId], { revoke: true });
                            } catch (delErr) {
                                log.debug("replySafe 自动删除失败", { chatId, msgId, error: String(delErr) });
                            }
                        }, autoDeleteMs);
                    }
                }
            }
        } catch (err) {
            log.warn("replySafe 发送失败", { chatId, error: String(err) });
        }
    }

    // ─── 拟人化延迟 ───

    /**
     * 根据文字长度计算延迟并 sleep，模拟打字速度。
     * 仅当 humanizedDelay.enabled 且距上次发送时间不足时生效。
     */
    private async applyHumanizedDelay(chatId: string, textLength: number): Promise<void> {
        void chatId;
        void textLength;
        // Humanized delay is applied in sandbox host-call handling so it can be interrupted by new messages.
    }

    private readLimit(value: unknown, fallback: number): number {
        if (typeof value === "object" && value && "limit" in value) {
            const limit = Number((value as { limit?: unknown }).limit);
            return Number.isNaN(limit) ? fallback : limit;
        }
        return fallback;
    }

    private normalizePeerArg(value: unknown, kind?: MeetPeerOptions["kind"]): unknown {
        if (typeof value !== "string") return value;
        let trimmed = value.trim();
        // Strip composite key prefix: "telegram:-1001234567" → "-1001234567"
        if (trimmed.startsWith("telegram:")) {
            trimmed = trimmed.slice("telegram:".length);
        }
        if (kind === "phone") return trimmed;
        if (/^-?\d+$/.test(trimmed)) {
            const asNumber = Number(trimmed);
            if (Number.isSafeInteger(asNumber)) return asNumber;
        }
        return trimmed;
    }

    /**
     * mtcute expects replyTo to be a number (message ID), not a string.
     * Our normalizeMessage() stringifies all IDs, so sandbox code will
     * pass string replyTo values back. Convert them here to avoid
     * "Cannot read properties of undefined (reading 'inputPeer')" crash.
     */
    private normalizeReplyOpts(opts: unknown): unknown {
        if (!opts || typeof opts !== "object") return opts;
        const o = opts as Record<string, unknown>;
        if ("replyTo" in o && typeof o.replyTo === "string") {
            const num = Number(o.replyTo);
            if (!Number.isNaN(num) && Number.isFinite(num)) {
                return { ...o, replyTo: num };
            }
        }
        return opts;
    }

    private normalizeMessageIds(value: unknown): number[] {
        const rawIds = Array.isArray(value) ? value : [value];
        const ids = rawIds.map((raw) => Number(raw));
        if (ids.length === 0 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
            throw new Error("forwardMessage: messageIds must be a positive message id or id array");
        }
        if (ids.length > 100) {
            throw new Error("forwardMessage: Telegram only allows forwarding up to 100 messages at once");
        }
        return ids;
    }

    private async normalizeForwardMessageOpts(opts: unknown): Promise<Record<string, unknown> | undefined> {
        if (!opts || typeof opts !== "object") return undefined;
        const out: Record<string, unknown> = { ...(opts as Record<string, unknown>) };

        for (const key of ["toThreadId", "videoTimestamp"]) {
            if (typeof out[key] === "string") {
                const num = Number(out[key]);
                if (!Number.isNaN(num) && Number.isFinite(num)) out[key] = num;
            }
        }
        if (typeof out.schedule === "string") {
            const timestamp = Date.parse(out.schedule);
            if (!Number.isNaN(timestamp)) out.schedule = new Date(timestamp);
        }
        if (out.sendAs != null) {
            out.sendAs = await this.ensurePeerCached(out.sendAs);
        }
        if (out.toMonoforumPeer != null) {
            out.toMonoforumPeer = await this.ensurePeerCached(out.toMonoforumPeer);
        }

        return out;
    }

    /** 已解析的 peer 缓存（避免重复解析）。key 带类型前缀，避免手机号/数字 ID 混淆。 */
    private resolvedPeers = new Map<string, unknown>();

    /**
     * 确保 peer 在 mtcute 内部缓存中已解析。
     *
     * mtcute 的某些方法（如 getHistory）需要已缓存的 InputPeer，
     * 而 sendText 可以直接用 numeric ID。当 InputPeer 未缓存时
     * 会报 "Cannot read properties of undefined (reading 'inputPeer')"。
     *
     * 解决方案：先尝试 resolvePeer，失败则 findDialogs/iterDialogs 预热缓存。
     */
    private async ensurePeerCached(
        rawPeer: unknown,
        options: { failOnUnresolved?: boolean; kind?: MeetPeerOptions["kind"]; dialogsLimit?: number; force?: boolean } = {},
    ): Promise<unknown> {
        const peer = this.normalizePeerArg(rawPeer, options.kind);
        if (this.config.mode === "bot_api") return peer;
        this.rememberPeerObject(rawPeer);

        // 检查本地缓存
        const cacheKey = this.peerCacheKey(peer, options.kind);
        if (cacheKey && this.resolvedPeers.has(cacheKey)) {
            return this.resolvedPeers.get(cacheKey)!;
        }

        const isPhone = this.isPhonePeer(peer, options.kind);
        if (isPhone) {
            try {
                if (typeof this.client.resolvePhoneNumber === "function") {
                    const resolved = await this.client.resolvePhoneNumber(String(peer), options.force === true);
                    this.rememberResolvedPeer(peer, resolved, "phone");
                    return resolved;
                }
            } catch (e) {
                log.debug("ensurePeerCached: resolvePhoneNumber 失败", { peer: String(peer), error: String(e) });
            }
        }

        // 尝试 resolvePeer（mtcute 内部方法，解析 peer 并缓存）
        if (!isPhone) {
            try {
                if (typeof this.client.resolvePeer === "function") {
                    const resolved = await this.client.resolvePeer(peer);
                    this.rememberResolvedPeer(peer, resolved, options.kind);
                    return resolved;
                }
            } catch (e) {
                log.debug("ensurePeerCached: resolvePeer 失败", { peer: String(peer), error: String(e) });
            }
        }

        // fallback: 尝试 getInputEntity（某些 mtcute 版本使用此方法）
        try {
            if (typeof this.client.getInputEntity === "function") {
                const resolved = await this.client.getInputEntity(peer);
                this.rememberResolvedPeer(peer, resolved, options.kind);
                return resolved;
            }
        } catch (e) {
            log.debug("ensurePeerCached: getInputEntity 失败", { peer: String(peer), error: String(e) });
        }

        // fallback: 遍历 dialogs 预热 mtcute 内部缓存。私聊正 ID 同样需要 access hash。
        try {
            const dialogs = await this.findDialogsForPeers(peer, options.dialogsLimit ?? 200);
            const first = dialogs[0] as any;
            if (first) {
                this.rememberDialog(first);
                const dialogPeer = first?.peer ?? first?.chat;
                const inputPeer = dialogPeer?.inputPeer ?? first?.inputPeer;
                if (inputPeer) {
                    this.rememberResolvedPeer(peer, inputPeer, options.kind);
                    return inputPeer;
                }
            }

            // dialogs 遍历后再试一次 resolvePeer
            if (!isPhone && typeof this.client.resolvePeer === "function") {
                const resolved = await this.client.resolvePeer(peer);
                this.rememberResolvedPeer(peer, resolved, options.kind);
                return resolved;
            }
        } catch (e) {
            const errText = String(e);
            const logFn = errText.includes("not supported") ? log.debug.bind(log) : log.warn.bind(log);
            logFn("ensurePeerCached: dialogs 预热失败", { peer: String(peer), error: errText });
        }

        // 所有解析方式均失败 — 返回原始 ID，让调用方自行处理错误
        log.warn("ensurePeerCached: 所有解析方式均失败，返回原始 ID", { peer: String(peer) });
        if (options.failOnUnresolved) {
            throw new Error(this.peerResolutionGuidance(rawPeer));
        }
        return peer;
    }

    private async meetPeerForAgent(rawPeer: unknown, rawOptions?: unknown): Promise<Record<string, unknown>> {
        const opts = this.normalizeMeetPeerOptions(rawOptions);
        if (rawPeer == null || String(rawPeer).trim() === "") {
            throw new Error("telegram.meetPeer: peer 不能为空");
        }

        await this.warmPeerFromMessages(opts);
        const resolved = await this.ensurePeerCached(rawPeer, {
            failOnUnresolved: true,
            kind: opts.kind,
            dialogsLimit: opts.dialogsLimit,
            force: opts.force,
        });

        return {
            ok: true,
            input: String(rawPeer),
            source: this.describeResolvedPeer(resolved),
        };
    }

    private normalizeMeetPeerOptions(rawOptions?: unknown): MeetPeerOptions {
        if (!rawOptions || typeof rawOptions !== "object") return {};
        const input = rawOptions as Record<string, unknown>;
        const kind = input.kind === "id" || input.kind === "username" || input.kind === "phone"
            ? input.kind
            : undefined;
        const messageIds = Array.isArray(input.messageIds)
            ? input.messageIds.map(Number).filter(Number.isFinite)
            : undefined;
        const dialogsLimit = Number(input.dialogsLimit);
        return {
            kind,
            chatId: input.chatId,
            messageIds,
            dialogsLimit: Number.isFinite(dialogsLimit) && dialogsLimit > 0 ? Math.floor(dialogsLimit) : undefined,
            force: input.force === true,
        };
    }

    private async warmPeerFromMessages(opts: MeetPeerOptions): Promise<void> {
        if (!opts.chatId || !opts.messageIds?.length || typeof this.client.getMessages !== "function") return;
        try {
            const chatPeer = await this.ensurePeerCached(opts.chatId, { dialogsLimit: opts.dialogsLimit });
            const messages = await this.client.getMessages(chatPeer, opts.messageIds);
            for (const message of messages ?? []) {
                if (message) this.normalizeMessage(message);
            }
        } catch (err) {
            log.debug("meetPeer: getMessages 预热失败", {
                chatId: String(opts.chatId),
                messageIds: opts.messageIds,
                error: String(err),
            });
        }
    }

    private async findDialogsForPeers(peersArg: unknown, limit: number): Promise<unknown[]> {
        const peers = Array.isArray(peersArg) ? peersArg : [peersArg];
        const normalizedPeers = peers.map((peer) => this.normalizePeerArg(peer));

        if (typeof this.client.findDialogs === "function") {
            const dialogs = await this.client.findDialogs(Array.isArray(peersArg) ? normalizedPeers : normalizedPeers[0]);
            const arr = Array.isArray(dialogs) ? dialogs : [dialogs];
            arr.forEach((dialog) => this.rememberDialog(dialog));
            return arr;
        }

        if (typeof this.client.iterDialogs !== "function") {
            throw new Error("findDialogs is not supported by the current Telegram client");
        }

        const found: unknown[] = [];
        const remaining = new Set(normalizedPeers.map((_, idx) => idx));
        for await (const dialog of this.client.iterDialogs({ limit })) {
            this.rememberDialog(dialog);
            for (const idx of [...remaining]) {
                if (this.dialogMatchesPeer(dialog, normalizedPeers[idx])) {
                    found[idx] = dialog;
                    remaining.delete(idx);
                }
            }
            if (remaining.size === 0) break;
        }

        if (remaining.size > 0) {
            const missing = [...remaining].map((idx) => String(peers[idx])).join(", ");
            throw new Error(`findDialogs: 未找到 peer: ${missing}`);
        }

        return found;
    }

    private dialogMatchesPeer(dialog: any, peer: unknown): boolean {
        const dialogPeer = dialog?.peer ?? dialog?.chat;
        if (!dialogPeer) return false;
        const id = dialogPeer.id;
        if (typeof peer === "number") {
            return Number(id) === peer || String(id) === String(peer);
        }
        const text = String(peer ?? "").replace(/^@/, "").toLowerCase();
        if (!text) return false;
        if (String(id).toLowerCase() === text) return true;
        const username = typeof dialogPeer.username === "string" ? dialogPeer.username.replace(/^@/, "").toLowerCase() : "";
        return username === text;
    }

    private peerCacheKey(peer: unknown, kind?: MeetPeerOptions["kind"]): string | undefined {
        if (typeof peer === "number") return `id:${peer}`;
        if (typeof peer === "string") {
            const text = peer.trim();
            if (!text) return undefined;
            if (kind === "phone" || text.startsWith("+")) return `phone:${text.replace(/[@+\s()]/g, "")}`;
            return `text:${text.replace(/^@/, "").toLowerCase()}`;
        }
        return undefined;
    }

    private isPhonePeer(peer: unknown, kind?: MeetPeerOptions["kind"]): boolean {
        return kind === "phone" || (typeof peer === "string" && peer.trim().startsWith("+"));
    }

    private rememberResolvedPeer(peerId: unknown, resolved: unknown, kind?: MeetPeerOptions["kind"]): void {
        const key = this.peerCacheKey(this.normalizePeerArg(peerId, kind), kind);
        if (key) this.resolvedPeers.set(key, resolved);
    }

    private rememberPeerObject(peer: any): void {
        if (!peer || typeof peer !== "object") return;
        const inputPeer = peer.inputPeer ?? peer.peer?.inputPeer;
        if (!inputPeer) return;

        const id = peer.id ?? peer.userId ?? peer.chatId ?? peer.channelId;
        if (id !== undefined && id !== null) {
            this.rememberResolvedPeer(id, inputPeer);
        }
        if (typeof peer.username === "string" && peer.username) {
            this.rememberResolvedPeer(peer.username, inputPeer, "username");
        }
        if (typeof peer.phone === "string" && peer.phone) {
            this.rememberResolvedPeer(peer.phone, inputPeer, "phone");
        }
    }

    private rememberDialog(dialog: any): void {
        if (!dialog || typeof dialog !== "object") return;
        this.rememberPeerObject(dialog.peer ?? dialog.chat);
        if (dialog.lastMessage) this.normalizeMessage(dialog.lastMessage);
    }

    private describeResolvedPeer(peer: unknown): Record<string, unknown> {
        if (!peer || typeof peer !== "object") {
            return { type: typeof peer, value: String(peer) };
        }
        const raw = peer as Record<string, unknown>;
        const id = raw.userId ?? raw.chatId ?? raw.channelId ?? raw.id;
        return {
            type: String(raw._ ?? raw.type ?? "peer"),
            id: id != null ? String(id) : undefined,
        };
    }

    private peerResolutionGuidance(rawPeer: unknown): string {
        return [
            `telegram peer 未解析: ${String(rawPeer)}`,
            "原因通常是当前 mtcute session 还没有遇见这个私聊/用户，只有裸 ID，没有 Telegram access hash。",
            "可操作修复：",
            "- 如果有 username 或手机号，改用 username，或先调用 telegram.meetPeer('@username') / telegram.meetPeer('+8613...', { kind: 'phone' })。",
            "- 如果这是已有对话，先调用 telegram.findDialogs(userIdOrUsername) 或 telegram.getDialogs({ limit: 200 }) 让 session 遇见它，再重试发送。",
            "- 如果手上有该用户发来的消息 ID，先调用 telegram.meetPeer(userId, { chatId, messageIds: [messageId] }) 或 telegram.getMessages(chatId, [messageId]) 预热缓存。",
            "- 不要反复用同一个裸数字 userId 重试；如果仍失败，需要用户先发起私聊/提供 username/phone，或从 dialogs/messages/members 中遇见该 peer。",
        ].join("\n");
    }

    private async downloadMediaBuffer(
        fileIdOrMedia: unknown,
        chatId?: unknown,
        messageId?: unknown,
        uniqueFileId?: string,
    ): Promise<Buffer> {
        if (!this.client?.downloadAsBuffer) {
            throw new Error("downloadMedia: current Telegram client does not support downloadAsBuffer");
        }

        // ── 缓存命中 → 直接返回 ──
        if (uniqueFileId) {
            const cached = this.mediaCache.get(uniqueFileId);
            if (cached) {
                log.debug("downloadMedia: 缓存命中", { uniqueFileId });
                return cached;
            }
        }

        const downloadLocation = this.hydrateMtcuteArg(fileIdOrMedia);

        try {
            const uint8 = await this.client.downloadAsBuffer(downloadLocation);
            const buffer = Buffer.from(uint8);
            if (uniqueFileId) this.mediaCache.set(uniqueFileId, buffer);
            return buffer;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const isFileRefError = /file.?ref/i.test(errMsg) || /FILE_REFERENCE/i.test(errMsg);

            if (!isFileRefError) throw err;

            // File reference 过期 → 尝试 refetch 消息获取新的 fileId
            if (!chatId || !messageId) {
                log.warn("downloadMedia: file reference 过期但缺少 chatId/messageId，无法 refetch", { fileId: String(fileIdOrMedia) });
                throw err;
            }

            log.info("downloadMedia: file reference 过期，尝试 refetch", {
                chatId: String(chatId),
                messageId: String(messageId),
            });

            try {
                const peer = await this.ensurePeerCached(chatId);
                const msgIdNum = Number(messageId);
                if (!Number.isFinite(msgIdNum)) throw new Error("messageId 不是有效数字");

                const messages = await this.client.getMessages(peer, [msgIdNum]);
                const msg = messages?.[0];
                if (!msg) throw new Error("refetch 返回空消息");

                const freshMedia = msg?.media;
                const freshFileId = this.extractFileIdFromMessage(msg);
                if (!freshMedia && !freshFileId) throw new Error("refetch 消息中未找到媒体");

                log.info("downloadMedia: refetch 成功，重试下载", {
                    freshFileId: freshFileId ? freshFileId.slice(0, 30) + "..." : "media-object",
                });
                const uint8 = await this.client.downloadAsBuffer(this.hydrateMtcuteArg(freshMedia ?? freshFileId));
                const buffer = Buffer.from(uint8);
                if (uniqueFileId) this.mediaCache.set(uniqueFileId, buffer);
                return buffer;
            } catch (refetchErr) {
                log.warn("downloadMedia: refetch 重试也失败", {
                    chatId: String(chatId),
                    messageId: String(messageId),
                    error: String(refetchErr),
                });
                throw err; // 抛出原始错误
            }
        }
    }

    private normalizeDownloadMediaInput(
        fileIdOrMedia: unknown,
        uniqueFileId?: string,
    ): { location: unknown; uniqueFileId?: string } {
        if (!fileIdOrMedia || typeof fileIdOrMedia !== "object" || Array.isArray(fileIdOrMedia)) {
            return { location: fileIdOrMedia, uniqueFileId };
        }
        if (fileIdOrMedia instanceof Date || Buffer.isBuffer(fileIdOrMedia) || fileIdOrMedia instanceof Uint8Array || Long.isLong(fileIdOrMedia)) {
            return { location: fileIdOrMedia, uniqueFileId };
        }

        const raw = fileIdOrMedia as Record<string, unknown>;
        if (typeof raw[MTCUTE_OBJECT_REF_KEY] === "string" || typeof raw._ === "string") {
            return { location: fileIdOrMedia, uniqueFileId };
        }

        const fileId = raw.fileId;
        if (typeof fileId !== "string" || !fileId.trim()) {
            return { location: fileIdOrMedia, uniqueFileId };
        }

        const looksLikeMediaInfo =
            typeof raw.type === "string"
            || "uniqueFileId" in raw
            || "downloadStatus" in raw
            || "mimeType" in raw
            || "fileName" in raw
            || "fileSize" in raw;
        if (!looksLikeMediaInfo) {
            return { location: fileIdOrMedia, uniqueFileId };
        }

        const mediaUniqueFileId = typeof raw.uniqueFileId === "string" && raw.uniqueFileId.trim()
            ? raw.uniqueFileId.trim()
            : undefined;
        log.warn("downloadMedia: received mediaInfo object, using mediaInfo.fileId", {
            type: typeof raw.type === "string" ? raw.type : undefined,
            uniqueFileId: uniqueFileId ?? mediaUniqueFileId,
        });
        return {
            location: fileId.trim(),
            uniqueFileId: uniqueFileId ?? mediaUniqueFileId,
        };
    }

    private async downloadIncomingMedia(mediaInfo: MediaInfo, chatId: string, messageId: string, mediaSource?: unknown): Promise<void> {
        if (!this.mediaDownloader || !mediaInfo.fileId) return;

        const uniqueFileId = mediaInfo.uniqueFileId ?? mediaInfo.fileId;
        const existing = this.mediaDownloader.getExistingPath(uniqueFileId);
        if (existing) {
            mediaInfo.uniqueFileId = uniqueFileId;
            mediaInfo.filePath = existing;
            mediaInfo.downloadStatus = "cached";
            return;
        }

        if (!this.mediaDownloader.isWithinSizeLimit(mediaInfo.fileSize)) {
            mediaInfo.downloadStatus = "too_large";
            return;
        }

        try {
            const buffer = await this.downloadMediaBuffer(mediaSource ?? mediaInfo.fileId, chatId, messageId, uniqueFileId);
            const saved = this.mediaDownloader.saveMedia(buffer, {
                chatId,
                messageId,
                uniqueFileId,
                mediaType: mediaInfo.type,
                mimeType: mediaInfo.mimeType,
                fileName: mediaInfo.fileName,
            });
            mediaInfo.uniqueFileId = uniqueFileId;
            mediaInfo.fileSize = mediaInfo.fileSize ?? buffer.length;
            if (saved) {
                mediaInfo.filePath = saved.path;
                mediaInfo.downloadStatus = "downloaded";
            } else {
                mediaInfo.downloadStatus = "too_large";
            }
        } catch (err) {
            mediaInfo.downloadStatus = "failed";
            mediaInfo.downloadError = String(err).slice(0, 300);
            log.warn("入站媒体自动下载失败", {
                chatId,
                messageId,
                type: mediaInfo.type,
                fileId: mediaInfo.fileId.slice(0, 30),
                error: String(err),
            });
        }
    }

    private async normalizeIncomingMessage(
        msg: any,
        opts?: { skipMediaDownload?: boolean },
    ): Promise<NormalizedIncomingMessage | null> {
        const plain = this.normalizeMessage(msg);
        if (!plain.chat?.id) return null;

        const senderId = plain.sender?.id ?? "0";
        const chatId = composeChatId("telegram", plain.chat.id);
        const numericChatId = Number(plain.chat.id);
        const isDirectMessage = plain.chat.type === "private" || (!Number.isNaN(numericChatId) && numericChatId > 0);
        const mentionsAgent = Boolean(plain.isMention);

        // ── 媒体元数据提取 ──
        const mediaInfo = plain.mediaInfo;
        if (mediaInfo && plain.id) {
            // 补抓一批历史消息时逐条下载媒体会打爆 vision / 磁盘，默认跳过；
            // 需要的话 agent 可以事后用 telegram.downloadMedia 单独取。
            if (opts?.skipMediaDownload) {
                mediaInfo.downloadStatus = "skipped_backfill";
            } else {
                await this.downloadIncomingMedia(mediaInfo, chatId, plain.id, plain.media);
            }
        }

        // 对纯 media 消息生成占位文本，确保 text 非空
        let text = plain.text ?? "";
        if (!text && mediaInfo) {
            switch (mediaInfo.type) {
                case "photo":
                    text = "[📷 图片]";
                    break;
                case "sticker":
                    text = mediaInfo.emoji ? `[🎭 贴纸: ${mediaInfo.emoji}]` : "[🎭 贴纸]";
                    break;
                case "video":
                    text = "[🎬 视频]";
                    break;
                case "animation":
                    text = "[🎞 GIF]";
                    break;
                case "audio":
                    text = "[🎙 语音/音频]";
                    break;
                case "document":
                    text = "[📎 文件]";
                    break;
                default:
                    text = "[📎 媒体]";
                    break;
            }
        }

        if (plain.forwardFrom) {
            const urlHint = plain.forwardFromUrl ? `(${plain.forwardFromUrl})` : "";
            text = `[转发自: ${plain.forwardFrom}${urlHint}]\n${text}`;
        }

        return {
            chatId,
            userId: /^-?\d+$/.test(senderId) ? composeChatId("telegram", senderId) : senderId,
            displayName: plain.sender?.displayName ?? plain.sender?.firstName ?? "Unknown",
            username: plain.sender?.username ?? undefined,
            text,
            timestamp: plain.date,
            messageId: plain.id,
            replyToMessageId: plain.replyToMessage?.id ?? undefined,
            chatTitle: plain.chat.title,
            chatType: plain.chat.type,
            isDirectMessage,
            mentionsAgent,
            mediaInfo,
        };
    }

    private normalizeDialog(dialog: any): PlainDialog {
        this.rememberPeerObject(dialog?.peer ?? dialog?.chat);
        return {
            peer: this.normalizePeer(dialog?.peer),
            lastMessage: dialog?.lastMessage ? this.normalizeMessage(dialog.lastMessage) : undefined,
            unreadCount: Number(dialog?.unreadCount ?? 0),
        };
    }

    private normalizeMessage(message: any): PlainMessage {
        this.rememberPeerObject(message?.chat);
        this.rememberPeerObject(message?.sender);
        let forwardFrom: string | undefined;
        let forwardFromUrl: string | undefined;
        if (message?.forward) {
            const fwd = message.forward;
            forwardFrom = fwd.senderName ?? fwd.sender?.displayName ?? fwd.sender?.title ?? fwd.sender?.firstName ?? fwd.chat?.title ?? "Unknown";
            if (fwd.chat?.username) {
                forwardFromUrl = `https://t.me/${fwd.chat.username}`;
            } else if (fwd.sender?.username) {
                forwardFromUrl = `https://t.me/${fwd.sender.username}`;
            }
        }

        return {
            id: String(message?.id ?? ""),
            text: String(message?.text ?? ""),
            date: this.normalizeDate(message?.date),
            chat: this.normalizeChat(message?.chat),
            sender: message?.sender ? this.normalizeUser(message.sender) : null,
            isMention: Boolean(message?.isMention),
            replyToMessage: message?.replyToMessage ? { id: String(message.replyToMessage.id ?? "") } : undefined,
            media: message?.media,
            mediaInfo: this.extractMediaInfo(message?.media),
            forwardFrom,
            forwardFromUrl,
        };
    }

    /**
     * 从 mtcute msg.media 对象提取结构化媒体元数据。
     * mtcute media 对象有 .type 字段: "photo", "sticker", "video", "document", "animation" 等。
     */
    private extractMediaInfo(media: any): MediaInfo | undefined {
        if (!media) return undefined;

        const rawType = String(media.type ?? "");
        const mimeType = typeof media.mimeType === "string" ? media.mimeType : undefined;
        let type: MediaInfo["type"];
        switch (rawType) {
            case "photo": type = "photo"; break;
            case "sticker": type = "sticker"; break;
            case "video": type = "video"; break;
            case "document": type = "document"; break;
            case "animation": type = "animation"; break;
            case "audio":
            case "voice":
                type = "audio";
                break;
            default:
                // 未知类型但有 media 对象 → 标记为 other
                if (!rawType) return undefined;
                type = mimeType?.startsWith("audio/") ? "audio" : "other";
                break;
        }

        return {
            type,
            rawType: rawType || undefined,
            fileId: typeof media.fileId === "string" ? media.fileId : undefined,
            uniqueFileId: typeof media.uniqueFileId === "string" ? media.uniqueFileId : undefined,
            emoji: typeof media.emoji === "string" ? media.emoji : undefined,
            mimeType,
            fileName: typeof media.fileName === "string" ? media.fileName : undefined,
            width: typeof media.width === "number" ? media.width : undefined,
            height: typeof media.height === "number" ? media.height : undefined,
            fileSize: typeof media.fileSize === "number" ? media.fileSize
                : typeof media.size === "number" ? media.size : undefined,
        };
    }

    private normalizePeer(peer: any): PlainUser | PlainChat {
        const type = this.normalizeChatType(peer?.type);
        if (type === "private" || typeof peer?.firstName === "string" || typeof peer?.isBot === "boolean") {
            return this.normalizeUser(peer);
        }
        return this.normalizeChat(peer);
    }

    private normalizeUser(user: any): PlainUser {
        return {
            id: String(user?.id ?? ""),
            displayName: this.pickDisplayName(user),
            title: typeof user?.title === "string" ? user.title : undefined,
            username: typeof user?.username === "string" ? user.username : undefined,
            firstName: typeof user?.firstName === "string" ? user.firstName : undefined,
            lastName: typeof user?.lastName === "string" ? user.lastName : undefined,
            isBot: Boolean(user?.isBot),
        };
    }

    private normalizeChat(chat: any): PlainChat {
        return {
            id: String(chat?.id ?? ""),
            title: typeof chat?.title === "string" ? chat.title : this.pickDisplayName(chat),
            username: typeof chat?.username === "string" ? chat.username : undefined,
            type: this.normalizeChatType(chat?.type),
        };
    }

    private normalizeChatType(value: unknown): PlainChat["type"] {
        if (value === "private" || value === "group" || value === "supergroup" || value === "channel") {
            return value;
        }
        if (value === "user") {
            return "private";
        }
        return "group";
    }

    private normalizeDate(value: unknown): string {
        if (value instanceof Date) return value.toISOString();
        if (typeof value === "number") return new Date(value).toISOString();
        if (typeof value === "string") {
            const parsed = Date.parse(value);
            return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
        }
        return new Date().toISOString();
    }

    private pickDisplayName(value: any): string | undefined {
        if (typeof value?.displayName === "string" && value.displayName.length > 0) return value.displayName;
        if (typeof value?.title === "string" && value.title.length > 0) return value.title;
        if (typeof value?.firstName === "string" && value.firstName.length > 0) {
            const last = typeof value?.lastName === "string" && value.lastName.length > 0 ? ` ${value.lastName}` : "";
            return `${value.firstName}${last}`;
        }
        if (typeof value?.username === "string" && value.username.length > 0) return value.username;
        return undefined;
    }

    /**
     * 从 mtcute 消息对象中提取 media.fileId
     * 用于 file reference refetch 后获取新的 fileId
     */
    private extractFileIdFromMessage(msg: any): string | undefined {
        const media = msg?.media;
        if (!media) return undefined;
        if (typeof media.fileId === "string") return media.fileId;
        return undefined;
    }

    // ─── 扩展 Normalizer ───

    private normalizeFullUser(user: any): Record<string, unknown> {
        const base = this.normalizeUser(user);
        return {
            ...base,
            bio: typeof user?.bio === "string" ? user.bio : undefined,
            commonChatsCount: typeof user?.commonChatsCount === "number" ? user.commonChatsCount : undefined,
        };
    }

    private normalizeFullChat(chat: any): Record<string, unknown> {
        const base = this.normalizeChat(chat);
        return {
            ...base,
            about: typeof chat?.bio === "string" ? chat.bio : undefined,
            membersCount: typeof chat?.membersCount === "number" ? chat.membersCount : undefined,
            onlineCount: typeof chat?.onlineCount === "number" ? chat.onlineCount : undefined,
            isForum: Boolean(chat?.isForum),
        };
    }

    private normalizeForumTopic(topic: any): Record<string, unknown> {
        return {
            id: Number(topic?.id ?? 0),
            title: String(topic?.title ?? ""),
            isClosed: Boolean(topic?.isClosed),
            isPinned: Boolean(topic?.isPinned),
            creatorId: Number(topic?.creator?.id ?? topic?.creatorId ?? 0),
            unreadCount: Number(topic?.unreadCount ?? 0),
        };
    }

    private normalizePoll(media: any): Record<string, unknown> | null {
        if (!media || media.type !== "poll") return null;
        const answers = Array.isArray(media.answers)
            ? media.answers.map((a: any) => ({
                text: typeof a?.text === "string" ? a.text : String(a?.text ?? ""),
                voterCount: Number(a?.voters ?? a?.voterCount ?? 0),
                chosen: Boolean(a?.chosen),
                correct: Boolean(a?.correct),
            }))
            : [];
        return {
            type: "poll",
            id: String(media.id ?? ""),
            question: typeof media.question === "string" ? media.question : String(media.question ?? ""),
            answers,
            totalVoters: Number(media.voters ?? media.totalVoters ?? 0),
            isClosed: Boolean(media.isClosed),
            isPublic: Boolean(media.isPublic),
            isQuiz: Boolean(media.isQuiz),
            isMultiple: Boolean(media.isMultiple),
            solution: typeof media.solution === "string" ? media.solution : undefined,
        };
    }
}

async function defaultTelegramClientFactory(config: TelegramConfig): Promise<TelegramClientLike> {
    if (config.mode === "bot_api") {
        return new TelegramBotApiClient(config.botToken);
    }
    const { TelegramClient, SocksProxyTcpTransport } = await import("@mtcute/node");
    const proxyUrl = process.env.TG_PROXY || process.env.HTTPS_PROXY || "";
    const clientOpts: Record<string, unknown> = {
        apiId: Number(config.apiId),
        apiHash: config.apiHash,
        storage: "workspace/tg-session/account",
        // 离线补抓的核心开关。
        // 默认 catchUp=false 时 mtcute 启动会把本地 pts 直接对齐到服务端当前值，
        // 等于主动丢弃离线期间的所有更新。打开后会走 updates.getDifference，
        // 漏掉的消息按普通 onNewMessage 派发（catch-up 期间连接状态为 "updating"，
        // adapter 借此把它们标记为 backfill，避免逐条唤醒）。
        updates: {
            catchUp: true,
            catchUpChannels: true,
        },
    };
    if (proxyUrl) {
        const url = new URL(proxyUrl.replace(/^socks5:\/\//, "socks5h://").replace(/^socks:\/\//, "socks5h://"));
        clientOpts.transport = new SocksProxyTcpTransport({
            host: url.hostname,
            port: Number(url.port),
            version: 5,
            user: url.username || undefined,
            password: url.password || undefined,
        });
    }
    return new TelegramClient(clientOpts as any) as TelegramClientLike;
}

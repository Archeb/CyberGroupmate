/**
 * onebot-adapter.ts — OneBot v11 / NapCat 平台 adapter
 *
 * 通过 WebSocket 连接 NapCat / OneBot 服务，
 * 监听消息并标准化后推入 NotificationCenter。
 */

import type { NotificationCenter } from "../event/notification-center.js";
import type { OneBotConfig } from "../core/config.js";
import type { AdapterConnectionStatus, BackfillOptions, BackfillResult, PlatformAdapter } from "./platform-adapter.js";
import { ConnectionTracker } from "./connection-tracker.js";
import { isNewerThanWatermark, summarizeBackfillNotes } from "./backfill.js";
import type { MediaDownloader } from "../core/media-downloader.js";
import type { StickerSendPolicy } from "../core/sticker-send-policy.js";
import { ensureSupportedFormat } from "../core/vision-processor.js";
import { detectImageFromFile } from "../core/image-magic.js";
import { composeChatId, ensureCompositeId, getRawId, parseChatId } from "../core/chat-id.js";
import { assertNoAccidentalTextMention, outgoingOneBotMentions, validateOneBotMentionTarget } from "../core/onebot-mentions.js";
import { createLogger } from "../core/logger.js";
import {
    getOneBotNapCatGuideGroupForAction,
    getOneBotNapCatWriteTarget,
    isBlockedOneBotNapCatAction,
    normalizeOneBotNapCatAction,
} from "../core/onebot-napcat-passthrough.js";
import { WebSocket } from "ws";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

const log = createLogger("onebot-adapter");

/** 合并转发内容无法展开时的占位符，保证消息不会变成空串 */
const FORWARD_PLACEHOLDER = "[合并转发]";
/** 转发展开的嵌套深度上限：顶层转发为 0，节点内再嵌套最多展开 2 层，更深直接给占位符 */
const FORWARD_MAX_DEPTH = 2;
/** 单次合并转发最多展开的节点数 */
const FORWARD_MAX_NODES = 20;
/** 单次合并转发展开后的总字符上限，避免长转发撑爆上下文 */
const FORWARD_MAX_CHARS = 4000;
/** 单个转发节点展开后的字符上限 */
const FORWARD_NODE_MAX_CHARS = 1000;
/** get_forward_msg 的等待上限：入站消息不应被展开拖太久，超时直接降级占位符 */
const FORWARD_FETCH_TIMEOUT_MS = 5000;

/** 需要靠 mediaInfo 下载/识别的段类型；顶层消息里不给它们逐段占位符，保持原有行为 */
const ONEBOT_MEDIA_SEGMENT_TYPES = new Set(["image", "record", "video", "file"]);

type ExtractTextOptions = {
    /** forward 段 id → 展开文本；未命中时退化为 [合并转发] */
    forwardTexts?: Map<string, string>;
    /** 节点等复合内容里逐段输出媒体占位符（顶层消息仍走 mediaInfo 兜底） */
    mediaPlaceholders?: boolean;
};

/**
 * 归一化 QQ 图片的 uniqueFileId。
 *
 * QQ 没有 file_unique 时会回退到 `file` 字段，其形如 `{内容MD5}.{扩展名}`。
 * 同一张图（同一 MD5）可能被上报为 `.jpg` / `.png` 等不同扩展名，导致同一贴纸
 * 被当成多个不同的 uniqueFileId 重复记录进贴纸库。这里当值形如「内容散列+扩展名」
 * 时去掉扩展名、统一大写，让同一内容收敛到唯一 key。其它形态（base64、face:/mface: 等）原样返回。
 */
function normalizeQqImageKey(value: string): string {
    const match = value.match(/^([A-Fa-f0-9]{16,})\.[A-Za-z0-9]+$/);
    return match ? match[1].toUpperCase() : value;
}

type OneBotMessageSegment = {
    type: string;
    data?: Record<string, unknown>;
};

type OneBotOutgoingMessage = string | OneBotMessageSegment[];

type OneBotMentionInfo = {
    userId: string;
    rawUserId: string;
    displayName?: string;
    isAll?: boolean;
    isSelf?: boolean;
};

type OneBotIncomingEvent = {
    post_type?: string;
    message_type?: "private" | "group";
    sub_type?: string;
    self_id?: number | string;
    user_id?: number | string;
    group_id?: number | string;
    message_id?: number | string;
    raw_message?: string;
    message?: string | OneBotMessageSegment[];
    sender?: {
        user_id?: number | string;
        nickname?: string;
        card?: string;
    };
    time?: number;
    reply?: {
        message_id?: number | string;
    };
};

type OneBotActionResponse = {
    status?: string;
    retcode?: number;
    data?: unknown;
    message?: string;
    echo?: string;
};

type OneBotMediaInfo = {
    type: "photo" | "sticker" | "video" | "document" | "audio" | "other";
    url?: string;
    fileId: string;
    uniqueFileId: string;
    fileName?: string;
    mimeType?: string;
    fileSize?: number;
    width?: number;
    height?: number;
    emoji?: string;
    attachments?: OneBotMediaInfo[];
};

type NormalizedOneBotIncomingMessage = {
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
    mentions?: OneBotMentionInfo[];
    messageSegments?: OneBotMessageSegment[];
    mediaInfo?: OneBotMediaInfo;
};

/** 构造与实时入站完全一致的 NC 消息载荷（补抓路径复用，避免两套字段漂移） */
function buildOneBotNcMessage(normalized: NormalizedOneBotIncomingMessage): Record<string, unknown> {
    const source = {
        scene: "onebot",
        platform: "onebot",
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
        mentions: normalized.mentions,
        messageSegments: normalized.messageSegments,
        mediaInfo: normalized.mediaInfo,
    };

    return {
        type: "nc.message",
        scene: "onebot",
        source,
        ...core,
        payload: {
            scene: "onebot",
            ...core,
            source,
            platformData: {
                originalType: "onebot.message",
                messageSegments: normalized.messageSegments,
                mentions: normalized.mentions,
            },
        },
        _urgent: normalized.isDirectMessage || normalized.mentionsAgent || normalized.replyToMessageId ? true : false,
    };
}

export class OneBotAdapter implements PlatformAdapter {
    readonly platform = "onebot";

    private ws: WebSocket | null = null;
    private started = false;
    private stopRequested = false;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private lastPongAt = 0;
    private readonly connection = new ConnectionTracker("onebot");
    private static readonly RECONNECT_BASE_MS = 1000;
    private static readonly RECONNECT_MAX_MS = 30_000;
    /** ws ping 间隔；NapCat 侧不一定主动 ping，半开连接只能靠自己探活 */
    private static readonly HEARTBEAT_INTERVAL_MS = 30_000;
    /** 超过该时长没有任何回应（pong 或消息）即认为连接已死 */
    private static readonly HEARTBEAT_TIMEOUT_MS = 90_000;
    /** 某会话拉历史失败后的冷却时长（避免反复触发会弄崩连接的 action） */
    private static readonly HISTORY_FAILURE_COOLDOWN_MS = 60 * 60_000;
    /** chatId → 冷却截止时间 */
    private readonly historyFailureCooldown = new Map<string, number>();
    private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
    private readonly mutedChats = new Map<string, number>();
    /** 缓存群名：groupId → group_name
    * OneBot get_group_info 返回 group_name 字段
    * 群管理员改名后通过 notice 事件更新
    */
    private readonly groupNameCache = new Map<string, string>();
    /** 缓存用户昵称：userId → nickname
    * OneBot get_stranger_info / get_friend_list 返回 nickname 字段
    */
    private readonly userNickCache = new Map<string, string>();
    /** 合并转发展开结果缓存：`${depth}:${id}` → 展开文本（转发内容不可变，可安全复用） */
    private readonly forwardSummaryCache = new Map<string, string>();

    constructor(
        private config: OneBotConfig,
        private nc: NotificationCenter,
        private mediaDownloader?: MediaDownloader,
        private stickerPolicy?: StickerSendPolicy,
    ) {}

    async start(): Promise<void> {
        if (this.started) return;
        if (!this.config.wsUrl) throw new Error("onebot.ws_url is required");
        if (!this.config.selfId) throw new Error("onebot.self_id is required");

        this.stopRequested = false;
        this.reconnectAttempts = 0;
        try {
            await this.connect();
        } catch (err) {
            // 首次连接失败也要进入自动重连，否则要人工重启进程才能恢复。
            // close 事件通常会安排重连；这里兜住 close 没触发的情况。
            if (!this.stopRequested && !this.reconnectTimer) {
                this.scheduleReconnect();
            }
            throw err;
        }

        // 连接成功后预加载白名单群组的名称
        this.prefetchWhitelistedGroups();
    }

    getConnectionStatus(): AdapterConnectionStatus {
        return this.connection.snapshot();
    }

    /**
     * 补抓离线期间漏掉的消息。
     *
     * NapCat 在我们 WS 断开期间不会缓存消息，只能主动拉历史：
     * 群聊用 get_group_msg_history，私聊用 get_friend_msg_history（NapCat 扩展，
     * 非标准 OneBot v11，旧版本可能不支持 —— 失败时记进 notes 而不是抛错）。
     *
     * 精度限制：OneBot 的 message_id 不保证单调递增，分页游标是 message_seq，
     * 所以这里只做"拉最近 N 条 + 按时间和水位线过滤"的近似补齐，
     * 真正的去重依赖 message_log 的 (chat_id, message_id) 主键。
     */
    async fetchMissedMessages(options: BackfillOptions): Promise<BackfillResult> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return { chats: 0, messages: 0, notes: ["onebot adapter 未连接"] };
        }

        const notes: string[] = [];
        let chatsTouched = 0;
        let delivered = 0;
        const chatIds = options.knownChatIds.slice(0, options.maxChats);

        for (const chatId of chatIds) {
            // 曾经拉挂过的会话进入冷却：NapCat 对某些会话的 get_group_msg_history
            // 会超时并把 ws 带崩，反复重试等于反复自杀。
            const cooldownUntil = this.historyFailureCooldown.get(chatId) ?? 0;
            if (cooldownUntil > Date.now()) {
                notes.push(`${chatId} 处于拉历史冷却中（上次失败），跳过`);
                continue;
            }

            const watermark = options.getWatermark(chatId);
            const rawId = getRawId(chatId);
            const isGroup = rawId.startsWith("group:");
            const isPrivate = rawId.startsWith("private:");
            if (!isGroup && !isPrivate) continue;

            const peerId = rawId.slice(rawId.indexOf(":") + 1);
            if (!peerId) continue;

            let chatDelivered = 0;
            try {
                const action = isGroup ? "get_group_msg_history" : "get_friend_msg_history";
                const params: Record<string, unknown> = isGroup
                    ? { group_id: Number(peerId) || peerId, count: options.maxMessagesPerChat, reverse_order: false }
                    : { user_id: Number(peerId) || peerId, count: options.maxMessagesPerChat, reverse_order: false };

                const result = await this.callAction(action, params) as Record<string, unknown>;
                const data = (result?.data ?? result) as Record<string, unknown> | unknown[];
                const rawMessages = Array.isArray(data)
                    ? data
                    : Array.isArray((data as Record<string, unknown>)?.messages)
                        ? (data as Record<string, unknown>).messages as unknown[]
                        : [];
                if (rawMessages.length === 0) continue;

                // 历史接口返回旧→新或新→旧不统一，统一按 time 正序
                const sorted = [...rawMessages].sort((left, right) =>
                    Number((left as Record<string, unknown>)?.time ?? 0) - Number((right as Record<string, unknown>)?.time ?? 0)
                );

                for (const raw of sorted) {
                    const event = raw as OneBotIncomingEvent;
                    // 历史条目缺少 post_type / self_id，补齐后复用同一套标准化逻辑
                    const patched: OneBotIncomingEvent = {
                        ...event,
                        post_type: "message",
                        self_id: this.config.selfId,
                        message_type: event.message_type ?? (isGroup ? "group" : "private"),
                        group_id: isGroup ? (event.group_id ?? peerId) : event.group_id,
                    } as OneBotIncomingEvent;

                    // 自己发的消息不补抓
                    if (String(patched.user_id ?? patched.sender?.user_id ?? "") === String(this.config.selfId)) continue;

                    const normalized = await this.normalizeIncomingMessage(patched);
                    if (!normalized || !normalized.messageId || !normalized.text) continue;
                    if (normalized.chatId !== chatId) continue;
                    if (!isNewerThanWatermark(
                        { messageId: normalized.messageId, timestamp: normalized.timestamp },
                        watermark,
                        "timestamp",
                        options.since,
                    )) continue;

                    options.deliver(buildOneBotNcMessage(normalized));
                    chatDelivered++;
                    if (chatDelivered >= options.maxMessagesPerChat) break;
                }
            } catch (err) {
                notes.push(`${chatId} 拉历史失败: ${String(err).slice(0, 120)}`);
                this.historyFailureCooldown.set(chatId, Date.now() + OneBotAdapter.HISTORY_FAILURE_COOLDOWN_MS);
                // 连接已断开就别继续遍历剩下的会话了：每个都会立刻失败，
                // 只是把日志刷满并拖长整轮耗时。等重连后的触发再补。
                if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                    notes.push("websocket 已断开，放弃本轮剩余会话（重连后会重新触发）");
                    break;
                }
                continue;
            }

            if (chatDelivered > 0) {
                chatsTouched++;
                delivered += chatDelivered;
                log.info("OneBot 补抓会话", { chatId, delivered: chatDelivered });
            }
        }

        return { chats: chatsTouched, messages: delivered, notes: summarizeBackfillNotes(notes) };
    }

    /** 手动重连：立即断开重连，重置退避计数 */
    async reconnect(): Promise<void> {
        log.info("OneBotAdapter 手动重连");
        this.stopRequested = false;
        this.clearReconnectTimer();
        this.stopHeartbeat();
        this.reconnectAttempts = 0;
        this.connection.resetAttempts();

        const ws = this.ws;
        this.ws = null;
        this.started = false;
        if (ws) {
            // 换掉 close 监听，避免旧连接的 close 又排一次自动重连
            ws.removeAllListeners();
            // ws 在 CONNECTING 状态 terminate() 时会异步发出 error；必须保留消费器，
            // 否则 Dashboard 手动重连会触发进程级 unhandled error。
            ws.once("error", (err) => {
                log.debug("OneBotAdapter 手动重连时旧连接关闭", { error: String(err) });
            });
            try {
                ws.terminate();
            } catch (err) {
                log.debug("OneBotAdapter 手动重连时关闭旧连接失败", { error: String(err) });
            }
            this.drainPending();
        }

        await this.connect();
        this.prefetchWhitelistedGroups();
    }

    private connect(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const isReconnect = this.reconnectAttempts > 0;
            let settled = false;
            this.connection.markConnecting(this.config.wsUrl);
            const ws = new WebSocket(this.config.wsUrl);
            this.ws = ws;

            const settle = (fn: () => void) => {
                if (settled) return;
                settled = true;
                fn();
            };

            ws.once("open", () => {
                this.started = true;
                this.reconnectAttempts = 0;
                this.connection.markConnected(`${this.config.wsUrl} (self ${this.config.selfId})`);
                this.startHeartbeat(ws);
                if (isReconnect) {
                    log.info("OneBotAdapter 重连成功", { wsUrl: this.config.wsUrl });
                } else {
                    log.info("OneBotAdapter 已连接", { wsUrl: this.config.wsUrl, selfId: this.config.selfId });
                }
                settle(resolve);
            });

            ws.once("error", (err) => {
                this.connection.markDisconnected(String(err));
                if (isReconnect) {
                    log.warn("OneBotAdapter 重连失败", { error: String(err) });
                }
                // 无论首连还是重连都要 settle：否则 scheduleReconnect 里 await 的
                // promise 永远悬挂。重连的实际重试由 close 处理器负责。
                settle(() => reject(err instanceof Error ? err : new Error(String(err))));
            });

            ws.on("pong", () => {
                this.lastPongAt = Date.now();
            });

            ws.on("message", (data) => {
                this.lastPongAt = Date.now();
                try {
                    this.handleWsMessage(String(data));
                } catch (err) {
                    log.warn("处理 OneBot 消息失败", { error: String(err) });
                }
            });

            ws.on("close", (code, reason) => {
                if (this.ws === ws) this.ws = null;
                this.started = false;
                this.stopHeartbeat();
                this.drainPending();
                settle(() => reject(new Error(`OneBot websocket closed before open (code ${code})`)));
                if (this.stopRequested) {
                    this.connection.markStopped();
                    log.info("OneBot websocket 已关闭");
                    return;
                }
                this.connection.markDisconnected(`closed code=${code} reason=${String(reason ?? "")}`.trim());
                log.warn("OneBot websocket 已断开，将自动重连", { code });
                this.scheduleReconnect();
            });
        });
    }

    /**
     * ws 探活：定期 ping，若长时间没有任何回应就主动 terminate 触发重连。
     *
     * 半开连接（TCP 还在但对端已死）不会触发 close，没有探活就会静默失联。
     */
    private startHeartbeat(ws: WebSocket): void {
        this.stopHeartbeat();
        this.lastPongAt = Date.now();
        this.heartbeatTimer = setInterval(() => {
            if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;

            if (Date.now() - this.lastPongAt > OneBotAdapter.HEARTBEAT_TIMEOUT_MS) {
                log.warn("OneBot websocket 心跳超时，主动断开重连", {
                    silentMs: Date.now() - this.lastPongAt,
                });
                this.connection.markDisconnected("心跳超时");
                try {
                    ws.terminate();
                } catch (err) {
                    log.debug("OneBot 心跳超时 terminate 失败", { error: String(err) });
                }
                return;
            }

            try {
                ws.ping();
            } catch (err) {
                log.debug("OneBot ping 失败", { error: String(err) });
            }
        }, OneBotAdapter.HEARTBEAT_INTERVAL_MS);
        if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
    }

    private stopHeartbeat(): void {
        if (!this.heartbeatTimer) return;
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
    }

    private clearReconnectTimer(): void {
        if (!this.reconnectTimer) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
    }

    private drainPending(): void {
        for (const [echo, pending] of this.pending.entries()) {
            clearTimeout(pending.timer);
            pending.reject(new Error(`OneBot websocket closed before response: ${echo}`));
            this.pending.delete(echo);
        }
    }

    private scheduleReconnect(): void {
        if (this.stopRequested || this.reconnectTimer) return;
        this.reconnectAttempts++;
        const delay = Math.min(
            OneBotAdapter.RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1),
            OneBotAdapter.RECONNECT_MAX_MS,
        );
        this.connection.markRetryScheduled(this.reconnectAttempts, delay);
        log.info(`OneBotAdapter 将在 ${delay}ms 后重连 (第 ${this.reconnectAttempts} 次)`);
        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            if (this.stopRequested) return;
            try {
                await this.connect();
                this.prefetchWhitelistedGroups();
            } catch {
                // 连接失败由 close 处理器重新排程；这里只吞掉 rejection，
                // 避免变成 unhandled rejection。
                if (!this.stopRequested && !this.reconnectTimer) {
                    this.scheduleReconnect();
                }
            }
        }, delay);
        if (this.reconnectTimer.unref) this.reconnectTimer.unref();
    }

    async stop(): Promise<void> {
        this.stopRequested = true;
        this.clearReconnectTimer();
        this.stopHeartbeat();
        this.connection.markStopped();
        if (!this.ws) return;
        this.ws.close();
        this.ws = null;
        this.started = false;
    }

    /**
     * 连接成功后预加载白名单群组名称和私聊用户昵称。
     * 调用 get_group_list 和 get_friend_list 批量获取，
     * 填充缓存使快照立即显示群名而非群号。
     */
    private prefetchWhitelistedGroups(): void {
        // 异步执行，不阻塞 start()
        (async () => {
            try {
                // 1. 获取群列表
                const groupListResult = await this.callAction("get_group_list", {}) as Record<string, unknown>;
                const groupListData = groupListResult?.data ?? groupListResult;
                if (Array.isArray(groupListData)) {
                    for (const g of groupListData) {
                        const gid = String(g.group_id ?? "");
                        const gname = String(g.group_name ?? "");
                        if (gid && gname) {
                            this.groupNameCache.set(gid, gname);
                        }
                    }
                    log.info("预加载群列表成功", { count: groupListData.length, cached: this.groupNameCache.size });
                }
            } catch (err) {
                log.warn("预加载群列表失败", { error: String(err) });
            }

            try {
                // 2. 获取好友列表（私聊用户昵称）
                const friendListResult = await this.callAction("get_friend_list", {}) as Record<string, unknown>;
                const friendListData = friendListResult?.data ?? friendListResult;
                if (Array.isArray(friendListData)) {
                    for (const f of friendListData) {
                        const uid = String(f.user_id ?? "");
                        const nick = String(f.nickname ?? "");
                        if (uid && nick) {
                            this.userNickCache.set(uid, nick);
                        }
                    }
                    log.info("预加载好友列表成功", { count: friendListData.length, cached: this.userNickCache.size });
                }
            } catch (err) {
                log.warn("预加载好友列表失败", { error: String(err) });
            }
        })();
    }

    /**
     * 获取所有已缓存的群名和用户昵称，供外部批量更新 GroupModel。
     */
    getCachedNames(): { groupNames: ReadonlyMap<string, string>; userNicks: ReadonlyMap<string, string> } {
        return { groupNames: this.groupNameCache, userNicks: this.userNickCache };
    }

    canHandle(method: string): boolean {
        return method.startsWith("onebot.") || method.startsWith("qq.");
    }

    getWriteMethods(): string[] {
        return [
            "onebot.sendMessage",
            "onebot.sendAt",
            "onebot.sendText",
            "onebot.sendMedia",
            "onebot.sendFile",
            "onebot.sendSticker",
            "onebot.sendFace",
            "onebot.sendTyping",
            "onebot.deleteMessages",
            "qq.sendMessage",
            "qq.sendAt",
            "qq.sendText",
            "qq.sendMedia",
            "qq.sendFile",
            "qq.sendSticker",
            "qq.sendFace",
            "qq.sendTyping",
            "qq.deleteMessages",
        ];
    }

    formatMention(rawUserId: string, _username?: string): string | undefined {
        const userId = this.normalizeMentionTarget(rawUserId);
        return userId ? `[CQ:at,qq=${userId}]` : undefined;
    }

    async markAsRead(_chatId: string): Promise<void> {
        // OneBot v11 / NapCat 通常没有统一的标记已读接口，静默忽略。
    }

    muteChat(chatId: string, hours: number): void {
        const h = Number.isFinite(hours) && hours > 0 ? hours : 1;
        const expiryMs = Date.now() + h * 3600_000;
        this.mutedChats.set(chatId, expiryMs);
        log.info("muteChat (onebot)", { chatId, hours: h, expiryMs });
    }

    unmuteChat(chatId: string): void {
        this.mutedChats.delete(chatId);
        log.info("unmuteChat (onebot)", { chatId });
    }

    getMutedChats(): Array<{ chatId: string; expiry: number; remaining: string }> {
        const now = Date.now();
        const result: Array<{ chatId: string; expiry: number; remaining: string }> = [];
        for (const [chatId, expiry] of this.mutedChats.entries()) {
            if (expiry <= now) {
                this.mutedChats.delete(chatId);
                continue;
            }
            const mins = Math.max(1, Math.ceil((expiry - now) / 60000));
            result.push({ chatId, expiry, remaining: `${mins}m` });
        }
        return result;
    }

    isChatMuted(chatId: string): boolean {
        const expiry = this.mutedChats.get(chatId);
        if (!expiry) return false;
        if (expiry <= Date.now()) {
            this.mutedChats.delete(chatId);
            return false;
        }
        return true;
    }

    async handleCall(method: string, args: unknown[]): Promise<unknown> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error("OneBotAdapter is not started");
        }

        const writeMethods = new Set(this.getWriteMethods());
        if (writeMethods.has(method)) {
            const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
            if (this.isChatMuted(chatId)) {
                throw new Error(`[禁言中] 你在该聊天已被 /mute，所有发送操作已被抑制。`);
            }
        }

        switch (method) {
            case "onebot.getMessage":
            case "qq.getMessage": {
                const messageId = String(args[0] ?? "").trim();
                if (!messageId) throw new Error("onebot.getMessage: messageId is required");
                return this.getMessage(messageId);
            }
            case "onebot.callApi":
            case "qq.callApi": {
                const action = String(args[0] ?? "").trim();
                const rawParams = args[1];
                const params = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
                    ? rawParams as Record<string, unknown>
                    : {};
                return this.callNapCatNativeAction(action, params);
            }
            case "onebot.sendMessage":
            case "qq.sendMessage": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const message = this.normalizeOutgoingMessageArg(args[1]);
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, this.outgoingMessageText(message).length);
                return this.sendMessage(chatId, message, opts);
            }
            case "onebot.sendAt":
            case "qq.sendAt": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const userIds = this.normalizeMentionTargets(args[1]);
                if (userIds.length === 0) throw new Error("onebot.sendAt: userId is required");
                const text = typeof args[2] === "string" ? args[2] : "";
                const opts = (args[3] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, text.length);
                return this.sendAt(chatId, userIds, text, opts);
            }
            case "onebot.sendText":
            case "qq.sendText": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const text = String(args[1] ?? "");
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, text.length);
                return this.sendMessage(chatId, text, opts);
            }
            case "onebot.sendMedia":
            case "qq.sendMedia": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const media = (args[1] ?? {}) as Record<string, unknown>;
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                const caption = typeof media.caption === "string" ? media.caption : "";
                await this.applyHumanizedDelay(chatId, caption.length);
                return this.sendMedia(chatId, media, opts);
            }
            case "onebot.sendFile":
            case "qq.sendFile": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const filePath = String(args[1] ?? "");
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                const caption = typeof opts.caption === "string" ? opts.caption : "";
                await this.applyHumanizedDelay(chatId, caption.length);
                return this.sendFile(chatId, filePath, opts);
            }
            case "onebot.sendSticker":
            case "qq.sendSticker": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const sticker = args[1];
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                const caption = typeof opts.caption === "string" ? opts.caption : "";
                await this.applyHumanizedDelay(chatId, caption.length);
                return this.sendSticker(chatId, sticker, opts);
            }
            case "onebot.searchStickers":
            case "qq.searchStickers": {
                if (!this.stickerPolicy) throw new Error("onebot.searchStickers: stickerPolicy not injected into OneBotAdapter");
                const query = (args[0] ?? {}) as Record<string, unknown>;
                return this.stickerPolicy.searchStickers({
                    emoji: typeof query.emoji === "string" || Array.isArray(query.emoji) ? (query.emoji as string | string[]) : undefined,
                    keywords: typeof query.keywords === "string" || Array.isArray(query.keywords) ? (query.keywords as string | string[]) : undefined,
                    limit: typeof query.limit === "number" && Number.isFinite(query.limit) ? query.limit : undefined,
                });
            }
            case "onebot.sendFace":
            case "qq.sendFace": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const faceId = String(args[1] ?? "").trim();
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, 0);
                return this.sendFace(chatId, faceId, opts);
            }
            case "onebot.deleteMessages":
            case "qq.deleteMessages": {
                const chatId = ensureCompositeId("onebot", String(args[0] ?? ""));
                const ids = Array.isArray(args[1]) ? args[1].map(id => String(id)).filter(Boolean) : [];
                return this.deleteMessages(chatId, ids);
            }
            case "onebot.sendTyping":
            case "qq.sendTyping": {
                return null;
            }
            case "onebot.downloadMedia":
            case "qq.downloadMedia": {
                const mediaRef = String(args[0] ?? "");
                if (!mediaRef) throw new Error("onebot.downloadMedia: mediaRef is required");
                const buffer = await this.downloadMedia(null, mediaRef);
                return {
                    buffer: buffer.toString("base64"),
                    size: buffer.length,
                };
            }
            default:
                {
                    const nativeAction = this.nativeActionFromMethod(method);
                    if (nativeAction) {
                        const rawParams = args[0];
                        const params = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
                            ? rawParams as Record<string, unknown>
                            : {};
                        return this.callNapCatNativeAction(nativeAction, params);
                    }
                }
                throw new Error(`Unsupported OneBot method: ${method}`);
        }
    }

    private nativeActionFromMethod(method: string): string | undefined {
        if (method.startsWith("onebot.")) return normalizeOneBotNapCatAction(method.slice("onebot.".length));
        if (method.startsWith("qq.")) return normalizeOneBotNapCatAction(method.slice("qq.".length));
        return undefined;
    }

    private async getMessage(messageId: string): Promise<unknown> {
        const id = /^-?\d+$/.test(messageId) ? Number(messageId) : messageId;
        const result = await this.callAction("get_msg", { message_id: id }) as Record<string, unknown>;
        const data = (result?.data ?? result) as Record<string, unknown>;
        return this.enrichOneBotMessageRecord(data);
    }

    private async enrichOneBotMessageRecord(data: Record<string, unknown>): Promise<Record<string, unknown>> {
        const message = data.message ?? data.raw_message ?? "";
        const messageSegments = this.normalizeMessageSegments(message);
        const groupId = data.group_id != null ? String(data.group_id) : undefined;
        const [mentions, forwardTexts] = await Promise.all([
            this.extractMentions(messageSegments, groupId),
            this.resolveForwardTexts(messageSegments, 0),
        ]);
        const mentionLabels = new Map(mentions.map(mention => [mention.rawUserId, mention.displayName ?? mention.rawUserId]));
        const mediaInfo = this.extractMediaInfo(messageSegments);
        const textOptions = { forwardTexts };
        const text = this.extractText(messageSegments, mentionLabels, textOptions)
            || (mediaInfo ? this.mediaPlaceholder(mediaInfo.type) : "")
            // 段存在但既没文本也没可下载媒体（例如缺 url 的图片）时，逐段给占位符兜底
            || this.extractText(messageSegments, mentionLabels, { ...textOptions, mediaPlaceholders: true });
        const replyToMessageId = this.extractReplyTo(messageSegments);
        return {
            ...data,
            messageSegments,
            text,
            mentions,
            mentionsAgent: mentions.some(mention => mention.isSelf || mention.isAll),
            replyToMessageId,
            mediaInfo,
        };
    }

    private async callNapCatNativeAction(action: string, params: Record<string, unknown>): Promise<unknown> {
        const normalizedAction = normalizeOneBotNapCatAction(action);
        if (!normalizedAction) throw new Error("onebot.callApi: action is required");
        if (isBlockedOneBotNapCatAction(normalizedAction)) {
            throw new Error(`onebot.callApi: NapCat action '${normalizedAction}' is blocked by sandbox policy`);
        }

        const targetChatId = getOneBotNapCatWriteTarget(normalizedAction, params);
        if (targetChatId && this.isChatMuted(targetChatId)) {
            throw new Error(`[禁言中] 你在该聊天已被 /mute，OneBot/NapCat 写操作 ${normalizedAction} 已被抑制。`);
        }

        const preparedParams = this.prepareNapCatGuideParams(normalizedAction, params);
        const group = getOneBotNapCatGuideGroupForAction(normalizedAction);
        log.debug("OneBot NapCat native call", { action: normalizedAction, guide: group });
        const isMessageSend = ["send_msg", "send_group_msg", "send_private_msg"].includes(normalizedAction.replace(/_async$/, ""));
        if (isMessageSend) {
            const mentions = outgoingOneBotMentions(preparedParams.message, preparedParams.auto_escape === true);
            if (targetChatId?.includes("group:")) assertNoAccidentalTextMention(preparedParams.message, mentions.length > 0);
            const ack = await this.callAction(normalizedAction, preparedParams);
            return { ...(ack as object), mentions, senderUserId: `onebot:${this.config.selfId}` };
        }
        return this.callAction(normalizedAction, preparedParams);
    }

    private prepareNapCatGuideParams(action: string, params: Record<string, unknown>): Record<string, unknown> {
        const prepared = { ...params };
        const localFileParamActions = new Set(["get_image", "get_record", "ocr_image", "set_qq_avatar"]);
        if (!localFileParamActions.has(action)) return prepared;

        for (const key of ["file", "image"]) {
            const value = prepared[key];
            if (typeof value !== "string") continue;
            const dataUrl = this.toDataUrlIfLocalFile(value);
            if (dataUrl) prepared[key] = dataUrl;
        }
        return prepared;
    }

    async downloadMedia(_rawMessage: unknown, mediaRef: string): Promise<Buffer> {
        const ref = mediaRef.trim();
        if (!ref) throw new Error("downloadMedia: mediaRef is required");

        let messageLookupError: unknown;
        if (this.looksLikeMessageId(ref)) {
            try {
                return await this.downloadMediaFromMessage(ref);
            } catch (err) {
                messageLookupError = err;
                log.debug("按消息 ID 下载媒体失败，继续按媒体引用解析", {
                    mediaRef: ref,
                    error: String(err),
                });
            }
        }

        try {
            return await this.downloadDirectMediaRef(ref);
        } catch (err) {
            if (messageLookupError) {
                throw new Error(`downloadMedia: cannot resolve mediaRef ${ref}; get_msg failed: ${String(messageLookupError)}; direct lookup failed: ${String(err)}`);
            }
            throw err;
        }
    }

    private looksLikeMessageId(mediaRef: string): boolean {
        return /^-?\d+$/.test(mediaRef.trim());
    }

    private async downloadMediaFromMessage(messageId: string): Promise<Buffer> {
        const data = await this.getMessage(messageId) as Record<string, unknown> | undefined;
        const message = data?.message ?? data?.raw_message ?? "";
        const segments = this.normalizeMessageSegments(message);
        const mediaInfo = this.extractMediaInfo(segments);
        if (!mediaInfo) {
            throw new Error(`消息 ${messageId} 中没有可下载媒体`);
        }
        return this.downloadMediaInfo(mediaInfo);
    }

    private async downloadMediaInfo(mediaInfo: OneBotMediaInfo): Promise<Buffer> {
        if (mediaInfo.url) {
            return this.downloadDirectMediaRef(mediaInfo.url);
        }
        return this.downloadDirectMediaRef(mediaInfo.fileId);
    }

    private async downloadDirectMediaRef(mediaRef: string): Promise<Buffer> {
        if (mediaRef.startsWith("face:")) {
            throw new Error(`downloadMedia: QQ内置表情无法下载 (${mediaRef})`);
        }
        if (mediaRef.startsWith("mface:")) {
            throw new Error(`downloadMedia: QQ商城表情需通过URL下载 (${mediaRef})`);
        }
        const inlineBuffer = this.decodeInlineMedia(mediaRef);
        if (inlineBuffer) return inlineBuffer;
        if (mediaRef.startsWith("http://") || mediaRef.startsWith("https://")) {
            return this.fetchRemoteMedia(mediaRef);
        }
        // Fallback: try get_image OneBot API to resolve a downloadable URL
        const attempts = [
            { file: mediaRef },
            { file_id: mediaRef },
        ];
        let lastError: unknown;
        for (const params of attempts) {
            try {
                const result = await this.callAction("get_image", params) as Record<string, unknown>;
                const imgData = (result?.data ?? result) as Record<string, unknown>;
                const buffer = await this.bufferFromOneBotFileData(imgData);
                if (buffer) return buffer;
                lastError = new Error("get_image 未返回可下载 URL/base64，且本地路径不可读");
            } catch (e) {
                lastError = e;
                log.debug("get_image 回退失败", { mediaRef, params, error: String(e) });
            }
        }
        throw new Error(`downloadMedia: cannot resolve mediaRef ${mediaRef}${lastError ? ` (${String(lastError)})` : ""}`);
    }

    private async fetchRemoteMedia(url: string): Promise<Buffer> {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`downloadMedia: HTTP ${resp.status} for ${url}`);
        return Buffer.from(await resp.arrayBuffer());
    }

    private decodeInlineMedia(value: string): Buffer | null {
        const trimmed = value.trim();
        const dataUrlMatch = /^data:[^;]+;base64,(.+)$/i.exec(trimmed);
        const base64Payload = dataUrlMatch?.[1]
            ?? (trimmed.startsWith("base64://") ? trimmed.slice("base64://".length) : undefined);
        if (!base64Payload) return null;
        try {
            return Buffer.from(base64Payload, "base64");
        } catch {
            return null;
        }
    }

    private async bufferFromOneBotFileData(data: Record<string, unknown>): Promise<Buffer | null> {
        const base64 = typeof data.base64 === "string" ? data.base64 : undefined;
        if (base64) {
            const buffer = this.decodeInlineMedia(base64) ?? Buffer.from(base64, "base64");
            if (buffer.length > 0) return buffer;
        }

        const candidates = [
            typeof data.url === "string" ? data.url : undefined,
            typeof data.file === "string" ? data.file : undefined,
            typeof data.path === "string" ? data.path : undefined,
        ].filter((item): item is string => !!item && item.trim().length > 0);

        for (const candidate of candidates) {
            const inline = this.decodeInlineMedia(candidate);
            if (inline) return inline;
            if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
                return this.fetchRemoteMedia(candidate);
            }

            const localPath = candidate.startsWith("file://")
                ? path.resolve(candidate.slice("file://".length))
                : path.resolve(candidate);
            if (existsSync(localPath)) {
                return readFileSync(localPath);
            }
        }

        return null;
    }

    private async sendMessage(chatId: string, message: OneBotOutgoingMessage, opts: Record<string, unknown>): Promise<unknown> {
        const parsed = parseChatId(chatId);
        const preparedMessage = await this.prepareOutgoingMessage(message, opts);
        const mentions = outgoingOneBotMentions(preparedMessage);
        if (parsed.groupId != null) assertNoAccidentalTextMention(message, mentions.length > 0);
        const withProvenance = async (result: Promise<unknown>) => ({ ...(await result as object), mentions, senderUserId: `onebot:${this.config.selfId}` });
        if (parsed.groupId != null) {
            return withProvenance(this.callAction("send_group_msg", {
                group_id: Number(parsed.groupId),
                message: preparedMessage,
            }));
        }
        if (parsed.rawId.startsWith("private:")) {
            const userId = parsed.rawId.slice("private:".length);
            return withProvenance(this.callAction("send_private_msg", {
                user_id: Number(userId),
                message: preparedMessage,
            }));
        }
        throw new Error(`Unsupported onebot chatId: ${chatId}`);
    }

    private async sendAt(chatId: string, rawUserIds: unknown, text: string, opts: Record<string, unknown>): Promise<unknown> {
        const userIds = this.outgoingMentionTargets(rawUserIds);
        if (userIds.length === 0) throw new Error("sendAt: userId 为空");
        const suffix = text
            ? (text.startsWith(" ") || text.startsWith("\n") || text.startsWith("\t") ? text : ` ${text}`)
            : "";
        const segments: OneBotMessageSegment[] = [];
        userIds.forEach((userId, index) => {
            segments.push({ type: "at", data: { qq: userId } });
            if (index < userIds.length - 1) {
                segments.push({ type: "text", data: { text: " " } });
            }
        });
        if (suffix) {
            segments.push({ type: "text", data: { text: suffix } });
        }
        return this.sendMessage(chatId, segments, opts);
    }

    private async sendMedia(chatId: string, media: Record<string, unknown>, opts: Record<string, unknown>): Promise<unknown> {
        const parsed = parseChatId(chatId);
        const sanitizedOpts = this.sanitizeOutgoingMediaOptions(chatId, media, opts);
        const segments = await this.buildOutgoingSegments(media, sanitizedOpts);
        if (parsed.groupId != null) {
            return this.callAction("send_group_msg", {
                group_id: Number(parsed.groupId),
                message: segments,
            });
        }
        if (parsed.rawId.startsWith("private:")) {
            const userId = parsed.rawId.slice("private:".length);
            return this.callAction("send_private_msg", {
                user_id: Number(userId),
                message: segments,
            });
        }
        throw new Error(`Unsupported onebot chatId: ${chatId}`);
    }

    private async sendFile(chatId: string, filePath: string, opts: Record<string, unknown>): Promise<unknown> {
        const resolvedPath = this.resolveWorkspacePath(filePath);
        if (!existsSync(resolvedPath)) throw new Error(`sendFile: 文件不存在: ${resolvedPath}`);
        const fileUrl = `file://${resolvedPath}`;
        const payload: Record<string, unknown> = {
            type: "document",
            file: fileUrl,
            caption: typeof opts.caption === "string" ? opts.caption : undefined,
            fileName: typeof opts.fileName === "string" ? opts.fileName : path.basename(resolvedPath),
        };
        return this.sendMedia(chatId, payload, opts);
    }

    private async sendSticker(chatId: string, sticker: unknown, opts: Record<string, unknown>): Promise<unknown> {
        // 贴纸发送策略：引用贴纸库（uniqueFileId 或媒体缓存命中）时按 allowlist 校验；
        // 库外文件/URL 在 allow_listed / disallow_all 下同样拦截。
        if (this.stickerPolicy) {
            let libraryId: string | undefined;
            if (sticker && typeof sticker === "object" && !Array.isArray(sticker)) {
                const rec = sticker as Record<string, unknown>;
                if (typeof rec.uniqueFileId === "string" && rec.uniqueFileId) libraryId = rec.uniqueFileId;
            } else if (typeof sticker === "string" && this.mediaDownloader?.getExistingPath(sticker.trim())) {
                libraryId = sticker.trim();
            }
            this.stickerPolicy.assertSendAllowed(libraryId, {
                method: "onebot.sendSticker",
                searchApi: "onebot.searchStickers",
            });
        }

        let file: unknown = sticker;

        if (typeof sticker === "string") {
            const trimmed = sticker.trim();
            const looksLikeDirectFile = trimmed.startsWith("http://")
                || trimmed.startsWith("https://")
                || trimmed.startsWith("file://")
                || trimmed.startsWith("base64://")
                || trimmed.includes("/")
                || trimmed.includes("\\")
                || /\.[a-zA-Z0-9]{2,5}$/.test(trimmed);

            if (!looksLikeDirectFile && this.mediaDownloader) {
                const cachedPath = this.mediaDownloader.getExistingPath(trimmed);
                if (cachedPath) {
                    file = cachedPath;
                }
            }
            file = await this.normalizeOutgoingImageFile(file, {
                preserveAnimation: true,
                resizeForQqSticker: true,
            });
        } else if (sticker && typeof sticker === "object") {
            const rec = sticker as Record<string, unknown>;
            let resolvedFile = rec.file;
            // 兜底：如果没有 file，尝试通过 uniqueFileId 从媒体缓存查找本地文件（TG 贴纸转发 QQ 场景）
            if (!resolvedFile && typeof rec.uniqueFileId === "string" && this.mediaDownloader) {
                const cachedPath = this.mediaDownloader.getExistingPath(rec.uniqueFileId);
                if (cachedPath) resolvedFile = cachedPath;
            }
            if (typeof resolvedFile === "string") {
                resolvedFile = this.mediaDownloader?.getExistingPath(resolvedFile) ?? resolvedFile;
            }
            resolvedFile = await this.normalizeOutgoingImageFile(resolvedFile, {
                preserveAnimation: true,
                resizeForQqSticker: true,
            });
            file = { ...rec, file: resolvedFile };
        }

        const payload: Record<string, unknown> = typeof file === "string"
            ? {
                type: "photo",
                file,
                isSticker: true,
                caption: typeof opts.caption === "string" ? opts.caption : undefined,
            }
            : {
                ...(file as Record<string, unknown>),
                type: "photo",
                isSticker: true,
            };
        return this.sendMedia(chatId, payload, opts);
    }

    private async normalizeOutgoingImageFile(file: unknown, options?: { preserveAnimation?: boolean; resizeForQqSticker?: boolean }): Promise<unknown> {
        if (typeof file !== "string") return file;

        const resolvedPath = this.resolveFileReferenceToPath(file);
        if (!resolvedPath) return file;

        const lowerPath = resolvedPath.toLowerCase();
        const isAnimated = this.isAnimatedImagePath(resolvedPath);

        if (options?.preserveAnimation && isAnimated) {
            // 动图路径：按真实内容（而非扩展名）分流，GIF 直接保留，其余转 GIF
            let normalizedPath = resolvedPath;
            const head = detectImageFromFile(resolvedPath);
            if (head?.kind === "gif") {
                // 真实内容是 GIF：后缀不是 .gif 时复制一份改成 .gif，确保协议端正确识别为动图
                if (!lowerPath.endsWith(".gif")) {
                    normalizedPath = this.copyWithExtension(resolvedPath, ".gif", "rename-gif");
                }
            } else if (head?.animated) {
                // APNG / 动态 WebP：转 GIF
                normalizedPath = this.convertToAnimatedGif(resolvedPath);
            } else if (lowerPath.endsWith(".webm") || lowerPath.endsWith(".tgs")) {
                normalizedPath = this.convertToAnimatedGif(resolvedPath);
            }
            if (options?.resizeForQqSticker) {
                normalizedPath = this.resizeStickerImageForQq(normalizedPath);
            }
            return normalizedPath;
        }

        // 非动图路径（或未请求保留动画）：原逻辑
        const mimeType = this.inferImageMimeType(resolvedPath);
        let normalizedPath = resolvedPath;
        if (mimeType && mimeType !== "image/jpeg" && mimeType !== "image/png") {
            const rawBuffer = readFileSync(resolvedPath);
            const { buffer: convertedBuffer, mimeType: convertedMimeType } = await ensureSupportedFormat(rawBuffer, mimeType);
            if (convertedMimeType !== mimeType) {
                normalizedPath = this.writeOutgoingConvertedImage(resolvedPath, convertedBuffer, convertedMimeType);
            }
        }
        if (options?.resizeForQqSticker) {
            normalizedPath = this.resizeStickerImageForQq(normalizedPath);
        }
        return normalizedPath;
    }

    /** 判断文件是否为动图：webm/tgs 看扩展名，其余图片按文件头魔数识别 GIF / APNG / 动态 WebP（不信扩展名） */
    private isAnimatedImagePath(filePath: string): boolean {
        const ext = path.extname(filePath).toLowerCase();
        if (ext === ".webm" || ext === ".tgs") return true;
        return detectImageFromFile(filePath)?.animated === true;
    }

    /**
     * 把文件原样复制到 qq-converted/ 并换成指定扩展名（内容不变）。
     * 用于真实内容与后缀不符的文件，让协议端按正确类型识别。
     */
    private copyWithExtension(sourcePath: string, newExt: string, tag: string): string {
        const stat = statSync(sourcePath);
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:${tag}`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}${newExt}`);
        if (!existsSync(outPath)) {
            writeFileSync(outPath, readFileSync(sourcePath));
        }
        return outPath;
    }

    /**
     * 将 webm/tgs/APNG/animated-webp 转为 GIF（带调色板优化）。
     * 转码失败时返回原路径；调用方 resizeStickerImageForQq 会按魔数识别出它仍是动图并透传，不会压成静态图。
     */
    private convertToAnimatedGif(sourcePath: string): string {
        const stat = statSync(sourcePath);
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:anim-gif`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}.gif`);
        if (existsSync(outPath)) {
            return outPath;
        }
        try {
            execFileSync("ffmpeg", [
                "-hide_banner", "-loglevel", "error",
                "-i", sourcePath,
                "-vf", "scale=200:-2:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
                outPath,
            ], {
                timeout: 15000,
                maxBuffer: 30 * 1024 * 1024,
            });
            return outPath;
        } catch (err) {
            log.warn("动图转 GIF 失败，回退原图", {
                sourcePath,
                error: String(err).slice(0, 200),
            });
            return sourcePath;
        }
    }

    private resolveFileReferenceToPath(file: string): string | null {
        if (file.startsWith("http://") || file.startsWith("https://") || file.startsWith("base64://")) {
            return null;
        }
        if (file.startsWith("file://")) {
            return path.resolve(file.slice("file://".length));
        }
        const normalized = path.isAbsolute(file) ? path.resolve(file) : this.resolveWorkspacePath(file);
        return existsSync(normalized) ? normalized : null;
    }

    private inferImageMimeType(filePath: string): string | null {
        const ext = path.extname(filePath).toLowerCase();
        switch (ext) {
            case ".jpg":
            case ".jpeg":
                return "image/jpeg";
            case ".png":
                return "image/png";
            case ".webp":
                return "image/webp";
            case ".bmp":
                return "image/bmp";
            case ".gif":
                return "image/gif";
            case ".tif":
            case ".tiff":
                return "image/tiff";
            case ".avif":
                return "image/avif";
            default:
                return null;
        }
    }

    private inferMimeTypeFromPath(filePath: string): string {
        const imageMime = this.inferImageMimeType(filePath);
        if (imageMime) return imageMime;
        const ext = path.extname(filePath).toLowerCase();
        switch (ext) {
            case ".mp4": return "video/mp4";
            case ".mp3": return "audio/mpeg";
            case ".wav": return "audio/wav";
            case ".ogg": return "audio/ogg";
            case ".pdf": return "application/pdf";
            case ".txt": return "text/plain";
            case ".json": return "application/json";
            default: return "application/octet-stream";
        }
    }

    private toDataUrlIfLocalFile(file: string): string | null {
        const localPath = this.resolveFileReferenceToPath(file);
        if (!localPath) return null;
        const mimeType = this.inferMimeTypeFromPath(localPath);
        const buf = readFileSync(localPath);
        return `data:${mimeType};base64,${buf.toString("base64")}`;
    }

    private writeOutgoingConvertedImage(sourcePath: string, buffer: Buffer, mimeType: string): string {
        const stat = statSync(sourcePath);
        const ext = mimeType === "image/jpeg" ? ".jpg" : ".png";
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:${mimeType}`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}${ext}`);
        if (!existsSync(outPath)) {
            writeFileSync(outPath, buffer);
        }
        return outPath;
    }

    private resizeStickerImageForQq(sourcePath: string): string {
        // 按真实内容而非扩展名判定：顶 .jpg/.png 后缀的 GIF/APNG/动态 WebP 不能被当成静态图
        const head = detectImageFromFile(sourcePath);
        const animated = head?.animated === true;
        const isGif = head?.kind === "gif";
        // 动图缓存换新 suffix：旧 sticker-anim-w200 键下可能残留按扩展名误判生成的坏缓存
        const suffix = isGif ? "sticker-anim-w200-v2" : animated ? "sticker-anim-passthrough-v2" : "sticker-w200";
        const stat = statSync(sourcePath);
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:${suffix}`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });

        // 非 GIF 动图（APNG / 动态 WebP 等，通常是转 GIF 失败后的回退）：
        // ffmpeg 无法直接缩放时宁可不缩尺寸，也绝不送进 -frames:v 1 把它压成单帧静态图
        if (animated && !isGif) {
            log.warn("贴纸为非 GIF 动图且未能转为 GIF，跳过缩放直接透传原文件", { sourcePath, kind: head?.kind });
            return sourcePath;
        }

        const outExt = isGif ? ".gif" : ".png";
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}_w200${outExt}`);
        if (existsSync(outPath)) {
            return outPath;
        }
        try {
            if (isGif) {
                // 动画 GIF 缩放：保持帧，使用调色板优化（palettegen 默认保留透明索引，GIF muxer 默认无限循环）
                execFileSync("ffmpeg", [
                    "-hide_banner", "-loglevel", "error",
                    "-i", sourcePath,
                    "-vf", "scale=200:-2:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
                    "-loop", "0",
                    outPath,
                ], {
                    timeout: 15000,
                    maxBuffer: 30 * 1024 * 1024,
                });
            } else {
                // 静态图片缩放
                execFileSync("ffmpeg", [
                    "-hide_banner", "-loglevel", "error",
                    "-i", sourcePath,
                    "-vf", "scale=200:-2",
                    "-frames:v", "1",
                    outPath,
                ], {
                    timeout: 10000,
                    maxBuffer: 20 * 1024 * 1024,
                });
            }
            return outPath;
        } catch (err) {
            log.warn("贴纸缩放失败，回退原图", {
                sourcePath,
                error: String(err).slice(0, 200),
            });
            return sourcePath;
        }
    }

    private async sendFace(chatId: string, faceId: string, opts: Record<string, unknown>): Promise<unknown> {
        if (!faceId) throw new Error("sendFace: faceId 为空");
        const parsed = parseChatId(chatId);
        const segments: OneBotMessageSegment[] = [];
        if (opts.replyTo != null && opts.replyTo !== "") {
            segments.push({ type: "reply", data: { id: String(opts.replyTo) } });
        }
        segments.push({ type: "face", data: { id: faceId } });
        if (typeof opts.text === "string" && opts.text.trim()) {
            segments.push({ type: "text", data: { text: opts.text } });
        }
        if (parsed.groupId != null) {
            return this.callAction("send_group_msg", {
                group_id: Number(parsed.groupId),
                message: segments,
            });
        }
        if (parsed.rawId.startsWith("private:")) {
            const userId = parsed.rawId.slice("private:".length);
            return this.callAction("send_private_msg", {
                user_id: Number(userId),
                message: segments,
            });
        }
        throw new Error(`Unsupported onebot chatId: ${chatId}`);
    }

    private async deleteMessages(chatId: string, messageIds: string[]): Promise<void> {
        if (messageIds.length === 0) return;
        const parsed = parseChatId(chatId);
        if (parsed.groupId == null) {
            throw new Error("deleteMessages: OneBot 目前仅支持群消息撤回");
        }
        for (const id of messageIds) {
            await this.callAction("delete_msg", { message_id: Number(id) });
        }
    }

    private async buildOutgoingSegments(media: Record<string, unknown>, opts: Record<string, unknown>): Promise<OneBotMessageSegment[]> {
        const segments: OneBotMessageSegment[] = [];
        if (opts.replyTo != null) {
            segments.push({ type: "reply", data: { id: String(opts.replyTo) } });
        }

        const type = String(media.type ?? "");
        const file = await this.prepareOutgoingFileValue(media.file, {
            image: type === "photo" || type === "image",
            skipImageNormalize: Boolean(media.isSticker),
        });

        switch (type) {
            case "photo":
            case "image":
                segments.push({ type: "image", data: { file: String(file ?? "") } });
                break;
            case "video":
                segments.push({ type: "video", data: { file: String(file ?? "") } });
                break;
            case "audio":
            case "voice":
                segments.push({ type: "record", data: { file: String(file ?? "") } });
                break;
            case "document":
            default: {
                const data: Record<string, string> = { file: String(file ?? "") };
                const name = this.resolveOutgoingFileName(media);
                if (name) {
                    data.name = name;
                }
                segments.push({ type: "file", data });
                break;
            }
        }

        const caption = typeof media.caption === "string" ? media.caption : undefined;
        if (caption) {
            segments.push({ type: "text", data: { text: caption } });
        }
        return segments;
    }

    /**
     * 计算发出去的文件在 NapCat 侧显示的文件名。
     * 优先用调用方显式给的 media.fileName（sendFile 会自动填 basename）；
     * 若没有（比如 agent 直接 sendMedia 只给了 file 路径），则回退到原始
     * media.file 的 basename，避免 NapCat 生成 UUID 风格文件名、丢掉后缀。
     */
    private resolveOutgoingFileName(media: Record<string, unknown>): string | undefined {
        if (typeof media.fileName === "string" && media.fileName.trim()) {
            return media.fileName.trim();
        }
        const raw = media.file;
        if (typeof raw !== "string") return undefined;
        let value = raw.trim();
        if (!value || value.startsWith("base64://") || value.startsWith("data:")) return undefined;
        value = value.replace(/^file:\/\//i, "");
        value = value.split(/[?#]/, 1)[0];
        const base = path.basename(value);
        return base ? base : undefined;
    }

    private normalizeOutgoingMessageArg(value: unknown): OneBotOutgoingMessage {
        if (Array.isArray(value)) {
            return value
                .map(seg => this.normalizeMessageSegment(seg))
                .filter((seg): seg is OneBotMessageSegment => !!seg);
        }
        if (typeof value === "string") return value;
        if (value && typeof value === "object") {
            const segment = this.normalizeMessageSegment(value);
            if (segment) return [segment];
        }
        return String(value ?? "");
    }

    private async prepareOutgoingMessage(message: OneBotOutgoingMessage, opts: Record<string, unknown>): Promise<OneBotOutgoingMessage> {
        const mentionSegments = this.outgoingMentionTargets(opts.mentions)
            .map(qq => ({ type: "at", data: { qq } }));

        if (typeof message === "string") {
            if (opts.replyTo == null && mentionSegments.length === 0) return message;
            const segments: OneBotMessageSegment[] = [];
            if (opts.replyTo != null) {
                segments.push({ type: "reply", data: { id: String(opts.replyTo) } });
            }
            segments.push(...mentionSegments);
            if (message) {
                for (const segment of this.normalizeMessageSegments(message)) {
                    segments.push(await this.prepareOutgoingSegment(segment));
                }
            }
            return segments;
        }

        const segments: OneBotMessageSegment[] = [];
        if (opts.replyTo != null) {
            segments.push({ type: "reply", data: { id: String(opts.replyTo) } });
        }
        segments.push(...mentionSegments);
        for (const segment of message) {
            segments.push(await this.prepareOutgoingSegment(segment));
        }
        return segments;
    }

    private async prepareOutgoingSegment(segment: OneBotMessageSegment): Promise<OneBotMessageSegment> {
        const type = String(segment.type ?? "");
        const data = { ...(segment.data ?? {}) };

        if (type === "at") {
            const rawTarget = data.qq ?? data.user_id ?? data.id;
            if (String(rawTarget).startsWith("onebot:group:")) validateOneBotMentionTarget(String(rawTarget));
            const qq = this.normalizeMentionTarget(rawTarget);
            validateOneBotMentionTarget(qq);
            return { type, data: { ...data, qq } };
        }

        if (type === "reply") {
            const id = data.id ?? data.message_id;
            return { type, data: { ...data, id: id == null ? "" : String(id) } };
        }

        if (type === "image" || type === "record" || type === "video" || type === "file") {
            const file = await this.prepareOutgoingFileValue(data.file, {
                image: type === "image",
                skipImageNormalize: Boolean(data.isSticker),
            });
            return { type, data: { ...data, file } };
        }

        return { type, data };
    }

    private async prepareOutgoingFileValue(file: unknown, options?: { image?: boolean; skipImageNormalize?: boolean }): Promise<unknown> {
        let prepared = file;

        if (options?.image && typeof prepared === "string" && !options.skipImageNormalize) {
            // OneBot 图片段发送也保留动图（QQ 原生支持 GIF）。
            prepared = await this.normalizeOutgoingImageFile(prepared, { preserveAnimation: true });
        }

        if (this.config.sendFileAsDataUrl === true && typeof prepared === "string") {
            // OneBot v11 / NapCat 使用 base64:// 前缀，不支持 HTML data: URL 格式。
            const localPath = this.resolveFileReferenceToPath(prepared);
            if (localPath) {
                prepared = `base64://${readFileSync(localPath).toString("base64")}`;
            }
        }

        if (typeof prepared === "string") {
            if (!this.isRemoteOrInlineFileRef(prepared)) {
                prepared = `file://${this.resolveWorkspacePath(prepared)}`;
            }
        } else if (Buffer.isBuffer(prepared)) {
            prepared = `base64://${prepared.toString("base64")}`;
        }

        return prepared;
    }

    private isRemoteOrInlineFileRef(value: string): boolean {
        return value.startsWith("http://")
            || value.startsWith("https://")
            || value.startsWith("base64://")
            || value.startsWith("file://")
            || value.startsWith("data:");
    }

    private outgoingMentionTargets(value: unknown): string[] {
        if (JSON.stringify(value)?.includes("onebot:group:")) throw new Error("QQ @ 需要用户 QQ 号，不能传入群 chatId");
        const targets = this.normalizeMentionTargets(value);
        targets.forEach(validateOneBotMentionTarget);
        return targets;
    }

    private sanitizeOutgoingMediaOptions(chatId: string, media: Record<string, unknown>, opts: Record<string, unknown>): Record<string, unknown> {
        const mediaType = String(media.type ?? "");
        if ((mediaType !== "audio" && mediaType !== "voice") || opts.replyTo == null) {
            return opts;
        }

        log.warn("OneBot 语音暂不支持 replyTo，已忽略该参数", {
            chatId,
            replyTo: String(opts.replyTo),
        });

        const nextOpts = { ...opts };
        delete nextOpts.replyTo;
        return nextOpts;
    }

    private handleWsMessage(raw: string): void {
        const payload = JSON.parse(raw) as OneBotIncomingEvent | OneBotActionResponse;

        if (typeof (payload as OneBotActionResponse).echo === "string") {
            const echo = (payload as OneBotActionResponse).echo as string;
            const pending = this.pending.get(echo);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pending.delete(echo);
            const resp = payload as OneBotActionResponse;
            if (resp.status === "failed" || (typeof resp.retcode === "number" && resp.retcode !== 0)) {
                pending.reject(new Error(resp.message ?? `OneBot action failed: ${resp.retcode}`));
            } else {
                pending.resolve(resp.data ?? resp);
            }
            return;
        }

        const event = payload as OneBotIncomingEvent;

        // 处理 notice 事件（群名变更等）
        if (event.post_type === "notice") {
            this.handleNoticeEvent(event);
            return;
        }

        if (event.post_type !== "message") return;
        if (String(event.self_id ?? "") !== String(this.config.selfId)) return;

        // normalizeIncomingMessage 是异步的（需要调用 OneBot API 获取群名/昵称）
        this.normalizeIncomingMessage(event).then(normalized => {
            if (!normalized) return;

            this.nc.push(buildOneBotNcMessage(normalized) as never);
        }).catch(err => {
            log.warn("异步处理 OneBot 消息失败", { error: String(err) });
        });
    }


    /**
     * 处理 OneBot notice 事件：群名变更、群成员昵称变更、戳一戳等。
     * 群名/昵称事件用于实时更新缓存；戳一戳合成 nc.message 让 agent 感知。
     */
    private handleNoticeEvent(event: OneBotIncomingEvent): void {
        const noticeType = (event as Record<string, unknown>).notice_type;

        if (noticeType === "notify" && event.sub_type === "poke") {
            this.handlePokeNotice(event);
            return;
        }

        if (noticeType === "group_name_change") {
            // 群名变更事件（NapCat 扩展）
            const groupId = String(event.group_id ?? "");
            const newName = String((event as Record<string, unknown>).group_name ?? "");
            if (groupId && newName) {
                const oldName = this.groupNameCache.get(groupId);
                this.groupNameCache.set(groupId, newName);
                log.info("群名变更", { groupId, oldName, newName });
            }
            return;
        }

        if (noticeType === "group_card" || noticeType === "group_card_change") {
            // 群成员昵称变更（部分实现支持的扩展事件）
            const userId = String(event.user_id ?? "");
            const card = String(event.sender?.card ?? (event as Record<string, unknown>).card ?? "");
            if (userId && card) {
                this.userNickCache.set(userId, card);
                log.debug("群名片变更", { userId, card });
            }
            return;
        }
    }

    /**
     * 处理戳一戳 notice（OneBot v11: notice_type=notify + sub_type=poke）。
     *
     * NapCat 群戳带 group_id/user_id（发起者）/target_id（被戳者），好友戳只有
     * user_id/target_id。合成为 nc.message（模式同飞书 Reaction 事件）：
     * - 戳 bot 本身或私聊戳 → mentionsAgent/_urgent，走直接唤醒路径；
     * - 戳其他群友 → 仅作为环境上下文落盘/聚类，不唤醒。
     * NapCat 会回显 bot 自己发起的 poke，这类不再作为入站事件上报，避免自我反馈。
     */
    private handlePokeNotice(event: OneBotIncomingEvent): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        if (rec.self_id != null && String(rec.self_id) !== selfId) return;

        const pokerId = String(rec.user_id ?? "");
        if (!pokerId || pokerId === selfId) return;
        const targetId = rec.target_id != null ? String(rec.target_id) : "";
        const groupId = rec.group_id != null ? String(rec.group_id) : "";

        (async () => {
            const isGroup = !!groupId;
            const chatId = isGroup
                ? composeChatId("onebot", `group:${groupId}`)
                : composeChatId("onebot", `private:${pokerId}`);
            const pokerName = await this.fetchMentionDisplayName(pokerId, isGroup ? groupId : undefined) ?? pokerId;
            const pokedSelf = targetId === selfId;
            const targetName = pokedSelf
                ? "你"
                : targetId
                    ? await this.fetchMentionDisplayName(targetId, isGroup ? groupId : undefined) ?? targetId
                    : "";
            const text = targetName
                ? `[👉 戳一戳] ${pokerName} 戳了${targetName === "你" ? "你" : ` ${targetName}`}`
                : `[👉 戳一戳] ${pokerName} 发起戳一戳`;

            const displayName = pokerName;
            const chatTitle = isGroup
                ? await this.fetchGroupName(groupId) ?? groupId
                : await this.fetchUserNickname(pokerId) ?? displayName;
            const timestamp = new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
            // 戳一戳没有 message_id；合成唯一 ID 避免 message_log (chat_id, message_id) 主键去重丢事件
            const messageId = `poke_${event.time ?? Date.now()}_${pokerId}_${targetId || "0"}_${Math.random().toString(36).slice(2, 8)}`;
            const isDirectMessage = !isGroup;
            const mentionsAgent = pokedSelf;

            const core = {
                chatId,
                userId: composeChatId("onebot", pokerId),
                displayName,
                text,
                timestamp,
                messageId,
                chatTitle,
                chatType: isGroup ? "group" : "private",
                isDirectMessage,
                mentionsAgent,
                mentions: [],
                messageSegments: [],
            };
            const source = {
                scene: "onebot",
                platform: "onebot",
                chatId,
                userId: core.userId,
                chatType: core.chatType,
                messageId,
            };
            const platformData = {
                originalType: "notice.notify.poke",
                pokerUserId: pokerId,
                targetUserId: targetId || undefined,
                groupId: groupId || undefined,
                pokedSelf,
            };

            this.nc.push({
                type: "nc.message",
                scene: "onebot",
                ...core,
                source,
                payload: { scene: "onebot", ...core, source, platformData },
                _urgent: isDirectMessage || mentionsAgent,
            } as never);
            log.info("戳一戳事件已合成 nc.message", { chatId, pokerId, targetId: targetId || undefined, pokedSelf });
        })().catch(err => {
            log.warn("处理戳一戳事件失败", { error: String(err) });
        });
    }

    /**
     * 异步获取群名称，带缓存。
     * 调用 OneBot get_group_info API，成功后缓存结果。
     */
    private async fetchGroupName(groupId: string): Promise<string | undefined> {
        if (this.groupNameCache.has(groupId)) {
            return this.groupNameCache.get(groupId)!;
        }
        try {
            const result = await this.callAction("get_group_info", { group_id: Number(groupId) }) as Record<string, unknown>;
            const data = (result?.data ?? result) as Record<string, unknown> | undefined;
            const name = typeof data?.group_name === "string" ? data.group_name : undefined;
            if (name) {
                this.groupNameCache.set(groupId, name);
                log.debug("获取群名成功", { groupId, groupName: name });
            }
            return name;
        } catch (err) {
            log.warn("获取群名失败", { groupId, error: String(err) });
            return undefined;
        }
    }

    /**
     * 异步获取用户昵称，带缓存。
     * 调用 OneBot get_stranger_info API，成功后缓存结果。
     */
    private async fetchUserNickname(userId: string): Promise<string | undefined> {
        if (this.userNickCache.has(userId)) {
            return this.userNickCache.get(userId)!;
        }
        try {
            const result = await this.callAction("get_stranger_info", { user_id: Number(userId) }) as Record<string, unknown>;
            const data = (result?.data ?? result) as Record<string, unknown> | undefined;
            const nickname = typeof data?.nickname === "string" ? data.nickname : undefined;
            if (nickname) {
                this.userNickCache.set(userId, nickname);
                log.debug("获取用户昵称成功", { userId, nickname });
            }
            return nickname;
        } catch (err) {
            log.warn("获取用户昵称失败", { userId, error: String(err) });
            return undefined;
        }
    }

    private async normalizeIncomingMessage(event: OneBotIncomingEvent): Promise<NormalizedOneBotIncomingMessage | null> {
        const messageType = event.message_type;
        const userId = String(event.user_id ?? event.sender?.user_id ?? "");
        if (!userId) return null;

        const chatId = messageType === "group"
            ? composeChatId("onebot", `group:${String(event.group_id ?? "")}`)
            : composeChatId("onebot", `private:${userId}`);

        const normalizedMessage = this.normalizeMessageSegments(event.message ?? event.raw_message ?? "");
        const displayName = event.sender?.card || event.sender?.nickname || userId;
        const messageId = String(event.message_id ?? "");
        const groupId = messageType === "group" ? String(event.group_id ?? "") : undefined;
        // 合并转发只带 id，需要额外调 get_forward_msg 取内容；与 @ 昵称解析并行，避免串行叠加延迟
        const [mentions, forwardTexts] = await Promise.all([
            this.extractMentions(normalizedMessage, groupId),
            this.resolveForwardTexts(normalizedMessage, 0),
        ]);
        const mentionsAgent = mentions.some(mention => mention.isSelf || mention.isAll);
        const mediaInfo = this.extractMediaInfo(normalizedMessage);
        const mentionLabels = new Map(mentions.map(mention => [mention.rawUserId, mention.displayName ?? mention.rawUserId]));
        const textOptions = { forwardTexts };
        const text = this.extractText(normalizedMessage, mentionLabels, textOptions);
        const normalizedText = text
            || (mediaInfo ? this.mediaPlaceholder(mediaInfo.type) : "")
            // 段存在但既没文本也没可下载媒体（例如缺 url 的图片）时，逐段给占位符兜底
            || this.extractText(normalizedMessage, mentionLabels, { ...textOptions, mediaPlaceholders: true });
        const replyToMessageId = this.extractReplyTo(normalizedMessage) ?? (event.reply?.message_id != null ? String(event.reply.message_id) : undefined);

        // 异步获取群名或用户昵称作为 chatTitle
        let chatTitle: string | undefined;
        if (messageType === "group") {
            chatTitle = await this.fetchGroupName(groupId ?? "");
            // 回退：缓存未命中时先用群号，后台获取成功后会在下条消息更新
            if (!chatTitle) chatTitle = groupId ?? "";
        } else {
            // 私聊：用对方昵称作为 chatTitle
            const nickname = await this.fetchUserNickname(userId);
            chatTitle = nickname || displayName;
        }

        // 缓存发送者昵称（群聊时也缓存群成员昵称）
        if (event.sender?.nickname && userId) {
            this.userNickCache.set(userId, event.sender.nickname);
        }

        return {
            chatId,
            userId: composeChatId("onebot", userId),
            displayName,
            username: undefined,
            text: normalizedText,
            timestamp: new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
            messageId,
            replyToMessageId,
            chatTitle,
            chatType: messageType === "group" ? "group" : "private",
            isDirectMessage: messageType === "private",
            mentionsAgent,
            mentions,
            messageSegments: normalizedMessage,
            mediaInfo,
        };
    }

    private normalizeMessageSegments(message: unknown): OneBotMessageSegment[] {
        if (Array.isArray(message)) {
            return message
                .map(seg => this.normalizeMessageSegment(seg))
                .filter((seg): seg is OneBotMessageSegment => !!seg);
        }
        const single = this.normalizeMessageSegment(message);
        if (single) return [single];
        if (typeof message === "string") return this.parseCqString(message);
        return [];
    }

    private normalizeMessageSegment(seg: unknown): OneBotMessageSegment | null {
        if (!seg || typeof seg !== "object") return null;
        const rec = seg as Record<string, unknown>;
        if (typeof rec.type !== "string") return null;
        const data = rec.data && typeof rec.data === "object"
            ? rec.data as Record<string, unknown>
            : {};
        return { type: rec.type, data };
    }

    private parseCqString(input: string): OneBotMessageSegment[] {
        const segments: OneBotMessageSegment[] = [];
        const regex = /\[CQ:([^,\]]+)((?:,[^\]]*)?)\]/g;
        let lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = regex.exec(input)) !== null) {
            const before = input.slice(lastIndex, match.index);
            if (before) segments.push({ type: "text", data: { text: this.decodeCqEscapes(before) } });

            const type = match[1];
            const rawAttrs = match[2] ?? "";
            const data: Record<string, unknown> = {};
            if (rawAttrs) {
                for (const pair of rawAttrs.slice(1).split(",")) {
                    const eqIdx = pair.indexOf("=");
                    if (eqIdx === -1) continue;
                    const key = pair.slice(0, eqIdx);
                    const value = pair.slice(eqIdx + 1)
                        .replaceAll("&#44;", ",")
                        .replaceAll("&#91;", "[")
                        .replaceAll("&#93;", "]")
                        .replaceAll("&amp;", "&");
                    data[key] = value;
                }
            }
            segments.push({ type, data });
            lastIndex = regex.lastIndex;
        }

        const rest = input.slice(lastIndex);
        if (rest) segments.push({ type: "text", data: { text: this.decodeCqEscapes(rest) } });
        return segments;
    }

    private decodeCqEscapes(value: string): string {
        return value
            .replaceAll("&#44;", ",")
            .replaceAll("&#91;", "[")
            .replaceAll("&#93;", "]")
            .replaceAll("&amp;", "&");
    }

    private async extractMentions(message: OneBotMessageSegment[], groupId?: string): Promise<OneBotMentionInfo[]> {
        const result: OneBotMentionInfo[] = [];
        const seen = new Set<string>();
        for (const seg of message) {
            if (seg.type !== "at") continue;
            const rawUserId = this.normalizeMentionTarget(seg.data?.qq ?? seg.data?.user_id ?? seg.data?.id);
            if (!rawUserId) continue;
            const key = rawUserId.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);

            const isAll = rawUserId.toLowerCase() === "all";
            const isSelf = !isAll && rawUserId === String(this.config.selfId);
            const displayName = isAll
                ? "全体成员"
                : await this.fetchMentionDisplayName(rawUserId, groupId);
            result.push({
                userId: isAll ? "onebot:all" : composeChatId("onebot", rawUserId),
                rawUserId,
                displayName,
                isAll,
                isSelf,
            });
        }
        return result;
    }

    private async fetchMentionDisplayName(userId: string, groupId?: string): Promise<string | undefined> {
        if (this.userNickCache.has(userId)) {
            return this.userNickCache.get(userId)!;
        }
        if (groupId) {
            try {
                const result = await this.callAction("get_group_member_info", {
                    group_id: Number(groupId),
                    user_id: Number(userId),
                    no_cache: false,
                }) as Record<string, unknown>;
                const data = (result?.data ?? result) as Record<string, unknown> | undefined;
                const card = typeof data?.card === "string" && data.card.trim() ? data.card : undefined;
                const nickname = typeof data?.nickname === "string" && data.nickname.trim() ? data.nickname : undefined;
                const name = card ?? nickname;
                if (name) {
                    this.userNickCache.set(userId, name);
                    return name;
                }
            } catch (err) {
                log.debug("获取被 @ 群成员昵称失败", { groupId, userId, error: String(err) });
            }
        }
        return this.fetchUserNickname(userId);
    }

    private extractText(
        message: OneBotMessageSegment[],
        mentionLabels?: Map<string, string>,
        options?: ExtractTextOptions,
    ): string {
        return message.map(seg => {
            if (seg.type === "text") return String(seg.data?.text ?? "");
            if (seg.type === "at") {
                const rawUserId = this.normalizeMentionTarget(seg.data?.qq ?? seg.data?.user_id ?? seg.data?.id);
                if (!rawUserId) return "@";
                const label = rawUserId.toLowerCase() === "all"
                    ? "全体成员"
                    : mentionLabels?.get(rawUserId) ?? rawUserId;
                return `@${label}`;
            }
            if (seg.type === "face") {
                const id = String(seg.data?.id ?? "");
                const result = typeof seg.data?.result === "string" ? seg.data.result : "";
                return result ? `[🎭 QQ表情:${result}]` : `[🎭 QQ表情:${id}]`;
            }
            if (seg.type === "mface") {
                const summary = typeof seg.data?.summary === "string" ? seg.data.summary : "";
                return summary ? `[🎭 商城表情:${summary}]` : "[🎭 商城表情]";
            }
            if (seg.type === "forward") {
                // 展开发送时已按 id 取回内容；取不到（失败/超时/超深度）时给占位符，绝不返回空串
                const id = this.forwardSegmentId(seg);
                return (id && options?.forwardTexts?.get(id)) || FORWARD_PLACEHOLDER;
            }
            if (seg.type === "json") return "[🃏 卡片消息]";
            if (seg.type === "markdown") return "[📝 Markdown 消息]";
            if (seg.type === "xml") return "[🃏 卡片消息]";
            // 回复引用通过 replyToMessageId 表达，正文里不重复占位
            if (seg.type === "reply") return "";
            if (ONEBOT_MEDIA_SEGMENT_TYPES.has(seg.type)) {
                return options?.mediaPlaceholders ? this.segmentMediaPlaceholder(seg) : "";
            }
            // 其它未识别段至少留下类型标记，避免整条消息被当成空消息丢弃
            return `[${seg.type}]`;
        }).join("").trim();
    }

    private forwardSegmentId(seg: OneBotMessageSegment): string {
        const raw = seg.data?.id ?? seg.data?.message_id;
        return raw == null ? "" : String(raw).trim();
    }

    /**
     * 按 id 展开 forward 段。
     *
     * OneBot 上报的合并转发只包含 `{type:"forward", data:{id}}`，节点内容需要再调
     * get_forward_msg。这里按深度递归展开，失败、超时或超过深度上限时统一退化为
     * [合并转发] 占位符，保证消息不会因为未识别段变成空串。
     */
    private async resolveForwardTexts(segments: OneBotMessageSegment[], depth: number): Promise<Map<string, string>> {
        const texts = new Map<string, string>();
        for (const seg of segments) {
            if (seg.type !== "forward") continue;
            const id = this.forwardSegmentId(seg);
            if (!id || texts.has(id)) continue;
            texts.set(id, await this.fetchForwardSummary(id, depth));
        }
        return texts;
    }

    private async fetchForwardSummary(id: string, depth: number): Promise<string> {
        if (depth > FORWARD_MAX_DEPTH) return FORWARD_PLACEHOLDER;
        const cacheKey = `${depth}:${id}`;
        const cached = this.forwardSummaryCache.get(cacheKey);
        if (cached) return cached;

        let summary = FORWARD_PLACEHOLDER;
        let fetched = false;
        try {
            const result = await this.withTimeout(
                this.callAction("get_forward_msg", { id }),
                FORWARD_FETCH_TIMEOUT_MS,
                "get_forward_msg",
            ) as Record<string, unknown>;
            const data = (result?.data ?? result) as Record<string, unknown> | undefined;
            const nodes = Array.isArray(data?.messages)
                ? data.messages as unknown[]
                : Array.isArray(data?.message)
                    ? data.message as unknown[]
                    : [];
            fetched = true;

            const lines: string[] = [];
            for (const node of nodes.slice(0, FORWARD_MAX_NODES)) {
                const line = await this.formatForwardNode(node, depth + 1);
                if (line) lines.push(line);
            }
            if (nodes.length > FORWARD_MAX_NODES) {
                lines.push(`…（还有 ${nodes.length - FORWARD_MAX_NODES} 条未展开）`);
            }
            if (lines.length > 0) summary = `${FORWARD_PLACEHOLDER}\n${lines.join("\n")}`;
            log.debug("合并转发展开成功", { id, depth, nodes: nodes.length });
        } catch (err) {
            // 失败不缓存：下次消息/补抓重新规范化时还有机会取到内容
            log.warn("合并转发展开失败，降级为占位符", { id, depth, error: String(err) });
        }

        summary = this.truncateText(summary, FORWARD_MAX_CHARS, "\n…（合并转发内容过长，已截断）");
        if (fetched) this.cacheForwardSummary(cacheKey, summary);
        return summary;
    }

    private async formatForwardNode(node: unknown, depth: number): Promise<string> {
        if (!node || typeof node !== "object") return "";
        const rec = node as Record<string, unknown>;
        // data.messages[] 是扁平节点对象；data.message[] 是 { type:"node", data:{ nickname, content } }
        const nodeData = rec.type === "node" && rec.data && typeof rec.data === "object"
            ? rec.data as Record<string, unknown>
            : rec;
        const sender = nodeData.sender && typeof nodeData.sender === "object"
            ? nodeData.sender as Record<string, unknown>
            : undefined;
        const nickname = this.firstNonEmptyString(
            nodeData.nickname,
            nodeData.card,
            nodeData.name,
            sender?.nickname,
            sender?.card,
            nodeData.user_id,
            sender?.user_id,
        ) || "未知成员";

        const segments = this.normalizeMessageSegments(nodeData.message ?? nodeData.content ?? "");
        if (segments.length === 0) return "";
        const forwardTexts = await this.resolveForwardTexts(segments, depth);
        // 节点内容里媒体段没有 mediaInfo 兜底，必须逐段给占位符
        const text = this.extractText(segments, undefined, { forwardTexts, mediaPlaceholders: true });
        if (!text) return "";
        return `${nickname}: ${this.truncateText(text, FORWARD_NODE_MAX_CHARS, "…")}`;
    }

    private firstNonEmptyString(...values: unknown[]): string {
        for (const value of values) {
            if (value == null) continue;
            const text = String(value).trim();
            if (text) return text;
        }
        return "";
    }

    private truncateText(text: string, maxChars: number, suffix: string): string {
        const chars = Array.from(text);
        if (chars.length <= maxChars) return text;
        return chars.slice(0, maxChars).join("") + suffix;
    }

    private cacheForwardSummary(key: string, summary: string): void {
        if (this.forwardSummaryCache.size >= 64) {
            const oldest = this.forwardSummaryCache.keys().next().value;
            if (oldest !== undefined) this.forwardSummaryCache.delete(oldest);
        }
        this.forwardSummaryCache.set(key, summary);
    }

    private segmentMediaPlaceholder(seg: OneBotMessageSegment): string {
        switch (seg.type) {
            case "image": {
                const subType = Number(seg.data?.sub_type ?? 0);
                return subType === 1 ? "[🎭 表情包]" : "[📷 图片]";
            }
            case "video":
                return this.mediaPlaceholder("video");
            case "record":
                return this.mediaPlaceholder("audio");
            case "file":
                return this.mediaPlaceholder("document");
            default:
                return "";
        }
    }

    private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                promise,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private extractReplyTo(message: OneBotMessageSegment[]): string | undefined {
        const seg = message.find(seg => seg.type === "reply");
        if (!seg) return undefined;
        const id = seg.data?.id;
        return id == null ? undefined : String(id);
    }

    private extractMediaInfo(message: OneBotMessageSegment[]): OneBotMediaInfo | undefined {
        const attachments: OneBotMediaInfo[] = [];
        for (const seg of message) {
            const data = seg.data ?? {};
            if (seg.type === "image") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                const subType = typeof data.sub_type === "number" ? data.sub_type
                    : typeof data.sub_type === "string" ? Number(data.sub_type) : undefined;
                const isSticker = subType === 1;
                attachments.push({
                    type: isSticker ? "sticker" : "photo",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: normalizeQqImageKey(String(data.file_unique ?? data.file_id ?? (file || url || fileId))),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                    width: typeof data.width === "number" ? data.width : (typeof data.width === "string" ? Number(data.width) || undefined : undefined),
                    height: typeof data.height === "number" ? data.height : (typeof data.height === "string" ? Number(data.height) || undefined : undefined),
                    mimeType: typeof data.mime_type === "string" ? data.mime_type : undefined,
                    fileSize: typeof data.file_size === "number" ? data.file_size : (typeof data.file_size === "string" ? Number(data.file_size) || undefined : undefined),
                });
            }
            if (seg.type === "face") {
                const faceId = String(data.id ?? "");
                attachments.push({
                    type: "sticker",
                    fileId: `face:${faceId}`,
                    uniqueFileId: `face:${faceId}`,
                    emoji: typeof data.result === "string" ? data.result : undefined,
                });
            }
            if (seg.type === "mface") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const emojiPackageId = String(data.emoji_package_id ?? "");
                const emojiId = String(data.emoji_id ?? "");
                attachments.push({
                    type: "sticker",
                    url,
                    fileId: url ?? `mface:${emojiPackageId}_${emojiId}`,
                    uniqueFileId: `mface:${emojiPackageId}_${emojiId}`,
                    emoji: typeof data.summary === "string" ? data.summary : undefined,
                });
            }
            if (seg.type === "video") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                attachments.push({
                    type: "video",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: String(data.file_unique ?? data.file_id ?? (file || url || fileId)),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                });
            }
            if (seg.type === "record") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                attachments.push({
                    type: "audio",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: String(data.file_unique ?? data.file_id ?? (file || url || fileId)),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                });
            }
            if (seg.type === "file") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                attachments.push({
                    type: "document",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: String(data.file_unique ?? data.file_id ?? (file || url || fileId)),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                });
            }
        }
        const validAttachments = attachments.filter(item => item.fileId);
        const first = validAttachments[0];
        if (!first) return undefined;
        return validAttachments.length > 1 ? { ...first, attachments: validAttachments } : first;
    }

    private mediaPlaceholder(type: string): string {
        switch (type) {
            case "photo":
                return "[📷 图片]";
            case "sticker":
                return "[🎭 表情包]";
            case "video":
                return "[🎬 视频]";
            case "audio":
                return "[🎤 语音]";
            case "document":
                return "[📎 文件]";
            case "forward":
                return FORWARD_PLACEHOLDER;
            case "json":
            case "xml":
                return "[🃏 卡片消息]";
            case "markdown":
                return "[📝 Markdown 消息]";
            default:
                return "[📎 媒体]";
        }
    }

    private normalizeMentionTarget(value: unknown): string {
        const raw = String(value ?? "").trim();
        if (!raw) return "";
        if (raw.toLowerCase() === "all") return "all";

        let candidate = raw;
        const cqMatch = /^\[CQ:at,qq=([^,\]]+)/i.exec(candidate);
        if (cqMatch) candidate = cqMatch[1];
        if (candidate.startsWith("@")) candidate = candidate.slice(1);
        if (candidate.startsWith("qq:")) candidate = candidate.slice("qq:".length);

        if (candidate.startsWith("onebot:")) {
            const parsed = parseChatId(candidate);
            if (parsed.rawId.startsWith("private:")) {
                candidate = parsed.rawId.slice("private:".length);
            } else if (parsed.rawId.startsWith("group:")) {
                candidate = parsed.rawId.slice("group:".length);
            } else {
                candidate = parsed.rawId;
            }
        }

        return candidate.trim();
    }

    private normalizeMentionTargets(value: unknown): string[] {
        const result: string[] = [];
        const seen = new Set<string>();
        const add = (target: string) => {
            if (!target) return;
            const key = target.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            result.push(target);
        };
        const visit = (item: unknown): void => {
            if (item == null) return;
            if (Array.isArray(item)) {
                for (const child of item) visit(child);
                return;
            }
            const raw = String(item).trim();
            if (!raw) return;
            const cqMatches = [...raw.matchAll(/\[CQ:at,qq=([^,\]]+)/ig)];
            if (cqMatches.length > 0) {
                for (const match of cqMatches) add(this.normalizeMentionTarget(match[1]));
                return;
            }
            if (/[,，、;；\s]/.test(raw)) {
                for (const part of raw.split(/[,，、;；\s]+/)) {
                    add(this.normalizeMentionTarget(part));
                }
                return;
            }
            add(this.normalizeMentionTarget(raw));
        };
        visit(value);
        return result;
    }

    private outgoingMessageText(message: OneBotOutgoingMessage): string {
        if (typeof message === "string") return message;
        return message.map(segment => {
            const data = segment.data ?? {};
            switch (segment.type) {
                case "text":
                    return String(data.text ?? "");
                case "at": {
                    const qq = this.normalizeMentionTarget(data.qq ?? data.user_id ?? data.id);
                    return qq ? `@${qq}` : "@";
                }
                case "face":
                    return `[face:${String(data.id ?? "")}]`;
                case "reply":
                    return `[reply:${String(data.id ?? data.message_id ?? "")}]`;
                case "image":
                case "record":
                case "video":
                case "file":
                    return `[${segment.type}:${String(data.file ?? "")}]`;
                default:
                    return `[${segment.type}]`;
            }
        }).join("");
    }

    private async callAction(action: string, params: Record<string, unknown>): Promise<unknown> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error("OneBot websocket is not connected");
        }

        const echo = `cgm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const payload = JSON.stringify({ action, params, echo });

        return await new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(echo);
                reject(new Error(`OneBot action timeout: ${action}`));
            }, 15000);

            this.pending.set(echo, { resolve, reject, timer });
            this.ws!.send(payload, (err) => {
                if (err) {
                    clearTimeout(timer);
                    this.pending.delete(echo);
                    reject(err instanceof Error ? err : new Error(String(err)));
                }
            });
        });
    }

    private resolveWorkspacePath(filePath: string): string {
        if (filePath.startsWith("/")) return path.resolve(filePath);
        const workspaceDir = path.join(process.cwd(), "workspace");
        return path.resolve(workspaceDir, filePath);
    }

    private async applyHumanizedDelay(_chatId: string, textLen: number): Promise<void> {
        void textLen;
        // Humanized delay is applied in sandbox host-call handling so it can be interrupted by new messages.
    }
}

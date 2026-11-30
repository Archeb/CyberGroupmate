/**
 * message-enricher.ts — 通用消息富化管线
 *
 * 从 code-act-executor.ts 提取的消息处理逻辑，通用化为独立管线。
 * 负责：
 * - 从 raw messages 中解析媒体附件
 * - 调用 Vision 管线处理图片/贴纸
 * - 从消息 URL 抓取 OpenGraph 元数据 + Vision 描述封面图
 * - 格式化消息文本（含 reply-to、媒体描述、链接预览）
 * - 收集 base64 图片用于多模态 LLM
 *
 * 后续扩展点：语音转写、视频帧提取、Poll 格式化等
 */

import { processMediaBatch, type MediaAttachment, type ProcessedMedia, type DownloadFn, type StickerCache } from "./vision-processor.js";
import { resolveComponentTimeout, type LLMConfig, type VisionConfig } from "./config.js";
import type { MediaDownloader } from "./media-downloader.js";
import type { ImageCatalog } from "./image-catalog.js";
import { formatTsForPrompt } from "./timezone.js";
import { createLogger } from "./logger.js";
import { formatMessageSender, formatMessageMentions, type MessageMention } from "./message-provenance.js";
import { extractUrls, fetchOpenGraphBatch, downloadOgImage, type OGResult } from "./opengraph.js";
import { callLLMWithFallback, type ChatMessage } from "./llm.js";

const log = createLogger("message-enricher");

// ─── 输入/输出类型 ───

/** 从 recentMessages 传入的原始消息 */
export interface RawMessage {
    threadId?: string;
    rootId?: string;
    id?: string;
    sender?: string;
    userId?: string;
    mentions?: MessageMention[];
    text?: string;
    timestamp?: string;
    replyTo?: string;
    replyToUserId?: string;
    /** 被回复消息的原始 message ID（用于在 reply tag 中标注 #msgId） */
    replyToMsgId?: string;
    /** 被回复消息的原文摘要（当被回复消息不在上下文中时填充） */
    replyToText?: string;
    mediaType?: string;
    /** JSON string from memory（含 fileId, uniqueFileId, type, emoji 等） */
    mediaInfo?: string;
    /** 所属群组 ID（用于 file reference refetch） */
    chatId?: string;
    /** 任意已处理的媒体结果（由 enrichMessages 写入） */
    processedMedia?: ProcessedMedia[];
    /** OpenGraph 链接预览结果（由 enrichMessages 写入） */
    ogPreviews?: OGPreview[];
}

/** 单条 URL 的 OpenGraph 预览信息 */
export interface OGPreview {
    url: string;
    title?: string;
    description?: string;
    siteName?: string;
    /** Vision 描述的封面图内容 */
    imageDescription?: string;
    /** 封面图 base64 数据（path A 时内联给 LLM） */
    imageBase64?: string;
    imageMimeType?: string;
}

/** 只读 Sticker 描述缓存接口，用于不触发 Vision 的上下文富化 */
export interface StickerDescriptionLookup {
    getStickerDescription(uniqueFileId: string): { description: string; emoji?: string; emojis?: string[] } | null;
}

/** 富化选项 */
export interface EnrichOptions {
    /** Vision 配置 */
    visionConfig?: VisionConfig;
    /** 主模型 LLM 配置（检查 vision:true） */
    llmConfig: LLMConfig;
    /** 独立 Vision tier LLM 配置 */
    visionLlmConfig?: LLMConfig | LLMConfig[];
    /** 媒体下载函数（委托给 adapter） */
    downloadFn?: DownloadFn;
    /** Sticker 缓存 */
    stickerCache?: StickerCache;
    /** 只读 Sticker 描述缓存；用于不启用写缓存/vision 的轻量格式化路径 */
    stickerDescriptionLookup?: StickerDescriptionLookup;
    /** 所属群组 chatId（fallback，当 message 自身无 chatId 时使用） */
    chatId?: string;
    /** 媒体下载管理器（可选，启用后保存文件到磁盘） */
    mediaDownloader?: MediaDownloader;
    /** 图片目录（可选，启用后追踪图片频率用于表情包检测） */
    imageCatalog?: ImageCatalog;
    /** 仅处理指定类型的媒体（如 ["sticker"]），未指定时处理所有类型 */
    mediaTypes?: Array<"photo" | "sticker" | "video" | "document" | "animation" | "audio" | "other">;
    /** 是否启用 URL OpenGraph 预览（默认 true） */
    enableOgPreview?: boolean;
    /** 是否启用媒体处理管线（默认 true；false 时只做统一格式化和媒体标签/缓存描述 fallback） */
    enableMediaProcessing?: boolean;
    /** 是否允许媒体处理管线下载文件（默认 true；false 时不会调用 downloadFn/mediaDownloader） */
    enableMediaDownload?: boolean;
    /** 强制走文本描述路径，不内联图片到主 LLM（attend describe 模式使用） */
    forceTextDescriptions?: boolean;
}

/** 富化结果 */
export interface EnrichedResult {
    /** 格式化后的消息文本（多行，每条一行） */
    formattedText: string;
    /** 路径 A: 收集到的 base64 图片 data URI（用于多模态 LLM） */
    imageParts: Array<{ url: string }>;
}

// ─── 媒体字段归一化 ───

const SENT_STICKER_TEXT_PATTERNS = [
    /\[🎭\s*贴纸:\s*([A-Za-z0-9_-]{8,})\]/,
    /\[sticker:([A-Za-z0-9._/-]{3,})\]/i,
];

function inferStickerIdFromText(text?: string): string | undefined {
    if (!text) return undefined;
    for (const pattern of SENT_STICKER_TEXT_PATTERNS) {
        const match = pattern.exec(text);
        const id = match?.[1]?.trim();
        if (id) return id;
    }
    return undefined;
}

function inferStickerFallbackLabelFromText(text?: string): string | undefined {
    const match = /\[🎭\s*贴纸:\s*([^\]\n]+)\]/.exec(text ?? "");
    return match?.[1]?.trim();
}

function addStringCandidate(target: string[], value: unknown): void {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed && !target.includes(trimmed)) target.push(trimmed);
}

function inferStickerIdFromFileName(fileName?: string): string | undefined {
    if (!fileName) return undefined;
    const base = fileName.split(/[\\/]/).pop() ?? fileName;
    const withoutExt = base.replace(/\.[^.]+$/, "");
    const match = /(?:^|_)(AgAD[A-Za-z0-9_-]{6,})$/.exec(withoutExt);
    return match?.[1];
}

function stickerLookupCandidates(info?: Record<string, unknown>, text?: string): string[] {
    const candidates: string[] = [];
    addStringCandidate(candidates, inferStickerIdFromText(text));
    addStringCandidate(candidates, info?.sendableFileId);
    addStringCandidate(candidates, info?.stickerId);
    addStringCandidate(candidates, info?.stickerUniqueFileId);
    addStringCandidate(candidates, info?.uniqueFileId);
    addStringCandidate(candidates, info?.fileId);
    addStringCandidate(candidates, inferStickerIdFromFileName(typeof info?.fileName === "string" ? info.fileName : undefined));
    return candidates;
}

function stickerProcessingId(info: Record<string, unknown>, text: string | undefined, chatId: string | undefined): string {
    if (chatId?.startsWith("feishu:")) return (info.uniqueFileId ?? info.fileId) as string;
    return (stickerLookupCandidates(info, text)[0] ?? info.uniqueFileId ?? info.fileId) as string;
}

function mediaInfoToPlainObject(mediaInfo: unknown): Record<string, unknown> | undefined {
    if (!mediaInfo) return undefined;
    if (typeof mediaInfo === "string") {
        try {
            const parsed = JSON.parse(mediaInfo);
            return parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? parsed as Record<string, unknown>
                : undefined;
        } catch {
            return undefined;
        }
    }
    return typeof mediaInfo === "object" && !Array.isArray(mediaInfo)
        ? { ...(mediaInfo as Record<string, unknown>) }
        : undefined;
}

export function normalizeMessageMediaFields(
    mediaInfo: unknown,
    text?: string,
): { mediaType?: string; mediaInfo?: string } {
    const info = mediaInfoToPlainObject(mediaInfo);
    const inferredStickerId = inferStickerIdFromText(text);
    const normalized = info ?? (inferredStickerId ? {} : undefined);

    if (normalized && inferredStickerId) {
        normalized.type ??= "sticker";
        normalized.fileId ??= inferredStickerId;
        normalized.uniqueFileId ??= inferredStickerId;
        normalized.sendableFileId ??= inferredStickerId;
        normalized.stickerId ??= inferredStickerId;
    }

    const mediaType = typeof normalized?.type === "string"
        ? normalized.type
        : inferredStickerId
            ? "sticker"
            : undefined;

    if (!normalized) return { mediaType };

    try {
        return {
            mediaType,
            mediaInfo: JSON.stringify(normalized),
        };
    } catch {
        return { mediaType };
    }
}

/**
 * 解析入站事件的「消息原始时间」。
 *
 * 落盘必须用消息真正发出的时间，而不是入库时间：
 * message_log 按 timestamp 排序，补抓（backfill）离线期间的历史消息时如果打上
 * "现在"，整个会话的时序就乱了。adapter 都会把平台时间写进 event.timestamp。
 *
 * @param fallback 无法解析时的兜底时间（默认当前时间）
 */
export function resolveEventTimestamp(event: unknown, fallback: Date = new Date()): string {
    const raw = (event as { timestamp?: unknown; date?: unknown } | null | undefined);
    for (const value of [raw?.timestamp, raw?.date]) {
        if (value instanceof Date && Number.isFinite(value.getTime())) {
            return value.toISOString();
        }
        if (typeof value === "number" && Number.isFinite(value)) {
            // 秒级（10 位）时间戳统一按毫秒处理
            const ms = value < 1e12 ? value * 1000 : value;
            const date = new Date(ms);
            if (Number.isFinite(date.getTime())) return date.toISOString();
        }
        if (typeof value === "string" && value.trim()) {
            const parsed = new Date(value);
            if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
        }
    }
    return fallback.toISOString();
}

// ─── 核心函数 ───

/**
 * 富化一组原始消息：解析媒体 → Vision 处理 → 格式化文本
 *
 * @param messages  从 memory/recentMessages 获取的原始消息列表
 * @param options   富化选项（Vision 配置、下载函数等）
 * @returns         格式化后的文本 + base64 图片列表
 */
export async function enrichMessages(
    messages: RawMessage[],
    options: EnrichOptions,
): Promise<EnrichedResult> {
    const stickerDescriptionLookup = options.stickerDescriptionLookup ?? options.stickerCache;
    const mediaDownloadEnabled = options.enableMediaDownload !== false;
    const downloadFn = mediaDownloadEnabled ? options.downloadFn : undefined;
    const mediaDownloader = mediaDownloadEnabled ? options.mediaDownloader : undefined;

    // ─── 1. 从 mediaInfo 解析 MediaAttachment[] ───
    let attachments = parseMediaAttachments(messages, options.chatId);

    // mediaTypes 过滤：仅保留指定类型的媒体，其余走占位符标签
    if (options.mediaTypes) {
        const allowed = new Set(options.mediaTypes);
        attachments = attachments.filter(a => allowed.has(a.type));
    }

    // ─── 2. Vision 批量处理 ───
    if (options.enableMediaProcessing !== false && attachments.length > 0) {
        log.info("媒体富化开始", {
            count: attachments.length,
            chatId: options.chatId,
            mediaDownloadEnabled,
            hasDownloadFn: !!downloadFn,
            hasMediaDownloader: !!mediaDownloader,
            mediaTypes: options.mediaTypes,
        });
        try {
            const processed = await processMediaBatch(
                attachments,
                options.visionConfig,
                options.llmConfig,
                Array.isArray(options.visionLlmConfig) ? options.visionLlmConfig : options.visionLlmConfig ? [options.visionLlmConfig] : undefined,
                downloadFn,
                options.stickerCache,
                mediaDownloader,
                options.imageCatalog,
                { forceTextDescriptions: options.forceTextDescriptions },
            );
            // 将处理结果写回 messages
            for (const pm of processed) {
                if (pm.index >= 0 && pm.index < messages.length) {
                    const m = messages[pm.index];
                    if (!m.processedMedia) m.processedMedia = [];
                    m.processedMedia.push(pm);
                }
            }
            log.info("媒体富化完成", {
                processed: processed.length,
                chatId: options.chatId,
                attachmentCount: attachments.length,
            });
        } catch (err) {
            log.warn("媒体富化失败，继续使用占位符", { chatId: options.chatId, error: String(err) });
        }
    }

    // ─── 2.5 OpenGraph URL 预览 ───
    if (options.enableOgPreview !== false) {
        try {
            await enrichWithOpenGraph(messages, options);
        } catch (err) {
            log.warn("OG 预览富化失败，继续", { chatId: options.chatId, error: String(err) });
        }
    }

    // ─── 3. 格式化消息文本 ───
    const imageParts: Array<{ url: string }> = [];
    const formattedText = formatMessages(messages, imageParts, {
        stickerDescriptionLookup,
    });

    return { formattedText, imageParts };
}

// ─── 共享格式化函数 ───

const MEDIA_PLACEHOLDER_PATTERN = /\[(?:📷 图片|🎭 贴纸[^\]]*|📹 视频|🎙 语音\/音频|🎬 (?:视频|GIF)|🎞 GIF|📎 (?:文件|媒体))(?:×\d+)?\]\s*/g;

/**
 * 根据 mediaType/mediaInfo 生成媒体类型标签（无 vision 处理，纯文本标记）
 *
 * 用于 attend-handler 等不做图片识别的场景，让 LLM 知道消息附带了什么类型的媒体。
 */
function mediaTagFromType(
    mediaType?: string,
    mediaInfo?: string,
    options?: { stickerDescriptionLookup?: StickerDescriptionLookup; text?: string },
): string {
    if (!mediaType) return "";
    let emoji = "";
    let info: Record<string, unknown> | undefined;
    try {
        if (mediaInfo) {
            info = JSON.parse(mediaInfo);
            emoji = typeof info?.emoji === "string" ? info.emoji : "";
        }
    } catch { /* ignore */ }
    if (Array.isArray(info?.attachments)) {
        const counts = new Map<string, number>();
        for (const item of info.attachments) {
            if (!item || typeof item !== "object" || !item.fileId || typeof item.type !== "string") continue;
            counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
        }
        if ([...counts.values()].reduce((sum, count) => sum + count, 0) > 1) {
            return [...counts].map(([type, count]) =>
                mediaTagFromType(type).replace(/\]$/, `×${count}]`),
            ).join(" ");
        }
    }
    switch (mediaType) {
        case "photo": return "[📷 图片]";
        case "sticker": {
            for (const id of stickerLookupCandidates(info, options?.text)) {
                const cached = options?.stickerDescriptionLookup?.getStickerDescription(id);
                if (cached) {
                    const emojiTag = formatCachedEmojiTag(cached.emojis?.length ? cached.emojis : (cached.emoji ?? emoji));
                    return `[🎭 贴纸${emojiTag}: ${cached.description}]`;
                }
            }
            emoji ||= inferStickerFallbackLabelFromText(options?.text) ?? "";
            return emoji ? `[🎭 贴纸: ${emoji}]` : "[🎭 贴纸]";
        }
        case "video": return "[📹 视频]";
        case "animation": return "[🎬 GIF]";
        case "audio": return "[🎙 语音/音频]";
        case "document": return "[📎 文件]";
        case "other": return "[📎 媒体]";
        default: return `[📎 ${mediaType}]`;
    }
}

function formatCachedEmojiTag(value?: string | string[]): string {
    const emojis = Array.isArray(value)
        ? value.map((item) => item.trim()).filter(Boolean)
        : value?.trim()
            ? [value.trim()]
            : [];
    return emojis.length > 0 ? ` ${emojis.join(" ")}` : "";
}

function existingMediaTagPattern(mediaType?: string): RegExp | undefined {
    switch (mediaType) {
        case "photo": return /\[📷 图片[^\]]*\]\s*/;
        case "sticker": return /\[🎭 贴纸[^\]]*\]\s*/;
        case "video": return /\[📹 视频(?:×\d+)?\]\s*/;
        case "animation": return /\[(?:🎬|🎞) (?:视频|GIF)(?:×\d+)?\]\s*/;
        case "audio": return /\[🎙 语音\/音频(?:×\d+)?\]\s*/;
        case "document": return /\[📎 文件(?:×\d+)?\]\s*/;
        case "other": return /\[📎 媒体(?:×\d+)?\]\s*/;
        default: return undefined;
    }
}

/**
 * 格式化单条消息为文本行
 *
 * 统一的消息格式化入口，供 attend-handler 和 enrichMessages 共用。
 * - includeMediaTags: 当消息无 processedMedia 但有 mediaType 时，自动追加媒体标签
 *   （attend-handler 设 true；enrichMessages 流程中已有 processedMedia 处理，也设 true 作兜底）
 *
 * 格式：[时间] [msgId:xxx] 发送者 (↩ reply to xxx #msgId): 消息文本 + 媒体标签
 * 当被回复消息不在上下文中且有 replyToText 时，追加原文摘要
 */
export function formatMessageLine(
    m: RawMessage,
    options?: { includeMediaTags?: boolean; stickerDescriptionLookup?: StickerDescriptionLookup },
): string {
    const replyTag = buildMessageContextTag(m);
    const textPart = formatMessageBody(m, options);
    return `[${formatTsForPrompt(m.timestamp)}] [msgId:${m.id ?? "?"}] ${formatMessageSender(m.sender, m.userId)}${formatMessageMentions(m.mentions, m.text)}${replyTag}: ${textPart}`;
}

export function formatMessageBody(
    m: RawMessage,
    options?: { includeMediaTags?: boolean; stickerDescriptionLookup?: StickerDescriptionLookup },
): string {
    let textPart = m.text ?? "";

    // 如果没有 processedMedia（未经 vision 处理）但有 mediaType，追加媒体标签
    // 注意：Telegram adapter 可能已在 event.text 中设置了媒体标签（如 "[🎭 贴纸: 👀]"），
    // 此时不再重复追加
    if (options?.includeMediaTags && (!m.processedMedia || m.processedMedia.length === 0) && m.mediaType) {
        const tag = mediaTagFromType(m.mediaType, m.mediaInfo, {
            stickerDescriptionLookup: options.stickerDescriptionLookup,
            text: textPart,
        });
        if (tag && !textPart.includes(tag)) {
            textPart = textPart.replace(MEDIA_PLACEHOLDER_PATTERN, "").trim();
            textPart = textPart ? `${textPart} ${tag}` : tag;
        }
    }

    return textPart;
}

export function formatMessageThreadTags(message: Pick<RawMessage, "threadId" | "rootId">): string {
    return [
        message.threadId ? `[thread ${message.threadId}]` : "",
        message.rootId ? `[root ${message.rootId}]` : "",
    ].filter(Boolean).join(" ");
}

function buildMessageContextTag(m: RawMessage): string {
    const tags = formatMessageThreadTags(m);
    return `${tags ? ` ${tags}` : ""}${buildReplyTag(m)}`;
}

/**
 * 构建 reply tag 文本
 *
 * - 有 replyTo: (↩ reply to NAME #MSGID)
 * - 有 replyToText（不在上下文）: (↩ reply to NAME #MSGID: "原文摘要")
 * - 无 replyTo: 空字符串
 */
function buildReplyTag(m: RawMessage): string {
    if (!m.replyTo) return "";
    const msgIdSuffix = m.replyToMsgId ? ` #${m.replyToMsgId}` : "";
    const textSuffix = m.replyToText
        ? `: "${m.replyToText.length > 500 ? m.replyToText.slice(0, 500) + "…(已截断，请手动fetch完整消息)" : m.replyToText}"`
        : "";
    return ` (↩ reply to ${formatMessageSender(m.replyTo, m.replyToUserId)}${msgIdSuffix}${textSuffix})`;
}

/**
 * 解析不在上下文中的被回复消息的文本/媒体描述
 *
 * 优先级：
 * 1. 原消息文本（如有）
 * 2. 贴纸缓存描述（sticker_descriptions 表）
 * 3. Vision 处理（如有 vision 依赖，下载并识别图片/贴纸）
 * 4. 媒体类型标签 fallback（如 [📷 图片]）
 */
export async function resolveReplyText(
    origMsg: { text?: string; mediaType?: string; mediaInfo?: string },
    deps?: {
        stickerCache?: StickerCache;
        visionConfig?: VisionConfig;
        llmConfig?: LLMConfig;
        visionLlmConfig?: LLMConfig | LLMConfig[];
        downloadFn?: DownloadFn;
        chatId?: string;
    },
): Promise<string | undefined> {
    // 1. 有非媒体占位文本 → 直接返回；媒体占位继续走缓存/vision 富化。
    if (origMsg.text && (!origMsg.mediaType || !existingMediaTagPattern(origMsg.mediaType)?.test(origMsg.text))) {
        return origMsg.text;
    }

    // 2. 无媒体 → 无内容
    if (!origMsg.mediaType) return undefined;
    if (!origMsg.mediaInfo) return mediaTagFromType(origMsg.mediaType, undefined, { text: origMsg.text });

    // 3. 解析 mediaInfo
    let info: Record<string, unknown>;
    try {
        info = JSON.parse(origMsg.mediaInfo);
    } catch {
        return mediaTagFromType(origMsg.mediaType, origMsg.mediaInfo, { text: origMsg.text });
    }

    // 4. 贴纸：优先查缓存
    if (origMsg.mediaType === "sticker" && deps?.stickerCache) {
        for (const id of stickerLookupCandidates(info, origMsg.text)) {
            const cached = deps.stickerCache.getStickerDescription(id);
            if (cached) {
                const emojiCandidates = cached.emojis?.length ? cached.emojis : [info.emoji as string | undefined].filter(Boolean) as string[];
                const emoji = emojiCandidates.length ? `${emojiCandidates.join(" ")} ` : "";
                return `[🎭 贴纸: ${emoji}${cached.description}]`;
            }
        }
    }

    // 5. Vision 处理（photo/sticker/animation 等有 fileId 的媒体）
    if (deps?.visionConfig && deps?.llmConfig && deps?.downloadFn && info.fileId) {
        try {
            const attachment: MediaAttachment = {
                type: ((info.type as string) ?? origMsg.mediaType) as MediaAttachment["type"],
                fileId: info.fileId as string,
                uniqueFileId: origMsg.mediaType === "sticker"
                    ? stickerProcessingId(info, origMsg.text, deps.chatId)
                    : ((info.uniqueFileId as string) ?? (info.fileId as string)),
                emoji: info.emoji as string | undefined,
                mimeType: info.mimeType as string | undefined,
                fileName: info.fileName as string | undefined,
                width: info.width as number | undefined,
                height: info.height as number | undefined,
                fileSize: info.fileSize as number | undefined,
                messageIndex: 0,
                chatId: deps.chatId,
            };
            const processed = await processMediaBatch(
                [attachment],
                deps.visionConfig,
                deps.llmConfig,
                Array.isArray(deps.visionLlmConfig) ? deps.visionLlmConfig : deps.visionLlmConfig ? [deps.visionLlmConfig] : undefined,
                deps.downloadFn,
                deps.stickerCache,
            );
            if (processed.length > 0) {
                const pm = processed[0];
                if (pm.description) {
                    return `[📷 ${pm.description}]`;
                }
            }
        } catch (err) {
            log.debug("resolveReplyText: vision 处理失败", { error: String(err) });
        }
    }

    // 6. Fallback: 媒体类型标签
    return mediaTagFromType(origMsg.mediaType, origMsg.mediaInfo, { text: origMsg.text });
}

// ─── 内部函数 ───

/**
 * 从 rawMessages 的 mediaInfo JSON 中解析出 MediaAttachment 列表
 */
function parseMediaAttachments(messages: RawMessage[], fallbackChatId?: string): MediaAttachment[] {
    const attachments: MediaAttachment[] = [];

    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m.mediaInfo) continue;

        try {
            const info = JSON.parse(m.mediaInfo);
            const mediaItems = Array.isArray(info.attachments) ? info.attachments : [info];
            for (const raw of mediaItems) {
                const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
                if (!item.fileId || !item.type) continue;
                attachments.push({
                    type: item.type as MediaAttachment["type"],
                    fileId: item.fileId as string,
                    uniqueFileId: item.type === "sticker"
                        ? stickerProcessingId(item, m.text, typeof item.chatId === "string" ? item.chatId : m.chatId ?? fallbackChatId)
                        : (item.uniqueFileId ?? item.fileId) as string,
                    url: item.url as string | undefined,
                    emoji: item.emoji as string | undefined,
                    mimeType: item.mimeType as string | undefined,
                    fileName: item.fileName as string | undefined,
                    filePath: item.filePath as string | undefined,
                    width: item.width as number | undefined,
                    height: item.height as number | undefined,
                    fileSize: item.fileSize as number | undefined,
                    downloadStatus: item.downloadStatus as MediaAttachment["downloadStatus"],
                    messageIndex: i,
                    chatId: typeof item.chatId === "string" ? item.chatId : m.chatId ?? fallbackChatId,
                    messageId: typeof item.messageId === "string" ? item.messageId : m.id,
                });
            }
        } catch {
            /* mediaInfo JSON 解析失败，跳过 */
        }
    }

    return attachments;
}

/**
 * 格式化消息列表为文本，同时收集 base64 imageParts
 *
 * 每条消息格式：[时间] [msgId:xxx] 发送者 (↩ reply to xxx): 消息文本 + 媒体描述
 */
export function formatMessages(
    messages: RawMessage[],
    imageParts: Array<{ url: string }>,
    options?: { stickerDescriptionLookup?: StickerDescriptionLookup },
): string {
    const lines: string[] = [];
    let prevTimestamp: number | undefined;

    for (const m of messages) {
        // ─── 时间间隔感知：间隔超过 30 分钟时插入分隔行 ───
        if (m.timestamp) {
            const curTs = new Date(m.timestamp).getTime();
            if (!isNaN(curTs)) {
                if (prevTimestamp !== undefined) {
                    const gapMs = curTs - prevTimestamp;
                    const gapMin = Math.round(gapMs / 60_000);
                    if (gapMin >= 30) {
                        const label = gapMin >= 60
                            ? `${Math.floor(gapMin / 60)} 小时${gapMin % 60 > 0 ? ` ${gapMin % 60} 分钟` : ""}后`
                            : `${gapMin} 分钟后`;
                        lines.push(`--- (${label}) ---`);
                    }
                }
                prevTimestamp = curTs;
            }
        }

        let textPart = m.text ?? "";

        // 注入媒体描述（从 processedMedia）
        if (m.processedMedia && m.processedMedia.length > 0) {
            // 移除 adapter 层写入的媒体占位标签（如 [📷 图片]、[🎭 贴纸: 💛]、[🎬 视频] 等），
            // 避免和 vision/download 产生的更丰富描述重复
            textPart = textPart.replace(MEDIA_PLACEHOLDER_PATTERN, "").trim();

            for (const pm of m.processedMedia) {
                if (pm.base64Data && pm.mimeType) {
                    // 路径 A: 收集 base64 图片，追加带序号的标签
                    imageParts.push({
                        url: `data:${pm.mimeType};base64,${pm.base64Data}`,
                    });
                    const fileHint = pm.filePath ? ` 文件: ${pm.filePath}` : "";
                    textPart = textPart ? `${textPart} [📷 图片${imageParts.length}]${fileHint}` : `[📷 图片${imageParts.length}]${fileHint}`;
                } else if (pm.filePath && pm.description) {
                    // 有文件路径 + 描述（video/document/animation 或 vision 描述的图片）
                    const mediaText = pm.description.startsWith("[")
                        ? `${pm.description} 文件: ${pm.filePath}`
                        : `[📷 图片描述: ${pm.description}] 文件: ${pm.filePath}`;
                    textPart = textPart ? `${textPart} ${mediaText}` : mediaText;
                } else if (pm.filePath) {
                    // 仅有文件路径
                    textPart = textPart ? `${textPart} [📎 文件: ${pm.filePath}]` : `[📎 文件: ${pm.filePath}]`;
                } else if (pm.description) {
                    // 路径 B/C: 文本描述
                    const mediaText = pm.description.startsWith("[")
                        ? pm.description
                        : `[📷 图片描述: ${pm.description}]`;
                    textPart = textPart ? `${textPart} ${mediaText}` : mediaText;
                }
            }
        }

        // 如果有 processedMedia 就不再追加 mediaTag（已处理），否则追加 mediaTag 作兜底
        const hasProcessedMedia = m.processedMedia && m.processedMedia.length > 0;
        if (!hasProcessedMedia && m.mediaType) {
            textPart = formatMessageBody(m, {
                includeMediaTags: true,
                stickerDescriptionLookup: options?.stickerDescriptionLookup,
            });
        }

        // ─── 注入 OpenGraph 链接预览 ───
        if (m.ogPreviews && m.ogPreviews.length > 0) {
            for (const og of m.ogPreviews) {
                const parts: string[] = [];
                if (og.title) parts.push(og.title);
                if (og.description) {
                    // 截断过长的描述
                    const desc = og.description.length > 150
                        ? og.description.slice(0, 150) + "…"
                        : og.description;
                    parts.push(desc);
                }
                if (og.imageDescription) {
                    parts.push(`封面: ${og.imageDescription}`);
                }
                if (og.imageBase64 && og.imageMimeType) {
                    imageParts.push({
                        url: `data:${og.imageMimeType};base64,${og.imageBase64}`,
                    });
                    parts.push(`[🖼 封面图${imageParts.length}]`);
                }
                const sitePrefix = og.siteName ? `${og.siteName}: ` : "";
                const previewText = `[🔗 链接预览: ${sitePrefix}${parts.join(" — ")}]`;
                textPart = textPart ? `${textPart}\n  ${previewText}` : previewText;
            }
        }

        const replyTag = buildMessageContextTag(m);
        lines.push(`[${formatTsForPrompt(m.timestamp)}] [msgId:${m.id ?? "?"}] ${formatMessageSender(m.sender, m.userId)}${formatMessageMentions(m.mentions, m.text)}${replyTag}: ${textPart}`);
    }

    // ─── 最后一条消息距今时间标记 ───
    if (prevTimestamp !== undefined) {
        const nowMs = Date.now();
        const sinceMs = nowMs - prevTimestamp;
        const sinceMin = Math.round(sinceMs / 60_000);
        if (sinceMin >= 1) {
            const label = sinceMin >= 60
                ? `${Math.floor(sinceMin / 60)} 小时${sinceMin % 60 > 0 ? ` ${sinceMin % 60} 分钟` : ""}`
                : `${sinceMin} 分钟`;
            lines.push(`--- (距今 ${label}) ---`);
        }
    }

    return lines.join("\n") || "(无目标消息原文)";
}

// ─── OpenGraph 富化内部函数 ───

/** OG 封面图 Vision 描述缓存: imageUrl → { description, base64?, mimeType? } */
const ogImageDescriptionCache = new Map<string, { description?: string; base64?: string; mimeType?: string }>();
const OG_IMAGE_CACHE_MAX = 200;


/**
 * 对消息中的 URL 进行 OpenGraph 元数据抓取 + 封面图 Vision 描述
 */
async function enrichWithOpenGraph(
    messages: RawMessage[],
    options: EnrichOptions,
): Promise<void> {
    // 1. 收集所有 URL
    const urlsByMsgIndex = new Map<number, string[]>();
    const allUrls: string[] = [];
    for (let i = 0; i < messages.length; i++) {
        const text = messages[i].text;
        if (!text) continue;
        const urls = extractUrls(text);
        if (urls.length > 0) {
            urlsByMsgIndex.set(i, urls);
            allUrls.push(...urls);
        }
    }
    if (allUrls.length === 0) return;

    log.info("OG 预览开始", { urlCount: allUrls.length, chatId: options.chatId });

    // 2. 批量抓取 OG 元数据
    const ogResults = await fetchOpenGraphBatch(allUrls);
    if (ogResults.size === 0) {
        log.debug("无有效 OG 结果");
        return;
    }

    // 3. 确定 Vision 配置
    const isPathA = options.llmConfig.vision === true;
    const visionLlmConfigs = Array.isArray(options.visionLlmConfig)
        ? options.visionLlmConfig
        : options.visionLlmConfig
            ? [options.visionLlmConfig]
            : (isPathA ? [options.llmConfig] : undefined);

    // 4. 对有封面图的 OG 结果进行 Vision 描述 + 下载
    const imageDescriptions = new Map<string, { description?: string; base64?: string; mimeType?: string }>();
    const imageUrls = [...ogResults.values()]
        .filter(og => og.imageUrl)
        .map(og => og.imageUrl!);
    const uniqueImageUrls = [...new Set(imageUrls)];

    if (uniqueImageUrls.length > 0 && visionLlmConfigs?.length) {
        const imageTasks = uniqueImageUrls.map(async (imageUrl) => {
            // 缓存命中
            const cached = ogImageDescriptionCache.get(imageUrl);
            if (cached) {
                log.debug("OG 封面图 Vision 缓存命中", { imageUrl });
                imageDescriptions.set(imageUrl, {
                    description: cached.description,
                    // Path A: 需要 base64 时从缓存取（缓存可能在非 Path A 下写入，此时无 base64）
                    base64: isPathA ? cached.base64 : undefined,
                    mimeType: isPathA ? cached.mimeType : undefined,
                });
                return;
            }

            const downloaded = await downloadOgImage(imageUrl);
            if (!downloaded) return;

            try {
                // Vision 描述封面图
                const b64 = downloaded.buffer.toString("base64");
                const dataUri = `data:${downloaded.mimeType};base64,${b64}`;
                const visionMessages: ChatMessage[] = [
                    {
                        role: "user",
                        content: "这是一个网页链接的 OpenGraph 封面图。请用一句话简短描述图片内容。",
                        imageParts: [{ url: dataUri }],
                    },
                ];
                const response = await callLLMWithFallback(visionMessages, visionLlmConfigs, { caller: "og-vision", timeoutMs: resolveComponentTimeout("vision") });
                const description = response.content.trim();

                const entry = {
                    description,
                    base64: b64,
                    mimeType: downloaded.mimeType,
                };

                // 写入缓存（LRU 淘汰）
                if (ogImageDescriptionCache.size >= OG_IMAGE_CACHE_MAX) {
                    const firstKey = ogImageDescriptionCache.keys().next().value;
                    if (firstKey) ogImageDescriptionCache.delete(firstKey);
                }
                ogImageDescriptionCache.set(imageUrl, entry);

                imageDescriptions.set(imageUrl, {
                    description,
                    base64: isPathA ? b64 : undefined,
                    mimeType: isPathA ? downloaded.mimeType : undefined,
                });
            } catch (err) {
                log.debug("OG 封面图 Vision 描述失败", { imageUrl, error: String(err).slice(0, 200) });
            }
        });
        await Promise.allSettled(imageTasks);
    }

    // 5. 将 OG 结果写回 messages
    for (const [msgIdx, urls] of urlsByMsgIndex) {
        const previews: OGPreview[] = [];
        for (const url of urls) {
            const og = ogResults.get(url);
            if (!og) continue;

            const imgInfo = og.imageUrl ? imageDescriptions.get(og.imageUrl) : undefined;
            previews.push({
                url: og.url,
                title: og.title,
                description: og.description,
                siteName: og.siteName,
                imageDescription: imgInfo?.description,
                imageBase64: imgInfo?.base64,
                imageMimeType: imgInfo?.mimeType,
            });
        }
        if (previews.length > 0) {
            messages[msgIdx].ogPreviews = previews;
        }
    }

    log.info("OG 预览完成", {
        fetched: ogResults.size,
        imagesDescribed: imageDescriptions.size,
        chatId: options.chatId,
    });
}

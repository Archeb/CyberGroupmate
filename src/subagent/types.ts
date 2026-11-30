/**
 * subagent/types.ts — Subagent 架构核心类型定义
 *
 * 定义 SubagentManager、Observer、CodeActExecutor、
 * 注意力队列、回调队列等组件间的数据交换格式。
 *
 * 参考设计文档：subagent.md v0.5.0
 */

import type {
    TopicNode,
    GroupModel,
    AssociatedMemory,
    FactSearchResult,
    TopicSearchResult,
    InteractionSearchResult,
} from "../memory-v2/types.js";
import type { SnapshotMessage } from "../memory-v2/message-snapshot.js";
import type { MessageMention } from "../core/message-provenance.js";

export interface ActiveUserProfile {
    userId: string;
    displayName: string;
    userLabel?: string;
    currentChatLabel?: string;
    aliases: string[];
    dunbarTier?: 1 | 2 | 3 | 4;
    rapport?: number;
    traits?: string[];
    interests?: string[];
    communicationStyle?: string;
    relationToAgent?: string;
    globalRelationToAgent?: string;
    currentRelationToAgent?: string;
    relationshipMemory?: string[];
    agentPolicyHints?: string[];
    stablePatterns?: string[];
    followupCandidates?: string[];
    messageCount: number;
    mention?: string;
    username?: string;
}

export interface MemoryHints {
    keywords?: string[];
    userIds?: string[];
    timeRange?: "24h" | "7d" | "30d" | "all";
}

export interface AdditionalMemoryContext {
    facts: Array<FactSearchResult & { displayName?: string; subjectLabel?: string; sourceChatLabel?: string }>;
    topics: TopicSearchResult[];
    interactions: Array<InteractionSearchResult & { displayName?: string; userLabel?: string; chatLabel?: string }>;
}

// ─── Observer 产出 ───

/** 话题摘要（Observer → AttentionQueueEntry 快照） */
export interface TopicDigest {
    /** Pipeline Topic ID */
    topicId: string;
    /** 话题标签 */
    label: string;
    /** 话题摘要 */
    summary: string;
    /** 当前状态 */
    state: string;
    /** 参与者 userId 列表 */
    participants: string[];
    /** 关键词 */
    keywords: string[];
    /** 消息数 */
    messageCount: number;
    /** 最后活跃时间 */
    lastActivityAt: string;
    /** Triage 判断理由 / 行动提示 */
    triageReason?: string;
    /** 与当前话题程序化关联的记忆 */
    associatedMemories?: AssociatedMemory[];
    /** 触发回梗/主动接话的潜力分 */
    callbackPotential?: number;
}

export interface AttentionRecentMessage {
    threadId?: string;
    rootId?: string;
    mentions?: MessageMention[];
    replyToUserId?: string;
    messageId: string;
    userId: string;
    displayName?: string;
    text: string;
    timestamp: string;
    replyToMessageId?: string;
    replyTo?: string;
    replyToMsgId?: string;
    replyToText?: string;
    mediaType?: string;
    mediaInfo?: string;
}


// ─── 主循环 attend 快照 ───

/** 注意力队列条目 */
export interface AttentionQueueEntry {
    /** 群组 chatId */
    chatId: string;
    /** 来源标记 (subagent.md §2.2) */
    source: 'DIGEST_UPDATE' | 'OBSERVER_ALERT' | 'DEFERRED_RE_ENTRY' | 'DIRECT_ADDRESS' | 'SCHEDULED_REVISIT' | 'SCHEDULER_TRIGGER' | 'PROACTIVE_IDLE' | 'TOPIC_SIGNAL';
    /** 当前优先级分数 (0-100) */
    priority: number;
    /** 基础优先级（不含时间衰减） */
    basePriority: number;
    /** 入队时间 */
    enqueuedAt: number;
    /** 上次被主 Agent attend 的时间 */
    lastAttendedAt: string | null;
    /** 主 Agent 已 attend 此群的轮次计数（用于 cosine decay） */
    attendCount: number;
    /** 是否被阻塞（正在执行 subagent 任务） */
    blocked: boolean;
    /** 阻塞原因 */
    blockReason?: string;
    /** 消息计数（自上次 attend 以来） — 即 pendingMessageCount */
    newMessageCount: number;
    /** 话题摘要列表 — 即 topicDigest */
    topicDigests: TopicDigest[];
    /** GroupStickiness 类别 */
    stickinessLevel: StickinessLevel;

    // ─── subagent.md §2.2 补齐字段 ───
    /** Engagement 评分 (0-100) */
    engagementScore?: number;
    /** DIRECT_ADDRESS 的触发原因（DM / @mention / name-mention） */
    directAddressReason?: string;
    /** DIRECT_ADDRESS 的触发消息 ID，用于精确定位主动叫住 agent 的人 */
    directAddressMessageIds?: string[];
    /** DIRECT_ADDRESS 的触发用户 ID，用于 active people 只框选 L0 提及者 */
    directAddressUserIds?: string[];
    /** 紧急信号列表（如 @mention、关键词命中等） */
    urgentSignals?: string[];
    /** 快照时间戳 */
    snapshotTimestamp?: string;
    /** Scheduler 触发描述列表（watchdog 注入，source=SCHEDULER_TRIGGER 时存在） */
    schedulerTriggers?: Array<{
        id: string;
        type: "reminder" | "cron" | "wake_condition";
        description: string;
        bindingId?: string;
        callback?: string;
        data?: unknown;
    }>;
    /** 当前队列快照中的最大 callbackPotential */
    callbackPotential?: number;
    /** 是否存在高 callbackPotential 话题 */
    hasHighCallbackPotential?: boolean;
    /** 最近原始消息快照，用于 Meta 在话题摘要缺失时仍能看到内容 */
    recentMessages?: AttentionRecentMessage[];
}

/** AttentionQueue 评估结果 */
export interface QueueEvaluation {
    /** 当前队列大小 */
    queueSize: number;
    /** 非阻塞条目数 */
    activeCount: number;
    /** 阻塞条目数 */
    blockedCount: number;
    /** 最高优先级 */
    maxPriority: number;
}

// ─── CodeActExecutor 任务 ───

/** 主 Agent 分派给 CodeActExecutor 的执行任务 */
export interface CodeActReplyTask {
    type: "CODEACT_REPLY";
    /** 目标群组 */
    chatId: string;
    /** 任务 ID */
    taskId: string;
    /** 决策来源 */
    decisions: Decision[];
    /** 上下文快照（注入 Prompt ➎） */
    contextSnapshot: GroupContextPackage;
    /** 回复模式 */
    replyMode: "SINGLE" | "BATCH";
    /** 创建时间 */
    createdAt: string;

    // ─── subagent.md §2.2 B1 补齐字段 ───
    /** 目标消息 ID 列表（需要回复的消息） */
    targetMessageIds?: string[];
    /** 回复策略 */
    replyStrategy?: ReplyStrategy;
    /** 最大响应时间 (ms) */
    maxResponseTime?: number;
    /** 主 Agent 指定的模块路由（限制 Subagent Pass 1 可见的额外技能模块） */
    useSkills?: string[];
    /** 主 Agent / dispatch 阶段检索到的额外记忆上下文 */
    memoryContext?: AdditionalMemoryContext | null;
    /** 轻量续接 prompt：用于 post-task window/L2 前送类消息，不渲染完整任务包 */
    continuationPrompt?: string;
    /** 轻量续接的结构化消息；执行前由 message-enricher 统一富化后覆盖 continuationPrompt 的消息区块 */
    continuationMessages?: PostTaskReactionMessage[];
    /** 续接提示中的触发来源标签 */
    continuationReason?: string;
    /** follow-up 判定器给出的原因（如有） */
    continuationClassifierReason?: string;
    /** 跳过执行前刷新最近消息，避免轻量续接被扩展成完整目标消息包 */
    skipRefreshTaskMessages?: boolean;
}

/** 回复策略 (subagent.md §2.2 B1) */
export type ReplyStrategy =
    | "DIRECT_REPLY"
    | "TOPIC_CONTINUATION"
    | "NEW_CONTRIBUTION"
    | "CLARIFICATION"
    | "CASUAL";

// ─── Subagent Callback (Q5) ───

/** Subagent 执行完成后的回调 */
export interface SubagentCallback {
    /** 任务 ID */
    taskId: string;
    /** 来源群组 */
    chatId: string;
    /** 群组/私聊标题（用于 callback 渲染） */
    chatTitle?: string;
    /** 是否为私聊 */
    isDirectMessage?: boolean;
    /** 执行类型 */
    executionType: "CODEACT";
    /** 执行状态 — spec 中为 type: 'COMPLETED' | 'FAILED' | 'TIMEOUT' */
    status: "COMPLETED" | "ERROR" | "SKIPPED" | "TIMEOUT";
    /** 执行器事实，不应从思考文本推断是否执行或发送成功。 */
    endReason?: string;
    turns?: number;
    executedCodeBlocks?: number;
    /** 结果摘要 */
    summary: string;
    /** 回复内容（spec §2.2 result.replyContent） */
    replyContent?: string;
    /** 发送的消息列表 */
    sentMessages?: Array<{
        threadId?: string;
        rootId?: string;
        messageId?: string;
        text: string;
        timestamp: string;
    }>;
    /** Token 使用量（spec §2.2 result.tokensUsed） */
    tokensUsed?: number;
    /** 错误信息 */
    error?: string;
    /** 执行耗时 (ms) — spec 中为 duration */
    durationMs: number;
    /** 创建时间 */
    createdAt: string;

    // ─── subagent.md §2.2 C1/C2 补齐字段 ───
    /** 原始任务方向（Meta 派发时的 contentDirection） */
    contentDirection?: string;
    /** Post-task 发酵窗口内收集到的群聊消息 */
    postTaskMessages?: PostTaskReactionMessage[];
    /** Post-task 窗口内由 L0 直接追问触发的补充执行结果 */
    postTaskFollowUpCallbacks?: SubagentPostTaskFollowUpCallback[];
    /** Post-task 窗口元信息 */
    postTaskWindow?: {
        /** Unix epoch milliseconds. */
        startedAt: number;
        /** Unix epoch milliseconds. */
        endedAt: number;
        durationMs: number;
        messageCount: number;
        directMessageCount: number;
        followUpCallbackCount: number;
    };
}

/** Post-task 发酵窗口内记录的群聊消息 */
export interface PostTaskReactionMessage {
    threadId?: string;
    rootId?: string;
    messageId: string;
    userId?: string;
    mentions?: MessageMention[];
    sender: string;
    text: string;
    timestamp: string;
    isDirectAttention?: boolean;
    directReason?: string;
    replyToMessageId?: string;
    mediaType?: string;
    mediaInfo?: string;
}

/** Post-task 窗口内补充执行的 callback 摘要 */
export interface SubagentPostTaskFollowUpCallback {
    taskId: string;
    status: SubagentCallback["status"];
    summary: string;
    sentMessages?: SubagentCallback["sentMessages"];
    error?: string;
    durationMs: number;
    createdAt: string;
    contentDirection?: string;
}

/** Meta 派发给 Subagent 的任务持久化记录 */
export interface DispatchedSubagentTaskRecord {
    taskId: string;
    chatId: string;
    sourceType?: "meta" | "subagent" | "harness";
    sourceChatId?: string;
    sourceTaskId?: string;
    sourceRunId?: string;
    contentDirection: string;
    toneGuidance?: string;
    suggestedEmojis?: string[];
    quotes?: string[];
    quoteWarnings?: string[];
    useSkills?: string[];
    tracking?: unknown;
    status: "PENDING" | "RUNNING" | "COMPLETED" | "ERROR" | "SKIPPED" | "TIMEOUT";
    createdAt: string;
    updatedAt: string;
    completedAt?: string;
    sessionId?: string;
    endReason?: string;
    turns?: number;
    executedCodeBlocks?: number;
    summary?: string;
    sentMessages?: SubagentCallback["sentMessages"];
    error?: string;
    durationMs?: number;
}

// ─── GroupStickiness ───

/** 群组亲密度级别 */
export type StickinessLevel = "CORE" | "FAMILIAR" | "ACQUAINTANCE" | "STRANGER";

/** 群组亲密度配置 */
export interface GroupStickiness {
    /** 亲密度级别 */
    level: StickinessLevel;
    /** 优先级乘数 (0.0-1.0) */
    priorityMultiplier: number;
    /** cosine decay 周期 */
    depthCyclePeriod: number;
    /** 过度活跃阈值（超过后降低回复频率） */
    overactiveThreshold: number;
    /** 上次更新时间 */
    updatedAt: string;
    /** 回复频率控制 (0.0-1.0)，越高越倾向回复 */
    replyFrequency: number;
    /** 主动发起程度 (0.0-1.0)，越高越主动参与话题 */
    initiativeLevel: number;
    /** 每小时最大干预次数 */
    maxInterventionsPerHour: number;
    /** 干预后冷却时间 (ms) */
    cooldownAfterIntervention: number;
}

// ─── 主 Agent 上下文 ───

/** 群组上下文包（主 Agent attend 时构建） */
export interface GroupContextPackage {
    /** 上下文深度 (0=L0, 1=L1, 2=L2, 3=L3) */
    depth: 0 | 1 | 2 | 3;
    /** 群组 chatId */
    chatId: string;
    /** 快照时间戳 */
    snapshotTimestamp: string;
    /** L0: 话题摘要（始终有） */
    topicDigests: TopicDigest[];
    /** L0: Engagement 分数 */
    engagementScore: number;
    /** L1+: 群组画像 */
    groupModel?: GroupModel;
    /** L1+: 上次 callback 结果 */
    lastCallbacks?: SubagentCallback[];
    /** L2+: 消息原文 */
    messages?: SnapshotMessage[];
    /** L3+: 深度摘要 */
    deepSummary?: string;

    // ─── subagent.md §4.1 补齐字段 ───
    /** 群组标题/名称 */
    chatTitle?: string;
    /** 是否为私聊（由 adapter 层提供，平台无关） */
    isDirectMessage?: boolean;
    /** 群组亲密度配置 */
    stickiness?: GroupStickiness;
    /** 待执行的 CodeAct 任务数 */
    pendingCodeActTasks?: number;
    /** 活跃参与者概况 */
    activePersons?: Array<{ userId: string; displayName: string; recentMessageCount: number }>;
    /** 当前上下文窗口中的活跃用户画像 */
    activeUserProfiles?: ActiveUserProfile[];

    // ─── Dispatch handler 注入的执行上下文（CodeActExecutor prompt 使用） ───
    /** 话题摘要文本 */
    topicSummary?: string;
    /** 格式化的最近消息（含 reply-to 关系 + 媒体信息） */
    recentMessages?: Array<{
        id: string;
        sender: string;
        text: string;
        timestamp: string;
        replyTo?: string;
        mediaType?: string;
        mediaInfo?: string;
        /** Vision 处理后的媒体结果 */
        processedMedia?: Array<{
            index: number;
            base64Data?: string;
            mimeType?: string;
            description?: string;
        }>;
    }>;
    /** 人物背景（通常由 activeUserProfiles 序列化后交给 provider 渲染；兼容旧任务） */
    personContext?: string;
    /** Meta/Subagent 派发时通过 quote 解析出的上下文材料 */
    quotedContext?: string;
    /** quote 解析时产生的警告 */
    quoteWarnings?: string[];
    /** 语气指导 */
    toneGuidance?: string;
    /** 回复方向 */
    contentDirection?: string;
    /** 可用贴纸目录（emoji 候选 + 描述 + 本地文件路径） */
    availableStickers?: Array<{ emoji?: string; emojis?: string[]; description: string; uniqueFileId: string }>;
    /** 并行 Grounding 查证结果（联网搜索得到的事实信息） */
    groundingContext?: string;
}

/** 主 Agent attend 后的决策结果 */
export interface AttendResult {
    chatId: string;
    /** 决策列表 */
    decisions: Decision[];
    /** 回复模式 */
    replyMode: "NONE" | "SINGLE" | "BATCH";
    /** 决策理由 */
    reasoning: string;
    /** 主 Agent 指定的模块路由（Subagent 可见的额外技能模块名） */
    useSkills?: string[];
    /** 并行 Grounding 查证结果（联网搜索得到的事实信息） */
    groundingContext?: string;
}

/** 单条决策 */
export interface Decision {
    /** 决策动作 */
    action: "REPLY" | "IGNORE" | "DEFER" | "OBSERVE";
    /** 目标话题 ID（可选） */
    topicId?: string;
    /** 目标消息 ID 列表（main agent 圈定的需要回复的消息） */
    targetMessageIds?: string[];
    /** 回复方向提示 */
    contentDirection?: string;
    /** 语气指导（LLM 输出，fallback 到 stickiness 推断） */
    toneGuidance?: string;
    /** 建议的相关 emoji（用于查找可发送的贴纸） */
    suggestedEmojis?: string[];
    /** 回复前希望系统帮忙召回的记忆范围 */
    memoryHints?: MemoryHints;
    /** 置信度 */
    confidence: number;
    /** 理由 */
    reason: string;
}



/** Agent 工作笔记 */
/** 调度事件（scheduler 命名空间） */
export interface SchedulerEvent {
    /** 任务 ID */
    id: string;
    /** 类型：一次性提醒 or 周期 cron */
    type: "reminder" | "cron";
    /** 关联群组 */
    chatId: string;
    /** 唤醒绑定目标。可以是 composite chatId，也可以是 "meta"。 */
    bindingId?: string;
    /** 展示名称 */
    name?: string;
    /** 描述 / 自然语言任务描述（触发时注入 ATTENTION prompt） */
    description: string;
    /** 触发时交给 main/meta agent 的回调正文。新调度 API 中必填。 */
    callback?: string;
    /** 调度附带的结构化数据。 */
    data?: unknown;
    /** 触发时间 ISO 8601（reminder） */
    triggerAt?: string;
    /** cron 表达式（cron） */
    cronExpr?: string;
    /** 每次触发时的自然语言任务描述（cron） */
    taskTemplate?: string;
    /** 请求人 userId */
    requestedBy?: string;
    /** 创建时间 */
    createdAt: string;
    /** 是否已触发（reminder 触发后标记） */
    triggered?: boolean;
    /** 上次触发时间（cron） */
    lastTriggeredAt?: string;
}

export interface MemoEntry {
    key: string;
    value: unknown;
    expiresAt?: string;
    createdAt: string;
}

export type SessionDigestKind =
    | "meta_turn"
    | "subagent_callback"
    | "dispatch_created"
    | "dispatch_done"
    | "background_notify"
    | "harness_callback"
    | "attention_enqueue"
    | "consciousness_tick"
    | "system"
    | "legacy";

export interface SessionDigestEntry {
    id?: string;
    content: string;
    createdAt: string;
    kind?: SessionDigestKind;
    actorType?: "meta" | "subagent" | "harness" | "system";
    actorId?: string;
    sourceChatId?: string | null;
    sourceChatTitle?: string | null;
    targetChatId?: string | null;
    taskId?: string | null;
    runId?: string | null;
    tags?: string[];
    importance?: number;
    visibility?: "private" | "contextual" | "public";
    metadata?: Record<string, unknown>;
}

export interface MetaSessionHistoryEntry {
    role: "user" | "assistant";
    content: string;
    /** 与 assistant turn 一起持久化的 provider 原生推理状态。 */
    reasoning?: import("../core/llm/types.js").LLMReasoning;
    timestamp: string;
}

export interface SignalPoolItem {
    chatId: string;
    source: string;
    payload: unknown;
    enqueuedAt: number;
    pressure: number;
    ignoredCount: number;
}

export type WakeCondition =
    | { type: "delay"; ms: number }
    | { type: "callback_received"; taskId: string };

export interface WakeConditionRecord {
    id: string;
    condition: WakeCondition;
    registeredAt: string;
}

// ─── 全局状态 ───

/** 主 Agent 全局状态 */
export interface MainAgentGlobalState {
    /** 调度事件（定时提醒 + cron 任务） */
    schedulerEvents: SchedulerEvent[];
    /** Meta-CodeAct 全局备忘录 */
    memos: MemoEntry[];
    /** Meta-CodeAct 历史会话摘要 */
    sessionDigests: SessionDigestEntry[];
    /** Meta-CodeAct 精简对话历史（assistant/user） */
    metaSessionHistory: MetaSessionHistoryEntry[];
    /** Accumulator 信号池 */
    signalPool: SignalPoolItem[];
    /** Meta-CodeAct 唤醒条件 */
    wakeConditions: WakeConditionRecord[];
    /** Meta 派发给 Subagent 的任务历史 */
    dispatchedSubagentTasks: DispatchedSubagentTaskRecord[];
}

// ─── 配置 ───

/** Subagent 系统配置（来自 config.yaml） */
export interface SubagentConfig {
    /** 最大 sandbox 实例数 */
    maxSandboxInstances: number;
    /** Sandbox 空闲超时 (ms) */
    sandboxIdleTimeout: number;
    /** 主循环轮询间隔 (ms) */
    pollInterval: number;
    /** Observer 告警的 engagement 阈值 */
    alertEngagementThreshold: number;
    /** Stickiness 默认值 */
    stickiness: {
        defaults: Record<StickinessLevel, {
            priorityMultiplier: number;
            depthCyclePeriod: number;
        }>;
    };
    /** 注意力队列配置 */
    attentionQueue: {
        /** 时间衰减系数 (每秒衰减) */
        timeDecayPerSecond: number;
        /** 最大队列大小 */
        maxSize: number;
    };
}

/** 默认配置 */
export const DEFAULT_SUBAGENT_CONFIG: SubagentConfig = {
    maxSandboxInstances: 5,
    sandboxIdleTimeout: 600_000,
    pollInterval: 5_000,
    alertEngagementThreshold: 60,
    stickiness: {
        defaults: {
            CORE: { priorityMultiplier: 1.0, depthCyclePeriod: 10 },
            FAMILIAR: { priorityMultiplier: 0.7, depthCyclePeriod: 20 },
            ACQUAINTANCE: { priorityMultiplier: 0.4, depthCyclePeriod: 35 },
            STRANGER: { priorityMultiplier: 0.2, depthCyclePeriod: 50 },
        },
    },
    attentionQueue: {
        timeDecayPerSecond: 0.001,
        maxSize: 100,
    },
};

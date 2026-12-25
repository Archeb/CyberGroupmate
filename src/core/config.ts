/**
 * config.ts — 统一配置管理器
 *
 * 从 config.yaml 加载配置。
 *
 * LLM 配置使用 Profile 体系：
 *   llm_profiles: 定义多个命名 LLM 配置
 *   llm_routing: 按组件路由到指定 profile
 */

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { parse as parseYAML, stringify as stringifyYAML } from "yaml";
import { clearAllPools } from "./llm-pool.js";

// ─── 类型定义 ───

/** Pool 调度策略 */
export type PoolStrategy = "round_robin" | "least_pending" | "random";

/** Pool 成员配置（YAML 中 pool.keys 的每一项） */
export interface PoolMemberConfig {
    apiKey: string;
    /** 可选，不同 key 可使用不同 base_url（如 AI Studio vs Vertex AI） */
    baseUrl?: string;
    /** 权重，默认 1 */
    weight?: number;
}

/** Pool 配置 */
export interface PoolConfig {
    strategy: PoolStrategy;
    members: PoolMemberConfig[];
}

export interface LLMConfig {
    provider: "anthropic" | "openai" | "openai_responses" | "google";
    baseUrl: string;
    apiKey: string;
    model: string;
    temperature: number;
    /** 设为 true 则不传 temperature 参数（用于不支持的模型如 gpt-5.5） */
    omit_temperature?: boolean;
    /** 设为 true 则忽略调用方传入的 stop sequences，不向 provider 发送 */
    omit_stop_sequence?: boolean;
    maxTokens: number;
    /** 模型允许的最大上下文输入 token 数。用于触发 compact。未设置则使用 context_budget.effective_context_window（默认 32000） */
    maxContextTokens?: number;
    /** Provider reasoning effort: "none" | "low" | "medium" | "high" | "xhigh" | "max" */
    thinkingLevel?: string;
    /** 此 profile 是否支持多模态图片输入。默认 false */
    vision?: boolean;
    /** 此 profile 是否支持 assistant prefill（预填充）。默认 true（anthropic/大多数 openai 兼容 API 均支持） */
    supportsPrefill?: boolean;
    /** Token 价格（每百万 token，USD），可选 */
    pricing?: {
        /** 输入 token 单价 */
        input: number;
        /** 输出 token 单价 */
        output: number;
        /** 缓存命中输入单价 */
        cachedInput?: number;
        /** Anthropic 缓存创建单价 */
        cacheCreation?: number;
    };
    /** 多 key 负载均衡池。设置后 apiKey 字段将被忽略，由 pool 调度器选择实际 key */
    pool?: PoolConfig;
    /** Vertex AI 项目 ID（设置后启用 Vertex AI 模式，仅 provider=google 时生效） */
    vertexProject?: string;
    /** Vertex AI 区域（默认 us-central1，仅 provider=google 时生效） */
    vertexRegion?: string;
    /** Vertex AI 服务账号 JSON 密钥（原文保存在 config.yaml，仅 provider=google 时生效） */
    vertexCredentials?: Record<string, unknown>;
    /** 额外请求体字段。JSON 对象，会被直接展开合并到 API 请求体中（仅 openai/anthropic provider） */
    extraBody?: Record<string, unknown>;
    /** 自定义请求头字段。JSON 对象，会被展开合并到 API 请求头中（仅 openai/anthropic provider） */
    customHeaders?: Record<string, string>;
    /**
     * 响应内容错误检测模式（字符串数组）。
     * 若 LLM 返回的 content 包含其中任意一个字符串，视为失败并触发 fallback 重试。
     * 适用于某些 API 在出错时返回 200 但 content 包含错误信息的情况。
     */
    errorContentPatterns?: string[];
    /** OpenAI Chat Completions 请求模式。仅 provider=openai 时生效；stream 在后台聚合完整输出，默认 non_stream。 */
    chatRequestMode?: "stream" | "non_stream";
    /** OpenAI Responses API 请求模式。仅 provider=openai_responses 时生效，默认 non_stream。 */
    responsesRequestMode?: "stream" | "non_stream" | "websocket";
    /** 不发送 max_output_tokens。用于不接受该字段的 Responses 兼容网关。 */
    omit_max_output_tokens?: boolean;
    /**
     * 仅在「生成回复」时（session/executor reply 路径）注入的额外提示词，贴在 task prompt 最末尾（recency 最高，紧贴生成）。
     * 不影响 memory / meta / 决策路由等其它用途；system prompt 与 persona 均不改动。
     */
    replyPrompt?: string;
}

/** 相似度度量方法 */
export type SimilarityMetric = "cosine" | "dot_product" | "euclidean" | "manhattan";

/** Embedding 配置 */
export interface EmbeddingConfig {
    /**
     * 是否启用向量 embedding 检索。默认 false：主 bot 路径不算 embedding，
     * 本地召回走 FTS5/LIKE 关键词。设 true 才会在写入时（异步）生成向量、recall 用向量。
     * 开启后需对存量 fact/topic 跑一次 `cli memory backfill-embeddings`。
     */
    enabled: boolean;
    /** 提供者：openai 兼容 API 或本地 hash-based */
    provider: "openai" | "local";
    /** API base URL（OpenAI 兼容） */
    baseUrl: string;
    /** API key */
    apiKey: string;
    /** 模型名称 */
    model: string;
    /** 向量维度 */
    dimensions: number;
    /** 相似度度量方法 */
    similarityMetric: SimilarityMetric;
}

/** 组件路由中可配置超时的组件名 */
export type RoutingComponentKey = 'meta' | 'session' | 'recording_cluster' | 'recording_triage' | 'post_task_followup' | 'reflection' | 'compact' | 'memory' | 'vision';

/** 组件级 LLM 路由 — 每个组件可指定一个或多个 profile（fallback chain） */
export interface LLMRoutingConfig {
    /** Meta-CodeAct 主循环编排 */
    meta?: string | string[];
    /** CodeAct 多轮交互（session-runner） */
    session?: string | string[];
    /** 话题聚类（recording-pipeline Step 1） */
    recording_cluster?: string | string[];
    /** 话题摘要 + Triage（recording-pipeline Step 2） */
    recording_triage?: string | string[];
    /** Post-task window 内 5 秒批量 follow-up 判定 */
    post_task_followup?: string | string[];
    /** 反思引擎（reflection） */
    reflection?: string | string[];
    /** 上下文压缩（context-manager compact） */
    compact?: string | string[];
    /** Deep recall / browse（memory-v2） */
    memory?: string | string[];
    /** Vision 描述（vision-processor，独立配置） */
    vision?: string | string[];
    /** 每组件 LLM 请求超时（毫秒）。未设置的组件使用默认 60000 */
    /** @deprecated 兼容旧配置：recording 会被同时应用到 recording_cluster 和 recording_triage */
    recording?: string | string[];
    /** 每组件 LLM 请求超时（毫秒）。未设置的组件使用默认 60000 */
    timeouts?: Partial<Record<RoutingComponentKey | 'recording', number>>;
}

export interface PersonaConfig {
    name: string;
    description: string;
}

export interface NotificationConfig {
    /** 触发即时注意力注入 + Observer 提权的关键词（agent 名字等） */
    mentionKeywords: string[];
}

/** @deprecated 仅用于迁移旧配置；新配置统一使用 chat_filter */
export interface TelegramWhitelistConfig {
    /** 是否启用白名单。false 时不拒绝任何聊天 */
    enabled: boolean;
    /** 允许的群组/超级群/频道 chat ID（纯数字字符串，如 "-1001234567890"） */
    groups: string[];
    /** 允许的私聊对方用户 ID（纯数字字符串） */
    users: string[];
}

export interface TelegramConfig {
    /** bot = MTProto bot (legacy); bot_api = HTTP Bot API; userbot = MTProto user. */
    mode: "bot" | "bot_api" | "userbot";
    botToken: string;
    apiId: string;
    apiHash: string;
    phone: string;
    /** @deprecated 旧版入站白名单，仅用于迁移和 prewarm 兼容 */
    whitelist?: TelegramWhitelistConfig;
    /** bot 模式 mtcute pts 预热群列表（独立于白名单，用于无白名单时也能预热指定群） */
    prewarm?: { groups: string[] };
    /** 拟人化发送延迟配置 */
    humanizedDelay?: {
        /** 是否启用 */
        enabled: boolean;
        /** 每个字符的延迟毫秒数（打字速度），默认 50 */
        msPerChar: number;
        /** 最小延迟 ms，默认 500 */
        minDelay: number;
        /** 最大延迟 ms，默认 5000 */
        maxDelay: number;
    };
}

export interface FeishuConfig {
    appId: string;
    appSecret: string;
    domain?: "feishu" | "lark";
}

export const FEISHU_APP_ID_PATTERN = /^cli_[0-9a-fA-F]{16}$/;

export interface DiscordConfig {
    botToken: string;
    applicationId?: string;
}

export interface OneBotConfig {
    /** WebSocket 连接地址，如 ws://127.0.0.1:6099/onebot */
    wsUrl: string;
    /** Bot 的 QQ 号（用于识别自己的消息） */
    selfId: string;
    /** 是否将本地文件编码为 data URL 发送（跨机器部署时建议开启） */
    sendFileAsDataUrl?: boolean;
    /** @deprecated 旧版入站白名单，仅用于迁移 */
    whitelist?: {
        enabled: boolean;
        /** 群号列表 */
        groups: string[];
        /** 私聊用户 QQ 号列表 */
        users: string[];
    };
    /** 拟人化发送延迟配置 */
    humanizedDelay?: {
        enabled: boolean;
        msPerChar: number;
        minDelay: number;
        maxDelay: number;
    };
}

export interface ReflectionExternalConfig {
    /** Silence threshold in seconds before triggering reflection (default: 7200 = 2h) */
    silenceThreshold?: number;
    /** Max interval in seconds between reflections, even if group is active (default: 86400 = 24h) */
    maxInterval?: number;
    /** Check interval in seconds for silence detection (default: 300 = 5min) */
    checkInterval?: number;
    /** Merge thresholds in days */
    mergeThresholds?: {
        episodeToWeek?: number;
        weekToMonth?: number;
        monthToQuarter?: number;
        quarterToYear?: number;
    };
    /** Tier limits override */
    tierLimits?: Record<number, {
        maxTraits?: number;
        maxInterests?: number;
        episodeDays?: number;
    }>;
    /** Agent awake hours [start, end] in 24h format, e.g. [8, 24] */
    awakeHours?: [number, number];
}

/** Context Compaction 预算配置 */
export interface ContextBudgetConfig {
    /** 模型的有效上下文窗口（token 数）。默认 32000 */
    effectiveContextWindow?: number;
    /** 分配给 system prompt 的预算比例。默认 0.20 */
    systemPromptRatio?: number;
    /** 分配给 context briefing 的预算比例。默认 0.15 */
    briefingRatio?: number;
    /** 分配给 recent history 的预算比例。默认 0.50 */
    recentHistoryRatio?: number;
    /** 预留给当前轮次 output 的预算（固定值）。默认 4096 */
    outputReserve?: number;
    /** 最少保留的近期消息条数。默认 6 */
    minRecentMessages?: number;
    /** Context Briefing 最大 token 数。默认 3000 */
    maxBriefingTokens?: number;
}

/** Meta-CodeAct 历史保留预算 */
export interface MetaHistoryBudgetConfig {
    /** 超过该字符数后触发批量裁剪。默认 18000 */
    softCharLimit?: number;
    /** 触发裁剪后回落到的字符目标。默认 10000 */
    trimTargetChars?: number;
    /** 至少保留的消息条数。默认 8 */
    minMessages?: number;
    /** 极端短消息场景下的硬条数上限。默认 48 */
    hardMessageLimit?: number;
    /** 命中硬上限后的回落条数。默认 32 */
    trimTargetMessages?: number;
}

/** Subagent 系统外部配置（从 config.yaml 加载） */
export interface SubagentExternalConfig {
    maxSandboxInstances?: number;
    sandboxIdleTimeout?: number;
    pollInterval?: number;
    alertEngagementThreshold?: number;
    /** Subagent 发言后等待群聊自然发酵并接管 L0 追问的窗口时长 (ms)。默认 120000 */
    postTaskWindowMs?: number;
    /**
     * post-task follow-up 判定器是否识别新消息中的图片。
     * 开启时会下载并识别新批次图片（判定 profile 支持 vision 时内联图片）；
     * 关闭时仅用占位文本，跳过识别以节省开销。默认 true。
     */
    postTaskFollowUpImageRecognition?: boolean;
    /** 是否限制 sandbox 只能对其绑定的 chatId 执行 adapter 写操作。默认 false */
    restrictAdapterWritesToBoundChat?: boolean;
    /** 是否启用 session 内重复发送拦截。默认 true */
    deduplicateSentMessages?: boolean;
    /**
     * Subagent 发言前禁用词列表。
     * 若文本消息中包含列表中的任一词语，发送将被拦截并向 LLM 发出警告提示改写。
     * 通过 Dashboard 或 config.yaml 配置；未配置时不拦截。
     */
    bannedWords?: string[];
    cosineDecay?: {
        defaultCyclePeriod?: number;
    };
    stickiness?: Record<string, {
        priorityMultiplier?: number;
        depthCyclePeriod?: number;
    }>;
    stickinessThresholds?: {
        upgrade?: {
            strangerToAcquaintance?: number;
            acquaintanceToFamiliar?: number;
            familiarToCore?: number;
        };
        downgrade?: {
            coreToFamiliar?: number;
            familiarToAcquaintance?: number;
            acquaintanceToStranger?: number;
        };
    };
    attentionQueue?: {
        timeDecayPerSecond?: number;
        maxSize?: number;
    };
    observer?: {
        engagementWindowMs?: number;
    };
    decision?: {
        batchThreshold?: number;
        noneThreshold?: number;
        batchMessageThreshold?: number;
    };
    globalState?: {
        autoSaveInterval?: number;
    };
    codeAct?: {
        maxExecutionTimeMs?: number;
        maxSessionMessages?: number;
        maxTurns?: number;
    };
    metaHistory?: MetaHistoryBudgetConfig;
    scheduler?: {
        /** 每个群最大 reminder 数量。默认 10 */
        maxReminders?: number;
        /** 每个群最大 cron 数量。默认 10 */
        maxCrons?: number;
    };
    /**
     * 常驻模块列表（始终对 Subagent 可见，无需主 Agent 在 useSkills 中指定）。
     * 平台 adapter 模块（telegram / discord）会根据当前平台自动包含，无需在此列举。
         * 默认: ["runtime", "fs", "skills", "mcp", "cron", "todo", "vision", "shell"]
     */
    baseSkills?: string[];
}

/** Vision 处理配置 */
export interface VisionConfig {
    /** attend/meta 媒体策略：vision=看图(内联图片)、describe=仅文字描述、enrich=仅使用已有缓存描述、disable=禁用媒体富化。默认 disable */
    attendMode?: "vision" | "describe" | "enrich" | "disable";
    /** 以 file 形式发送的大图压缩阈值（长边像素）。默认 1024 */
    maxImageSize?: number;
    /** 单轮上下文最多内联几张图片，超出走 vision 描述。默认 3 */
    maxImagesPerContext?: number;
    /** Sticker 处理模式。默认 "emoji_only" */
    stickerMode?: "vision_each" | "vision_cache" | "emoji_only";
    /** 媒体下载文件大小上限 (MB)。默认 20 */
    maxMediaDownloadSize?: number;
    /** 媒体文件保留天数。默认 3 */
    mediaRetentionDays?: number;
    /** Sticker 发送模式：允许发送所有 / 仅允许指定 / 不允许。默认 "allow_all" */
    stickerSendingMode?: "allow_all" | "allow_listed" | "disallow_all";
    /** 新收集的贴纸默认状态。默认 "enabled" */
    newStickerDefault?: "enabled" | "disabled";
    /** 动态贴纸（WebM/TGS）抽帧数量上限。默认 3，设为 0 禁用动态贴纸识别 */
    animatedStickerFrames?: number;
    /** 是否启用偷表情包（ImageCatalog + StickerDetector 管线）。默认 true */
    stickerStealingEnabled?: boolean;
    /** 图片出现次数达到此阈值后才进行表情包分类。默认 3 */
    stickerStealingMinFrequency?: number;
    /** 表情包检测扫描间隔（分钟）。默认 10 */
    stickerStealingIntervalMin?: number;
    /** 被判定为非表情包的图片保留天数。默认 30 */
    catalogRetentionDays?: number;
}

/** Recording Pipeline 缓冲/触发配置 */
export interface RecordingPipelineConfig {
    /** 缓冲区最少消息数才触发 flush（静默到期时检查）。默认 10 */
    minFlushSize?: number;
    /** 正常缓冲阈值（条数）。默认 50 */
    normalThreshold?: number;
    /** 加速缓冲阈值（条数）。默认 15 */
    eagerThreshold?: number;
    /** 正常静默触发时间（毫秒）。默认 120000 (2 min) */
    normalSilenceMs?: number;
    /** 加速静默触发时间（毫秒）。默认 30000 (30 sec) */
    eagerSilenceMs?: number;
    /** 单次 flush 最多处理的消息数（超出留 buffer 下轮排空）。默认 120。锁死 cluster 输出体积防 decode 超时 */
    maxFlushBatch?: number;
    /** buffer 总量硬上限（超出丢最旧消息，防持续失败时无限膨胀＝死亡螺旋）。默认 1000 */
    maxBufferSize?: number;
}

/** Dashboard 外部配置 */
export interface DashboardExternalConfig {
    /** 是否启用。默认 true */
    enabled?: boolean;
    /**
     * HTTP 监听地址。默认 "127.0.0.1"（仅本机）。
     * 若需公网访问可设为 "0.0.0.0"，此时必须设置非空 token（见 config 注释）。
     */
    host?: string;
    /** HTTP 端口。默认 6767 */
    port?: number;
    /** 认证 Token */
    token?: string;
}

/** Metrics Exporter 配置 */
export interface MetricsConfig {
    /** 是否启用。默认 false */
    enabled?: boolean;
    /**
     * 绑定地址。默认且强烈推荐保持 "127.0.0.1"（仅本机可访问）。
     * 若需要远端 Prometheus 抓取，请使用反向代理并加 IP allowlist，
     * 不要直接改为 0.0.0.0，除非你清楚了解安全风险。
     */
    host?: string;
    /** HTTP 监听端口。默认 9091 */
    port?: number;
    /** scrape 路径。默认 "/metrics" */
    path?: string;
}

/** 全平台入站过滤配置：按会话或发送者黑/白名单过滤消息 */
export interface ChatFilterConfig {
    /** 是否启用。默认 false */
    enabled?: boolean;
    /**
     * blacklist（黑名单，默认）：列表内的 chatId 被丢弃，其余正常处理。
     * whitelist（白名单）：仅列表内的 chatId 被处理，其余全部丢弃。
     */
    mode?: "blacklist" | "whitelist";
    /** chatId filter（支持 composite、raw ID 和 `*` 通配符） */
    chatIds?: string[];
    /** sender userId filter（支持 composite、raw ID 和 `*` 通配符） */
    userIds?: string[];
    /** blacklist 模式下的会话级放行例外（Dashboard 放行通配符命中的会话时使用） */
    allowedChatIds?: string[];
}

/**
 * 离线补抓配置：重启 / 掉线重连后补载错过的消息。
 *
 * 补抓的消息只落盘 + 参与话题聚类，不会逐条唤醒 agent；
 * 若离线期间有 DM / @ 提及，会为该会话产生一次合并唤醒。
 */
export interface BackfillConfig {
    /** 是否启用。默认 true */
    enabled?: boolean;
    /** 单个会话最多补抓多少条。默认 50 */
    maxMessagesPerChat?: number;
    /** 单次补抓最多处理多少个会话。默认 20 */
    maxChats?: number;
    /** 只补抓最近多少分钟内的消息。默认 720（12 小时） */
    maxAgeMinutes?: number;
    /** 连接恢复后延迟多久开始补抓（毫秒），等平台侧状态稳定。默认 3000 */
    delayMs?: number;
    /** 补抓的消息是否下载媒体（图片/贴纸）。默认 false，避免打爆 vision */
    downloadMedia?: boolean;
}

/** 紧急拉黑（emergency.block）预设文案。拉黑瞬间对被拉黑者发送一次。 */
export interface EmergencyBlockConfig {
    /** 拉黑时发送的预设文案。 */
    message?: string;
}

/** 紧急拉黑默认文案（config 未设置时使用）。 */
export const DEFAULT_EMERGENCY_BLOCK_MESSAGE =
    "抱歉，这个对话我没有办法继续了。如果你正处于困境或危机中，请联系当地专业求助渠道或你信任的人。相关情况会由管理员处理。";

/** Token 价格配置（每百万 token，USD） */
export type TokenPricingEntry = NonNullable<LLMConfig["pricing"]>;

/** 环境变量配置项 */
export interface EnvironmentVariable {
    /** 环境变量名称 */
    key: string;
    /** 环境变量值 */
    value: string;
    /** 作用域：both=主进程+沙盒, host=仅主进程, sandbox=仅沙盒 */
    scope: "both" | "host" | "sandbox";
}

/**
 * MCP Server 预配置（config.yaml 中声明，Sandbox 启动时自动连接）。
 *
 * command / args / env / url / headers 的字符串值支持 `${VAR}` 环境变量插值——
 * VAR 取自 env_vars 注入器（scope=host/both，写入 host 进程 process.env），
 * 在连接/请求时解析，密钥不会以明文落盘到 mcp-connections.json。
 * 例：headers: { Authorization: "Bearer ${ZAI_API_KEY}" }
 */
export interface McpServerPreConfig {
    /** 显示名称（也是 tool 命名空间） */
    name: string;
    /** 传输方式。未指定时：有 url 则视为 streamable-http，否则视为 stdio */
    transport?: "stdio" | "streamable-http";
    /** stdio 启动命令 */
    command?: string;
    /** stdio 命令参数 */
    args?: string[];
    /** stdio 环境变量（如 API keys） */
    env?: Record<string, string>;
    /** Streamable HTTP endpoint */
    url?: string;
    /** Streamable HTTP 附加请求头（如 Authorization） */
    headers?: Record<string, string>;
    /** 是否在 Sandbox 启动时自动连接（默认 true） */
    autoConnect?: boolean;
}

/** Grounding（联网事实查证）配置 */
export interface GroundingConfig {
    /** 搜索提供者：google (Gemini Google Search) 或 grok (xAI Web Search) */
    provider: "google" | "grok";
    /** API Key */
    apiKey: string;
    /** 自定义 Base URL（Grok 默认 https://api.x.ai/v1，Google 无需设置） */
    baseUrl?: string;
    /** 使用的模型（Grok 默认 grok-3-mini-fast，Google 默认 gemini-2.0-flash-lite） */
    model?: string;
}

/**
 * 全局隐私兜底配置（visibility-policy）。
 * 把 visibility 提升为按 chat 分级的全局概念，在代码层兜底防止跨群/跨私聊的隐私泄露。
 * 详见 src/core/visibility-policy.ts。
 */
export interface PrivacyConfig {
    /** 人工种子：始终视为私密/敏感的 composite chatId（敏感群 / 私聊）。 */
    sensitiveChats: string[];
    /** 私聊(DM)是否自动判为私密。默认 true（与 fact 默认 visibility 一致）。 */
    dmAutoPrivate: boolean;
    /**
     * 是否允许 LLM 在运行时用 privacy.markSensitive() 自行把会话加入私密名单（只进不出，持久化在 GroupModel）。
     * 默认 true。设 false 则只能由管理员通过 sensitiveChats 配置，LLM 调用会被拒绝。
     */
    allowLlmMarkSensitive: boolean;
    /** 越界处理模式：block（拦截，默认）| warn（仅告警不拦截，便于上线观察）| off（关闭兜底）。 */
    enforce: "block" | "warn" | "off";
}

/**
 * 维护约定：这里能配置的，dashboard 也必须能配置。
 * 每新增一个字段，请同步三处：① 上面对应的解析函数（parseXxxConfig）；
 * ② serializeConfigToObject 的序列化（写回 yaml）；③ dashboard UI（src/dashboard/ui/src/panels/config/ 下对应的 *Tab.svelte）。
 * 漏掉 ③ 会导致用户在 dashboard 存一次配置就把该字段清空。
 */
export interface AppConfig {
    llmProfiles: Record<string, LLMConfig>;
    llmRouting: LLMRoutingConfig;
    persona: PersonaConfig;
    /** Agent 所处时区 (IANA 标识符，如 "Asia/Shanghai")。影响 LLM prompt 中的时间展示和作息判断。 */
    timezone?: string;
    telegram?: TelegramConfig;
    discord?: DiscordConfig;
    feishu?: FeishuConfig;
    onebot?: OneBotConfig;
    notification: NotificationConfig;
    reflection: ReflectionExternalConfig;
    contextBudget?: ContextBudgetConfig;
    embedding: EmbeddingConfig;
    /** 全局隐私兜底（按 chat 分级的 visibility 控制） */
    privacy: PrivacyConfig;
    subagent?: SubagentExternalConfig;
    dashboard?: DashboardExternalConfig;
    vision?: VisionConfig;
    /** Recording Pipeline 缓冲/触发配置 */
    recordingPipeline?: RecordingPipelineConfig;
    /** 自定义环境变量（通过 Dashboard 管理） */
    envVars?: EnvironmentVariable[];
    /** Prometheus Metrics Exporter 配置 */
    metrics?: MetricsConfig;
    /** 聊天过滤（按 chatId 黑/白名单过滤入站消息） */
    chatFilter?: ChatFilterConfig;
    /** 离线补抓（重启/重连后补载错过的消息） */
    backfill?: BackfillConfig;
    /** 紧急拉黑预设文案（emergency.block） */
    emergencyBlock?: EmergencyBlockConfig;
    /** MCP Server 预配置列表（Sandbox 启动时自动连接） */
    mcpServers?: McpServerPreConfig[];
    /** Grounding（联网事实查证）配置 */
    grounding?: GroundingConfig;
    /** LLM 请求限速配置 */
    rateLimiting?: import("./llm-rate-limiter.js").RateLimitConfig;
    /** Background Agent 配置 */
    backgroundAgent?: {
        enabled?: boolean;
        mcpPort?: number;
        mcpToken?: string;
        harness?: "claude-code" | "codex" | "copilot";
        claudeCodePath?: string;
        codexPath?: string;
        copilotPath?: string;
        harnessModel?: string;
        schedule?: string;
        /** 定时做梦的强制最小间隔（小时）。距上次做梦不足此值时，定时触发被忽略。默认 6，设 0 关闭。 */
        minIntervalHours?: number;
        /** 空闲巡视的最小间隔（小时）。距上次做梦不足此值时，空闲触发被忽略。默认 2，设 0 关闭。真实通知不受限。 */
        idleMinIntervalHours?: number;
        maxBudgetUsd?: number;
        extraArgs?: string[];
        /** @deprecated use harnessModel */
        claudeModel?: string;
    };
}

// ─── 默认值 ───

const DEFAULT_LLM: LLMConfig = {
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-4o",
    temperature: 0.7,
    omit_temperature: false,
    omit_stop_sequence: false,
    maxTokens: 8192,
};

const DEFAULT_EMBEDDING: EmbeddingConfig = {
    enabled: false,
    provider: "local",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "text-embedding-3-small",
    dimensions: 128,
    similarityMetric: "cosine",
};

const DEFAULT_PRIVACY: PrivacyConfig = {
    sensitiveChats: [],
    dmAutoPrivate: true,
    allowLlmMarkSensitive: true,
    enforce: "block",
};

// ─── 配置加载 ───

let _cached: AppConfig | null = null;

export function loadConfig(configPath?: string, forceReload?: boolean): AppConfig {
    if (_cached && !forceReload) return _cached;

    let fileConfig: Record<string, unknown> = {};
    const path = configPath ?? "config.yaml";

    if (existsSync(path)) {
        try {
            const raw = readFileSync(path, "utf-8");
            fileConfig = parseYAML(raw, { merge: true }) ?? {};
        } catch (err) {
            console.error(`[Config] config.yaml 解析错误: ${err instanceof Error ? err.message : err}`);
        }
    }

    // ─── LLM Profiles ───
    const llmProfiles: Record<string, LLMConfig> = {};
    const fileProfiles = (fileConfig.llm_profiles ?? {}) as Record<string, Record<string, unknown>>;

    for (const [name, raw] of Object.entries(fileProfiles)) {
        llmProfiles[name] = parseLLMProfile(raw);
    }

    if (Object.keys(llmProfiles).length === 0) {
        llmProfiles["default"] = { ...DEFAULT_LLM };
    }

    // ─── LLM Routing（组件级路由） ───
    const fileRouting = (fileConfig.llm_routing ?? {}) as Record<string, unknown>;
    // 解析 per-component timeouts
    const rawTimeouts = (fileRouting.timeouts ?? {}) as Record<string, unknown>;
    const parsedTimeouts: LLMRoutingConfig['timeouts'] = {};
    for (const key of ['meta', 'session', 'recording_cluster', 'recording_triage', 'post_task_followup', 'recording', 'reflection', 'compact', 'memory', 'vision'] as const) {
        if (rawTimeouts[key] != null) {
            parsedTimeouts[key] = num(rawTimeouts[key], 60000);
        }
    }

    // 兼容旧配置：如果只配了 recording，同时应用到 cluster 和 triage
    const recordingFallback = parseRoutingValue(fileRouting.recording);
    const llmRouting: LLMRoutingConfig = {
        meta: parseRoutingValue(fileRouting.meta),
        session: parseRoutingValue(fileRouting.session),
        recording_cluster: parseRoutingValue(fileRouting.recording_cluster) ?? recordingFallback,
        recording_triage: parseRoutingValue(fileRouting.recording_triage) ?? recordingFallback,
        post_task_followup: parseRoutingValue(fileRouting.post_task_followup),
        reflection: parseRoutingValue(fileRouting.reflection),
        compact: parseRoutingValue(fileRouting.compact),
        memory: parseRoutingValue(fileRouting.memory),
        vision: parseRoutingValue(fileRouting.vision),
        timeouts: Object.keys(parsedTimeouts).length > 0 ? parsedTimeouts : undefined,
    };

    // ─── 其他配置 ───
    const filePersona = (fileConfig.persona ?? {}) as Record<string, unknown>;
    const fileTG = (fileConfig.telegram ?? {}) as Record<string, unknown>;
    const fileDC = (fileConfig.discord ?? {}) as Record<string, unknown>;
    const fileOB = (fileConfig.onebot ?? {}) as Record<string, unknown>;
    const fileNotification = (fileConfig.notification ?? {}) as Record<string, unknown>;
    const fileReflection = (fileConfig.reflection ?? {}) as Record<string, unknown>;
    const fileMerge = (fileReflection.merge_thresholds ?? {}) as Record<string, unknown>;
    const fileTierLimits = (fileReflection.tier_limits ?? {}) as Record<string, unknown>;
    const fileContextBudget = (fileConfig.context_budget ?? {}) as Record<string, unknown>;

    // 解析 tierLimits
    const parsedTierLimits: ReflectionExternalConfig["tierLimits"] = {};
    for (const [tier, val] of Object.entries(fileTierLimits)) {
        const t = Number(tier);
        if (t >= 1 && t <= 4 && typeof val === "object" && val !== null) {
            const v = val as Record<string, unknown>;
            parsedTierLimits[t] = {
                maxTraits: v.max_traits != null ? num(v.max_traits, 10) : undefined,
                maxInterests: v.max_interests != null ? num(v.max_interests, 15) : undefined,
                episodeDays: v.episode_days != null ? num(v.episode_days, 14) : undefined,
            };
        }
    }

    // 解析 contextBudget
    const parsedContextBudget: ContextBudgetConfig | undefined = Object.keys(fileContextBudget).length > 0 ? {
        effectiveContextWindow: fileContextBudget.effective_context_window != null ? num(fileContextBudget.effective_context_window, 32000) : undefined,
        systemPromptRatio: fileContextBudget.system_prompt_ratio != null ? num(fileContextBudget.system_prompt_ratio, 0.20) : undefined,
        briefingRatio: fileContextBudget.briefing_ratio != null ? num(fileContextBudget.briefing_ratio, 0.15) : undefined,
        recentHistoryRatio: fileContextBudget.recent_history_ratio != null ? num(fileContextBudget.recent_history_ratio, 0.50) : undefined,
        outputReserve: fileContextBudget.output_reserve != null ? num(fileContextBudget.output_reserve, 4096) : undefined,
        minRecentMessages: fileContextBudget.min_recent_messages != null ? num(fileContextBudget.min_recent_messages, 6) : undefined,
        maxBriefingTokens: fileContextBudget.max_briefing_tokens != null ? num(fileContextBudget.max_briefing_tokens, 3000) : undefined,
    } : undefined;

    const config: AppConfig = {
        llmProfiles,
        llmRouting,
        persona: {
            name: str(filePersona.name) ?? "赛博群友",
            description: str(filePersona.description) ?? "",
        },
        timezone: str(fileConfig.timezone),
        feishu: parseFeishuConfig(fileConfig.feishu),
        telegram: Object.keys(fileTG).length > 0 ? {
            mode: (str(fileTG.mode) as TelegramConfig["mode"]) ?? "bot",
            botToken: str(fileTG.bot_token) ?? "",
            apiId: str(fileTG.api_id) ?? "",
            apiHash: str(fileTG.api_hash) ?? "",
            phone: str(fileTG.phone) ?? "",
            whitelist: parseTelegramWhitelist(fileTG),
            prewarm: parseTelegramPrewarm(fileTG),
            humanizedDelay: parseHumanizedDelay(fileTG),
        } : undefined,
        discord: Object.keys(fileDC).length > 0 ? {
            botToken: str(fileDC.bot_token) ?? "",
            applicationId: str(fileDC.application_id),
        } : undefined,
        onebot: Object.keys(fileOB).length > 0 ? {
            wsUrl: str(fileOB.ws_url) ?? "",
            selfId: str(fileOB.self_id) ?? "",
            sendFileAsDataUrl: fileOB.send_file_as_data_url != null ? Boolean(fileOB.send_file_as_data_url) : undefined,
            whitelist: parseOneBotWhitelist(fileOB),
            humanizedDelay: parseOneBotHumanizedDelay(fileOB),
        } : undefined,
        notification: {
            mentionKeywords: Array.isArray(fileNotification.mention_keywords)
                ? (fileNotification.mention_keywords as string[])
                : [],
        },
        reflection: {
            silenceThreshold: fileReflection.silence_threshold != null ? num(fileReflection.silence_threshold, 7200) : undefined,
            maxInterval: fileReflection.max_interval != null ? num(fileReflection.max_interval, 86400) : undefined,
            checkInterval: fileReflection.check_interval != null ? num(fileReflection.check_interval, 300) : undefined,
            mergeThresholds: Object.keys(fileMerge).length > 0 ? {
                episodeToWeek: fileMerge.episode_to_week != null ? num(fileMerge.episode_to_week, 7) : undefined,
                weekToMonth: fileMerge.week_to_month != null ? num(fileMerge.week_to_month, 30) : undefined,
                monthToQuarter: fileMerge.month_to_quarter != null ? num(fileMerge.month_to_quarter, 90) : undefined,
                quarterToYear: fileMerge.quarter_to_year != null ? num(fileMerge.quarter_to_year, 365) : undefined,
            } : undefined,
            tierLimits: Object.keys(parsedTierLimits).length > 0 ? parsedTierLimits : undefined,
            awakeHours: Array.isArray(fileReflection.awake_hours) && (fileReflection.awake_hours as number[]).length === 2
                ? fileReflection.awake_hours as [number, number] : undefined,
        },
        contextBudget: parsedContextBudget,
        embedding: parseEmbeddingConfig(fileConfig),
        privacy: parsePrivacyConfig(fileConfig),
        subagent: parseSubagentConfig(fileConfig),
        dashboard: parseDashboardConfig(fileConfig),
        vision: parseVisionConfig(fileConfig),
        recordingPipeline: parseRecordingPipelineConfig(fileConfig),
        envVars: parseEnvVars(fileConfig),
        metrics: parseMetricsConfig(fileConfig),
        chatFilter: parseChatFilterConfig(fileConfig),
        backfill: parseBackfillConfig(fileConfig),
        emergencyBlock: parseEmergencyBlockConfig(fileConfig),
        mcpServers: parseMcpServersConfig(fileConfig),
        grounding: parseGroundingConfig(fileConfig),
        rateLimiting: parseRateLimitingConfig(fileConfig),
        backgroundAgent: parseBackgroundAgentConfig(fileConfig),
    };

    _cached = config;
    return config;
}

/** 根据 profile 名称获取 LLMConfig */
export function resolveLLMProfile(profileName: string, config?: AppConfig): LLMConfig {
    const cfg = config ?? loadConfig();
    const profile = cfg.llmProfiles[profileName];
    if (!profile) {
        const fallback = Object.keys(cfg.llmProfiles)[0];
        console.warn(`[Config] LLM profile "${profileName}" not found, using "${fallback}"`);
        return cfg.llmProfiles[fallback] ?? DEFAULT_LLM;
    }
    return profile;
}

/**
 * 根据组件名获取所有 fallback LLMConfig（按优先级排序）。
 * 查找顺序：llm_routing[component] → 第一个 llmProfile（兜底）
 * 当 llm_routing 中配置为数组时，返回多个 profile 供 callLLMWithFallback 使用。
 */
export function resolveComponentProfiles(component: RoutingComponentKey, config?: AppConfig): LLMConfig[] {
    const cfg = config ?? loadConfig();
    const routingValue = cfg.llmRouting[component];
    if (!routingValue) {
        // 未配置路由：fallback 到第一个 profile
        const fallback = Object.keys(cfg.llmProfiles)[0];
        console.warn(`[Config] llm_routing.${component} not configured, using profile "${fallback}"`);
        return [cfg.llmProfiles[fallback] ?? DEFAULT_LLM];
    }
    const names = Array.isArray(routingValue) ? routingValue : [routingValue];
    return names.map(n => resolveLLMProfile(n, cfg));
}

/**
 * 获取组件的 LLM 请求超时（毫秒）。
 * 优先返回 llmRouting.timeouts[component]，未设置则返回 undefined（由调用方使用默认值）。
 */
export function resolveComponentTimeout(component: RoutingComponentKey, config?: AppConfig): number | undefined {
    const cfg = config ?? loadConfig();
    const direct = cfg.llmRouting.timeouts?.[component];
    if (direct != null) return direct;
    // 兼容旧配置：recording_cluster / recording_triage 可 fallback 到 recording
    if (component === 'recording_cluster' || component === 'recording_triage') {
        return cfg.llmRouting.timeouts?.['recording' as keyof typeof cfg.llmRouting.timeouts];
    }
    return undefined;
}

/**
 * 获取生效的 embedding 配置：embedding.enabled=false 时返回 undefined（关键词召回，不写向量、不打 embedding API）。
 * 单一闸口——所有调用方（main / cli）都经此判定，避免各处自行决定是否启用而漂移。
 */
export function resolveEmbeddingConfig(config?: AppConfig): EmbeddingConfig | undefined {
    const cfg = config ?? loadConfig();
    return cfg.embedding?.enabled ? cfg.embedding : undefined;
}

export function clearConfigCache(): void {
    _cached = null;
    // Pool 实例与配置绑定，配置变更时需同步清理以保证新 pool 生效
    clearAllPools();
}

// ─── Embedding 配置解析 ───

function parseEmbeddingConfig(fileConfig: Record<string, unknown>): EmbeddingConfig {
    const raw = (fileConfig.embedding ?? {}) as Record<string, unknown>;

    // 稳健布尔解析：YAML 原生 true/false 直接用；字符串 true/yes/on/1 视为开；其余/缺省回退默认（不 fail-open）。
    const rawEnabled = raw.enabled;
    const enabled = typeof rawEnabled === "boolean" ? rawEnabled
        : typeof rawEnabled === "number" ? rawEnabled !== 0
        : typeof rawEnabled === "string" ? ["true", "yes", "on", "1", "enabled"].includes(rawEnabled.trim().toLowerCase())
        : DEFAULT_EMBEDDING.enabled;

    const result: EmbeddingConfig = {
        enabled,
        provider: (str(raw.provider) as "openai" | "local") ?? DEFAULT_EMBEDDING.provider,
        baseUrl: str(raw.base_url) ?? DEFAULT_EMBEDDING.baseUrl,
        apiKey: str(raw.api_key) ?? DEFAULT_EMBEDDING.apiKey,
        model: str(raw.model) ?? DEFAULT_EMBEDDING.model,
        dimensions: raw.dimensions != null ? num(raw.dimensions, DEFAULT_EMBEDDING.dimensions) : DEFAULT_EMBEDDING.dimensions,
        similarityMetric: (str(raw.similarity_metric) as SimilarityMetric) ?? DEFAULT_EMBEDDING.similarityMetric,
    };

    // provider=openai 且 dimensions 未显式配置 → 用 1536（OpenAI 默认）
    if (result.provider === "openai" && raw.dimensions == null) {
        result.dimensions = 1536;
    }

    return result;
}

// ─── Dashboard 配置解析 ───

function parseDashboardConfig(fileConfig: Record<string, unknown>): DashboardExternalConfig | undefined {
    const raw = fileConfig.dashboard as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    return {
        enabled: raw.enabled != null ? Boolean(raw.enabled) : undefined,
        host: str(raw.host),
        port: raw.port != null ? num(raw.port, 6767) : undefined,
        token: str(raw.token),
    };
}

// ─── Metrics 配置解析 ───

function parseMetricsConfig(fileConfig: Record<string, unknown>): MetricsConfig | undefined {
    const raw = fileConfig.metrics as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    return {
        enabled: raw.enabled != null ? Boolean(raw.enabled) : undefined,
        host: str(raw.host),
        port: raw.port != null ? num(raw.port, 9091) : undefined,
        path: str(raw.path),
    };
}

function parseChatFilterConfig(fileConfig: Record<string, unknown>): ChatFilterConfig | undefined {
    const raw = (fileConfig.chat_filter ?? fileConfig.chatFilter) as Record<string, unknown> | undefined;
    if (raw && typeof raw === "object") {
        const mode = str(raw.mode);
        const chatIdsRaw = raw.chat_ids ?? raw.chatIds;
        const userIdsRaw = raw.user_ids ?? raw.userIds;
        const allowedChatIdsRaw = raw.allowed_chat_ids ?? raw.allowedChatIds;
        return {
            enabled: raw.enabled != null ? Boolean(raw.enabled) : undefined,
            mode: mode === "whitelist" ? "whitelist" : mode === "blacklist" ? "blacklist" : undefined,
            chatIds: stringList(chatIdsRaw),
            userIds: stringList(userIdsRaw),
            allowedChatIds: stringList(allowedChatIdsRaw),
        };
    }

    return migrateLegacyWhitelists(fileConfig);
}

function stringList(value: unknown): string[] | undefined {
    return Array.isArray(value)
        ? value.map(item => String(item).trim()).filter(Boolean)
        : undefined;
}

/** Convert adapter-local allowlists into one global whitelist on load. */
function migrateLegacyWhitelists(fileConfig: Record<string, unknown>): ChatFilterConfig | undefined {
    const telegram = (fileConfig.telegram ?? {}) as Record<string, unknown>;
    const feishu = (fileConfig.feishu ?? {}) as Record<string, unknown>;
    const discord = (fileConfig.discord ?? {}) as Record<string, unknown>;
    const onebot = (fileConfig.onebot ?? {}) as Record<string, unknown>;
    const telegramWhitelist = telegram.whitelist as Record<string, unknown> | undefined;
    const onebotWhitelist = onebot.whitelist as Record<string, unknown> | undefined;
    const hasTelegramWhitelist = telegramWhitelist?.enabled === true;
    const hasOneBotWhitelist = onebotWhitelist?.enabled === true;

    if (!hasTelegramWhitelist && !hasOneBotWhitelist) return undefined;

    const chatIds: string[] = [];
    const add = (value: string) => {
        if (value && !chatIds.includes(value)) chatIds.push(value);
    };
    const prefixed = (platform: string, value: unknown) => {
        const id = String(value).trim();
        return id.startsWith(`${platform}:`) ? id : `${platform}:${id}`;
    };

    if (Object.keys(telegram).length > 0) {
        if (hasTelegramWhitelist) {
            for (const id of stringList(telegramWhitelist?.groups) ?? []) add(prefixed("telegram", id));
            for (const id of stringList(telegramWhitelist?.users) ?? []) add(prefixed("telegram", id));
        } else {
            add("telegram:*");
        }
    }

    if (Object.keys(onebot).length > 0) {
        if (hasOneBotWhitelist) {
            for (const rawId of stringList(onebotWhitelist?.groups) ?? []) {
                const id = String(rawId).replace(/^onebot:/, "").replace(/^group:/, "");
                add(`onebot:group:${id}`);
            }
            for (const rawId of stringList(onebotWhitelist?.users) ?? []) {
                const id = String(rawId).replace(/^onebot:/, "").replace(/^private:/, "");
                add(`onebot:private:${id}`);
            }
        } else {
            add("onebot:*");
        }
    }

    if (Object.keys(discord).length > 0) add("discord:*");
    if (typeof feishu.app_id === "string" && feishu.app_id.trim()
        && typeof feishu.app_secret === "string" && feishu.app_secret.trim()) add("feishu:*");

    return { enabled: true, mode: "whitelist", chatIds, userIds: [] };
}

function parseFeishuConfig(value: unknown, runtime = false): FeishuConfig | undefined {
    if (value == null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error("feishu must be an object or null");
    }
    const raw = value as Record<string, unknown>;
    const idKey = runtime ? "appId" : "app_id";
    const secretKey = runtime ? "appSecret" : "app_secret";
    for (const key of [idKey, secretKey]) {
        if (raw[key] != null && typeof raw[key] !== "string") {
            throw new Error(`feishu.${key} must be a string`);
        }
    }
    if (raw.domain !== undefined && raw.domain !== "feishu" && raw.domain !== "lark") {
        throw new Error('feishu.domain must be "feishu" or "lark"');
    }
    const appId = (raw[idKey] as string | undefined)?.trim() ?? "";
    const appSecret = (raw[secretKey] as string | undefined)?.trim() ?? "";
    if (!appId && !appSecret) return undefined;
    if (!appId || !appSecret) {
        throw new Error(`feishu.${idKey} and feishu.${secretKey} must both be non-empty`);
    }
    if (!FEISHU_APP_ID_PATTERN.test(appId)) {
        throw new Error(`feishu.${idKey} must match cli_ followed by 16 hexadecimal characters`);
    }
    return {
        appId,
        appSecret,
        ...(raw.domain !== undefined ? { domain: raw.domain as FeishuConfig["domain"] } : {}),
    };
}

function parseBackfillConfig(fileConfig: Record<string, unknown>): BackfillConfig | undefined {
    const raw = (fileConfig.backfill ?? fileConfig.offline_backfill) as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const positive = (value: unknown): number | undefined => {
        if (value == null) return undefined;
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
    };
    return {
        enabled: raw.enabled != null ? Boolean(raw.enabled) : undefined,
        maxMessagesPerChat: positive(raw.max_messages_per_chat ?? raw.maxMessagesPerChat),
        maxChats: positive(raw.max_chats ?? raw.maxChats),
        maxAgeMinutes: positive(raw.max_age_minutes ?? raw.maxAgeMinutes),
        delayMs: positive(raw.delay_ms ?? raw.delayMs),
        downloadMedia: (raw.download_media ?? raw.downloadMedia) != null
            ? Boolean(raw.download_media ?? raw.downloadMedia)
            : undefined,
    };
}

function parseEmergencyBlockConfig(fileConfig: Record<string, unknown>): EmergencyBlockConfig | undefined {
    const raw = (fileConfig.emergency_block ?? fileConfig.emergencyBlock) as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const message = str(raw.message);
    if (message == null) return undefined;
    return { message };
}

// ─── MCP Servers 预配置解析 ───

function parseMcpServersConfig(fileConfig: Record<string, unknown>): McpServerPreConfig[] | undefined {
    const raw = fileConfig.mcp_servers;
    if (!Array.isArray(raw) || raw.length === 0) return undefined;

    return raw
        .filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
        .map((item) => {
            const cfg: McpServerPreConfig = {
                name: str(item.name) ?? "unnamed",
                transport: (str(item.transport) as "stdio" | "streamable-http" | undefined),
                command: str(item.command) ?? undefined,
                args: Array.isArray(item.args)
                    ? (item.args as unknown[]).map(String)
                    : undefined,
                env: item.env != null && typeof item.env === "object"
                    ? Object.fromEntries(
                          Object.entries(item.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])
                      )
                    : undefined,
                url: str(item.url) ?? undefined,
                headers: item.headers != null && typeof item.headers === "object"
                    ? Object.fromEntries(
                          Object.entries(item.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)])
                      )
                    : undefined,
                autoConnect: item.auto_connect != null ? Boolean(item.auto_connect) : undefined,
            };
            return cfg;
        })
        .filter((cfg) => Boolean(cfg.url || cfg.command));
}

// ─── Subagent 配置解析 ───

function parseSubagentConfig(fileConfig: Record<string, unknown>): SubagentExternalConfig | undefined {
    const raw = fileConfig.subagent as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;

    const rawStick = (raw.stickiness ?? {}) as Record<string, unknown>;
    const rawStickT = (raw.stickiness_thresholds ?? {}) as Record<string, unknown>;
    const rawUpgrade = (rawStickT.upgrade ?? {}) as Record<string, unknown>;
    const rawDowngrade = (rawStickT.downgrade ?? {}) as Record<string, unknown>;
    const rawAQ = (raw.attention_queue ?? {}) as Record<string, unknown>;
    const rawObs = (raw.observer ?? {}) as Record<string, unknown>;
    const rawML = (raw.main_loop ?? {}) as Record<string, unknown>;
    const rawDec = (raw.decision ?? {}) as Record<string, unknown>;
    const rawGS = (raw.global_state ?? {}) as Record<string, unknown>;
    const rawCA = (raw.code_act ?? {}) as Record<string, unknown>;
    const rawCD = (raw.cosine_decay ?? {}) as Record<string, unknown>;
    const rawMH = (raw.meta_history ?? {}) as Record<string, unknown>;
    const rawSched = (raw.scheduler ?? {}) as Record<string, unknown>;

    // Parse stickiness levels
    const stickinessDefaults: SubagentExternalConfig["stickiness"] = {};
    for (const level of ["CORE", "FAMILIAR", "ACQUAINTANCE", "STRANGER"]) {
        const lv = rawStick[level] as Record<string, unknown> | undefined;
        if (lv && typeof lv === "object") {
            stickinessDefaults[level] = {
                priorityMultiplier: lv.priority_multiplier != null ? num(lv.priority_multiplier, 1) : undefined,
                depthCyclePeriod: lv.depth_cycle_period != null ? num(lv.depth_cycle_period, 20) : undefined,
            };
        }
    }

    return {
        maxSandboxInstances: raw.max_sandbox_instances != null ? num(raw.max_sandbox_instances, 5) : undefined,
        sandboxIdleTimeout: raw.sandbox_idle_timeout != null ? num(raw.sandbox_idle_timeout, 600000) : undefined,
        pollInterval: raw.poll_interval != null ? num(raw.poll_interval, 5000) : undefined,
        alertEngagementThreshold: raw.alert_engagement_threshold != null ? num(raw.alert_engagement_threshold, 60) : undefined,
        postTaskWindowMs: raw.post_task_window_ms != null ? num(raw.post_task_window_ms, 120000) : undefined,
        postTaskFollowUpImageRecognition: raw.post_task_followup_image_recognition != null ? Boolean(raw.post_task_followup_image_recognition) : undefined,
        restrictAdapterWritesToBoundChat: raw.restrict_adapter_writes_to_bound_chat != null ? Boolean(raw.restrict_adapter_writes_to_bound_chat) : undefined,
        deduplicateSentMessages: raw.deduplicate_sent_messages != null ? Boolean(raw.deduplicate_sent_messages) : undefined,
        bannedWords: Array.isArray(raw.banned_words) ? (raw.banned_words as unknown[]).map(String) : undefined,
        cosineDecay: Object.keys(rawCD).length > 0 ? {
            defaultCyclePeriod: rawCD.default_cycle_period != null ? num(rawCD.default_cycle_period, 20) : undefined,
        } : undefined,
        stickiness: Object.keys(stickinessDefaults).length > 0 ? stickinessDefaults : undefined,
        stickinessThresholds: Object.keys(rawStickT).length > 0 ? {
            upgrade: Object.keys(rawUpgrade).length > 0 ? {
                strangerToAcquaintance: rawUpgrade.stranger_to_acquaintance != null ? num(rawUpgrade.stranger_to_acquaintance, 5) : undefined,
                acquaintanceToFamiliar: rawUpgrade.acquaintance_to_familiar != null ? num(rawUpgrade.acquaintance_to_familiar, 20) : undefined,
                familiarToCore: rawUpgrade.familiar_to_core != null ? num(rawUpgrade.familiar_to_core, 50) : undefined,
            } : undefined,
            downgrade: Object.keys(rawDowngrade).length > 0 ? {
                coreToFamiliar: rawDowngrade.core_to_familiar != null ? num(rawDowngrade.core_to_familiar, 14) : undefined,
                familiarToAcquaintance: rawDowngrade.familiar_to_acquaintance != null ? num(rawDowngrade.familiar_to_acquaintance, 30) : undefined,
                acquaintanceToStranger: rawDowngrade.acquaintance_to_stranger != null ? num(rawDowngrade.acquaintance_to_stranger, 60) : undefined,
            } : undefined,
        } : undefined,
        attentionQueue: Object.keys(rawAQ).length > 0 ? {
            timeDecayPerSecond: rawAQ.time_decay_per_second != null ? num(rawAQ.time_decay_per_second, 0.001) : undefined,
            maxSize: rawAQ.max_size != null ? num(rawAQ.max_size, 100) : undefined,
        } : undefined,
        observer: Object.keys(rawObs).length > 0 ? {
            engagementWindowMs: rawObs.engagement_window_ms != null ? num(rawObs.engagement_window_ms, 300000) : undefined,
        } : undefined,
        decision: Object.keys(rawDec).length > 0 ? {
            batchThreshold: rawDec.batch_threshold != null ? num(rawDec.batch_threshold, 50) : undefined,
            noneThreshold: rawDec.none_threshold != null ? num(rawDec.none_threshold, 10) : undefined,
            batchMessageThreshold: rawDec.batch_message_threshold != null ? num(rawDec.batch_message_threshold, 10) : undefined,
        } : undefined,
        globalState: Object.keys(rawGS).length > 0 ? {
            autoSaveInterval: rawGS.auto_save_interval != null ? num(rawGS.auto_save_interval, 30000) : undefined,
        } : undefined,
        codeAct: Object.keys(rawCA).length > 0 ? {
            maxExecutionTimeMs: rawCA.max_execution_time_ms != null ? num(rawCA.max_execution_time_ms, 60000) : undefined,
            maxSessionMessages: rawCA.max_session_messages != null ? num(rawCA.max_session_messages, 100) : undefined,
            maxTurns: rawCA.max_turns != null ? num(rawCA.max_turns, 30) : undefined,
        } : undefined,
        metaHistory: Object.keys(rawMH).length > 0 ? {
            softCharLimit: rawMH.soft_char_limit != null ? num(rawMH.soft_char_limit, 18000) : undefined,
            trimTargetChars: rawMH.trim_target_chars != null ? num(rawMH.trim_target_chars, 10000) : undefined,
            minMessages: rawMH.min_messages != null ? num(rawMH.min_messages, 8) : undefined,
            hardMessageLimit: rawMH.hard_message_limit != null ? num(rawMH.hard_message_limit, 48) : undefined,
            trimTargetMessages: rawMH.trim_target_messages != null ? num(rawMH.trim_target_messages, 32) : undefined,
        } : undefined,
        scheduler: Object.keys(rawSched).length > 0 ? {
            maxReminders: rawSched.max_reminders != null ? num(rawSched.max_reminders, 10) : undefined,
            maxCrons: rawSched.max_crons != null ? num(rawSched.max_crons, 10) : undefined,
        } : undefined,
        baseSkills: Array.isArray(raw.base_skills) ? (raw.base_skills as string[]) : undefined,
    };
}

// ─── Vision 配置解析 ───

function parseVisionConfig(fileConfig: Record<string, unknown>): VisionConfig | undefined {
    const raw = fileConfig.vision as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    return {
        attendMode: (str(raw.attend_mode) as VisionConfig["attendMode"]) ?? undefined,
        maxImageSize: raw.max_image_size != null ? num(raw.max_image_size, 1024) : undefined,
        maxImagesPerContext: raw.max_images_per_context != null ? num(raw.max_images_per_context, 3) : undefined,
        stickerMode: (str(raw.sticker_mode) as VisionConfig["stickerMode"]) ?? undefined,
        maxMediaDownloadSize: raw.max_media_download_size != null ? num(raw.max_media_download_size, 20) : undefined,
        mediaRetentionDays: raw.media_retention_days != null ? num(raw.media_retention_days, 3) : undefined,
        stickerSendingMode: (str(raw.sticker_sending_mode) as VisionConfig["stickerSendingMode"]) ?? undefined,
        newStickerDefault: (str(raw.new_sticker_default) as VisionConfig["newStickerDefault"]) ?? undefined,
        animatedStickerFrames: raw.animated_sticker_frames != null ? num(raw.animated_sticker_frames, 3) : undefined,
        stickerStealingEnabled: raw.sticker_stealing_enabled != null ? !!raw.sticker_stealing_enabled : undefined,
        stickerStealingMinFrequency: raw.sticker_stealing_min_frequency != null ? num(raw.sticker_stealing_min_frequency, 3) : undefined,
        stickerStealingIntervalMin: raw.sticker_stealing_interval_min != null ? num(raw.sticker_stealing_interval_min, 10) : undefined,
        catalogRetentionDays: raw.catalog_retention_days != null ? num(raw.catalog_retention_days, 30) : undefined,
    };
}

// ─── Recording Pipeline 配置解析 ───

function parseRecordingPipelineConfig(fileConfig: Record<string, unknown>): RecordingPipelineConfig | undefined {
    const raw = fileConfig.recording_pipeline as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    return {
        minFlushSize: raw.min_flush_size != null ? num(raw.min_flush_size, 10) : undefined,
        normalThreshold: raw.normal_threshold != null ? num(raw.normal_threshold, 50) : undefined,
        eagerThreshold: raw.eager_threshold != null ? num(raw.eager_threshold, 15) : undefined,
        normalSilenceMs: raw.normal_silence_ms != null ? num(raw.normal_silence_ms, 120000) : undefined,
        eagerSilenceMs: raw.eager_silence_ms != null ? num(raw.eager_silence_ms, 30000) : undefined,
        maxFlushBatch: raw.max_flush_batch != null ? num(raw.max_flush_batch, 120) : undefined,
        maxBufferSize: raw.max_buffer_size != null ? num(raw.max_buffer_size, 1000) : undefined,
    };
}

// ─── Grounding 配置解析 ───

function parsePrivacyConfig(fileConfig: Record<string, unknown>): PrivacyConfig {
    const raw = (fileConfig.privacy && typeof fileConfig.privacy === "object")
        ? fileConfig.privacy as Record<string, unknown>
        : {};
    const enforceRaw = str(raw.enforce);
    const enforce: PrivacyConfig["enforce"] =
        enforceRaw === "warn" || enforceRaw === "off" || enforceRaw === "block"
            ? enforceRaw
            : DEFAULT_PRIVACY.enforce;

    const explicit = Array.isArray(raw.sensitive_chats) ? (raw.sensitive_chats as unknown[]).map(String) : [];
    const sensitiveChats = [...new Set(explicit)];

    // 健壮布尔解析：识别 YAML/字符串的真/假写法；无法识别（含空串）回退默认，绝不 fail-open 成 true。
    // （yaml@2 不会把 off/yes/no 当布尔，会留成字符串，故必须显式覆盖。）
    const parseBool = (v: unknown, dflt: boolean): boolean => {
        if (v == null) return dflt;
        if (typeof v === "boolean") return v;
        if (typeof v === "number") return v !== 0;
        const s = String(v).trim().toLowerCase();
        if (["false", "no", "off", "0", "n", "disabled"].includes(s)) return false;
        if (["true", "yes", "on", "1", "y", "enabled"].includes(s)) return true;
        return dflt;
    };

    return {
        sensitiveChats,
        dmAutoPrivate: parseBool(raw.dm_auto_private, DEFAULT_PRIVACY.dmAutoPrivate),
        allowLlmMarkSensitive: parseBool(raw.allow_llm_mark_sensitive, DEFAULT_PRIVACY.allowLlmMarkSensitive),
        enforce,
    };
}

function parseGroundingConfig(fileConfig: Record<string, unknown>): GroundingConfig | undefined {
    const raw = fileConfig.grounding as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const provider = str(raw.provider) as "google" | "grok" | undefined;
    const apiKey = str(raw.api_key);
    if (!provider || !apiKey) return undefined;
    return {
        provider,
        apiKey,
        baseUrl: str(raw.base_url),
        model: str(raw.model),
    };
}

// ─── Rate Limiting 配置解析 ───

function parseRateLimitingConfig(fileConfig: Record<string, unknown>): import("./llm-rate-limiter.js").RateLimitConfig | undefined {
    const raw = fileConfig.rate_limiting as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const perProfileRaw = (raw.per_profile ?? {}) as Record<string, Record<string, unknown>>;
    const perProfile: Record<string, { maxConcurrency?: number; requestsPerMinute?: number; requestsPerHour?: number }> = {};
    for (const [name, val] of Object.entries(perProfileRaw)) {
        if (typeof val === "object" && val !== null) {
            perProfile[name] = {
                maxConcurrency: val.max_concurrency != null ? num(val.max_concurrency, 0) : undefined,
                requestsPerMinute: val.requests_per_minute != null ? num(val.requests_per_minute, 0) : undefined,
                requestsPerHour: val.requests_per_hour != null ? num(val.requests_per_hour, 0) : undefined,
            };
        }
    }
    return {
        enabled: raw.enabled === true,
        maxConcurrency: num(raw.max_concurrency, 0),
        requestsPerMinute: num(raw.requests_per_minute, 0),
        requestsPerHour: num(raw.requests_per_hour, 0),
        perProfile: Object.keys(perProfile).length > 0 ? perProfile : undefined,
    };
}

function parseBackgroundAgentConfig(fileConfig: Record<string, unknown>): AppConfig["backgroundAgent"] {
    const raw = fileConfig.background_agent as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const harnessStr = str(raw.harness);
    const harness = harnessStr === "claude-code" ? "claude-code" as const
        : harnessStr === "codex" ? "codex" as const
        : harnessStr === "copilot" ? "copilot" as const
        : undefined;
    return {
        enabled: raw.enabled !== false,
        mcpPort: raw.mcp_port != null ? num(raw.mcp_port, 3100) : undefined,
        mcpToken: str(raw.mcp_token) ?? undefined,
        harness,
        claudeCodePath: str(raw.claude_code_path) ?? undefined,
        codexPath: str(raw.codex_path) ?? undefined,
        copilotPath: str(raw.copilot_path) ?? undefined,
        harnessModel: str(raw.harness_model) ?? str(raw.claude_model) ?? undefined,
        claudeModel: str(raw.claude_model) ?? undefined,
        schedule: str(raw.schedule) ?? undefined,
        minIntervalHours: raw.min_interval_hours != null ? num(raw.min_interval_hours, 6) : undefined,
        idleMinIntervalHours: raw.idle_min_interval_hours != null ? num(raw.idle_min_interval_hours, 2) : undefined,
        maxBudgetUsd: raw.max_budget_usd != null ? num(raw.max_budget_usd, 5) : undefined,
        extraArgs: Array.isArray(raw.extra_args) ? (raw.extra_args as unknown[]).map(String) : undefined,
    };
}

// ─── 环境变量配置解析 ───

function parseEnvVars(fileConfig: Record<string, unknown>): EnvironmentVariable[] | undefined {
    const raw = fileConfig.env_vars as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const VALID_SCOPES = new Set(["both", "host", "sandbox"]);
    const result: EnvironmentVariable[] = [];
    for (const item of raw) {
        const key = str(item.key);
        const value = str(item.value);
        const scope = str(item.scope) ?? "both";
        if (!key) continue; // key 是必需的
        if (!VALID_SCOPES.has(scope)) continue;
        result.push({ key, value: value ?? "", scope: scope as EnvironmentVariable["scope"] });
    }
    return result.length > 0 ? result : undefined;
}

// ─── 内部辅助 ───

function parseLLMProfile(raw: Record<string, unknown>): LLMConfig {
    const rawPricing = raw.pricing as Record<string, unknown> | undefined;
    let pricing: LLMConfig["pricing"] = undefined;
    if (rawPricing && typeof rawPricing === "object" && rawPricing.input != null && rawPricing.output != null) {
        pricing = {
            input: num(rawPricing.input, 0),
            output: num(rawPricing.output, 0),
            cachedInput: rawPricing.cached_input != null ? num(rawPricing.cached_input, 0) : undefined,
            cacheCreation: rawPricing.cache_creation != null ? num(rawPricing.cache_creation, 0) : undefined,
        };
    }

    // 解析 pool 配置
    let pool: PoolConfig | undefined = undefined;
    const rawPool = raw.pool as Record<string, unknown> | undefined;
    if (rawPool && typeof rawPool === "object") {
        const rawKeys = rawPool.keys as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(rawKeys) && rawKeys.length > 0) {
            const members: PoolMemberConfig[] = rawKeys.map(k => ({
                apiKey: str(k.api_key) ?? "",
                baseUrl: str(k.base_url),
                weight: k.weight != null ? num(k.weight, 1) : undefined,
            })).filter(m => m.apiKey.length > 0);
            if (members.length > 0) {
                const VALID_STRATEGIES = new Set(["round_robin", "least_pending", "random"]);
                const rawStrategy = str(rawPool.strategy) ?? "round_robin";
                const strategy = VALID_STRATEGIES.has(rawStrategy)
                    ? rawStrategy as PoolStrategy
                    : (() => {
                        console.warn(`[Config] pool.strategy "${rawStrategy}" 无效，使用 round_robin`);
                        return "round_robin" as PoolStrategy;
                    })();
                pool = {
                    strategy,
                    members,
                };
            }
        }
    }

    // 解析 vertex_credentials（JSON 对象，直接保存在 config.yaml 原文中）
    let vertexCredentials: Record<string, unknown> | undefined;
    if (raw.vertex_credentials && typeof raw.vertex_credentials === "object") {
        vertexCredentials = raw.vertex_credentials as Record<string, unknown>;
    }

    return {
        provider: (str(raw.provider) as "anthropic" | "openai" | "openai_responses" | "google") ?? DEFAULT_LLM.provider,
        baseUrl: str(raw.base_url) ?? DEFAULT_LLM.baseUrl,
        apiKey: str(raw.api_key) ?? DEFAULT_LLM.apiKey,
        model: str(raw.model) ?? DEFAULT_LLM.model,
        temperature: num(raw.temperature, DEFAULT_LLM.temperature),
        omit_temperature: Boolean(raw.omit_temperature ?? DEFAULT_LLM.omit_temperature),
        omit_stop_sequence: Boolean(raw.omit_stop_sequence ?? DEFAULT_LLM.omit_stop_sequence),
        maxTokens: num(raw.max_tokens, DEFAULT_LLM.maxTokens),
        maxContextTokens: raw.max_context_tokens != null ? num(raw.max_context_tokens, 0) : undefined,
        thinkingLevel: str(raw.thinking_level),
        vision: raw.vision === true ? true : undefined,
        supportsPrefill: raw.supports_prefill === false ? false : undefined,
        pricing,
        pool,
        vertexProject: str(raw.vertex_project),
        vertexRegion: str(raw.vertex_region),
        vertexCredentials,
        extraBody: (raw.extra_body && typeof raw.extra_body === "object" && !Array.isArray(raw.extra_body))
            ? raw.extra_body as Record<string, unknown>
            : undefined,
        customHeaders: (raw.custom_headers && typeof raw.custom_headers === "object" && !Array.isArray(raw.custom_headers))
            ? Object.fromEntries(Object.entries(raw.custom_headers).map(([k, v]) => [k, String(v)]))
            : undefined,
        errorContentPatterns: (Array.isArray(raw.error_content_patterns) && raw.error_content_patterns.length > 0)
            ? raw.error_content_patterns.map(String)
            : undefined,
        chatRequestMode: raw.chat_request_mode === "stream" ? "stream"
            : raw.chat_request_mode === "non_stream" ? "non_stream" : undefined,
        responsesRequestMode: (str(raw.responses_request_mode) as "stream" | "non_stream" | "websocket" | undefined),
        omit_max_output_tokens: Boolean(raw.omit_max_output_tokens),
        replyPrompt: str(raw.reply_prompt),
    };
}

function str(val: unknown): string | undefined {
    if (val === undefined || val === null || val === "") return undefined;
    return String(val);
}

function num(val: unknown, fallback: number): number {
    if (val === undefined || val === null) return fallback;
    const n = Number(val);
    return isNaN(n) ? fallback : n;
}

/** 解析 routing 值：支持字符串或字符串数组，未配置返回 undefined */
function parseRoutingValue(val: unknown): string | string[] | undefined {
    if (val === undefined || val === null) return undefined;
    if (Array.isArray(val)) return val.map(String);
    return str(val);
}

/** 解析 humanized_delay 配置 */
function parseHumanizedDelay(fileTG: Record<string, unknown>): TelegramConfig["humanizedDelay"] {
    const raw = fileTG.humanized_delay as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    return {
        enabled: raw.enabled !== false,
        msPerChar: raw.ms_per_char != null ? num(raw.ms_per_char, 50) : 50,
        minDelay: raw.min_delay != null ? num(raw.min_delay, 500) : 500,
        maxDelay: raw.max_delay != null ? num(raw.max_delay, 5000) : 5000,
    };
}

function parseTelegramWhitelist(fileTG: Record<string, unknown>): TelegramWhitelistConfig | undefined {
    const raw = fileTG.whitelist as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const groups = Array.isArray(raw.groups)
        ? (raw.groups as unknown[]).map(x => String(x).trim()).filter(Boolean)
        : [];
    const users = Array.isArray(raw.users)
        ? (raw.users as unknown[]).map(x => String(x).trim()).filter(Boolean)
        : [];
    return {
        enabled: raw.enabled === true,
        groups,
        users,
    };
}

function parseTelegramPrewarm(fileTG: Record<string, unknown>): TelegramConfig["prewarm"] | undefined {
    const raw = fileTG.prewarm as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const groups = Array.isArray(raw.groups)
        ? (raw.groups as unknown[]).map(x => String(x).trim()).filter(Boolean)
        : [];
    return groups.length > 0 ? { groups } : undefined;
}

function parseOneBotWhitelist(fileOB: Record<string, unknown>): OneBotConfig["whitelist"] | undefined {
    const raw = fileOB.whitelist as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    const groups = Array.isArray(raw.groups)
        ? (raw.groups as unknown[]).map(x => String(x).trim()).filter(Boolean)
        : [];
    const users = Array.isArray(raw.users)
        ? (raw.users as unknown[]).map(x => String(x).trim()).filter(Boolean)
        : [];
    return { enabled: raw.enabled === true, groups, users };
}

function parseOneBotHumanizedDelay(fileOB: Record<string, unknown>): OneBotConfig["humanizedDelay"] | undefined {
    const raw = fileOB.humanized_delay as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object") return undefined;
    return {
        enabled: raw.enabled === true,
        msPerChar: typeof raw.ms_per_char === "number" ? raw.ms_per_char : 50,
        minDelay: typeof raw.min_delay === "number" ? raw.min_delay : 500,
        maxDelay: typeof raw.max_delay === "number" ? raw.max_delay : 5000,
    };
}

// ─── 序列化 + 验证（Dashboard Config Editor 用） ───

/** 将 AppConfig 序列化为 YAML 格式的对象（snake_case keys） */
export function serializeConfigToObject(config: AppConfig): Record<string, unknown> {
    const obj: Record<string, unknown> = {};

    // llm_profiles
    const profiles: Record<string, unknown> = {};
    for (const [name, p] of Object.entries(config.llmProfiles)) {
        const entry: Record<string, unknown> = {
            provider: p.provider,
            base_url: p.baseUrl,
            api_key: p.apiKey,
            model: p.model,
            temperature: p.temperature,
            max_tokens: p.maxTokens,
        };
        if (p.maxContextTokens != null) entry.max_context_tokens = p.maxContextTokens;
        if (p.thinkingLevel != null) entry.thinking_level = p.thinkingLevel;
        if (p.vision === true) entry.vision = true;
        if (p.vertexProject) entry.vertex_project = p.vertexProject;
        if (p.vertexRegion) entry.vertex_region = p.vertexRegion;
        if (p.vertexCredentials) entry.vertex_credentials = p.vertexCredentials;
        if (p.extraBody && Object.keys(p.extraBody).length > 0) entry.extra_body = p.extraBody;
        if (p.customHeaders && Object.keys(p.customHeaders).length > 0) entry.custom_headers = p.customHeaders;
        if (p.errorContentPatterns && p.errorContentPatterns.length > 0) entry.error_content_patterns = p.errorContentPatterns;
        if (p.chatRequestMode) entry.chat_request_mode = p.chatRequestMode;
        if (p.responsesRequestMode) entry.responses_request_mode = p.responsesRequestMode;
        if (p.omit_max_output_tokens === true) entry.omit_max_output_tokens = true;
        if (p.replyPrompt) entry.reply_prompt = p.replyPrompt;
        if (p.supportsPrefill === false) entry.supports_prefill = false;
        if (p.omit_temperature === true) entry.omit_temperature = true;
        if (p.omit_stop_sequence === true) entry.omit_stop_sequence = true;
        if (p.pricing) {
            const pricing: Record<string, unknown> = {
                input: p.pricing.input,
                output: p.pricing.output,
            };
            if (p.pricing.cachedInput != null) pricing.cached_input = p.pricing.cachedInput;
            if (p.pricing.cacheCreation != null) pricing.cache_creation = p.pricing.cacheCreation;
            entry.pricing = pricing;
        }
        if (p.pool) {
            entry.pool = {
                strategy: p.pool.strategy,
                keys: p.pool.members.map(m => {
                    const k: Record<string, unknown> = { api_key: m.apiKey };
                    if (m.baseUrl) k.base_url = m.baseUrl;
                    if (m.weight != null && m.weight !== 1) k.weight = m.weight;
                    return k;
                }),
            };
        }
        profiles[name] = entry;
    }
    obj.llm_profiles = profiles;

    // llm_routing
    const routing: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(config.llmRouting)) {
        if (key === 'timeouts') continue; // timeouts 单独处理
        if (val != null) routing[key] = val;
    }
    if (config.llmRouting.timeouts && Object.keys(config.llmRouting.timeouts).length > 0) {
        routing.timeouts = { ...config.llmRouting.timeouts };
    }
    obj.llm_routing = routing;

    // persona
    obj.persona = { name: config.persona.name, description: config.persona.description };

    // timezone
    if (config.timezone) obj.timezone = config.timezone;

    // notification
    obj.notification = { mention_keywords: config.notification.mentionKeywords };

    // telegram
    if (config.telegram) {
        const tg: Record<string, unknown> = {
            mode: config.telegram.mode,
            bot_token: config.telegram.botToken,
            api_id: config.telegram.apiId,
            api_hash: config.telegram.apiHash,
            phone: config.telegram.phone,
        };
        if (config.telegram.humanizedDelay) {
            tg.humanized_delay = {
                enabled: config.telegram.humanizedDelay.enabled,
                ms_per_char: config.telegram.humanizedDelay.msPerChar,
                min_delay: config.telegram.humanizedDelay.minDelay,
                max_delay: config.telegram.humanizedDelay.maxDelay,
            };
        }
        if (config.telegram.whitelist && !config.chatFilter) {
            tg.whitelist = {
                enabled: config.telegram.whitelist.enabled,
                groups: config.telegram.whitelist.groups,
                users: config.telegram.whitelist.users,
            };
        }
        const prewarmGroups = config.telegram.prewarm?.groups
            ?? (config.chatFilter && config.telegram.whitelist?.enabled
                ? config.telegram.whitelist.groups
                : undefined);
        if (prewarmGroups?.length) {
            tg.prewarm = { groups: prewarmGroups };
        }
        obj.telegram = tg;
    }

    const feishu = parseFeishuConfig(config.feishu, true);
    if (feishu) {
        obj.feishu = {
            app_id: feishu.appId,
            app_secret: feishu.appSecret,
            ...(feishu.domain !== undefined ? { domain: feishu.domain } : {}),
        };
    }

    // discord
    if (config.discord) {
        const dc: Record<string, unknown> = {
            bot_token: config.discord.botToken,
        };
        if (config.discord.applicationId) dc.application_id = config.discord.applicationId;
        obj.discord = dc;
    }

    // onebot
    if (config.onebot) {
        const ob: Record<string, unknown> = {
            ws_url: config.onebot.wsUrl,
            self_id: config.onebot.selfId,
        };
        if (config.onebot.sendFileAsDataUrl != null) {
            ob.send_file_as_data_url = config.onebot.sendFileAsDataUrl;
        }
        if (config.onebot.whitelist && !config.chatFilter) {
            ob.whitelist = {
                enabled: config.onebot.whitelist.enabled,
                groups: config.onebot.whitelist.groups,
                users: config.onebot.whitelist.users,
            };
        }
        if (config.onebot.humanizedDelay) {
            ob.humanized_delay = {
                enabled: config.onebot.humanizedDelay.enabled,
                ms_per_char: config.onebot.humanizedDelay.msPerChar,
                min_delay: config.onebot.humanizedDelay.minDelay,
                max_delay: config.onebot.humanizedDelay.maxDelay,
            };
        }
        obj.onebot = ob;
    }

    // reflection
    const refl: Record<string, unknown> = {};
    const r = config.reflection;
    if (r.silenceThreshold != null) refl.silence_threshold = r.silenceThreshold;
    if (r.maxInterval != null) refl.max_interval = r.maxInterval;
    if (r.checkInterval != null) refl.check_interval = r.checkInterval;
    if (r.mergeThresholds) {
        const mt: Record<string, unknown> = {};
        if (r.mergeThresholds.episodeToWeek != null) mt.episode_to_week = r.mergeThresholds.episodeToWeek;
        if (r.mergeThresholds.weekToMonth != null) mt.week_to_month = r.mergeThresholds.weekToMonth;
        if (r.mergeThresholds.monthToQuarter != null) mt.month_to_quarter = r.mergeThresholds.monthToQuarter;
        if (r.mergeThresholds.quarterToYear != null) mt.quarter_to_year = r.mergeThresholds.quarterToYear;
        refl.merge_thresholds = mt;
    }
    if (r.tierLimits) {
        const tl: Record<string, unknown> = {};
        for (const [tier, limits] of Object.entries(r.tierLimits)) {
            const entry: Record<string, unknown> = {};
            if (limits.maxTraits != null) entry.max_traits = limits.maxTraits;
            if (limits.maxInterests != null) entry.max_interests = limits.maxInterests;
            if (limits.episodeDays != null) entry.episode_days = limits.episodeDays;
            tl[tier] = entry;
        }
        refl.tier_limits = tl;
    }
    if (r.awakeHours) refl.awake_hours = r.awakeHours;
    obj.reflection = refl;

    // context_budget
    if (config.contextBudget) {
        const cb: Record<string, unknown> = {};
        const b = config.contextBudget;
        if (b.effectiveContextWindow != null) cb.effective_context_window = b.effectiveContextWindow;
        if (b.systemPromptRatio != null) cb.system_prompt_ratio = b.systemPromptRatio;
        if (b.briefingRatio != null) cb.briefing_ratio = b.briefingRatio;
        if (b.recentHistoryRatio != null) cb.recent_history_ratio = b.recentHistoryRatio;
        if (b.outputReserve != null) cb.output_reserve = b.outputReserve;
        if (b.minRecentMessages != null) cb.min_recent_messages = b.minRecentMessages;
        if (b.maxBriefingTokens != null) cb.max_briefing_tokens = b.maxBriefingTokens;
        obj.context_budget = cb;
    }

    // embedding
    const emb: Record<string, unknown> = {
        enabled: config.embedding.enabled,
        provider: config.embedding.provider,
        base_url: config.embedding.baseUrl,
        api_key: config.embedding.apiKey,
        model: config.embedding.model,
        dimensions: config.embedding.dimensions,
        similarity_metric: config.embedding.similarityMetric,
    };
    obj.embedding = emb;

    // vision
    if (config.vision) {
        const v: Record<string, unknown> = {};
        if (config.vision.attendMode != null) v.attend_mode = config.vision.attendMode;
        if (config.vision.maxImageSize != null) v.max_image_size = config.vision.maxImageSize;
        if (config.vision.maxImagesPerContext != null) v.max_images_per_context = config.vision.maxImagesPerContext;
        if (config.vision.stickerMode != null) v.sticker_mode = config.vision.stickerMode;
        if (config.vision.maxMediaDownloadSize != null) v.max_media_download_size = config.vision.maxMediaDownloadSize;
        if (config.vision.mediaRetentionDays != null) v.media_retention_days = config.vision.mediaRetentionDays;
        if (config.vision.stickerSendingMode != null) v.sticker_sending_mode = config.vision.stickerSendingMode;
        if (config.vision.newStickerDefault != null) v.new_sticker_default = config.vision.newStickerDefault;
        if (config.vision.stickerStealingEnabled != null) v.sticker_stealing_enabled = config.vision.stickerStealingEnabled;
        if (config.vision.stickerStealingMinFrequency != null) v.sticker_stealing_min_frequency = config.vision.stickerStealingMinFrequency;
        if (config.vision.stickerStealingIntervalMin != null) v.sticker_stealing_interval_min = config.vision.stickerStealingIntervalMin;
        if (config.vision.catalogRetentionDays != null) v.catalog_retention_days = config.vision.catalogRetentionDays;
        obj.vision = v;
    }

    // recording_pipeline
    if (config.recordingPipeline) {
        const rp: Record<string, unknown> = {};
        const p = config.recordingPipeline;
        if (p.minFlushSize != null) rp.min_flush_size = p.minFlushSize;
        if (p.normalThreshold != null) rp.normal_threshold = p.normalThreshold;
        if (p.eagerThreshold != null) rp.eager_threshold = p.eagerThreshold;
        if (p.normalSilenceMs != null) rp.normal_silence_ms = p.normalSilenceMs;
        if (p.eagerSilenceMs != null) rp.eager_silence_ms = p.eagerSilenceMs;
        obj.recording_pipeline = rp;
    }

    // dashboard
    if (config.dashboard) {
        const d: Record<string, unknown> = {};
        if (config.dashboard.enabled != null) d.enabled = config.dashboard.enabled;
        if (config.dashboard.host != null) d.host = config.dashboard.host;
        if (config.dashboard.port != null) d.port = config.dashboard.port;
        if (config.dashboard.token != null) d.token = config.dashboard.token;
        obj.dashboard = d;
    }

    // subagent
    if (config.subagent) {
        const s: Record<string, unknown> = {};
        const sa = config.subagent;
        if (sa.maxSandboxInstances != null) s.max_sandbox_instances = sa.maxSandboxInstances;
        if (sa.sandboxIdleTimeout != null) s.sandbox_idle_timeout = sa.sandboxIdleTimeout;
        if (sa.pollInterval != null) s.poll_interval = sa.pollInterval;
        if (sa.alertEngagementThreshold != null) s.alert_engagement_threshold = sa.alertEngagementThreshold;
        if (sa.postTaskWindowMs != null) s.post_task_window_ms = sa.postTaskWindowMs;
        if (sa.postTaskFollowUpImageRecognition != null) {
            s.post_task_followup_image_recognition = sa.postTaskFollowUpImageRecognition;
        }
        if (sa.restrictAdapterWritesToBoundChat != null) {
            s.restrict_adapter_writes_to_bound_chat = sa.restrictAdapterWritesToBoundChat;
        }
        if (sa.deduplicateSentMessages != null) {
            s.deduplicate_sent_messages = sa.deduplicateSentMessages;
        }
        if (sa.bannedWords != null) {
            s.banned_words = sa.bannedWords;
        }
        if (sa.cosineDecay) s.cosine_decay = { default_cycle_period: sa.cosineDecay.defaultCyclePeriod };
        if (sa.stickiness) {
            const stick: Record<string, unknown> = {};
            for (const [level, cfg] of Object.entries(sa.stickiness)) {
                stick[level] = {
                    priority_multiplier: cfg.priorityMultiplier,
                    depth_cycle_period: cfg.depthCyclePeriod,
                };
            }
            s.stickiness = stick;
        }
        if (sa.stickinessThresholds) {
            const st: Record<string, unknown> = {};
            if (sa.stickinessThresholds.upgrade) {
                st.upgrade = {
                    stranger_to_acquaintance: sa.stickinessThresholds.upgrade.strangerToAcquaintance,
                    acquaintance_to_familiar: sa.stickinessThresholds.upgrade.acquaintanceToFamiliar,
                    familiar_to_core: sa.stickinessThresholds.upgrade.familiarToCore,
                };
            }
            if (sa.stickinessThresholds.downgrade) {
                st.downgrade = {
                    core_to_familiar: sa.stickinessThresholds.downgrade.coreToFamiliar,
                    familiar_to_acquaintance: sa.stickinessThresholds.downgrade.familiarToAcquaintance,
                    acquaintance_to_stranger: sa.stickinessThresholds.downgrade.acquaintanceToStranger,
                };
            }
            s.stickiness_thresholds = st;
        }
        if (sa.attentionQueue) {
            s.attention_queue = {
                time_decay_per_second: sa.attentionQueue.timeDecayPerSecond,
                max_size: sa.attentionQueue.maxSize,
            };
        }
        if (sa.observer) s.observer = { engagement_window_ms: sa.observer.engagementWindowMs };
        if (sa.decision) {
            s.decision = {
                batch_threshold: sa.decision.batchThreshold,
                none_threshold: sa.decision.noneThreshold,
                batch_message_threshold: sa.decision.batchMessageThreshold,
            };
        }
        if (sa.globalState) {
            s.global_state = {
                auto_save_interval: sa.globalState.autoSaveInterval,
            };
        }
        if (sa.codeAct) {
            s.code_act = {
                max_execution_time_ms: sa.codeAct.maxExecutionTimeMs,
                max_session_messages: sa.codeAct.maxSessionMessages,
                max_turns: sa.codeAct.maxTurns,
            };
        }
        if (sa.metaHistory) {
            s.meta_history = {};
            if (sa.metaHistory.softCharLimit != null) (s.meta_history as any).soft_char_limit = sa.metaHistory.softCharLimit;
            if (sa.metaHistory.trimTargetChars != null) (s.meta_history as any).trim_target_chars = sa.metaHistory.trimTargetChars;
            if (sa.metaHistory.minMessages != null) (s.meta_history as any).min_messages = sa.metaHistory.minMessages;
            if (sa.metaHistory.hardMessageLimit != null) (s.meta_history as any).hard_message_limit = sa.metaHistory.hardMessageLimit;
            if (sa.metaHistory.trimTargetMessages != null) (s.meta_history as any).trim_target_messages = sa.metaHistory.trimTargetMessages;
        }
        if (sa.scheduler) {
            s.scheduler = {};
            if (sa.scheduler.maxReminders != null) (s.scheduler as any).max_reminders = sa.scheduler.maxReminders;
            if (sa.scheduler.maxCrons != null) (s.scheduler as any).max_crons = sa.scheduler.maxCrons;
        }
        if (sa.baseSkills) {
            s.base_skills = sa.baseSkills;
        }
        obj.subagent = s;
    }

    // env_vars
    if (config.envVars && config.envVars.length > 0) {
        obj.env_vars = config.envVars.map(ev => ({
            key: ev.key,
            value: ev.value,
            scope: ev.scope,
        }));
    }

    // privacy（全局 visibility 兜底）
    obj.privacy = {
        sensitive_chats: config.privacy?.sensitiveChats ?? DEFAULT_PRIVACY.sensitiveChats,
        dm_auto_private: config.privacy?.dmAutoPrivate ?? DEFAULT_PRIVACY.dmAutoPrivate,
        allow_llm_mark_sensitive: config.privacy?.allowLlmMarkSensitive ?? DEFAULT_PRIVACY.allowLlmMarkSensitive,
        enforce: config.privacy?.enforce ?? DEFAULT_PRIVACY.enforce,
    };

    // grounding
    if (config.grounding) {
        const g: Record<string, unknown> = {
            provider: config.grounding.provider,
            api_key: config.grounding.apiKey,
        };
        if (config.grounding.baseUrl) g.base_url = config.grounding.baseUrl;
        if (config.grounding.model) g.model = config.grounding.model;
        obj.grounding = g;
    }

    // rate_limiting
    if (config.rateLimiting) {
        const rl: Record<string, unknown> = {
            enabled: config.rateLimiting.enabled,
            max_concurrency: config.rateLimiting.maxConcurrency ?? 0,
            requests_per_minute: config.rateLimiting.requestsPerMinute ?? 0,
            requests_per_hour: config.rateLimiting.requestsPerHour ?? 0,
        };
        if (config.rateLimiting.perProfile && Object.keys(config.rateLimiting.perProfile).length > 0) {
            const pp: Record<string, Record<string, unknown>> = {};
            for (const [name, val] of Object.entries(config.rateLimiting.perProfile)) {
                pp[name] = {};
                if (val.maxConcurrency != null) pp[name].max_concurrency = val.maxConcurrency;
                if (val.requestsPerMinute != null) pp[name].requests_per_minute = val.requestsPerMinute;
                if (val.requestsPerHour != null) pp[name].requests_per_hour = val.requestsPerHour;
            }
            rl.per_profile = pp;
        }
        obj.rate_limiting = rl;
    }

    // background_agent
    if (config.backgroundAgent) {
        const ba: Record<string, unknown> = {};
        if (config.backgroundAgent.enabled != null) ba.enabled = config.backgroundAgent.enabled;
        if (config.backgroundAgent.mcpPort != null) ba.mcp_port = config.backgroundAgent.mcpPort;
        if (config.backgroundAgent.mcpToken != null) ba.mcp_token = config.backgroundAgent.mcpToken;
        if (config.backgroundAgent.harness != null) ba.harness = config.backgroundAgent.harness;
        if (config.backgroundAgent.claudeCodePath != null) ba.claude_code_path = config.backgroundAgent.claudeCodePath;
        if (config.backgroundAgent.codexPath != null) ba.codex_path = config.backgroundAgent.codexPath;
        if (config.backgroundAgent.copilotPath != null) ba.copilot_path = config.backgroundAgent.copilotPath;
        if (config.backgroundAgent.harnessModel != null) ba.harness_model = config.backgroundAgent.harnessModel;
        if (config.backgroundAgent.claudeModel != null) ba.claude_model = config.backgroundAgent.claudeModel;
        if (config.backgroundAgent.schedule != null) ba.schedule = config.backgroundAgent.schedule;
        if (config.backgroundAgent.minIntervalHours != null) ba.min_interval_hours = config.backgroundAgent.minIntervalHours;
        if (config.backgroundAgent.idleMinIntervalHours != null) ba.idle_min_interval_hours = config.backgroundAgent.idleMinIntervalHours;
        if (config.backgroundAgent.maxBudgetUsd != null) ba.max_budget_usd = config.backgroundAgent.maxBudgetUsd;
        if (config.backgroundAgent.extraArgs && config.backgroundAgent.extraArgs.length > 0) ba.extra_args = config.backgroundAgent.extraArgs;
        if (Object.keys(ba).length > 0) obj.background_agent = ba;
    }

    // metrics（此前遗漏：解析+启动都有，但序列化缺失，导致 dashboard 存一次配置就清空）
    if (config.metrics) {
        const m: Record<string, unknown> = {};
        if (config.metrics.enabled != null) m.enabled = config.metrics.enabled;
        if (config.metrics.host) m.host = config.metrics.host;
        if (config.metrics.port != null) m.port = config.metrics.port;
        if (config.metrics.path) m.path = config.metrics.path;
        if (Object.keys(m).length > 0) obj.metrics = m;
    }

    // chat_filter
    if (config.chatFilter) {
        const cf: Record<string, unknown> = {};
        if (config.chatFilter.enabled != null) cf.enabled = config.chatFilter.enabled;
        if (config.chatFilter.mode) cf.mode = config.chatFilter.mode;
        if (config.chatFilter.chatIds && config.chatFilter.chatIds.length > 0) cf.chat_ids = config.chatFilter.chatIds;
        if (config.chatFilter.userIds && config.chatFilter.userIds.length > 0) cf.user_ids = config.chatFilter.userIds;
        if (config.chatFilter.allowedChatIds && config.chatFilter.allowedChatIds.length > 0) cf.allowed_chat_ids = config.chatFilter.allowedChatIds;
        if (Object.keys(cf).length > 0) obj.chat_filter = cf;
    }

    if (config.backfill) {
        const b = config.backfill;
        const backfill: Record<string, unknown> = {};
        if (b.enabled != null) backfill.enabled = b.enabled;
        if (b.maxMessagesPerChat != null) backfill.max_messages_per_chat = b.maxMessagesPerChat;
        if (b.maxChats != null) backfill.max_chats = b.maxChats;
        if (b.maxAgeMinutes != null) backfill.max_age_minutes = b.maxAgeMinutes;
        if (b.delayMs != null) backfill.delay_ms = b.delayMs;
        if (b.downloadMedia != null) backfill.download_media = b.downloadMedia;
        obj.backfill = backfill;
    }

    if (config.mcpServers) {
        obj.mcp_servers = config.mcpServers.map(server => {
            const entry: Record<string, unknown> = { name: server.name };
            if (server.transport != null) entry.transport = server.transport;
            if (server.command != null) entry.command = server.command;
            if (server.args != null) entry.args = server.args;
            if (server.env != null) entry.env = server.env;
            if (server.url != null) entry.url = server.url;
            if (server.headers != null) entry.headers = server.headers;
            if (server.autoConnect != null) entry.auto_connect = server.autoConnect;
            return entry;
        });
    }

    // emergency_block
    if (config.emergencyBlock && config.emergencyBlock.message != null) {
        obj.emergency_block = { message: config.emergencyBlock.message };
    }

    return obj;
}

/** 将 AppConfig 序列化为 YAML 字符串 */
export function serializeConfigToYAML(config: AppConfig): string {
    return stringifyYAML(serializeConfigToObject(config), { lineWidth: 120 });
}

/** 将 AppConfig 写入 config.yaml 并热重载 */
export function saveConfig(config: AppConfig, configPath?: string): { ok: boolean; error?: string } {
    try {
        const path = configPath ?? "config.yaml";
        const yaml = serializeConfigToYAML(config);
        writeFileSync(path, yaml, "utf-8");
        clearConfigCache();
        loadConfig(path, true);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

/** 验证配置有效性 */
export function validateConfig(config: unknown): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    if (!config || typeof config !== "object") {
        return { valid: false, errors: ["配置不能为空"] };
    }
    const c = config as Record<string, unknown>;

    // llmProfiles
    const profiles = c.llmProfiles as Record<string, unknown> | undefined;
    if (!profiles || typeof profiles !== "object" || Object.keys(profiles).length === 0) {
        errors.push("至少需要一个 LLM Profile");
    } else {
        for (const [name, raw] of Object.entries(profiles)) {
            const p = raw as Record<string, unknown>;
            if (!p.provider) errors.push(`Profile "${name}": provider 不能为空`);
            const isGoogle = p.provider === "google";
            const creds = p.vertexCredentials as Record<string, unknown> | undefined;
            const hasVertexProject = !!p.vertexProject || !!(creds?.project_id);
            // google provider 不需要 baseUrl（SDK 自动处理）
            if (!isGoogle && !p.baseUrl) errors.push(`Profile "${name}": baseUrl 不能为空`);
            // apiKey 在有 pool 或 google+vertexProject 时可选
            const pool = p.pool as PoolConfig | undefined;
            if (!p.apiKey && !pool && !(isGoogle && hasVertexProject)) errors.push(`Profile "${name}": apiKey 不能为空（除非配置了 pool 或 Vertex AI）`);
            if (!p.model) errors.push(`Profile "${name}": model 不能为空`);
            if (typeof p.temperature === "number" && (p.temperature < 0 || p.temperature > 2)) {
                errors.push(`Profile "${name}": temperature 应在 0-2 之间`);
            }
            if (typeof p.maxTokens === "number" && p.maxTokens <= 0) {
                errors.push(`Profile "${name}": maxTokens 应大于 0`);
            }
            if (pool && (!pool.members || pool.members.length === 0)) {
                errors.push(`Profile "${name}": pool.keys 不能为空`);
            }
        }
    }

    // llmRouting
    const routing = c.llmRouting as Record<string, unknown> | undefined;
    const profileNames = profiles ? new Set(Object.keys(profiles)) : new Set<string>();
    if (routing && typeof routing === "object") {
        for (const [comp, val] of Object.entries(routing)) {
            if (comp === 'timeouts' || val == null) continue;
            const names = Array.isArray(val) ? val : [val];
            for (const n of names) {
                if (typeof n === "string" && !profileNames.has(n)) {
                    errors.push(`Routing "${comp}" 引用了不存在的 profile: "${n}"`);
                }
            }
        }
    }

    // persona
    const persona = c.persona as Record<string, unknown> | undefined;
    if (!persona?.name) errors.push("persona.name 不能为空");

    // telegram (optional)
    const tg = c.telegram as Record<string, unknown> | undefined;
    if (tg) {
        if (!tg.mode || !["bot", "bot_api", "userbot"].includes(String(tg.mode))) {
            errors.push("telegram.mode 必须是 \"bot\"、\"bot_api\" 或 \"userbot\"");
        }
        // whitelist enabled + empty lists = reject all — valid config, no error
    }

    // dashboard (optional)
    const dash = c.dashboard as Record<string, unknown> | undefined;
    if (dash && typeof dash === "object") {
        const host = (dash.host as string | undefined) ?? "127.0.0.1";
        const token = dash.token != null ? String(dash.token) : "";
        if ((host === "0.0.0.0" || host === "::") && !token.trim()) {
            errors.push("dashboard.host 为 0.0.0.0 或 :: 时 token 不能为空");
        }
    }

    try {
        parseFeishuConfig(c.feishu, true);
    } catch (err) {
        errors.push((err as Error).message);
    }

    // discord (optional)
    const dc = c.discord as Record<string, unknown> | undefined;
    if (dc) {
        if (!dc.botToken) errors.push("discord.botToken 不能为空");
    }

    // onebot (optional)
    const ob = c.onebot as Record<string, unknown> | undefined;
    if (ob) {
        if (!ob.wsUrl) errors.push("onebot.wsUrl 不能为空");
        if (!ob.selfId) errors.push("onebot.selfId 不能为空");
        // whitelist enabled + empty lists = reject all — valid config, no error
    }

    // contextBudget
    const cb = c.contextBudget as Record<string, unknown> | undefined;
    if (cb) {
        const ratioFields = ["systemPromptRatio", "briefingRatio", "recentHistoryRatio"];
        for (const field of ratioFields) {
            if (typeof cb[field] === "number" && (cb[field] as number < 0 || cb[field] as number > 1)) {
                errors.push(`contextBudget.${field} 应在 0-1 之间`);
            }
        }
    }

    const subagent = c.subagent as Record<string, unknown> | undefined;
    if (subagent?.postTaskWindowMs != null && (!(typeof subagent.postTaskWindowMs === "number") || subagent.postTaskWindowMs < 0)) {
        errors.push("subagent.postTaskWindowMs 应大于等于 0");
    }
    const metaHistory = subagent?.metaHistory as Record<string, unknown> | undefined;
    if (metaHistory) {
        const positiveFields = ["softCharLimit", "trimTargetChars", "minMessages", "hardMessageLimit", "trimTargetMessages"];
        for (const field of positiveFields) {
            if (metaHistory[field] != null && (!(typeof metaHistory[field] === "number") || (metaHistory[field] as number) <= 0)) {
                errors.push(`subagent.metaHistory.${field} 应大于 0`);
            }
        }
        if (
            typeof metaHistory.softCharLimit === "number"
            && typeof metaHistory.trimTargetChars === "number"
            && metaHistory.trimTargetChars > metaHistory.softCharLimit
        ) {
            errors.push("subagent.metaHistory.trimTargetChars 不能大于 softCharLimit");
        }
        if (
            typeof metaHistory.hardMessageLimit === "number"
            && typeof metaHistory.trimTargetMessages === "number"
            && metaHistory.trimTargetMessages > metaHistory.hardMessageLimit
        ) {
            errors.push("subagent.metaHistory.trimTargetMessages 不能大于 hardMessageLimit");
        }
    }

    // embedding
    const emb = c.embedding as Record<string, unknown> | undefined;
    if (emb) {
        if (emb.provider && emb.provider !== "openai" && emb.provider !== "local") {
            errors.push("embedding.provider 必须是 \"openai\" 或 \"local\"");
        }
    }

    // rateLimiting
    const rl = c.rateLimiting as Record<string, unknown> | undefined;
    if (rl && typeof rl === "object") {
        for (const field of ["maxConcurrency", "requestsPerMinute", "requestsPerHour"] as const) {
            if (rl[field] != null && (typeof rl[field] !== "number" || Number.isNaN(rl[field] as number) || (rl[field] as number) < 0)) {
                errors.push(`rateLimiting.${field} 应大于等于 0`);
            }
        }
        const perProfile = rl.perProfile as Record<string, Record<string, unknown>> | undefined;
        if (perProfile && typeof perProfile === "object") {
            for (const [name, override] of Object.entries(perProfile)) {
                if (!override || typeof override !== "object") continue;
                for (const field of ["maxConcurrency", "requestsPerMinute", "requestsPerHour"] as const) {
                    if (override[field] != null && (typeof override[field] !== "number" || Number.isNaN(override[field] as number) || (override[field] as number) < 0)) {
                        errors.push(`rateLimiting.perProfile.${name}.${field} 应大于等于 0`);
                    }
                }
            }
        }
    }

    return { valid: errors.length === 0, errors };
}

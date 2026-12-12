/**
 * tests/memory-nonblocking-search.test.ts — 非阻塞向量检索、部分索引与热点查询专项测试
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { MemoryStoreV2 } from "../src/memory-v2/memory-v2.js";
import { localEmbed } from "../src/memory-v2/embedding.js";

const TEST_DIR = "/tmp/cybergroupmate-test";
const DB_PATH = `${TEST_DIR}/memory-nonblocking-${process.pid}.db`;

let memory: MemoryStoreV2;

before(() => {
    mkdirSync(TEST_DIR, { recursive: true });
    try { rmSync(DB_PATH, { force: true }); } catch { }
    try { rmSync(`${DB_PATH}-wal`, { force: true }); } catch { }
    try { rmSync(`${DB_PATH}-shm`, { force: true }); } catch { }
    memory = new MemoryStoreV2(DB_PATH);
});

after(() => {
    memory.close();
    for (const suffix of ["", "-wal", "-shm"]) {
        try { rmSync(`${DB_PATH}${suffix}`, { force: true }); } catch { }
    }
});

describe("message_log 部分索引与批量聚合", () => {
    it("countPendingAccessControlMessages 与聚合查询应命中部分索引 idx_msglog_ac_pending", () => {
        const rawDb = new Database(DB_PATH, { readonly: true });
        try {
            const singlePlan = rawDb.prepare(
                `EXPLAIN QUERY PLAN
                 SELECT COUNT(*) AS cnt FROM message_log
                 WHERE chat_id = ? AND access_control_blocked = 1 AND access_control_released = 0`
            ).all("chat_a") as Array<{ detail: string }>;
            const batchPlan = rawDb.prepare(
                `EXPLAIN QUERY PLAN
                 SELECT chat_id, COUNT(*) AS cnt FROM message_log
                 WHERE access_control_blocked = 1 AND access_control_released = 0
                 GROUP BY chat_id`
            ).all() as Array<{ detail: string }>;

            assert.ok(
                singlePlan.some((row) => row.detail.includes("idx_msglog_ac_pending")),
                `单会话查询未命中部分索引: ${JSON.stringify(singlePlan)}`,
            );
            assert.ok(
                batchPlan.some((row) => row.detail.includes("idx_msglog_ac_pending")),
                `聚合查询未命中部分索引: ${JSON.stringify(batchPlan)}`,
            );
        } finally {
            rawDb.close();
        }
    });

    it("countAllPendingAccessControlMessages 与 listKnownChatActivity 返回准确结果", () => {
        memory.storeMessageBatch([
            {
                messageId: "m1",
                chatId: "chat_ac_1",
                userId: "u1",
                displayName: "U1",
                text: "normal",
                timestamp: "2026-10-01T10:00:00.000Z",
            },
            {
                messageId: "m2",
                chatId: "chat_ac_1",
                userId: "u1",
                displayName: "U1",
                text: "blocked-1",
                timestamp: "2026-10-01T11:00:00.000Z",
                accessControlBlocked: true,
            },
            {
                messageId: "m3",
                chatId: "chat_ac_1",
                userId: "u2",
                displayName: "U2",
                text: "blocked-2",
                timestamp: "2026-10-01T12:00:00.000Z",
                accessControlBlocked: true,
            },
            {
                messageId: "m4",
                chatId: "chat_ac_2",
                userId: "u3",
                displayName: "U3",
                text: "blocked-other",
                timestamp: "2026-10-02T09:00:00.000Z",
                accessControlBlocked: true,
            },
        ]);

        const counts = memory.countAllPendingAccessControlMessages();
        assert.equal(counts.get("chat_ac_1"), 2);
        assert.equal(counts.get("chat_ac_2"), 1);

        const activity = memory.listKnownChatActivity();
        assert.equal(activity[0].chatId, "chat_ac_2");
        assert.equal(activity[0].lastMessageAt, "2026-10-02T09:00:00.000Z");
        const chat1 = activity.find((a) => a.chatId === "chat_ac_1");
        assert.equal(chat1?.lastMessageAt, "2026-10-01T12:00:00.000Z");

        memory.markAccessControlMessagesReleased("chat_ac_1");
        const afterRelease = memory.countAllPendingAccessControlMessages();
        assert.equal(afterRelease.get("chat_ac_1"), undefined);
        assert.equal(afterRelease.get("chat_ac_2"), 1);
    });
});

describe("worker_threads 非阻塞向量检索", () => {
    it("vectorSearchTopicsAsync 与同步结果一致且不携带冗余 embedding BLOB", async () => {
        const embTokyo = localEmbed("东京自由行攻略");
        const embRust = localEmbed("Rust 内存安全与所有权");
        const embOther = localEmbed("另一群的猫猫日常");

        memory.upsertTopic("nb_t1", {
            chatId: "chat_nb_1",
            label: "东京自由行",
            summary: "讨论东京自由行攻略与交通",
            embedding: embTokyo,
        });
        memory.upsertTopic("nb_t2", {
            chatId: "chat_nb_1",
            label: "Rust 编程",
            summary: "讨论 Rust 内存安全与所有权",
            embedding: embRust,
        });
        memory.upsertTopic("nb_t3", {
            chatId: "chat_nb_2",
            label: "猫猫日常",
            summary: "另一群的猫猫日常",
            embedding: embOther,
        });

        const queryVec = localEmbed("东京旅行交通攻略");
        const syncRes = memory.vectorSearchTopics(queryVec, 2, "chat_nb_1");
        const asyncRes = await memory.vectorSearchTopicsAsync(queryVec, 2, "chat_nb_1");

        assert.equal(asyncRes.length, syncRes.length);
        assert.equal(asyncRes[0].id, syncRes[0].id);
        assert.equal(asyncRes[0].label, "东京自由行");
        assert.ok(Math.abs(asyncRes[0].similarity - syncRes[0].similarity) < 1e-6);
        assert.equal(asyncRes[0].embedding, undefined, "非向量读取结果不应携带 embedding BLOB");
        assert.equal(memory.getTopicById(asyncRes[0].id)?.embedding, undefined);
    });

    it("vectorSearchFactsAsync 支持 vec0 路径、category 过滤与过期事实过滤", async () => {
        const embRamen = localEmbed("Alice 喜欢吃豚骨拉面");
        const embExpired = localEmbed("已过期的旧计划");

        memory.storeFact("alice", "Alice 喜欢吃豚骨拉面", "preference", undefined, undefined, embRamen);
        memory.storeFact("bob", "Bob 住在上海", "biographical", undefined, undefined, localEmbed("Bob 住在上海"));
        memory.storeFact("old", "已过期的旧计划", "plan", undefined, "2020-01-01T00:00:00.000Z", embExpired);

        const allRes = await memory.vectorSearchFactsAsync(embRamen, 5);
        assert.ok(allRes.some((f) => f.content.includes("豚骨拉面")));
        assert.ok(!allRes.some((f) => f.content === "已过期的旧计划"), "过期 fact 应被过滤");

        const catRes = await memory.vectorSearchFactsAsync(embRamen, 5, ["biographical"]);
        assert.ok(catRes.length >= 1);
        for (const f of catRes) {
            assert.equal(f.category, "biographical");
        }
    });

    it("vectorSearchSessionDigestsAsync 返回准确结果", async () => {
        const emb = localEmbed("完成了向量检索异步化优化");
        memory.appendSessionDigest({
            content: "完成了向量检索异步化优化",
            kind: "system",
            embedding: emb,
        });

        const res = await memory.vectorSearchSessionDigestsAsync(emb, 3);
        assert.ok(res.length >= 1);
        assert.equal(res[0].content, "完成了向量检索异步化优化");
        assert.ok(res[0].similarity > 0.9);
    });

    it(":memory: 数据库应自动平滑回退同步路径", async () => {
        const memOnly = new MemoryStoreV2(":memory:");
        try {
            const emb = localEmbed("内存库测试话题");
            memOnly.upsertTopic("m_t1", {
                chatId: "chat_mem",
                label: "内存库测试",
                summary: "内存库测试话题",
                embedding: emb,
            });
            const res = await memOnly.vectorSearchTopicsAsync(emb, 3, "chat_mem");
            assert.equal(res.length, 1);
            assert.equal(res[0].label, "内存库测试");
        } finally {
            memOnly.close();
        }
    });
});

describe("pruneTopicVectors 热冷分层裁剪", () => {
    it("仅裁剪过期且低价值的冷话题向量，保留主表原文、FTS 与高价值/近期向量", async () => {
        const oldIso = "2025-01-01T00:00:00.000Z";
        const recentIso = new Date().toISOString();

        const coldId = memory.upsertTopic("prune_cold", {
            chatId: "chat_prune",
            label: "陈旧闲聊话题",
            summary: "很久以前的普通闲聊",
            startedAt: oldIso,
            callbackPotential: 10,
            embedding: localEmbed("陈旧闲聊话题"),
        });
        const highValueId = memory.upsertTopic("prune_high_cb", {
            chatId: "chat_prune",
            label: "陈旧高价值话题",
            summary: "很久以前但很有回呼价值的话题",
            startedAt: oldIso,
            callbackPotential: 80,
            embedding: localEmbed("陈旧高价值话题"),
        });
        const recentId = memory.upsertTopic("prune_recent", {
            chatId: "chat_prune",
            label: "近期普通话题",
            summary: "今天刚聊的话题",
            startedAt: recentIso,
            callbackPotential: 5,
            embedding: localEmbed("近期普通话题"),
        });

        const stats = memory.pruneTopicVectors({
            retentionDays: 90,
            keepEngaged: true,
            minCallbackPotential: 60,
        });
        assert.ok(stats.pruned >= 1, `应裁剪至少 1 条冷话题，实际 ${stats.pruned}`);

        // 冷话题向量已从 topics_vec 移除，但主表和 FTS 仍完整保留
        const vecAfter = await memory.vectorSearchTopicsAsync(localEmbed("陈旧闲聊话题"), 10, "chat_prune");
        assert.ok(!vecAfter.some((t) => t.id === coldId), "冷话题不应再出现在 topics_vec 中");
        assert.ok(vecAfter.some((t) => t.id === highValueId), "高 callbackPotential 话题应保留在 topics_vec 中");
        assert.ok(vecAfter.some((t) => t.id === recentId), "近期话题应保留在 topics_vec 中");

        assert.ok(memory.getTopicById(coldId), "主表 topics 记录应保留");
        const ftsHit = memory.searchTopics("陈旧闲聊话题", { chatId: "chat_prune" });
        assert.ok(ftsHit.some((t) => t.topicId === coldId), "FTS5 全文检索仍应可查到冷话题");
    });
});

describe("topic_participants 规范化索引与 searchTopics 重写", () => {
    it("单值参与者查询与 FTS5 CROSS JOIN 均不得产生 TEMP B-TREE", () => {
        const rawDb = new Database(DB_PATH, { readonly: true });
        try {
            const chatPlan = rawDb.prepare(
                `EXPLAIN QUERY PLAN
                 SELECT topic_id, started_at FROM topic_participants
                 WHERE user_id = ? AND chat_id = ?
                 ORDER BY started_at DESC LIMIT 12`
            ).all("telegram:1001", "telegram:-1001") as Array<{ detail: string }>;
            const globalPlan = rawDb.prepare(
                `EXPLAIN QUERY PLAN
                 SELECT topic_id, started_at FROM topic_participants
                 WHERE user_id = ?
                 ORDER BY started_at DESC LIMIT 12`
            ).all("telegram:1001") as Array<{ detail: string }>;
            const ftsPlan = rawDb.prepare(
                `EXPLAIN QUERY PLAN
                 SELECT t.id FROM (
                     SELECT rowid FROM topics_fts
                     WHERE topics_fts MATCH ?
                     ORDER BY rowid DESC LIMIT 500
                 ) fts
                 CROSS JOIN topics t ON t.rowid = fts.rowid
                 WHERE t.chat_id = ?
                 ORDER BY fts.rowid DESC LIMIT 12`
            ).all('"测试"', "telegram:-1001") as Array<{ detail: string }>;

            assert.ok(
                chatPlan.some((r) => r.detail.includes("idx_tp_user_chat_time")),
                `单群查询未命中 idx_tp_user_chat_time: ${JSON.stringify(chatPlan)}`,
            );
            assert.ok(
                !chatPlan.some((r) => r.detail.includes("TEMP B-TREE")),
                `单群参与者查询不应出现 TEMP B-TREE: ${JSON.stringify(chatPlan)}`,
            );
            assert.ok(
                globalPlan.some((r) => r.detail.includes("idx_tp_user_time")),
                `全局查询未命中 idx_tp_user_time: ${JSON.stringify(globalPlan)}`,
            );
            assert.ok(
                !globalPlan.some((r) => r.detail.includes("TEMP B-TREE")),
                `全局参与者查询不应出现 TEMP B-TREE: ${JSON.stringify(globalPlan)}`,
            );
            assert.ok(
                ftsPlan.some((r) => r.detail.includes("topics_fts")),
                `FTS5 查询未走 topics_fts 驱动: ${JSON.stringify(ftsPlan)}`,
            );
            assert.ok(
                !ftsPlan.some((r) => r.detail.includes("TEMP B-TREE")),
                `FTS5 CROSS JOIN 查询不应出现 TEMP B-TREE: ${JSON.stringify(ftsPlan)}`,
            );
        } finally {
            rawDb.close();
        }
    });

    it("searchTopics 合并 FTS 与参与者索引，支持跨平台 userId 过滤与参与者更新同步", () => {
        memory.upsertPersonIdentity("onebot:2751419044", { displayName: "提丰大王" });
        memory.upsertPersonIdentity("telegram:99001", { displayName: "提丰助手" });

        const tgFtsId = memory.upsertTopic("tp_tg_fts", {
            chatId: "telegram:-100150",
            label: "明日方舟 提丰 评测",
            summary: "讨论 提丰 技能强度",
            participants: ["telegram:12345"],
            startedAt: "2026-11-01T10:00:00.000Z",
        });
        const tgUserId = memory.upsertTopic("tp_tg_user", {
            chatId: "telegram:-100150",
            label: "周末聚餐",
            summary: "讨论周末吃火锅",
            participants: ["telegram:99001"],
            startedAt: "2026-11-02T10:00:00.000Z",
        });
        const qqUserId = memory.upsertTopic("tp_qq_user", {
            chatId: "onebot:group:555",
            label: "日常摸鱼",
            summary: "群里随便聊",
            participants: ["onebot:2751419044"],
            startedAt: "2026-11-03T10:00:00.000Z",
        });

        // 单群查询：命中 TG 群 FTS 话题 + 同平台参与者话题，按 startedAt DESC 排序，且不混入 QQ 群
        const tgRes = memory.searchTopics("提丰", { chatId: "telegram:-100150", limit: 10 });
        assert.deepEqual(tgRes.map((r) => r.topicId), [tgUserId, tgFtsId]);

        // 全局查询：同时命中 QQ 群参与者 + TG 群参与者 + TG 群 FTS，按时间倒序合并去重
        const globalRes = memory.searchTopics("提丰", { limit: 10 });
        assert.equal(globalRes[0].topicId, qqUserId);
        assert.ok(globalRes.some((r) => r.topicId === tgUserId));
        assert.ok(globalRes.some((r) => r.topicId === tgFtsId));

        // 更新 participants 后索引同步移除旧参与者、加入新参与者
        memory.upsertTopic("tp_tg_user", { participants: ["telegram:88888"] });
        const afterUpdate = memory.searchTopics("提丰", { chatId: "telegram:-100150", limit: 10 });
        assert.deepEqual(afterUpdate.map((r) => r.topicId), [tgFtsId]);
    });

    it("旧库升级首次打开时自动从 topics 存量回填 topic_participants", () => {
        const legacyPath = `${TEST_DIR}/memory-legacy-tp-${process.pid}.db`;
        for (const s of ["", "-wal", "-shm"]) {
            try { rmSync(`${legacyPath}${s}`, { force: true }); } catch { }
        }
        try {
            // 先创建库并写入数据，再手动清空 topic_participants 模拟升级前老库
            const s1 = new MemoryStoreV2(legacyPath, { enableVectorWorker: false });
            s1.upsertPersonIdentity("telegram:777", { displayName: "老库测试员" });
            const tid = s1.upsertTopic("legacy_1", {
                chatId: "telegram:-777",
                label: "历史话题",
                summary: "无关文本",
                participants: ["telegram:777"],
                startedAt: "2026-10-10T00:00:00.000Z",
            });
            s1.close();

            const raw = new Database(legacyPath);
            raw.exec("DELETE FROM topic_participants");
            raw.close();

            // 重新打开应自动回填 topic_participants
            const s2 = new MemoryStoreV2(legacyPath, { enableVectorWorker: false });
            try {
                const hits = s2.searchTopics("老库测试员", { chatId: "telegram:-777" });
                assert.equal(hits.length, 1);
                assert.equal(hits[0].topicId, tid);
            } finally {
                s2.close();
            }
        } finally {
            for (const s of ["", "-wal", "-shm"]) {
                try { rmSync(`${legacyPath}${s}`, { force: true }); } catch { }
            }
        }
    });
});

describe("worker 异步消息 LIKE 搜索与 conversations.query 防全表扫", () => {
    it("queryMessagesAsync 与 searchMessagesAsync 在 worker 线程返回准确结果", async () => {
        memory.storeMessageBatch([
            {
                messageId: "wm_1",
                chatId: "chat_wm",
                userId: "u_wm",
                displayName: "WorkerUser",
                text: "深圳这周末有大型招聘会信息",
                timestamp: "2026-12-08T08:00:00.000Z",
            },
            {
                messageId: "wm_2",
                chatId: "chat_wm",
                userId: "u_wm",
                displayName: "WorkerUser",
                text: "午饭吃什么好",
                timestamp: "2026-12-08T08:05:00.000Z",
            },
        ]);

        const byText = await memory.searchMessagesAsync("招聘会", { chatId: "chat_wm", limit: 10 });
        assert.equal(byText.length, 1);
        assert.equal(byText[0].messageId, "wm_1");

        const byQuery = await memory.queryMessagesAsync({ textLike: "招聘会", limit: 10 });
        assert.equal(byQuery.length, 1);
        assert.equal(byQuery[0].messageId, "wm_1");
    });

    it("conversations.query({ keyword }) 不应把普通关键词错当 displayNameLike 扫 message_log", async () => {
        const { createConversationsApi } = await import("../src/meta-sandbox/meta-api/conversations.js");
        const calls: Array<Record<string, unknown>> = [];
        const api = createConversationsApi({
            getRecentMessages: () => [],
            queryMessages: () => [],
            queryMessagesAsync: async (opts) => {
                calls.push({ ...opts });
                return [];
            },
            getRecentTopics: () => [],
            searchTopics: () => [],
            getGroupModel: () => null,
            listGroupModels: () => [],
            searchByAlias: () => [],
            getPersonIdentity: () => null,
            getStickerDescription: () => null,
        });

        await api.query({ keyword: "招聘会 岗位", limit: 10 });
        assert.ok(calls.length > 0, "应调用 queryMessagesAsync");
        assert.ok(
            calls.every((c) => !c.displayNameLike),
            `普通 keyword 查询不应触发 displayNameLike: ${JSON.stringify(calls)}`,
        );
    });
});

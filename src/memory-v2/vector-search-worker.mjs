/**
 * vector-search-worker.mjs — 独立 worker_threads 只读向量检索线程
 *
 * 在独立线程中以只读模式打开 WAL SQLite 数据库并执行 sqlite-vec KNN / JS 向量扫描，
 * 避免冷盘随机读阻塞 Node.js 主线程事件循环（心跳、定时器、消息收发）。
 *
 * 纯 ESM 实现（无 TypeScript 依赖），可直接由 node / tsx / 编译后 dist 原生加载。
 */

import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";

if (!parentPort) {
    throw new Error("vector-search-worker must run inside a worker thread");
}

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const TOPIC_COLUMNS_NO_EMBEDDING = [
    "id",
    "pipeline_topic_id",
    "chat_id",
    "label",
    "summary",
    "key_points",
    "participants",
    "keywords",
    "message_ids",
    "message_count",
    "started_at",
    "ended_at",
    "sentiment",
    "related_topic_ids",
    "was_engaged",
    "intervention_count",
    "associated_memories",
    "callback_potential",
    "created_at",
    "updated_at",
].join(", ");

const FACT_COLUMNS_NO_EMBEDDING = [
    "id",
    "content",
    "category",
    "subject",
    "confidence",
    "visibility",
    "source_chat_id",
].join(", ");

const SESSION_DIGEST_COLUMNS_NO_EMBEDDING = [
    "id",
    "created_at",
    "kind",
    "actor_type",
    "actor_id",
    "source_chat_id",
    "source_chat_title",
    "target_chat_id",
    "task_id",
    "run_id",
    "content",
    "tags",
    "importance",
    "visibility",
    "metadata",
].join(", ");

function toAlignedFloat32Array(raw) {
    if (raw instanceof Float32Array) return raw;
    const view = raw instanceof Uint8Array
        ? raw
        : new Uint8Array(raw.buffer ?? raw, raw.byteOffset ?? 0, raw.byteLength ?? raw.length);
    if (view.byteOffset % 4 === 0) {
        return new Float32Array(view.buffer, view.byteOffset, Math.floor(view.byteLength / 4));
    }
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return new Float32Array(copy.buffer);
}

function toBuffer(raw) {
    if (Buffer.isBuffer(raw)) return raw;
    if (ArrayBuffer.isView(raw)) {
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    return Buffer.from(raw);
}

function cosineSimilarity(a, b) {
    if (a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
}

function dotProduct(a, b) {
    if (a.length !== b.length) return 0;
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
    return dot;
}

function euclideanSimilarity(a, b) {
    if (a.length !== b.length) return 0;
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        const d = a[i] - b[i];
        sum += d * d;
    }
    return -Math.sqrt(sum);
}

function manhattanSimilarity(a, b) {
    if (a.length !== b.length) return 0;
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return -sum;
}

function getSimilarityFn(metric) {
    switch (metric) {
        case "dot_product": return dotProduct;
        case "euclidean": return euclideanSimilarity;
        case "manhattan": return manhattanSimilarity;
        case "cosine":
        default:
            return cosineSimilarity;
    }
}

const { dbPath, enableSqliteVec = true } = workerData;
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
db.pragma("busy_timeout = 5000");
db.pragma("query_only = ON");

let sqliteVecAvailable = false;
if (enableSqliteVec) {
    try {
        const sqliteVec = require("sqlite-vec");
        sqliteVec.load(db);
        db.prepare("SELECT vec_version()").pluck().get();
        sqliteVecAvailable = true;
    } catch {
        sqliteVecAvailable = false;
    }
}

function searchTopics({ queryBuffer, limit = 10, chatId, similarityMetric = "cosine" }) {
    const buf = toBuffer(queryBuffer);
    if (sqliteVecAvailable) {
        try {
            const sql = chatId
                ? "SELECT topic_id, distance FROM topics_vec WHERE embedding MATCH ? AND k = ? AND chat_id = ? ORDER BY distance"
                : "SELECT topic_id, distance FROM topics_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance";
            const params = chatId ? [buf, limit, chatId] : [buf, limit];
            const vecRows = db.prepare(sql).all(...params);
            if (vecRows.length === 0) return [];

            const selectTopic = db.prepare(`SELECT ${TOPIC_COLUMNS_NO_EMBEDDING} FROM topics WHERE id = ?`);
            const results = [];
            for (const vr of vecRows) {
                const row = selectTopic.get(vr.topic_id);
                if (row) {
                    results.push({ row, similarity: 1 / (1 + vr.distance) });
                }
            }
            return results;
        } catch {
            // fallthrough to JS path
        }
    }

    const queryVec = toAlignedFloat32Array(buf);
    const simFn = getSimilarityFn(similarityMetric);
    const sql = chatId
        ? `SELECT ${TOPIC_COLUMNS_NO_EMBEDDING}, embedding FROM topics WHERE embedding IS NOT NULL AND chat_id = ?`
        : `SELECT ${TOPIC_COLUMNS_NO_EMBEDDING}, embedding FROM topics WHERE embedding IS NOT NULL`;
    const rows = chatId ? db.prepare(sql).all(chatId) : db.prepare(sql).all();
    if (rows.length === 0) return [];

    const scored = [];
    for (const row of rows) {
        const emb = toAlignedFloat32Array(row.embedding);
        const similarity = simFn(queryVec, emb);
        delete row.embedding;
        scored.push({ row, similarity });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
}

function searchFacts({ queryBuffer, limit = 10, categories, similarityMetric = "cosine" }) {
    const buf = toBuffer(queryBuffer);
    const hasCategories = Array.isArray(categories) && categories.length > 0;
    if (sqliteVecAvailable && !hasCategories) {
        try {
            const vecRows = db.prepare(
                "SELECT fact_id, distance FROM facts_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance"
            ).all(buf, limit);
            if (vecRows.length === 0) return [];

            const selectFact = db.prepare(
                `SELECT ${FACT_COLUMNS_NO_EMBEDDING} FROM core_facts WHERE id = ? AND (expires_at IS NULL OR expires_at > datetime('now'))`
            );
            const results = [];
            for (const vr of vecRows) {
                const row = selectFact.get(vr.fact_id);
                if (row) {
                    results.push({ row, similarity: 1 / (1 + vr.distance) });
                }
            }
            return results;
        } catch {
            // fallthrough to JS path
        }
    }

    const queryVec = toAlignedFloat32Array(buf);
    const simFn = getSimilarityFn(similarityMetric);
    let sql = `SELECT ${FACT_COLUMNS_NO_EMBEDDING}, embedding FROM core_facts WHERE embedding IS NOT NULL AND (expires_at IS NULL OR expires_at > datetime('now'))`;
    const params = [];
    if (hasCategories) {
        sql += ` AND category IN (${categories.map(() => "?").join(", ")})`;
        params.push(...categories);
    }
    const rows = db.prepare(sql).all(...params);
    if (rows.length === 0) return [];

    const scored = [];
    for (const row of rows) {
        const emb = toAlignedFloat32Array(row.embedding);
        const similarity = simFn(queryVec, emb);
        delete row.embedding;
        scored.push({ row, similarity });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
}

function searchSessionDigests({ queryBuffer, limit = 10, similarityMetric = "cosine" }) {
    const buf = toBuffer(queryBuffer);
    if (sqliteVecAvailable) {
        try {
            const vecRows = db.prepare(
                "SELECT digest_id, distance FROM session_digests_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance"
            ).all(buf, limit);
            if (vecRows.length === 0) return [];

            const selectDigest = db.prepare(
                `SELECT ${SESSION_DIGEST_COLUMNS_NO_EMBEDDING} FROM session_digests WHERE id = ?`
            );
            const results = [];
            for (const vr of vecRows) {
                const row = selectDigest.get(vr.digest_id);
                if (row) {
                    results.push({ row, similarity: 1 / (1 + vr.distance) });
                }
            }
            return results;
        } catch {
            // fallthrough to JS path
        }
    }

    const queryVec = toAlignedFloat32Array(buf);
    const simFn = getSimilarityFn(similarityMetric);
    const rows = db.prepare(
        `SELECT ${SESSION_DIGEST_COLUMNS_NO_EMBEDDING}, embedding FROM session_digests WHERE embedding IS NOT NULL`
    ).all();
    if (rows.length === 0) return [];

    const scored = [];
    for (const row of rows) {
        const emb = toAlignedFloat32Array(row.embedding);
        const similarity = simFn(queryVec, emb);
        delete row.embedding;
        scored.push({ row, similarity });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
}

const MESSAGE_LOG_COLUMNS = [
    "message_id",
    "chat_id",
    "user_id",
    "display_name",
    "text",
    "reply_to_message_id",
    "thread_id",
    "root_id",
    "timestamp",
    "media_type",
    "media_info",
    "mentions",
].join(", ");

const MESSAGE_LIKE_SCAN_LIMIT = 50000;

function queryMessages({
    chatIds = [],
    userIds = [],
    displayNameLike,
    textLike,
    after,
    before,
    limit = 20,
    scanLimit = MESSAGE_LIKE_SCAN_LIMIT,
}) {
    const boundedLimit = Math.min(Math.max(limit ?? 20, 1), 100);
    const normChats = [...new Set((chatIds ?? []).map(String).filter(Boolean))];
    const normUsers = [...new Set((userIds ?? []).map(String).filter(Boolean))];
    const dn = typeof displayNameLike === "string" ? displayNameLike.trim() : "";
    const tx = typeof textLike === "string" ? textLike.trim() : "";
    const hasLike = !!(dn || tx);

    const innerConditions = [];
    const innerParams = [];
    if (normChats.length > 0) {
        innerConditions.push(`chat_id IN (${normChats.map(() => "?").join(", ")})`);
        innerParams.push(...normChats);
    }
    if (normUsers.length > 0) {
        innerConditions.push(`user_id IN (${normUsers.map(() => "?").join(", ")})`);
        innerParams.push(...normUsers);
    }
    if (after) {
        innerConditions.push("timestamp >= ?");
        innerParams.push(after);
    }
    if (before) {
        innerConditions.push("timestamp <= ?");
        innerParams.push(before);
    }

    if (!hasLike) {
        const where = innerConditions.length > 0 ? `WHERE ${innerConditions.join(" AND ")}` : "";
        const rows = db.prepare(`
            SELECT ${MESSAGE_LOG_COLUMNS}
            FROM message_log
            ${where}
            ORDER BY timestamp DESC
            LIMIT ?
        `).all(...innerParams, boundedLimit);
        return rows.map((row) => ({ row, similarity: 1 }));
    }

    const likeConditions = [];
    const likeParams = [];
    if (dn) {
        likeConditions.push("display_name LIKE ?");
        likeParams.push(`%${dn}%`);
    }
    if (tx) {
        likeConditions.push("text LIKE ?");
        likeParams.push(`%${tx}%`);
    }

    // 有界扫描：仅在最新 scanLimit 行候选窗口内做 LIKE，避免全库 127 万行无界扫描
    const useRowidOrder = normChats.length === 0 && normUsers.length === 0 && !after && !before;
    const innerOrder = useRowidOrder ? "ORDER BY rowid DESC" : "ORDER BY timestamp DESC";
    const innerWhere = innerConditions.length > 0 ? `WHERE ${innerConditions.join(" AND ")}` : "";

    const rows = db.prepare(`
        SELECT ${MESSAGE_LOG_COLUMNS}
        FROM (
            SELECT ${MESSAGE_LOG_COLUMNS}
            FROM message_log
            ${innerWhere}
            ${innerOrder}
            LIMIT ?
        )
        WHERE ${likeConditions.join(" AND ")}
        ORDER BY timestamp DESC
        LIMIT ?
    `).all(...innerParams, scanLimit, ...likeParams, boundedLimit);

    return rows.map((row) => ({ row, similarity: 1 }));
}

parentPort.on("message", (msg) => {
    const { id, op } = msg;
    if (op === "close") {
        try { db.close(); } catch { /* ignore */ }
        parentPort.postMessage({ id, ok: true, result: null });
        process.exit(0);
    }

    try {
        let result;
        if (op === "topics") {
            result = searchTopics(msg);
        } else if (op === "facts") {
            result = searchFacts(msg);
        } else if (op === "sessionDigests") {
            result = searchSessionDigests(msg);
        } else if (op === "queryMessages") {
            result = queryMessages(msg);
        } else {
            throw new Error(`Unknown vector worker op: ${op}`);
        }
        parentPort.postMessage({ id, ok: true, result });
    } catch (err) {
        parentPort.postMessage({
            id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        });
    }
});

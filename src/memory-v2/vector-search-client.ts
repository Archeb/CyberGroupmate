/**
 * vector-search-client.ts — 主线程侧非阻塞向量检索 Worker 客户端
 *
 * 将 sqlite-vec KNN / JS 暴力向量扫描卸载到独立 worker_threads 只读连接，
 * 避免冷读大表时长时间阻塞 Node.js 主线程事件循环。
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { createLogger } from "../core/logger.js";
import type { FactCategory } from "./types.js";
import type { SimilarityMetric } from "../core/config.js";

const log = createLogger("memory-vec-worker");

export interface VectorSearchWorkerResult {
    row: Record<string, unknown>;
    similarity: number;
}

export interface VectorSearchClientOptions {
    dbPath: string;
    enableSqliteVec: boolean;
    timeoutMs?: number;
    maxPending?: number;
}

interface PendingRequest {
    resolve: (rows: VectorSearchWorkerResult[]) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_PENDING = 32;

function resolveWorkerScriptUrl(): URL | null {
    const localUrl = new URL("./vector-search-worker.mjs", import.meta.url);
    if (existsSync(fileURLToPath(localUrl))) {
        return localUrl;
    }
    // 兼容 tsc 编译到 dist/ 时未拷贝 .mjs 的场景：尝试回退到源码路径
    const srcFallback = new URL("../../src/memory-v2/vector-search-worker.mjs", import.meta.url);
    if (existsSync(fileURLToPath(srcFallback))) {
        return srcFallback;
    }
    return null;
}

export function isMemoryDbPath(dbPath: string): boolean {
    return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

export class VectorSearchWorkerClient {
    private readonly dbPath: string;
    private readonly enableSqliteVec: boolean;
    private readonly timeoutMs: number;
    private readonly maxPending: number;
    private worker: Worker | null = null;
    private closed = false;
    private nextId = 1;
    private readonly pending = new Map<number, PendingRequest>();

    constructor(options: VectorSearchClientOptions) {
        this.dbPath = options.dbPath;
        this.enableSqliteVec = options.enableSqliteVec;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    }

    /** 是否具备在独立 worker 线程运行的条件 */
    isSupported(): boolean {
        return !this.closed && !isMemoryDbPath(this.dbPath) && resolveWorkerScriptUrl() !== null;
    }

    private ensureWorker(): Worker {
        if (this.closed) {
            throw new Error("VectorSearchWorkerClient is closed");
        }
        if (this.worker) return this.worker;

        const scriptUrl = resolveWorkerScriptUrl();
        if (!scriptUrl) {
            throw new Error("vector-search-worker.mjs not found");
        }

        const worker = new Worker(scriptUrl, {
            workerData: {
                dbPath: this.dbPath,
                enableSqliteVec: this.enableSqliteVec,
            },
        });
        // 不阻止 Node.js 主进程自然退出
        worker.unref();

        worker.on("message", (msg: { id: number; ok: boolean; result?: VectorSearchWorkerResult[]; error?: string }) => {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.ok) {
                entry.resolve(msg.result ?? []);
            } else {
                entry.reject(new Error(msg.error ?? "Vector worker query failed"));
            }
        });

        worker.on("error", (err) => {
            log.warn("vector search worker 错误，重置 worker", { error: String(err) });
            this.rejectAllPending(err instanceof Error ? err : new Error(String(err)));
            if (this.worker === worker) {
                this.worker = null;
            }
        });

        worker.on("exit", (code) => {
            if (!this.closed && code !== 0) {
                log.warn("vector search worker 异常退出", { code });
            }
            this.rejectAllPending(new Error(`Vector worker exited (code=${code})`));
            if (this.worker === worker) {
                this.worker = null;
            }
        });

        this.worker = worker;
        return worker;
    }

    private rejectAllPending(err: Error): void {
        for (const [id, entry] of this.pending) {
            clearTimeout(entry.timer);
            entry.reject(err);
            this.pending.delete(id);
        }
    }

    private dispatch(payload: Record<string, unknown>): Promise<VectorSearchWorkerResult[]> {
        if (this.pending.size >= this.maxPending) {
            return Promise.reject(new Error(`Vector worker queue full (${this.pending.size}/${this.maxPending})`));
        }

        const worker = this.ensureWorker();
        const id = this.nextId++;

        return new Promise<VectorSearchWorkerResult[]>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.pending.delete(id)) {
                    reject(new Error(`Vector search timed out after ${this.timeoutMs}ms`));
                }
            }, this.timeoutMs);
            timer.unref();

            this.pending.set(id, { resolve, reject, timer });
            worker.postMessage({ id, ...payload });
        });
    }

    searchTopics(
        queryEmbedding: Float32Array,
        limit: number,
        chatId?: string,
        similarityMetric: SimilarityMetric = "cosine",
    ): Promise<VectorSearchWorkerResult[]> {
        const queryBuffer = new Uint8Array(
            queryEmbedding.buffer.slice(queryEmbedding.byteOffset, queryEmbedding.byteOffset + queryEmbedding.byteLength),
        );
        return this.dispatch({
            op: "topics",
            queryBuffer,
            limit,
            chatId,
            similarityMetric,
        });
    }

    searchFacts(
        queryEmbedding: Float32Array,
        limit: number,
        categories?: FactCategory[],
        similarityMetric: SimilarityMetric = "cosine",
    ): Promise<VectorSearchWorkerResult[]> {
        const queryBuffer = new Uint8Array(
            queryEmbedding.buffer.slice(queryEmbedding.byteOffset, queryEmbedding.byteOffset + queryEmbedding.byteLength),
        );
        return this.dispatch({
            op: "facts",
            queryBuffer,
            limit,
            categories,
            similarityMetric,
        });
    }

    searchSessionDigests(
        queryEmbedding: Float32Array,
        limit: number,
        similarityMetric: SimilarityMetric = "cosine",
    ): Promise<VectorSearchWorkerResult[]> {
        const queryBuffer = new Uint8Array(
            queryEmbedding.buffer.slice(queryEmbedding.byteOffset, queryEmbedding.byteOffset + queryEmbedding.byteLength),
        );
        return this.dispatch({
            op: "sessionDigests",
            queryBuffer,
            limit,
            similarityMetric,
        });
    }

    queryMessages(options: {
        chatIds?: string[];
        userIds?: string[];
        displayNameLike?: string;
        textLike?: string;
        after?: string;
        before?: string;
        limit?: number;
        scanLimit?: number;
    }): Promise<VectorSearchWorkerResult[]> {
        return this.dispatch({
            op: "queryMessages",
            ...options,
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.rejectAllPending(new Error("VectorSearchWorkerClient closed"));
        const worker = this.worker;
        this.worker = null;
        if (worker) {
            void worker.terminate();
        }
    }
}

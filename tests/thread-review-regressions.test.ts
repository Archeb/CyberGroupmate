import { it } from "node:test";
import assert from "node:assert/strict";
import { FeishuAdapter } from "../src/adapter/feishu-adapter.js";
import { NotificationCenter } from "../src/event/notification-center.js";
import { SentMessageCollector } from "../src/sandbox/session-runner.js";
import { buildFollowUpJudgePrompt } from "../src/subagent/post-task-window.js";
import { createFeishuClientProxy } from "../src/sandbox/modules/feishu/index.js";
import { toReleasedRecentMessage } from "../src/dashboard/api-routes.js";

it("retains thread and root identity in the actual follow-up judge prompt", async () => {
    const message = { messageId: "49", sender: "Alice", userId: "8", timestamp: new Date().toISOString(), text: "question", threadId: "42", rootId: "40" };
    const { content } = await buildFollowUpJudgePrompt({
        chatId: "telegram:-1", recentMessages: [{ ...message, messageId: "48", threadId: "43", rootId: "41" }],
        callbacks: [], sentMessages: [], messages: [message],
    }, { llmConfig: { model: "mock", apiKey: "mock", baseUrl: "http://unused.invalid" } as any });
    assert.match(content, /\[thread 43\] \[root 41\]/);
    assert.match(content, /\[thread 42\] \[root 40\]/);
});

it("returns deleted Feishu roots only for verified ownership and preserves other API failures", async () => {
    const { adapter } = feishuFixture();
    const originalGet = adapter.client.im.v1.message.get;
    let code = 230110;
    adapter.client.im.v1.message.get = async (params: any) => params.path.message_id === "om_root"
        ? { code, msg: "unavailable" } : originalGet(params);
    const page = await adapter.getThreadMessages("feishu:oc_chat", "omt_thread");
    assert.equal(page.rootMessage, null);
    assert.equal(page.items.length, 1);
    for (const errorCode of [230050, 230027]) {
        code = errorCode;
        await assert.rejects(adapter.getThreadMessages("feishu:oc_chat", "omt_thread"), new RegExp(String(code)));
    }
    code = 230110;
    adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: [], has_more: false } });
    assert.equal(Object.hasOwn(await adapter.getThreadMessages("feishu:oc_chat", "omt_thread"), "rootMessage"), false);
    adapter.dependencies.getThreadRoot = async () => "om_root";
    const cached = await adapter.getThreadMessages("feishu:oc_chat", "omt_thread");
    assert.equal(cached.rootMessage, null);
});

it("accepts a deleted Feishu root without thread metadata only when ownership is verified", async () => {
    const { adapter, root } = feishuFixture();
    const tombstone = { message_id: root.message_id, chat_id: root.chat_id, deleted: true };
    let receipt: Record<string, unknown> = tombstone;
    let rootReads = 0;
    let cacheReads = 0;
    adapter.client.im.v1.message.get = async (params: any) => {
        if (params.path.message_id === root.message_id) rootReads++;
        return { code: 0, data: { items: [receipt] } };
    };
    adapter.dependencies.getThreadRoot = async () => { cacheReads++; return root.message_id; };
    const getPage = (options = {}) => adapter.getThreadMessages("feishu:oc_chat", "omt_thread", options);
    const laterPage = await getPage({ pageToken: "next" });
    assert.equal(Object.hasOwn(laterPage, "rootMessage"), false);
    assert.equal(laterPage.items.length, 1);
    assert.equal(cacheReads, 0);
    assert.equal(rootReads, 0);

    const firstPage = await getPage();
    assert.equal(firstPage.rootMessage, null);
    assert.equal(firstPage.items.length, 1);
    assert.equal(cacheReads, 0);

    receipt = { ...tombstone, thread_id: "omt_other" };
    await assert.rejects(getPage(), /root thread mismatch/);
    receipt = { ...tombstone, chat_id: "oc_other" };
    await assert.rejects(getPage(), /message chat mismatch/);
    receipt = tombstone;
    adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: [] } });
    const cached = await getPage();
    assert.equal(cached.rootMessage, null);
    assert.equal(cacheReads, 1);
    receipt = { ...tombstone, thread_id: "omt_other" };
    await assert.rejects(getPage(), /root thread mismatch/);
});

function feishuFixture() {
    const adapter: any = new FeishuAdapter({ appId: "cli_0123456789abcdef", appSecret: "mock" }, new NotificationCenter(), process.cwd());
    adapter.session = new AbortController();
    const root = { message_id: "om_root", chat_id: "oc_chat", thread_id: "omt_thread", msg_type: "text", body: { content: '{"text":"root"}' }, sender: { id: "ou_user", id_type: "open_id", sender_name: "Alice" }, create_time: "1767312000000" };
    const parent = { ...root, message_id: "om_parent", root_id: "om_root", msg_type: "merge_forward", body: { content: '{"title":"Forwarded"}' } };
    const child = { ...root, message_id: "om_child", upper_message_id: "om_parent", body: { content: '{"text":"nested original"}' } };
    adapter.client = { im: { v1: {
        chat: { get: async () => ({ code: 0, data: { name: "Group", chat_mode: "group" } }) },
        message: {
            list: async () => ({ code: 0, data: { items: [parent], has_more: false } }),
            get: async (params: any) => ({ code: 0, data: { items: params.path.message_id === "om_root" ? [root] : [parent, child] } }),
        },
    } } };
    return { adapter, root, parent, child };
}

for (const responseType of ["business error", "deleted marker"]) {
    it(`keeps valid replies and pagination when a merged reply is withdrawn with ${responseType}`, async () => {
        const { adapter, root, parent } = feishuFixture();
        const valid = { ...root, message_id: "om_valid", root_id: root.message_id };
        adapter.client.im.v1.message.list = async () => ({
            code: 0, data: { items: [parent, valid], has_more: true, page_token: "next" },
        });
        let failure: number | "network" = 230110;
        adapter.client.im.v1.message.get = async (params: any) => {
            if (params.path.message_id === root.message_id) return { code: 0, data: { items: [root] } };
            if (failure === "network") throw new Error("network unavailable");
            if (failure === 230110 && responseType === "deleted marker") {
                return { code: 0, data: { items: [{ ...parent, deleted: true }] } };
            }
            return { code: failure, msg: "unavailable" };
        };
        for (const options of [{}, { pageToken: "current" }]) {
            const page = await adapter.getThreadMessages("feishu:oc_chat", "omt_thread", options);
            assert.deepEqual(page.items.map((item: any) => item.messageId), ["om_valid"]);
            assert.equal(page.hasMore, true);
            assert.equal(page.pageToken, "next");
            if (!("pageToken" in options)) assert.equal(page.rootMessage.messageId, root.message_id);
            for (const error of [230050, 230027, "network"] as const) {
                failure = error;
                const expected = error === "network" ? /Feishu API request failed/ : new RegExp(String(error));
                await assert.rejects(adapter.getThreadMessages("feishu:oc_chat", "omt_thread", options), expected);
            }
            failure = 230110;
        }
    });
}

it("expands merged-forward content in Feishu thread items and roots", async () => {
    const { adapter, parent, child } = feishuFixture();
    const page = await adapter.getThreadMessages("feishu:oc_chat", "omt_thread");
    assert.match(page.items[0].text, /nested original/);
    adapter.dependencies.getThreadRoot = async () => "om_parent";
    adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: [], has_more: false } });
    adapter.client.im.v1.message.get = async () => ({ code: 0, data: { items: [parent, child] } });
    const emptyPage = await adapter.getThreadMessages("feishu:oc_chat", "omt_thread");
    assert.match(emptyPage.rootMessage.text, /nested original/);
});

for (const fromReplies of [false, true]) {
    it(`handles deletion on a merged Feishu root's second read with ${fromReplies ? "reply" : "cached"} root discovery`, async () => {
        const { adapter, root } = feishuFixture();
        const originalGet = adapter.client.im.v1.message.get;
        if (!fromReplies) {
            adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: [], has_more: false } });
            adapter.dependencies.getThreadRoot = async () => "om_root";
        }
        let reads = 0;
        let code = 230110;
        adapter.client.im.v1.message.get = async (params: any) => {
            if (params.path.message_id !== "om_root") return originalGet(params);
            reads++;
            if (reads === 1) return { code: 0, data: { items: [{ ...root, msg_type: "merge_forward" }] } };
            if (code === 0) return { code: 0, data: { items: [{ ...root, msg_type: "merge_forward", deleted: true }] } };
            return { code, msg: "unavailable" };
        };
        const page = await adapter.getThreadMessages("feishu:oc_chat", "omt_thread");
        assert.equal(reads, 2);
        assert.equal(page.rootMessage, null);
        assert.equal(page.items.length, fromReplies ? 1 : 0);
        reads = 0;
        code = 0;
        const withdrawn = await adapter.getThreadMessages("feishu:oc_chat", "omt_thread");
        assert.equal(reads, 2);
        assert.equal(withdrawn.rootMessage, null);
        for (const failure of [230050, 230027]) {
            reads = 0;
            code = failure;
            await assert.rejects(adapter.getThreadMessages("feishu:oc_chat", "omt_thread"), new RegExp(String(failure)));
        }
    });
}

it("returns deleted/null when a resolved Feishu root is withdrawn during merge-forward normalization", async () => {
    const { adapter, root } = feishuFixture();
    let reads = 0;
    adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: [], has_more: false } });
    adapter.client.im.v1.message.get = async () => ({ code: 0, data: { items: [{ ...root, msg_type: "merge_forward", deleted: ++reads === 3 }] } });
    const page = await adapter.getThreadMessages("feishu:oc_chat", "om_root");
    assert.equal(reads, 3);
    assert.equal(page.rootMessage, null);
});

it("snapshots Feishu reply options and mentions before waiting for a failed duplicate send", async () => {
    const calls: any[][] = [];
    let rejectFirst!: (error: Error) => void;
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const environment: any = {
        ctx: {}, workspace: "/tmp", emitOutput: () => {}, notifyHost: () => {},
        callHost: (method: string, args: any[]) => {
            if (method === "feishu.resolveReplyRoute") return Promise.resolve(true);
            calls.push(JSON.parse(JSON.stringify(args)));
            if (calls.length === 1) {
                firstStarted();
                return new Promise((_resolve, reject) => { rejectFirst = reject; });
            }
            return Promise.resolve({ messageId: `om_${calls.length}`, chatId: "feishu:oc_chat" });
        },
    };
    const proxy = createFeishuClientProxy(environment, new Map(), true, []);
    const options: any = { replyToMessageId: "om_reply", mentions: [{ userId: "ou_user", displayName: "Alice" }] };
    const original = structuredClone(options);
    const first = proxy.sendText("oc_chat", "same fixture", original).catch(error => error);
    const waiting = proxy.sendText("oc_chat", "same fixture", options);
    options.replyInThread = false;
    options.mentions[0].displayName = "Mutated name";
    await started;
    rejectFirst(new Error("fixture platform failure"));
    assert.ok(await first instanceof Error);
    await waiting;
    assert.equal(calls[1][2].replyInThread, true);
    assert.equal(original.replyInThread, undefined);
    assert.deepEqual(calls[1][2].mentions, original.mentions);
    assert.equal(await proxy.sendText("oc_chat", "same fixture", original), null);
    assert.notEqual(await proxy.sendText("oc_chat", "same fixture", { ...original, replyInThread: false }), null);
    assert.equal(await proxy.sendText("oc_chat", "same fixture", { ...original, replyInThread: false }), null);
    assert.equal(calls.length, 3);
});

for (const long of [false, true]) {
    it(`keeps thread metadata outside the ${long ? "truncated" : "short"} sent-text preview budget`, () => {
        const text = long ? "x".repeat(200) : "Your appointment is confirmed for 2026-12-01 at 14:30. Please arrive 10 minutes early.";
        const collector = new SentMessageCollector();
        const threadId = `omt_${"b".repeat(32)}`;
        const rootId = `om_${"c".repeat(32)}`;
        collector.collect({
            type: "system.agent_message_sent", chatId: "feishu:oc_chat", messageId: `om_${"a".repeat(32)}`,
            threadId, rootId, text, timestamp: "2026-11-26T12:00:00.000Z",
        });
        const observation = collector.formatAsObservation(collector.drainTurn());
        assert.ok(observation.includes(`[thread ${threadId}] [root ${rootId}] ${long ? text.slice(0, 160) + "..." : text}`));
        assert.equal(observation.includes("[msgId:"), false);
        if (long) assert.equal(observation.includes(text), false);
    });
}

it("keeps thread, root and reply IDs distinct when mapping a released message", () => {
    const message = toReleasedRecentMessage({
        chatId: "feishu:oc_chat", messageId: "om_child", userId: "feishu:ou_user", displayName: "Fixture",
        text: "pending topic fixture", timestamp: "2026-01-02T00:00:00Z",
        threadId: "omt_topic", rootId: "om_root", replyToMessageId: "om_parent",
    });
    assert.equal(message.threadId, "omt_topic");
    assert.equal(message.rootId, "om_root");
    assert.equal(message.replyToMessageId, "om_parent");
});

for (const empty of [false, true]) {
    it(`reads surviving Feishu replies through a deleted but resolved om root, empty=${empty}`, async () => {
        const { adapter, root } = feishuFixture();
        const deleted = { ...root, deleted: true };
        const reply = { ...root, message_id: "om_reply", root_id: "om_root", parent_id: "om_root" };
        adapter.client.im.v1.message.get = async () => ({ code: 0, data: { items: [deleted] } });
        adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: empty ? [] : [reply], has_more: false } });
        for (const reference of ["om_root", "omt_thread"]) {
            if (empty) adapter.dependencies.getThreadRoot = async () => "om_root";
            const result = await adapter.getThreadMessages("feishu:oc_chat", reference);
            assert.equal(result.rootMessage, null);
            assert.equal(result.threadId, "omt_thread");
            if (!empty) assert.equal(result.items[0].rootId, "om_root");
            assert.equal(result.items.length, empty ? 0 : 1);
        }
    });
}

it("does not mistake a deleted Feishu child with incomplete metadata for its root", async () => {
    const { adapter, root } = feishuFixture();
    const reference = { ...root, message_id: "om_deleted_child", deleted: true };
    const reply = { ...root, message_id: "om_reply", parent_id: "om_root", root_id: "om_root" };
    adapter.client.im.v1.message.get = async (params: any) => ({ code: 0, data: { items: [params.path.message_id === reference.message_id ? reference : root] } });
    adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: [reply], has_more: false } });
    const result = await adapter.getThreadMessages("feishu:oc_chat", reference.message_id);
    assert.equal(result.rootMessage.messageId, "om_root");
});

it("leaves the root unresolved for a deleted child without parent metadata and an empty list", async () => {
    const { adapter, root } = feishuFixture();
    const child = { ...root, message_id: "om_deleted_child", deleted: true };
    let rootReads = 0;
    adapter.client.im.v1.message.get = async (params: any) => {
        if (params.path.message_id === root.message_id) rootReads++;
        return { code: 0, data: { items: [params.path.message_id === child.message_id ? child : root] } };
    };
    adapter.client.im.v1.message.list = async () => ({ code: 0, data: { items: [], has_more: false } });
    const result = await adapter.getThreadMessages("feishu:oc_chat", child.message_id);
    assert.equal(Object.hasOwn(result, "rootMessage"), false);
    assert.equal(rootReads, 0);
    adapter.dependencies.getThreadRoot = async () => root.message_id;
    const resolved = await adapter.getThreadMessages("feishu:oc_chat", child.message_id);
    assert.equal(resolved.rootMessage.messageId, root.message_id);
});

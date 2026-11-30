import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTestMemory, cleanupTestMemory } from "./helpers/test-db.js";
import { formatMessageLine, formatMessages } from "../src/core/message-enricher.js";
import { parseDtsFile } from "../src/sandbox/dts-parser.js";

it("publishes thread metadata in memory message results", () => {
    const content = readFileSync(new URL("../src/sandbox/modules/memory/memory.d.ts", import.meta.url), "utf8");
    const memory = parseDtsFile(content, "memory/memory.d.ts").find(entry => entry.name === "memory");
    assert.ok(memory);
    for (const methodName of ["searchMessages", "getPersonDossier"]) {
        const docs = memory.methods.find(method => method.name === methodName)?.fullDoc ?? "";
        assert.match(docs, /threadId\?: string/);
        assert.match(docs, /rootId\?: string/);
    }
});

it("preserves thread identity without treating direct replies as topics", () => {
    for (const format of [formatMessageLine, (message: Parameters<typeof formatMessageLine>[0]) => formatMessages([message], [])]) {
        assert.match(format({ id: "46", threadId: "42", rootId: "40", replyToMsgId: "45", text: "a" }), /\[thread 42\] \[root 40\]/);
        assert.doesNotMatch(format({ id: "46", replyToMsgId: "45", text: "a" }), /\[thread/);
    }
});

it("scopes cached thread roots by both chat and thread", () => {
    const name = "thread-root-lookup";
    const memory = createTestMemory(name);
    try {
        const root = { displayName: "Member", userId: "feishu:ou_user", text: "reply", timestamp: "2026-01-13T00:00:00Z" };
        memory.storeMessageBatch([
            { ...root, chatId: "feishu:oc_chat", threadId: "omt_one", messageId: "om_1", rootId: "om_root_one" },
            { ...root, chatId: "feishu:oc_chat", threadId: "omt_two", messageId: "om_2", rootId: "om_root_two" },
            { ...root, chatId: "feishu:oc_other", threadId: "omt_one", messageId: "om_1", rootId: "om_other_root" },
        ]);
        assert.equal(memory.getThreadRoot("feishu:oc_chat", "omt_one"), "om_root_one");
        assert.equal(memory.getThreadRoot("feishu:oc_other", "omt_one"), "om_other_root");
        assert.equal(memory.getThreadRoot("feishu:oc_other", "omt_two"), undefined);
    } finally {
        cleanupTestMemory(memory, name);
    }
});

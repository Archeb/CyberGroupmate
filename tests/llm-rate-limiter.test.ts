/**
 * llm-rate-limiter.test.ts — LLMRateLimiter RPH / RPM 边界条件测试
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LLMRateLimiter } from "../src/core/llm-rate-limiter.js";

describe("LLMRateLimiter RPH sliding window edge cases", () => {
    it("separates 1-minute RPM and 1-hour RPH windows across time boundaries", async () => {
        const originalNow = Date.now;
        let fakeNow = 1_700_000_000_000;
        Date.now = () => fakeNow;

        const limiter = new LLMRateLimiter();
        try {
            limiter.updateConfig({
                enabled: true,
                maxConcurrency: 0,
                requestsPerMinute: 2,
                requestsPerHour: 3,
            });

            const r1 = await limiter.acquire("main");
            r1();
            const r2 = await limiter.acquire("main");
            r2();

            // At t=0: RPM=2/2, RPH=2/3
            let stats = limiter.getStats();
            assert.equal(stats.recentRPM, 2);
            assert.equal(stats.recentRPH, 2);
            assert.equal(stats.perProfile.main.recentRPM, 2);
            assert.equal(stats.perProfile.main.recentRPH, 2);

            // Advance past 1 minute (RPM resets, RPH still has 2)
            fakeNow += 61_000;
            stats = limiter.getStats();
            assert.equal(stats.recentRPM, 0);
            assert.equal(stats.recentRPH, 2);

            // 3rd request succeeds (RPM=1/2, RPH=3/3)
            const r3 = await limiter.acquire("main");
            r3();
            stats = limiter.getStats();
            assert.equal(stats.recentRPM, 1);
            assert.equal(stats.recentRPH, 3);

            // Advance another 2 minutes: RPM is 0, but RPH is still 3/3 -> 4th request must queue
            fakeNow += 120_000;
            let fourthResolved = false;
            const fourthPromise = limiter.acquire("main").then((release) => {
                fourthResolved = true;
                release();
            });
            await Promise.resolve();
            assert.equal(fourthResolved, false);
            assert.equal(limiter.getStats().queueLength, 1);

            // Advance past 1 hour from r1/r2 (still within 1 hour of r3) -> r1/r2 expire, RPH drops to 1
            fakeNow = 1_700_000_000_000 + 3_600_001;
            limiter.updateConfig(limiter.getConfig()); // trigger _drain immediately
            await fourthPromise;
            assert.equal(fourthResolved, true);
            assert.equal(limiter.getStats().queueLength, 0);
            assert.equal(limiter.getStats().recentRPH, 2); // r3 + r4
            assert.equal(limiter.getStats().recentRPM, 1); // r4 only
        } finally {
            limiter.updateConfig({ enabled: false, maxConcurrency: 0, requestsPerMinute: 0, requestsPerHour: 0 });
            Date.now = originalNow;
        }
    });

    it("enforces per-profile RPH independently and drains queue when disabled", async () => {
        const limiter = new LLMRateLimiter();
        try {
            limiter.updateConfig({
                enabled: true,
                maxConcurrency: 0,
                requestsPerMinute: 0,
                requestsPerHour: 0,
                perProfile: {
                    strict: { requestsPerHour: 1 },
                },
            });

            const r1 = await limiter.acquire("strict");
            r1();

            // Second request for 'strict' queues due to per-profile RPH=1
            let strictSecondResolved = false;
            const strictSecond = limiter.acquire("strict").then((release) => {
                strictSecondResolved = true;
                release();
            });
            await Promise.resolve();
            assert.equal(strictSecondResolved, false);

            // Different profile 'other' proceeds immediately
            const rOther = await limiter.acquire("other");
            rOther();
            assert.equal(limiter.getStats().perProfile.other.recentRPH, 1);
            assert.equal(limiter.getStats().perProfile.strict.queueLength, 1);

            // Disabling rate limiting immediately unblocks queued request
            limiter.updateConfig({
                enabled: false,
                maxConcurrency: 0,
                requestsPerMinute: 0,
                requestsPerHour: 0,
            });
            await strictSecond;
            assert.equal(strictSecondResolved, true);
            assert.equal(limiter.getStats().queueLength, 0);
        } finally {
            limiter.updateConfig({ enabled: false, maxConcurrency: 0, requestsPerMinute: 0, requestsPerHour: 0 });
        }
    });

    it("normalizes missing or negative requestsPerHour to 0", () => {
        const limiter = new LLMRateLimiter();
        limiter.updateConfig({
            enabled: true,
            maxConcurrency: -5,
            requestsPerMinute: Number.NaN,
            requestsPerHour: -10,
        });
        const cfg = limiter.getConfig();
        assert.equal(cfg.maxConcurrency, 0);
        assert.equal(cfg.requestsPerMinute, 0);
        assert.equal(cfg.requestsPerHour, 0);
    });
});

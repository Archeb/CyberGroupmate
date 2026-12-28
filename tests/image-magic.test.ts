/**
 * image-magic.test.ts — 文件头魔数识别单元测试
 *
 * 纯 Buffer 级别，不依赖 ffmpeg。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectImageFromBuffer, detectImageFromFile, resolveExtByMagic } from "../src/core/image-magic.js";

// ─── 最小合法样本（手工拼字节） ───

const GIF89A = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)]);
const GIF87A = Buffer.concat([Buffer.from("GIF87a"), Buffer.alloc(20)]);
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]); // CRC 填 0，识别逻辑不校验
}
const IHDR = pngChunk("IHDR", Buffer.alloc(13));
const IDAT = pngChunk("IDAT", Buffer.alloc(32));
function acTL(numFrames: number): Buffer {
    const d = Buffer.alloc(8); d.writeUInt32BE(numFrames, 0); d.writeUInt32BE(0, 4);
    return pngChunk("acTL", d);
}
/** 静态 PNG：签名 + IHDR + IDAT */
const PNG_STATIC = Buffer.concat([PNG_SIG, IHDR, IDAT]);
/** APNG（多帧）：签名 + IHDR + acTL(num_frames=3) + IDAT */
const APNG_MULTI = Buffer.concat([PNG_SIG, IHDR, acTL(3), IDAT]);
/** APNG 单帧：num_frames=1，按动图处理没有意义，视为静态 */
const APNG_SINGLE = Buffer.concat([PNG_SIG, IHDR, acTL(1), IDAT]);
/** acTL 出现在 IDAT 之后：违反 APNG 规范，不算动图 */
const PNG_ACTL_AFTER_IDAT = Buffer.concat([PNG_SIG, IHDR, IDAT, acTL(3)]);

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);

function webp(...chunks: Array<[string, Buffer]>): Buffer {
    const body = Buffer.concat(chunks.map(([t, d]) => {
        const len = Buffer.alloc(4); len.writeUInt32LE(d.length);
        return Buffer.concat([Buffer.from(t, "ascii"), len, d, ...(d.length & 1 ? [Buffer.alloc(1)] : [])]);
    }));
    const head = Buffer.alloc(12);
    head.write("RIFF", 0, "ascii"); head.writeUInt32LE(body.length + 4, 4); head.write("WEBP", 8, "ascii");
    return Buffer.concat([head, body]);
}
const VP8_DATA = Buffer.alloc(64);
const VP8L_DATA = Buffer.alloc(64);
const ANIM_DATA = Buffer.alloc(10);
const ANMF_DATA = Buffer.alloc(64);
const WEBP_STATIC = webp(["VP8 ", VP8_DATA]);
/** 压缩数据里碰巧含有 "ANMF" 字节，但不是独立 chunk —— 不能误判为动图 */
const VP8_WITH_FAKE_ANMF = Buffer.concat([Buffer.alloc(20), Buffer.from("ANMF"), Buffer.alloc(20)]);
const WEBP_STATIC_FAKE_ANMF = webp(["VP8 ", VP8_WITH_FAKE_ANMF]);
const WEBP_ANIMATED = webp(["VP8X", Buffer.alloc(10)], ["ANIM", ANIM_DATA], ["ANMF", ANMF_DATA]);
/** 奇数长度 chunk 的 padding 处理：ANIM 数据长 11（奇数）后紧跟 ANMF */
const WEBP_ANIMATED_ODD_PADDING = webp(["VP8X", Buffer.alloc(10)], ["ANIM", Buffer.alloc(11)], ["ANMF", ANMF_DATA]);
const WEBP_LOSSLESS_STATIC = webp(["VP8L", VP8L_DATA]);

const NOT_IMAGE = Buffer.from("PK\u0003\u0004 this is a zip archive, definitely not an image");
const TEXT = Buffer.from("hello world, plain text");

describe("image-magic: detectImageFromBuffer", () => {
    it("识别 GIF87a / GIF89a 为动图", () => {
        assert.deepEqual(detectImageFromBuffer(GIF89A), { kind: "gif", ext: ".gif", animated: true });
        assert.deepEqual(detectImageFromBuffer(GIF87A), { kind: "gif", ext: ".gif", animated: true });
    });

    it("识别静态 PNG", () => {
        assert.deepEqual(detectImageFromBuffer(PNG_STATIC), { kind: "png", ext: ".png", animated: false });
    });

    it("识别多帧 APNG 为动图", () => {
        assert.deepEqual(detectImageFromBuffer(APNG_MULTI), { kind: "apng", ext: ".png", animated: true });
    });

    it("单帧 APNG 视为静态 PNG", () => {
        const r = detectImageFromBuffer(APNG_SINGLE);
        assert.equal(r.animated, false);
        assert.equal(r.ext, ".png");
    });

    it("acTL 出现在 IDAT 之后不算 APNG", () => {
        const r = detectImageFromBuffer(PNG_ACTL_AFTER_IDAT);
        assert.equal(r.animated, false);
        assert.equal(r.kind, "png");
    });

    it("识别 JPEG", () => {
        assert.deepEqual(detectImageFromBuffer(JPEG), { kind: "jpeg", ext: ".jpg", animated: false });
    });

    it("识别静态 WebP（VP8 / VP8L）", () => {
        assert.deepEqual(detectImageFromBuffer(WEBP_STATIC), { kind: "webp", ext: ".webp", animated: false });
        assert.deepEqual(detectImageFromBuffer(WEBP_LOSSLESS_STATIC), { kind: "webp", ext: ".webp", animated: false });
    });

    it("识别动态 WebP（含 ANIM/ANMF chunk）", () => {
        assert.deepEqual(detectImageFromBuffer(WEBP_ANIMATED), { kind: "webp-animated", ext: ".webp", animated: true });
        assert.deepEqual(detectImageFromBuffer(WEBP_ANIMATED_ODD_PADDING), { kind: "webp-animated", ext: ".webp", animated: true });
    });

    it("压缩数据里偶然出现 ANMF 字节不误判为动态 WebP", () => {
        // 旧实现用 buf.includes("ANMF") 裸搜索，这个样本会被误判
        assert.ok(WEBP_STATIC_FAKE_ANMF.includes(Buffer.from("ANMF")), "样本本身应包含 ANMF 字节");
        assert.equal(detectImageFromBuffer(WEBP_STATIC_FAKE_ANMF).animated, false);
    });

    it("非图片内容返回 null", () => {
        for (const b of [NOT_IMAGE, TEXT, Buffer.alloc(0), Buffer.from("GIF"), Buffer.from("GIFxxa")]) {
            assert.deepEqual(detectImageFromBuffer(b), { kind: null, ext: null, animated: false });
        }
    });

    it("截断的文件头不会抛异常", () => {
        for (let n = 0; n <= PNG_SIG.length + 12; n++) {
            assert.doesNotThrow(() => detectImageFromBuffer(APNG_MULTI.subarray(0, n)));
        }
        for (let n = 0; n <= WEBP_ANIMATED.length; n++) {
            assert.doesNotThrow(() => detectImageFromBuffer(WEBP_ANIMATED.subarray(0, n)));
        }
    });

    it("只看前 64KB：acTL 在 64KB 之外时（违反规范，IDAT 必然已先出现）不会误判", () => {
        const big = Buffer.concat([PNG_SIG, IHDR, acTL(3), IDAT, Buffer.alloc(200 * 1024)]);
        assert.equal(detectImageFromBuffer(big.subarray(0, 64 * 1024)).animated, true);
    });
});

describe("image-magic: resolveExtByMagic", () => {
    it("命中图片魔数时返回标准扩展名", () => {
        assert.equal(resolveExtByMagic(GIF89A, ".jpg"), ".gif");
        assert.equal(resolveExtByMagic(PNG_STATIC, ".jpg"), ".png");
        assert.equal(resolveExtByMagic(APNG_MULTI, ".suf"), ".png");
        assert.equal(resolveExtByMagic(JPEG, ".png"), ".jpg");
        assert.equal(resolveExtByMagic(WEBP_STATIC, ".jpg"), ".webp");
        assert.equal(resolveExtByMagic(WEBP_ANIMATED, ".png"), ".webp");
    });

    it("未命中图片魔数时沿用 fallback", () => {
        assert.equal(resolveExtByMagic(TEXT, ".txt"), ".txt");
        assert.equal(resolveExtByMagic(Buffer.alloc(0), ".bin"), ".bin");
    });

    it("对超大 buffer 只读头部", () => {
        const big = Buffer.concat([GIF89A, Buffer.alloc(5 * 1024 * 1024)]);
        assert.equal(resolveExtByMagic(big, ".png"), ".gif");
    });
});

describe("image-magic: detectImageFromFile", () => {
    it("文件不存在时返回 null 而不抛异常", () => {
        assert.equal(detectImageFromFile("/nonexistent/path/xyz.jpg"), null);
    });
});

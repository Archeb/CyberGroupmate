/**
 * sticker-animation.test.ts — 贴纸动图识别端到端测试
 *
 * 覆盖「错后缀动图被压成单帧静态 PNG」问题的两侧：
 *   入站 media-downloader.saveMedia 按魔数落盘
 *   出站 OneBotAdapter.normalizeOutgoingImageFile 按魔数分流、不压平
 *
 * 样本用本机 ffmpeg 生成；无 ffmpeg 或缺少 apng/libwebp_anim 编码器时对应用例跳过。
 * 所有产物写入临时目录（cwd 被切换，qq-converted 缓存不会落到真实 workspace）。
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaDownloader } from "../src/core/media-downloader.js";
import { NotificationCenter } from "../src/event/notification-center.js";
import { OneBotAdapter } from "../src/adapter/onebot-adapter.js";
import type { OneBotConfig } from "../src/core/config.js";

// ─── ffmpeg 能力探测 ───

function hasFfmpeg(): boolean {
    return spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
}
function ffmpegSupports(decoder: string): boolean {
    if (!hasFfmpeg()) return false;
    const out = execFileSync("ffmpeg", ["-hide_banner", "-decoders"], { encoding: "utf8" });
    return new RegExp(`^\\s*\\S+\\s+${decoder}\\s`, "m").test(out);
}
function ffmpegSupportsEncoder(encoder: string): boolean {
    if (!hasFfmpeg()) return false;
    const out = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
    return new RegExp(`^\\s*\\S+\\s+${encoder}\\s`, "m").test(out);
}

const FFMPEG = hasFfmpeg();
const HAS_APNG = FFMPEG && ffmpegSupports("apng");
const HAS_WEBP_ANIM = FFMPEG && ffmpegSupports("webp_anim") && ffmpegSupportsEncoder("libwebp_anim");

const skipUnless = (ok: boolean) => (ok ? false : "本机 ffmpeg 不支持，跳过");

// ─── 样本生成 ───

function ff(args: string[]): void {
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

/** 三段纯色（红/绿/蓝）拼接的 6 帧素材参数 */
const COLOR_INPUTS = [
    "-f", "lavfi", "-i", "color=red:s=120x120:d=0.4:r=5",
    "-f", "lavfi", "-i", "color=green:s=120x120:d=0.4:r=5",
    "-f", "lavfi", "-i", "color=blue:s=120x120:d=0.4:r=5",
];
const CONCAT = "[0][1][2]concat=n=3:v=1:a=0";

function probeFrames(file: string): { codec: string; frames: number } {
    const out = execFileSync("ffprobe", [
        "-v", "error", "-count_frames", "-select_streams", "v:0",
        "-show_entries", "stream=codec_name,nb_read_frames", "-of", "csv=p=0", file,
    ], { encoding: "utf8" }).trim();
    const [codec, frames] = out.split(",");
    return { codec, frames: Number(frames) };
}

interface AdapterInternals {
    isAnimatedImagePath(p: string): boolean;
    normalizeOutgoingImageFile(f: unknown, o?: { preserveAnimation?: boolean; resizeForQqSticker?: boolean }): Promise<unknown>;
    resizeStickerImageForQq(p: string): string;
    convertToAnimatedGif(p: string): string;
}

function makeAdapter(): AdapterInternals {
    const nc = new NotificationCenter(join(tmpdir(), `sticker-anim-${randomUUID()}.jsonl`), false);
    const cfg: OneBotConfig = { wsUrl: "ws://127.0.0.1:6700/onebot", selfId: "123456789" };
    // 测试只调用纯函数式的私有方法，不建立连接；通过断言访问私有成员
    return new OneBotAdapter(cfg, nc) as unknown as AdapterInternals;
}

async function normalizeSticker(adapter: AdapterInternals, file: string): Promise<string> {
    const out = await adapter.normalizeOutgoingImageFile(file, { preserveAnimation: true, resizeForQqSticker: true });
    assert.equal(typeof out, "string", "normalizeOutgoingImageFile 应返回路径字符串");
    return out as string;
}

/** qq-converted 缓存目录里由指定源文件名派生的产物（源 basename 去扩展名作前缀） */
function derivedOutputs(root: string, sourceFile: string, ext: string): string[] {
    const dir = join(root, "workspace", "Downloads", "other", "qq-converted");
    if (!existsSync(dir)) return [];
    const stem = sourceFile.split("/").pop()!.replace(/\.[^.]*$/, "");
    return readdirSync(dir).filter(f => f.startsWith(`${stem}_`) && f.endsWith(ext));
}

describe("贴纸动图：入站按魔数落盘", () => {
    const DIR = join(tmpdir(), `cgm-magic-inbound-${randomUUID()}`);
    let downloader: MediaDownloader;

    before(() => { rmSync(DIR, { recursive: true, force: true }); downloader = new MediaDownloader({ downloadDir: DIR, retentionDays: 1 }); });
    after(() => { downloader?.dispose(); rmSync(DIR, { recursive: true, force: true }); });

    const GIF_BYTES = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(32)]);
    const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
    const JPG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
    const WEBP_BYTES = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(32)]);

    it("假 .jpg 后缀的 GIF 存成 .gif", () => {
        const r = downloader.saveMedia(GIF_BYTES, { uniqueFileId: "fakegif", mediaType: "sticker", mimeType: "image/jpeg", fileName: "test.jpg" });
        assert.ok(r);
        assert.ok(r.path.endsWith("_fakegif.gif"), `实际路径: ${r.path}`);
        assert.ok(existsSync(r.path));
    });

    it("假 .suf 后缀的 PNG 存成 .png；假 .png 后缀的 JPEG 存成 .jpg；假 .jpg 的 WebP 存成 .webp", () => {
        const p = downloader.saveMedia(PNG_BYTES, { uniqueFileId: "fakepng", mediaType: "photo", fileName: "ABC.suf" });
        assert.ok(p?.path.endsWith("_fakepng.png"), p?.path);
        const j = downloader.saveMedia(JPG_BYTES, { uniqueFileId: "fakejpg", mediaType: "sticker", mimeType: "image/png" });
        assert.ok(j?.path.endsWith("_fakejpg.jpg"), j?.path);
        const w = downloader.saveMedia(WEBP_BYTES, { uniqueFileId: "fakewebp", mediaType: "photo", fileName: "x.jpg" });
        assert.ok(w?.path.endsWith("_fakewebp.webp"), w?.path);
    });

    it("非图片内容不受影响：沿用原扩展名", () => {
        const r = downloader.saveMedia(Buffer.from("definitely not an image"), { uniqueFileId: "plain", mediaType: "photo", mimeType: "image/jpeg", fileName: "a.jpg" });
        assert.ok(r?.path.endsWith("_plain.jpg"), r?.path);
    });

    it("documents 目录即使是图片内容也保留原后缀（不越权矫正）", () => {
        const r = downloader.saveMedia(GIF_BYTES, { uniqueFileId: "docgif", mediaType: "document", fileName: "report.gif" });
        assert.ok(r);
        assert.equal(r.category, "documents");
        assert.ok(r.path.endsWith("_docgif.gif"), r.path);
    });

    it("返回的 mimeType 仍为调用方声明的值（不被魔数改写）", () => {
        const r = downloader.saveMedia(GIF_BYTES, { uniqueFileId: "mimecheck", mediaType: "photo", mimeType: "image/jpeg" });
        assert.equal(r?.mimeType, "image/jpeg");
    });
});

describe("贴纸动图：出站不压平", () => {
    const ROOT = mkdtempSync(join(tmpdir(), `cgm-magic-outbound-${randomUUID()}`));
    const SAMPLES = join(ROOT, "samples");
    const originalCwd = process.cwd();
    let adapter: AdapterInternals;

    type Sample = { name: string; file: string };
    const mk = (name: string): Sample => ({ name, file: join(SAMPLES, name) });
    const samples: Record<string, Sample> = {};

    before(() => {
        adapter = makeAdapter();
        if (!FFMPEG) return;
        mkdirSync(SAMPLES); // ROOT 已由 mkdtempSync 创建，只需建样本子目录
        process.chdir(ROOT); // resizeStickerImageForQq / copyWithExtension 写 process.cwd()/workspace/...

        samples.fakeJpgGif = mk("fake.jpg");
        samples.fakePngGif = mk("fake.png");
        samples.noExtGif = mk("noext");
        samples.realGif = mk("real.gif");
        samples.staticJpg = mk("static.jpg");
        samples.staticPng = mk("static.png");
        samples.staticWebp = mk("static.webp");
        samples.apng = mk("anim.png");
        samples.animWebp = mk("anim.webp");
        for (const s of [samples.fakeJpgGif, samples.fakePngGif, samples.noExtGif, samples.realGif]) {
            ff([...COLOR_INPUTS, "-filter_complex", CONCAT, "-f", "gif", "-update", "1", s.file]);
        }
        for (const s of [samples.staticJpg, samples.staticPng, samples.staticWebp]) {
            ff(["-f", "lavfi", "-i", "color=gray:s=300x300:d=1", "-frames:v", "1", "-update", "1", s.file]);
        }
        if (HAS_APNG) {
            ff([...COLOR_INPUTS, "-filter_complex", `${CONCAT},format=rgba`, "-f", "apng", "-plays", "0", samples.apng.file]);
        }
        if (HAS_WEBP_ANIM) {
            ff([...COLOR_INPUTS, "-filter_complex", `${CONCAT},format=yuv420p`, "-c:v", "libwebp_anim", "-loop", "0", samples.animWebp.file]);
        }
    });

    after(() => {
        process.chdir(originalCwd);
        rmSync(ROOT, { recursive: true, force: true });
    });

    const has = (s: Sample | undefined): s is Sample => !!s && existsSync(s.file);

    it("isAnimatedImagePath 不再依赖扩展名", { skip: skipUnless(FFMPEG) }, () => {
        assert.equal(adapter.isAnimatedImagePath(samples.fakeJpgGif.file), true, ".jpg 后缀的 GIF");
        assert.equal(adapter.isAnimatedImagePath(samples.fakePngGif.file), true, ".png 后缀的 GIF");
        assert.equal(adapter.isAnimatedImagePath(samples.noExtGif.file), true, "无后缀的 GIF");
        assert.equal(adapter.isAnimatedImagePath(samples.realGif.file), true, "真 .gif");
        if (has(samples.apng)) assert.equal(adapter.isAnimatedImagePath(samples.apng.file), true, "APNG");
        if (has(samples.animWebp)) assert.equal(adapter.isAnimatedImagePath(samples.animWebp.file), true, "动态 WebP");
        assert.equal(adapter.isAnimatedImagePath(samples.staticJpg.file), false, "静态 .jpg");
        assert.equal(adapter.isAnimatedImagePath(samples.staticPng.file), false, "静态 .png");
        assert.equal(adapter.isAnimatedImagePath(samples.staticWebp.file), false, "静态 .webp");
    });

    it("顶 .jpg 后缀的多帧 GIF → 产出多帧 .gif，绝不生成 _w200.png", { skip: skipUnless(FFMPEG) }, async () => {
        const out = await normalizeSticker(adapter, samples.fakeJpgGif.file);
        assert.ok(out.endsWith(".gif"), `输出应为 .gif: ${out}`);
        const p = probeFrames(out);
        assert.equal(p.codec, "gif");
        assert.ok(p.frames > 1, `应多帧，实际 ${p.frames}`);
        assert.deepEqual(derivedOutputs(ROOT, samples.fakeJpgGif.file, ".png"), [], "fake 不应派生出任何压平的 .png");
    });

    it("顶 .png / 无后缀的多帧 GIF 同样产出多帧 .gif", { skip: skipUnless(FFMPEG) }, async () => {
        for (const s of [samples.fakePngGif, samples.noExtGif]) {
            const out = await normalizeSticker(adapter, s.file);
            assert.ok(out.endsWith(".gif"), `${s.name}: 输出应为 .gif: ${out}`);
            assert.ok(probeFrames(out).frames > 1, `${s.name}: 应多帧`);
            assert.deepEqual(derivedOutputs(ROOT, s.file, ".png"), [], `${s.name}: 不应派生出压平的 .png`);
        }
    });

    it("真 .gif 走动图缩放并保持多帧", { skip: skipUnless(FFMPEG) }, async () => {
        const out = await normalizeSticker(adapter, samples.realGif.file);
        assert.ok(out.endsWith(".gif"), out);
        assert.ok(probeFrames(out).frames > 1);
    });

    it("APNG → 多帧 .gif（而非单帧 .png）", { skip: skipUnless(HAS_APNG) }, async () => {
        const out = await normalizeSticker(adapter, samples.apng.file);
        assert.ok(out.endsWith(".gif"), out);
        const p = probeFrames(out);
        assert.equal(p.codec, "gif");
        assert.ok(p.frames > 1, `应多帧，实际 ${p.frames}`);
    });

    it("动态 WebP → 多帧 .gif（而非被 -frames:v 1 压平）", { skip: skipUnless(HAS_WEBP_ANIM) }, async () => {
        const out = await normalizeSticker(adapter, samples.animWebp.file);
        assert.ok(out.endsWith(".gif"), out);
        assert.ok(probeFrames(out).frames > 1);
        assert.deepEqual(derivedOutputs(ROOT, samples.animWebp.file, ".png"), [], "anim.webp 不应派生出压平的 .png");
    });

    it("静态图回归：.jpg / .png / 静态 .webp 仍产出 _w200.png 单帧", { skip: skipUnless(FFMPEG) }, async () => {
        for (const s of [samples.staticJpg, samples.staticPng, samples.staticWebp]) {
            const out = await normalizeSticker(adapter, s.file);
            assert.ok(out.endsWith("_w200.png"), `${s.name}: 应产出 _w200.png: ${out}`);
            assert.equal(probeFrames(out).frames, 1);
            const head = readFileSync(out).subarray(0, 8);
            assert.equal(head.toString("hex"), "89504e470d0a1a0a", `${s.name}: 应为 PNG 内容`);
        }
    });

    it("转 GIF 失败的动图回退：透传原文件，绝不进 -frames:v 1", { skip: skipUnless(HAS_WEBP_ANIM) }, async () => {
        // 模拟旧版 ffmpeg 无法解码 ANIM/ANMF：让 convertToAnimatedGif 直接失败返回原路径
        const original = adapter.convertToAnimatedGif.bind(adapter);
        let resizeCalledWith: string | null = null;
        const originalResize = adapter.resizeStickerImageForQq.bind(adapter);
        const patched = adapter as unknown as Record<string, unknown>;
        patched.convertToAnimatedGif = (p: string) => p; // 失败 → 原样返回
        patched.resizeStickerImageForQq = (p: string) => { resizeCalledWith = p; return originalResize(p); };

        try {
            const out = await normalizeSticker(adapter, samples.animWebp.file);
            assert.equal(resizeCalledWith, samples.animWebp.file, "resizeStickerImageForQq 应收到转码失败回退的原文件");
            assert.equal(out, samples.animWebp.file, "非 GIF 动图应原样透传");
            assert.deepEqual(derivedOutputs(ROOT, samples.animWebp.file, ".png"), [], "anim.webp 不得派生出压平的 .png");
            // 原文件内容未被改动
            assert.equal(probeFrames(out).frames > 1, true);
        } finally {
            patched.convertToAnimatedGif = original;
            patched.resizeStickerImageForQq = originalResize;
        }
    });

    it("动图缓存键与旧版不同：同一源文件在新旧 suffix 下 hash 不相等", { skip: skipUnless(FFMPEG) }, async () => {
        // 旧版 resizeStickerImageForQq 用 suffix "sticker-anim-w200" 计算 sha1 前 16 位；
        // 新版用 "sticker-anim-w200-v2"。两者 hash 必须不同，残留的旧坏缓存才不会被命中。
        const out = await normalizeSticker(adapter, samples.realGif.file);
        const newHash = out.match(/_([0-9a-f]{16})_w200\.gif$/)?.[1];
        assert.ok(newHash, `输出文件名应含 16 位 hash: ${out}`);
        const st = statSync(samples.realGif.file);
        const key = `${samples.realGif.file}:${st.size}:${st.mtimeMs}`;
        const oldHash = createHash("sha1").update(`${key}:sticker-anim-w200`).digest("hex").slice(0, 16);
        assert.notEqual(newHash, oldHash, "新缓存键不得与旧键相同");
        assert.equal(newHash, createHash("sha1").update(`${key}:sticker-anim-w200-v2`).digest("hex").slice(0, 16), "应为 -v2 键");
    });

    it("normalizeOutgoingImageFile 对非字符串/不存在的路径原样返回", async () => {
        assert.equal(await adapter.normalizeOutgoingImageFile(undefined, { preserveAnimation: true }), undefined);
        assert.equal(await adapter.normalizeOutgoingImageFile(42, { preserveAnimation: true }), 42);
        const missing = join(SAMPLES, "does-not-exist.gif");
        assert.equal(await adapter.normalizeOutgoingImageFile(missing, { preserveAnimation: true }), missing);
    });

    it("写一份假 .gif（内容为静态 PNG），不应被当成动图", async () => {
        const fake = join(SAMPLES, "static-as.gif");
        writeFileSync(fake, readFileSync(samples.staticPng.file));
        assert.equal(adapter.isAnimatedImagePath(fake), false, "内容是 PNG 的 .gif 不应判为动图");
    });
});

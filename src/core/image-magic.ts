/**
 * image-magic.ts — 基于文件头魔数（magic bytes）的图片类型识别
 *
 * QQ / OneBot 上报的图片文件名后缀经常与真实内容不符（GIF 顶着 .jpg/.png/.suf 等），
 * 任何只看扩展名的判断都会把动图误判为静态图。入站落盘与出站贴纸处理统一走这里。
 */

import { closeSync, openSync, readSync } from "node:fs";

/** 只读文件头这么多字节：足以覆盖 GIF 头、RIFF/WEBP 头、PNG 的 IHDR→acTL 等前导 chunk */
export const IMAGE_HEAD_BYTES = 64 * 1024;

export type ImageKind = "gif" | "png" | "apng" | "jpeg" | "webp" | "webp-animated";

export interface ImageHeadInfo {
    /** 识别出的真实内容类型；无法识别为图片时为 null */
    kind: ImageKind | null;
    /** 该 kind 对应的标准扩展名（含点） */
    ext: string | null;
    /** 是否为动图（GIF / APNG / 动态 WebP） */
    animated: boolean;
}

const MAGIC_GIF = Buffer.from([0x47, 0x49, 0x46]); // "GIF"
const MAGIC_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAGIC_JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const ASCII_RIFF = "RIFF";
const ASCII_WEBP = "WEBP";

function startsWith(buf: Buffer, magic: Buffer): boolean {
    return buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic);
}

/**
 * 解析 PNG chunk 序列，判断是否为 APNG。
 * 按 APNG 规范，acTL 必须出现在第一个 IDAT 之前；只认这个位置的 acTL。
 * acTL 数据区：num_frames(u32) num_plays(u32)；单帧 APNG 等同静态图。
 */
function isAnimatedPng(buf: Buffer): boolean {
    let offset = 8; // 跳过 8 字节签名
    while (offset + 8 <= buf.length) {
        const length = buf.readUInt32BE(offset);
        const type = buf.toString("ascii", offset + 4, offset + 8);
        if (type === "acTL") {
            if (offset + 8 + 4 > buf.length) return false;
            return buf.readUInt32BE(offset + 8) > 1;
        }
        if (type === "IDAT") return false;
        // length(4) + type(4) + data(length) + crc(4)
        offset += 12 + length;
    }
    return false;
}

/**
 * 解析 RIFF/WEBP chunk 序列，判断是否为动态 WebP。
 * 动态 WebP 必含 ANIM 块（紧跟 VP8X），逐帧数据在 ANMF 块中。
 * 不用裸搜索 "ANMF"，避免命中 VP8/VP8L 压缩数据里的偶然字节。
 */
function isAnimatedWebp(buf: Buffer): boolean {
    let offset = 12; // "RIFF" + size + "WEBP"
    while (offset + 8 <= buf.length) {
        const type = buf.toString("ascii", offset, offset + 4);
        const length = buf.readUInt32LE(offset + 4);
        if (type === "ANIM" || type === "ANMF") return true;
        // chunk 头(8) + data(length) + 若 length 为奇数补 1 字节 padding
        offset += 8 + length + (length & 1);
    }
    return false;
}

/** 从已读取的文件头 Buffer 识别图片类型 */
export function detectImageFromBuffer(head: Buffer): ImageHeadInfo {
    if (startsWith(head, MAGIC_GIF) && head.length >= 6) {
        const ver = head.toString("ascii", 3, 6);
        if (ver === "87a" || ver === "89a") {
            return { kind: "gif", ext: ".gif", animated: true };
        }
        return { kind: null, ext: null, animated: false };
    }
    if (startsWith(head, MAGIC_PNG)) {
        if (isAnimatedPng(head)) return { kind: "apng", ext: ".png", animated: true };
        return { kind: "png", ext: ".png", animated: false };
    }
    if (startsWith(head, MAGIC_JPEG)) {
        return { kind: "jpeg", ext: ".jpg", animated: false };
    }
    if (head.length >= 12 && head.toString("ascii", 0, 4) === ASCII_RIFF && head.toString("ascii", 8, 12) === ASCII_WEBP) {
        if (isAnimatedWebp(head)) return { kind: "webp-animated", ext: ".webp", animated: true };
        return { kind: "webp", ext: ".webp", animated: false };
    }
    return { kind: null, ext: null, animated: false };
}

/** 读取文件头并识别；文件不存在或读取失败时返回 null */
export function detectImageFromFile(filePath: string): ImageHeadInfo | null {
    let fd: number | null = null;
    try {
        fd = openSync(filePath, "r");
        const head = Buffer.alloc(IMAGE_HEAD_BYTES);
        const n = readSync(fd, head, 0, IMAGE_HEAD_BYTES, 0);
        return detectImageFromBuffer(head.subarray(0, n));
    } catch {
        return null;
    } finally {
        if (fd !== null) {
            try { closeSync(fd); } catch { /* ignore */ }
        }
    }
}

/**
 * 按魔数决定落盘扩展名。
 *
 * @param buffer 文件内容（只看前 IMAGE_HEAD_BYTES 字节）
 * @param fallbackExt 魔数无法识别时使用的扩展名
 * @returns 识别为图片则返回标准扩展名，否则返回 fallbackExt
 */
export function resolveExtByMagic(buffer: Buffer, fallbackExt: string): string {
    const info = detectImageFromBuffer(buffer.subarray(0, IMAGE_HEAD_BYTES));
    return info.ext ?? fallbackExt;
}

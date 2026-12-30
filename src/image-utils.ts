/**
 * IM 图片辅助工具：魔数识别、会话帧图片块提取与本地 Markdown 图片路径解析。
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageBlock, OutboundImage, SessionActionFrame } from "./types.ts";

/** 本地回发单张图片体积上限（20 MiB）。 */
const MAX_OUTBOUND_IMAGE_BYTES = 20 * 1024 * 1024;
/** 远程入站图片下载体积上限（10 MiB）。 */
export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
/** 远程入站图片下载超时（毫秒）。 */
const INBOUND_IMAGE_TIMEOUT_MS = 20_000;
/** 支持从 Markdown 链接自动回发的图片后缀。 */
const LOCAL_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
/** 匹配 Markdown 图片语法 `![alt](target)`。 */
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/g;

/** 将原始图片字节转为 Facet `ImageBlock`，并校验体积与魔数格式。 */
export function bufferToImageBlock(
	bytes: Uint8Array,
	options?: { name?: string; fallbackMimeType?: string; maxBytes?: number },
): ImageBlock {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	const limit = options?.maxBytes ?? MAX_INBOUND_IMAGE_BYTES;
	if (buf.byteLength === 0) {
		throw new Error("图片内容为空");
	}
	if (buf.byteLength > limit) {
		throw new Error(`图片体积超过 ${String(Math.round(limit / (1024 * 1024)))} MB 上限`);
	}
	const detected = detectImageMimeType(buf);
	const fallback =
		options?.fallbackMimeType && options.fallbackMimeType.toLowerCase().startsWith("image/")
			? options.fallbackMimeType.toLowerCase()
			: undefined;
	const mimeType = detected ?? fallback;
	if (mimeType === undefined) {
		throw new Error("不支持的图片格式");
	}
	return {
		type: "image",
		data: buf.toString("base64"),
		mimeType,
		name: options?.name || `image${extensionForImageMime(mimeType)}`,
	};
}

/** 从远程 HTTP(S) URL 下载图片并转换为 `ImageBlock`（带超时、体积上限与魔数校验）。 */
export async function fetchImageBlockFromUrl(
	url: string,
	options?: {
		headers?: Record<string, string>;
		name?: string;
		fallbackMimeType?: string;
		maxBytes?: number;
		timeoutMs?: number;
		fetchFn?: typeof fetch;
	},
): Promise<ImageBlock> {
	const fetchFn = options?.fetchFn ?? fetch;
	const limit = options?.maxBytes ?? MAX_INBOUND_IMAGE_BYTES;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? INBOUND_IMAGE_TIMEOUT_MS);
	try {
		const response = await fetchFn(url, {
			method: "GET",
			headers: options?.headers,
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(`图片下载失败 (HTTP ${String(response.status)})`);
		}
		const declaredLen = Number(response.headers.get("content-length"));
		if (Number.isFinite(declaredLen) && declaredLen > limit) {
			throw new Error(`图片体积超过 ${String(Math.round(limit / (1024 * 1024)))} MB 上限`);
		}
		const bytes = Buffer.from(await response.arrayBuffer());
		const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim();
		return bufferToImageBlock(bytes, {
			name: options?.name,
			fallbackMimeType: options?.fallbackMimeType ?? headerMime,
			maxBytes: limit,
		});
	} finally {
		clearTimeout(timer);
	}
}

/** 根据文件头魔数识别常见图片 MIME 类型。 */
export function detectImageMimeType(bytes: Uint8Array): string | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (bytes.length >= 6) {
		const sig = Buffer.from(bytes.subarray(0, 6)).toString("ascii");
		if (sig === "GIF87a" || sig === "GIF89a") {
			return "image/gif";
		}
	}
	if (
		bytes.length >= 12 &&
		Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
		Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return undefined;
}

/** 按图片 MIME 类型返回常用扩展名。 */
export function extensionForImageMime(mimeType: string): string {
	switch (mimeType.toLowerCase()) {
		case "image/jpeg":
		case "image/jpg":
			return ".jpg";
		case "image/gif":
			return ".gif";
		case "image/webp":
			return ".webp";
		default:
			return ".png";
	}
}

function parseImageBlocksFromContent(content: unknown): ImageBlock[] {
	if (!Array.isArray(content)) {
		return [];
	}
	const images: ImageBlock[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const item = block as { type?: unknown; data?: unknown; mimeType?: unknown; name?: unknown };
		if (
			item.type === "image" &&
			typeof item.data === "string" &&
			item.data.length > 0 &&
			typeof item.mimeType === "string" &&
			item.mimeType.startsWith("image/")
		) {
			images.push({
				type: "image",
				data: item.data,
				mimeType: item.mimeType,
				...(typeof item.name === "string" && item.name.length > 0 ? { name: item.name } : {}),
			});
		}
	}
	return images;
}

/** 从助手消息帧（`chat/messageAppended` / `chat/messageUpdated`）提取图片块与消息标识。 */
export function extractAssistantImageBlocks(
	frame: SessionActionFrame,
): { messageId: string; images: ImageBlock[] } | undefined {
	const action = frame.action;
	if (action.type !== "chat/messageAppended" && action.type !== "chat/messageUpdated") {
		return undefined;
	}
	const message = action.message;
	if (typeof message !== "object" || message === null || Array.isArray(message)) {
		return undefined;
	}
	if ((message as { role?: unknown }).role !== "assistant") {
		return undefined;
	}
	const messageId = typeof action.messageId === "string" && action.messageId.length > 0 ? action.messageId : "assistant";
	const images = parseImageBlocksFromContent((message as { content?: unknown }).content);
	return { messageId, images };
}

/** 从工具执行结束帧（`chat/toolCallFinished`）提取工具返回的图片块。 */
export function extractToolResultImageBlocks(frame: SessionActionFrame): ImageBlock[] {
	const action = frame.action;
	if (action.type !== "chat/toolCallFinished") {
		return [];
	}
	const output = action.output;
	if (typeof output !== "object" || output === null || Array.isArray(output)) {
		return [];
	}
	return parseImageBlocksFromContent((output as { content?: unknown }).content);
}

/** 从助手回复 Markdown 中提取本地图片路径（支持绝对路径、`file://` URL 及相对路径）。 */
export function extractLocalImagePaths(text: string): string[] {
	const seen = new Set<string>();
	const paths: string[] = [];
	MARKDOWN_IMAGE_RE.lastIndex = 0;
	for (const match of text.matchAll(MARKDOWN_IMAGE_RE)) {
		const rawTarget = (match[1] ?? match[2] ?? "").trim();
		if (!rawTarget) continue;
		if (/^https?:\/\//i.test(rawTarget) || rawTarget.startsWith("data:")) {
			continue;
		}
		let localPath = rawTarget;
		if (/^file:\/\//i.test(rawTarget)) {
			try {
				localPath = fileURLToPath(rawTarget);
			} catch {
				continue;
			}
		}
		// 去掉可能附带的查询串或锚点
		localPath = localPath.replace(/[?#].*$/, "");
		if (!LOCAL_IMAGE_EXT_RE.test(localPath)) {
			continue;
		}
		if (!seen.has(localPath)) {
			seen.add(localPath);
			paths.push(localPath);
		}
	}
	return paths;
}

/** 将会话产出的图片块与回复中引用的本地图片文件合并去重，生成待回发的图片列表。 */
export async function resolveOutboundImages(
	imageBlocks: readonly ImageBlock[],
	assistantText: string,
	cwd?: string,
): Promise<OutboundImage[]> {
	const result: OutboundImage[] = [];
	const seenHashes = new Set<string>();

	const pushUnique = (bytes: Buffer, mimeType: string, fileName: string): void => {
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_OUTBOUND_IMAGE_BYTES) {
			return;
		}
		const hash = createHash("sha256").update(bytes).digest("hex");
		if (seenHashes.has(hash)) {
			return;
		}
		seenHashes.add(hash);
		result.push({ bytes, mimeType, fileName });
	};

	for (const [index, block] of imageBlocks.entries()) {
		const bytes = Buffer.from(block.data, "base64");
		const mimeType = detectImageMimeType(bytes) ?? block.mimeType;
		const fileName = block.name ?? `image-${index + 1}${extensionForImageMime(mimeType)}`;
		pushUnique(bytes, mimeType, fileName);
	}

	const localPaths = extractLocalImagePaths(assistantText);
	for (const rawPath of localPaths) {
		const fullPath = isAbsolute(rawPath) ? rawPath : cwd ? resolve(cwd, rawPath) : undefined;
		if (fullPath === undefined) continue;
		try {
			const info = await stat(fullPath);
			if (!info.isFile() || info.size === 0 || info.size > MAX_OUTBOUND_IMAGE_BYTES) {
				continue;
			}
			const bytes = await readFile(fullPath);
			const mimeType = detectImageMimeType(bytes);
			if (mimeType === undefined) {
				continue;
			}
			pushUnique(bytes, mimeType, basename(fullPath));
		} catch {
			// 本地路径不存在或不可读时跳过，不影响文本回复
		}
	}

	return result;
}

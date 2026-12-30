/**
 * IM 文件辅助工具：入站文件安全落盘、图片不支持模型时的文件降级、以及回复中本地文件链接解析。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extensionForImageMime } from "./image-utils.ts";
import type { ImageBlock, InboundFile, OutboundFile } from "./types.ts";

/** 入站普通文件体积上限（25 MiB）。 */
export const MAX_INBOUND_FILE_BYTES = 25 * 1024 * 1024;
/** 本地回发普通文件体积上限（25 MiB）。 */
const MAX_OUTBOUND_FILE_BYTES = 25 * 1024 * 1024;
/** 图片后缀集合（图片走 `sendImage`，不重复走 `sendFile`）。 */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
/** 匹配 Markdown 普通链接 `[label](target)`（排除以 `!` 开头的图片语法）。 */
const MARKDOWN_LINK_RE = /(?<!!)\[[^\]]+\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/g;

/** 图片模型不支持时的文件降级提示词。 */
export const IMAGE_FILE_FALLBACK_PROMPT =
	"当前会话模型不支持直接接收图片输入。用户发送的图片已作为文件保存到以下本地路径，请使用可用工具读取或分析这些图片文件后再回答。";

/** 清洗文件名，防止路径穿越或控制字符污染。 */
export function sanitizeFileName(rawName: string, fallback = "file.bin"): string {
	const base = rawName.replaceAll("\\", "/").split("/").at(-1) ?? "";
	const clean = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").trim();
	if (clean.length === 0 || clean === "." || clean === "..") {
		return fallback;
	}
	return clean.slice(0, 180);
}

/** 将入站文件落盘到工作区（或插件数据目录）并返回实际路径清单。 */
export async function saveInboundFilesToDisk(
	files: readonly InboundFile[],
	targetDir: string,
): Promise<Array<{ name: string; path: string; size: number }>> {
	await mkdir(targetDir, { recursive: true });
	const saved: Array<{ name: string; path: string; size: number }> = [];
	const stamp = Date.now();
	for (const [index, file] of files.entries()) {
		if (file.bytes.byteLength === 0 || file.bytes.byteLength > MAX_INBOUND_FILE_BYTES) {
			continue;
		}
		const safe = sanitizeFileName(file.name, `file-${index + 1}.bin`);
		const ext = extname(safe);
		const stem = ext ? safe.slice(0, -ext.length) : safe;
		const uniqueName = `${stem}-${stamp}-${index + 1}${ext}`;
		const fullPath = join(targetDir, uniqueName);
		await writeFile(fullPath, file.bytes);
		saved.push({ name: safe, path: fullPath, size: file.bytes.byteLength });
	}
	return saved;
}

/** 将 `ImageBlock[]` 转为 `InboundFile[]` 以便模型不支持视觉时落盘降级。 */
export function imageBlocksToInboundFiles(images: readonly ImageBlock[]): InboundFile[] {
	return images.map((img, index) => ({
		name: img.name || `image-${index + 1}${extensionForImageMime(img.mimeType)}`,
		bytes: Buffer.from(img.data, "base64"),
		mimeType: img.mimeType,
	}));
}

/** 判断会话发送错误是否由当前模型不支持图片输入引起。 */
export function isModelImageUnsupportedError(error: unknown): boolean {
	const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
	return (
		/(image|vision|multimodal|attachment)/.test(msg) &&
		/(not support|unsupported|does not support|cannot accept|doesn't support|不支持)/.test(msg)
	);
}

/** 从远程 HTTP(S) URL 下载普通文件并限制体积与超时。 */
export async function fetchFileFromUrl(
	url: string,
	options?: {
		headers?: Record<string, string>;
		name?: string;
		fallbackMimeType?: string;
		maxBytes?: number;
		timeoutMs?: number;
		fetchFn?: typeof fetch;
	},
): Promise<InboundFile> {
	const fetchFn = options?.fetchFn ?? fetch;
	const limit = options?.maxBytes ?? MAX_INBOUND_FILE_BYTES;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 25_000);
	try {
		const response = await fetchFn(url, {
			method: "GET",
			headers: options?.headers,
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(`文件下载失败 (HTTP ${String(response.status)})`);
		}
		const declaredLen = Number(response.headers.get("content-length"));
		if (Number.isFinite(declaredLen) && declaredLen > limit) {
			throw new Error(`文件体积超过 ${String(Math.round(limit / (1024 * 1024)))} MB 上限`);
		}
		const bytes = Buffer.from(await response.arrayBuffer());
		if (bytes.byteLength === 0 || bytes.byteLength > limit) {
			throw new Error("文件为空或超过体积上限");
		}
		const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim();
		return {
			name: sanitizeFileName(options?.name || "file.bin"),
			bytes,
			mimeType: options?.fallbackMimeType ?? headerMime ?? "application/octet-stream",
		};
	} finally {
		clearTimeout(timer);
	}
}

/** 从助手回复 Markdown 中提取本地非图片文件路径（支持绝对路径、`file://` 与相对路径）。 */
export function extractLocalFilePaths(text: string): string[] {
	const seen = new Set<string>();
	const paths: string[] = [];
	MARKDOWN_LINK_RE.lastIndex = 0;
	for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
		const rawTarget = (match[1] ?? match[2] ?? "").trim();
		if (!rawTarget) continue;
		if (/^https?:\/\//i.test(rawTarget) || rawTarget.startsWith("data:") || rawTarget.startsWith("mailto:") || rawTarget.startsWith("#")) {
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
		localPath = localPath.replace(/[?#].*$/, "");
		if (!localPath || IMAGE_EXT_RE.test(localPath)) {
			continue;
		}
		// 仅匹配有显式扩展名的本地文件，避免把普通目录或路由误当成附件
		if (!extname(localPath)) {
			continue;
		}
		if (!seen.has(localPath)) {
			seen.add(localPath);
			paths.push(localPath);
		}
	}
	return paths;
}

function guessMimeByExt(fileName: string): string {
	switch (extname(fileName).toLowerCase()) {
		case ".pdf":
			return "application/pdf";
		case ".txt":
		case ".log":
			return "text/plain";
		case ".md":
			return "text/markdown";
		case ".json":
			return "application/json";
		case ".csv":
			return "text/csv";
		case ".zip":
			return "application/zip";
		case ".docx":
			return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
		case ".xlsx":
			return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
		case ".pptx":
			return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
		default:
			return "application/octet-stream";
	}
}

/** 读取助手回复中引用的本地普通文件并去重，生成待回发列表。 */
export async function resolveOutboundFiles(assistantText: string, cwd?: string): Promise<OutboundFile[]> {
	const result: OutboundFile[] = [];
	const seenHashes = new Set<string>();
	for (const rawPath of extractLocalFilePaths(assistantText)) {
		const fullPath = isAbsolute(rawPath) ? rawPath : cwd ? resolve(cwd, rawPath) : undefined;
		if (fullPath === undefined) continue;
		try {
			const info = await stat(fullPath);
			if (!info.isFile() || info.size === 0 || info.size > MAX_OUTBOUND_FILE_BYTES) {
				continue;
			}
			const bytes = await readFile(fullPath);
			const hash = createHash("sha256").update(bytes).digest("hex");
			if (seenHashes.has(hash)) continue;
			seenHashes.add(hash);
			const fileName = basename(fullPath);
			result.push({ bytes, mimeType: guessMimeByExt(fileName), fileName });
		} catch {
			// 路径不存在或不可读时跳过
		}
	}
	return result;
}

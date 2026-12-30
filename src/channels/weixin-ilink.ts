/**
 * 微信 iLink Bot 协议实现（扫码登录 + `getupdates` 长轮询 + `sendmessage` 文本/图片回复 + CDN 媒体加解密）。
 *
 * 二维码使用 `qrcode` 在服务端本地生成内联 SVG，不依赖外部图片域名；`bot_token` 只由上层存进
 * Facet `ctx.secrets`，本模块不向前端暴露任何凭据。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { MAX_INBOUND_FILE_BYTES, sanitizeFileName } from "../file-utils.ts";
import { detectImageMimeType, extensionForImageMime } from "../image-utils.ts";
import type { ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

/** 官方 iLink Bot API 基址。 */
export const DEFAULT_WEIXIN_BASE_URL = "https://ilinkai.weixin.qq.com";
/** 官方微信 C2C CDN 基址。 */
export const WEIXIN_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
/** 允许访问的微信 CDN 主机名。 */
const WEIXIN_CDN_HOST = "novac2c.cdn.weixin.qq.com";
/** iLink 协议版本号。 */
const WEIXIN_PROTOCOL_VERSION = "2.4.6";
/** iLink 客户端整数版本号。 */
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6;
/** 单张入站图片解密前最大允许字节数（10 MiB）。 */
const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
/** 媒体下载/上传超时（毫秒）。 */
const MEDIA_TIMEOUT_MS = 30_000;
/** 默认长轮询超时（毫秒）。 */
const POLL_TIMEOUT_MS = 40_000;
/** 失败退避基础延迟（毫秒）。 */
const RETRY_BASE_MS = 1_500;
/** 失败退避上限（毫秒）。 */
const RETRY_MAX_MS = 30_000;
/** 发文本网络错误重试退避（毫秒）。 */
const TEXT_SEND_RETRY_DELAYS_MS = [400, 1_200];
/** 微信每条入站消息默认最大连续回复条数。 */
const WEIXIN_REPLY_BUDGET = 10;
/** 入站消息去重窗口上限。 */
const SEEN_MESSAGE_MAX_SIZE = 1000;

function baseInfo(): { channel_version: string; bot_agent: string } {
	return { channel_version: WEIXIN_PROTOCOL_VERSION, bot_agent: "FacetIM/0.3.0" };
}

/** 扫码登录启动结果。 */
export interface WeixinQrStartResult {
	/** 轮询用二维码 token */
	qrcode: string;
	/** 原始二维码内容链接 */
	qrcodeContent: string;
	/** 本地生成的内联 SVG 二维码 */
	qrSvg: string;
}

/** 扫码状态轮询结果。 */
export type WeixinQrStatusResult =
	| { status: "wait" | "scaned" | "expired" }
	| {
			status: "confirmed";
			botToken: string;
			ilinkBotId: string;
			ownerUserId?: string;
			baseUrl: string;
	  };

/** 构造 iLink 要求的随机 `X-WECHAT-UIN` 头。 */
function generateWechatUin(): string {
	const value = randomBytes(4).readUInt32BE(0);
	return Buffer.from(String(value), "utf8").toString("base64");
}

function buildHeaders(botToken?: string): Record<string, string> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"x-wechat-uin": generateWechatUin(),
		"ilink-app-id": "bot",
		"ilink-app-clientversion": String(ILINK_CLIENT_VERSION),
	};
	if (botToken !== undefined && botToken.length > 0) {
		headers.authorizationtype = "ilink_bot_token";
		headers.authorization = `Bearer ${botToken}`;
	}
	return headers;
}

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

/** 发起微信扫码登录，返回本地渲染的 SVG 二维码。 */
export async function startWeixinQrLogin(
	baseUrl: string = DEFAULT_WEIXIN_BASE_URL,
	fetchFn: typeof fetch = fetch,
): Promise<WeixinQrStartResult> {
	const endpoint = `${trimTrailingSlash(baseUrl)}/ilink/bot/get_bot_qrcode?bot_type=3`;
	const response = await fetchFn(endpoint, { method: "GET", headers: buildHeaders() });
	if (!response.ok) {
		throw new Error(`get_bot_qrcode HTTP ${response.status}`);
	}
	const body = (await response.json()) as {
		qrcode?: string;
		qrcode_img_content?: string;
		errmsg?: string;
	};
	if (!body.qrcode || !body.qrcode_img_content) {
		throw new Error(body.errmsg || "微信未返回有效二维码");
	}
	const qrSvg = await QRCode.toString(body.qrcode_img_content, {
		type: "svg",
		margin: 1,
		width: 220,
	});
	return {
		qrcode: body.qrcode,
		qrcodeContent: body.qrcode_img_content,
		qrSvg,
	};
}

/** 轮询微信扫码状态。 */
export async function pollWeixinQrStatus(
	qrcode: string,
	baseUrl: string = DEFAULT_WEIXIN_BASE_URL,
	fetchFn: typeof fetch = fetch,
): Promise<WeixinQrStatusResult> {
	const endpoint = `${trimTrailingSlash(baseUrl)}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
	const response = await fetchFn(endpoint, { method: "GET", headers: buildHeaders() });
	if (!response.ok) {
		throw new Error(`get_qrcode_status HTTP ${response.status}`);
	}
	const body = (await response.json()) as {
		status?: string;
		bot_token?: string;
		ilink_bot_id?: string;
		ilink_user_id?: string;
		baseurl?: string;
	};
	if (body.status === "confirmed" && body.bot_token) {
		return {
			status: "confirmed",
			botToken: body.bot_token,
			ilinkBotId: body.ilink_bot_id || "wechat-bot",
			...(typeof body.ilink_user_id === "string" && body.ilink_user_id.trim().length > 0
				? { ownerUserId: body.ilink_user_id.trim() }
				: {}),
			baseUrl: body.baseurl ? trimTrailingSlash(body.baseurl) : trimTrailingSlash(baseUrl),
		};
	}
	if (body.status === "scaned") {
		return { status: "scaned" };
	}
	if (body.status === "expired") {
		return { status: "expired" };
	}
	return { status: "wait" };
}

/** 微信 iLink 媒体引用字段。 */
export interface WeixinMediaRef {
	encrypt_query_param?: string;
	aes_key?: string;
	full_url?: string;
	encrypt_type?: number;
}

/** 微信 iLink 入站图片条目。 */
export interface WeixinImageItem {
	aeskey?: string;
	media?: WeixinMediaRef;
	mid_size?: number;
}

/** 计算 AES-128-ECB（PKCS#7 填充）后的密文字节数。 */
export function aesEcbPaddedSize(rawSize: number): number {
	return Math.ceil((rawSize + 1) / 16) * 16;
}

/** 解析微信 iLink 图片条目的 16 字节 AES 密钥（兼容 hex 与 base64 两种编码）。 */
export function parseWeixinImageAesKey(imageItem: WeixinImageItem): Buffer {
	const directHex = typeof imageItem.aeskey === "string" ? imageItem.aeskey.trim() : "";
	if (directHex.length > 0) {
		if (!/^[0-9a-fA-F]{32}$/.test(directHex)) {
			throw new Error("微信图片加密密钥格式无效");
		}
		return Buffer.from(directHex, "hex");
	}

	const rawB64 = typeof imageItem.media?.aes_key === "string" ? imageItem.media.aes_key.trim() : "";
	if (rawB64.length === 0 || rawB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
		throw new Error("微信图片缺少有效的加密密钥");
	}
	const decoded = Buffer.from(rawB64, "base64");
	if (decoded.length === 16) {
		return decoded;
	}
	if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
		return Buffer.from(decoded.toString("ascii"), "hex");
	}
	throw new Error("微信图片加密密钥长度无效");
}

/** 使用 AES-128-ECB 加密微信 CDN 媒体字节。 */
export function encryptWeixinMedia(plaintext: Buffer, key: Buffer): Buffer {
	if (key.length !== 16) {
		throw new Error("AES-128 密钥长度必须为 16 字节");
	}
	const cipher = createCipheriv("aes-128-ecb", key, null);
	return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** 使用 AES-128-ECB 解密微信 CDN 媒体字节。 */
export function decryptWeixinMedia(ciphertext: Buffer, key: Buffer): Buffer {
	if (key.length !== 16 || ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
		throw new Error("微信媒体密文数据无效");
	}
	const decipher = createDecipheriv("aes-128-ecb", key, null);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** 构造并校验微信 CDN 下载地址。 */
export function resolveWeixinMediaDownloadUrl(media: WeixinMediaRef | undefined): string {
	const query = typeof media?.encrypt_query_param === "string" ? media.encrypt_query_param.trim() : "";
	if (query.length > 0) {
		return `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(query)}`;
	}
	const fullUrl = typeof media?.full_url === "string" ? media.full_url.trim() : "";
	if (fullUrl.length === 0) {
		throw new Error("微信图片缺少下载地址");
	}
	const parsed = new URL(fullUrl);
	if (
		parsed.protocol !== "https:" ||
		parsed.hostname !== WEIXIN_CDN_HOST ||
		(parsed.port !== "" && parsed.port !== "443") ||
		!parsed.pathname.startsWith("/c2c/")
	) {
		throw new Error("微信图片下载地址不受信任");
	}
	parsed.username = "";
	parsed.password = "";
	parsed.hash = "";
	return parsed.toString();
}

/** 构造并校验微信 CDN 上传地址。 */
function resolveWeixinCdnUploadUrl(
	uploadResponse: { upload_full_url?: string; upload_param?: string },
	fileKey: string,
): string {
	const rawUrl =
		typeof uploadResponse.upload_full_url === "string" && uploadResponse.upload_full_url.trim().length > 0
			? uploadResponse.upload_full_url.trim()
			: typeof uploadResponse.upload_param === "string" && uploadResponse.upload_param.trim().length > 0
				? `${WEIXIN_CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadResponse.upload_param.trim())}&filekey=${encodeURIComponent(fileKey)}`
				: "";
	if (rawUrl.length === 0) {
		throw new Error("微信未返回有效的媒体上传地址");
	}
	const parsed = new URL(rawUrl);
	if (
		parsed.protocol !== "https:" ||
		parsed.hostname !== WEIXIN_CDN_HOST ||
		(parsed.port !== "" && parsed.port !== "443") ||
		parsed.pathname !== "/c2c/upload" ||
		parsed.username !== "" ||
		parsed.password !== ""
	) {
		throw new Error("微信媒体上传地址不受信任");
	}
	parsed.hash = "";
	return parsed.toString();
}

/** 从 iLink 入站消息的 `item_list` 中提取纯文本（含语音转文字）。 */
export function extractWeixinMessageText(itemList: unknown): string {
	if (!Array.isArray(itemList)) {
		return "";
	}
	const parts: string[] = [];
	for (const item of itemList) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as {
			type?: unknown;
			text_item?: { text?: unknown };
			voice_item?: { text?: unknown };
		};
		if (entry.type === 1 && typeof entry.text_item?.text === "string") {
			parts.push(entry.text_item.text);
		} else if (entry.type === 3 && typeof entry.voice_item?.text === "string") {
			parts.push(entry.voice_item.text);
		}
	}
	return parts.join("\n").trim();
}

/** 从 iLink 入站消息的 `item_list` 中提取所有图片条目。 */
export function extractWeixinImageItems(itemList: unknown): WeixinImageItem[] {
	if (!Array.isArray(itemList)) {
		return [];
	}
	const items: WeixinImageItem[] = [];
	for (const item of itemList) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as { image_item?: unknown };
		if (typeof entry.image_item === "object" && entry.image_item !== null && !Array.isArray(entry.image_item)) {
			items.push(entry.image_item as WeixinImageItem);
		}
	}
	return items;
}

/** 下载并解密 iLink 入站图片条目，转换为 Facet `ImageBlock[]`。 */
export async function downloadWeixinImages(
	imageItems: readonly WeixinImageItem[],
	fetchFn: typeof fetch = fetch,
): Promise<ImageBlock[]> {
	const images: ImageBlock[] = [];
	for (const [index, imageItem] of imageItems.entries()) {
		const key = parseWeixinImageAesKey(imageItem);
		const url = resolveWeixinMediaDownloadUrl(imageItem.media);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), MEDIA_TIMEOUT_MS);
		try {
			const response = await fetchFn(url, {
				method: "GET",
				signal: controller.signal,
				redirect: "manual",
			});
			if (!response.ok) {
				throw new Error(`微信图片下载失败 (HTTP ${response.status})`);
			}
			const declaredLen = Number(response.headers.get("content-length"));
			if (Number.isFinite(declaredLen) && declaredLen > MAX_INBOUND_IMAGE_BYTES + 16) {
				throw new Error("微信图片体积超过 10 MB 上限");
			}
			const ciphertext = Buffer.from(await response.arrayBuffer());
			if (ciphertext.byteLength > MAX_INBOUND_IMAGE_BYTES + 16) {
				throw new Error("微信图片体积超过 10 MB 上限");
			}
			const plain = decryptWeixinMedia(ciphertext, key);
			const mimeType = detectImageMimeType(plain);
			if (mimeType === undefined) {
				throw new Error("解密后的微信图片格式不受支持");
			}
			images.push({
				type: "image",
				data: plain.toString("base64"),
				mimeType,
				name: `weixin-image-${index + 1}${extensionForImageMime(mimeType)}`,
			});
		} finally {
			clearTimeout(timer);
		}
	}
	return images;
}

/** 微信 iLink 入站文件条目。 */
export interface WeixinFileItem {
	aeskey?: string;
	media?: WeixinMediaRef;
	file_name?: string;
	len?: string | number;
}

/** 从 iLink 入站消息的 `item_list` 中提取引用消息摘要（`ref_msg`）。 */
export function extractWeixinReplyQuote(itemList: unknown): string | undefined {
	if (!Array.isArray(itemList)) return undefined;
	for (const item of itemList) {
		if (typeof item !== "object" || item === null) continue;
		const ref = (item as { ref_msg?: Record<string, unknown> }).ref_msg;
		if (!ref || typeof ref !== "object") continue;
		const quoted = (ref.message_item as Record<string, unknown> | undefined) ?? undefined;
		const quotedText =
			typeof (quoted?.text_item as { text?: unknown } | undefined)?.text === "string"
				? ((quoted?.text_item as { text: string }).text).trim()
				: typeof (quoted?.voice_item as { text?: unknown } | undefined)?.text === "string"
					? ((quoted?.voice_item as { text: string }).text).trim()
					: "";
		if (quotedText.length > 0) return quotedText;
		const title = typeof ref.title === "string" ? ref.title.trim() : "";
		if (title.length > 0) return title;
		if (quoted?.type === 2 || quoted?.image_item) return "[图片]";
		if (quoted?.type === 4 || quoted?.file_item) {
			const name = (quoted?.file_item as { file_name?: unknown } | undefined)?.file_name;
			return typeof name === "string" && name.trim().length > 0 ? `[文件: ${name.trim()}]` : "[文件]";
		}
		if (quoted?.type === 5 || quoted?.video_item) return "[视频]";
		if (quoted?.type === 3 || quoted?.voice_item) return "[语音]";
	}
	return undefined;
}

/** 从 iLink 入站消息的 `item_list` 中提取所有普通文件条目。 */
export function extractWeixinFileItems(itemList: unknown): WeixinFileItem[] {
	if (!Array.isArray(itemList)) return [];
	const items: WeixinFileItem[] = [];
	for (const item of itemList) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as { file_item?: unknown };
		if (typeof entry.file_item === "object" && entry.file_item !== null && !Array.isArray(entry.file_item)) {
			items.push(entry.file_item as WeixinFileItem);
		}
	}
	return items;
}

/** 下载并解密 iLink 入站普通文件条目。 */
export async function downloadWeixinFiles(
	fileItems: readonly WeixinFileItem[],
	fetchFn: typeof fetch = fetch,
): Promise<InboundFile[]> {
	const files: InboundFile[] = [];
	for (const [index, fileItem] of fileItems.entries()) {
		const key = parseWeixinImageAesKey(fileItem);
		const url = resolveWeixinMediaDownloadUrl(fileItem.media);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), MEDIA_TIMEOUT_MS);
		try {
			const response = await fetchFn(url, {
				method: "GET",
				signal: controller.signal,
				redirect: "manual",
			});
			if (!response.ok) {
				throw new Error(`微信文件下载失败 (HTTP ${response.status})`);
			}
			const declaredLen = Number(response.headers.get("content-length"));
			if (Number.isFinite(declaredLen) && declaredLen > MAX_INBOUND_FILE_BYTES + 16) {
				throw new Error("微信文件体积超过 25 MB 上限");
			}
			const ciphertext = Buffer.from(await response.arrayBuffer());
			if (ciphertext.byteLength > MAX_INBOUND_FILE_BYTES + 16) {
				throw new Error("微信文件体积超过 25 MB 上限");
			}
			const plain = decryptWeixinMedia(ciphertext, key);
			files.push({
				name: sanitizeFileName(fileItem.file_name || `weixin-file-${index + 1}.bin`),
				bytes: plain,
			});
		} finally {
			clearTimeout(timer);
		}
	}
	return files;
}

/** 按 `seq` 或 `create_time_ms` 对单批拉取的微信消息做稳定排序。 */
export function orderWeixinMessages<T extends { seq?: number | string; create_time_ms?: number | string }>(
	messages: readonly T[],
): T[] {
	if (messages.length < 2) return [...messages];
	const field = (["seq", "create_time_ms"] as const).find((key) =>
		messages.every((m) => m[key] !== undefined && Number.isFinite(Number(m[key]))),
	);
	if (!field) return [...messages];
	return messages
		.map((item, idx) => ({ item, idx, order: Number(item[field]) }))
		.sort((a, b) => a.order - b.order || a.idx - b.idx)
		.map((x) => x.item);
}

/** 判断用户消息是否为微信续发指令（「继续」/「continue」）。 */
function isWeixinContinueCommand(text: string): boolean {
	return /^(继续|继续发|接着发|continue)$/i.test(text.trim());
}

type PendingOutboxItem =
	| { kind: "text"; text: string }
	| { kind: "image"; image: OutboundImage }
	| { kind: "file"; file: OutboundFile };

/** 微信 iLink Bot 适配器构造参数。 */
export interface WeixinIlinkAdapterOptions {
	/** 机器人唯一 ID */
	botId: string;
	/** 登录确认后拿到的 `bot_token` */
	botToken: string;
	/** API 基址 */
	baseUrl?: string;
	/** 初始长轮询游标 */
	initialBuf?: string;
	/** 游标推进回调（用于持久化） */
	onBufUpdate?: (buf: string) => void;
	/** 连接状态变化回调 */
	onStatus?: (status: "online" | "error", error?: string) => void;
	/** 收到文本消息回调 */
	onMessage: (message: InboundMessage) => Promise<void> | void;
	/** 可注入 fetch 方便单测 */
	fetchFn?: typeof fetch;
}

/** 微信 iLink Bot 长轮询适配器。 */
export class WeixinIlinkAdapter implements ImAdapter {
	private readonly botId: string;
	private readonly botToken: string;
	private readonly baseUrl: string;
	private readonly onBufUpdate: ((buf: string) => void) | undefined;
	private readonly onStatus: ((status: "online" | "error", error?: string) => void) | undefined;
	private readonly onMessage: (message: InboundMessage) => Promise<void> | void;
	private readonly fetchFn: typeof fetch;
	private buf: string;
	private running = false;
	private abortController: AbortController | undefined;
	private loopTask: Promise<void> | undefined;
	private readonly seenMessageIds = new Set<string>();
	private readonly typingTickets = new Map<string, string>();
	private readonly replyBudget = new Map<string, number>();
	private readonly pendingOutbox = new Map<string, PendingOutboxItem[]>();
	private readonly lastContextTokens = new Map<string, string>();

	constructor(options: WeixinIlinkAdapterOptions) {
		this.botId = options.botId;
		this.botToken = options.botToken;
		this.baseUrl = trimTrailingSlash(options.baseUrl || DEFAULT_WEIXIN_BASE_URL);
		this.buf = options.initialBuf ?? "";
		this.onBufUpdate = options.onBufUpdate;
		this.onStatus = options.onStatus;
		this.onMessage = options.onMessage;
		this.fetchFn = options.fetchFn ?? fetch;
	}

	async start(): Promise<void> {
		if (this.running) {
			return;
		}
		this.running = true;
		// 通知 iLink 网关机器人上线（部分环境可选，失败不阻断拉取）
		await this.fetchFn(`${this.baseUrl}/ilink/bot/msg/notifystart`, {
			method: "POST",
			headers: buildHeaders(this.botToken),
			body: JSON.stringify({ base_info: baseInfo() }),
		}).catch(() => undefined);
		this.onStatus?.("online");
		this.loopTask = this.pollLoop();
	}

	async stop(): Promise<void> {
		this.running = false;
		this.abortController?.abort();
		if (this.loopTask !== undefined) {
			await this.loopTask.catch(() => undefined);
			this.loopTask = undefined;
		}
		await this.fetchFn(`${this.baseUrl}/ilink/bot/msg/notifystop`, {
			method: "POST",
			headers: buildHeaders(this.botToken),
			body: JSON.stringify({ base_info: baseInfo() }),
		}).catch(() => undefined);
	}

	async sendText(
		chatId: string,
		text: string,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<void> {
		const contextToken = options?.contextToken || this.lastContextTokens.get(chatId);
		if (!contextToken) {
			throw new Error("缺少微信 context_token，需先收到用户消息后再回复");
		}
		const remaining = this.replyBudget.get(chatId) ?? WEIXIN_REPLY_BUDGET;
		if (remaining <= 0) {
			this.enqueueOutbox(chatId, { kind: "text", text });
			return;
		}
		if (remaining === 1 && (this.pendingOutbox.get(chatId)?.length ?? 0) > 0) {
			this.enqueueOutbox(chatId, { kind: "text", text });
			await this.flushBudgetNotice(chatId, contextToken);
			return;
		}
		await this.sendTextDirect(chatId, text, contextToken);
		this.consumeBudget(chatId);
	}

	private async sendTextDirect(chatId: string, text: string, contextToken: string): Promise<void> {
		const endpoint = `${this.baseUrl}/ilink/bot/sendmessage`;
		const clientId = `facet-im-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const payload = JSON.stringify({
			msg: {
				from_user_id: "",
				to_user_id: chatId,
				client_id: clientId,
				message_type: 2,
				message_state: 2,
				context_token: contextToken,
				item_list: [{ type: 1, text_item: { text } }],
			},
			base_info: baseInfo(),
		});
		let lastError: unknown;
		for (let attempt = 0; attempt <= TEXT_SEND_RETRY_DELAYS_MS.length; attempt += 1) {
			try {
				const response = await this.fetchFn(endpoint, {
					method: "POST",
					headers: buildHeaders(this.botToken),
					body: payload,
				});
				if (!response.ok) {
					throw new Error(`sendmessage HTTP ${response.status}`);
				}
				const body = (await response.json().catch(() => ({}))) as {
					ret?: number;
					errcode?: number;
					errmsg?: string;
				};
				const code = body.ret !== undefined && body.ret !== 0 ? body.ret : body.errcode;
				if (code !== undefined && code !== 0) {
					throw new Error(body.errmsg || `sendmessage failed (code=${String(code)})`);
				}
				return;
			} catch (error) {
				lastError = error;
				// 仅在网络层异常时重试，避免服务端已接收导致重复送达
				const isNetwork = error instanceof TypeError || (error instanceof Error && /fetch|network|ECONN/i.test(error.message));
				const delay = TEXT_SEND_RETRY_DELAYS_MS[attempt];
				if (!isNetwork || delay === undefined) {
					throw error;
				}
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}
		throw lastError;
	}

	async sendImage(
		chatId: string,
		image: OutboundImage,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<void> {
		const contextToken = options?.contextToken || this.lastContextTokens.get(chatId);
		if (!contextToken) {
			throw new Error("缺少微信 context_token，需先收到用户消息后再回复图片");
		}
		const remaining = this.replyBudget.get(chatId) ?? WEIXIN_REPLY_BUDGET;
		if (remaining <= 0) {
			this.enqueueOutbox(chatId, { kind: "image", image });
			return;
		}
		await this.sendMediaArtifact(chatId, image.bytes, 1, contextToken, ({ media, ciphertextSize }) => ({
			type: 2,
			image_item: { media, mid_size: ciphertextSize },
		}));
		this.consumeBudget(chatId);
	}

	async sendFile(
		chatId: string,
		file: OutboundFile,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<void> {
		const contextToken = options?.contextToken || this.lastContextTokens.get(chatId);
		if (!contextToken) {
			throw new Error("缺少微信 context_token，需先收到用户消息后再回复文件");
		}
		const remaining = this.replyBudget.get(chatId) ?? WEIXIN_REPLY_BUDGET;
		if (remaining <= 0) {
			this.enqueueOutbox(chatId, { kind: "file", file });
			return;
		}
		await this.sendMediaArtifact(chatId, file.bytes, 3, contextToken, ({ media }) => ({
			type: 4,
			file_item: { media, file_name: file.fileName, len: String(file.bytes.byteLength) },
		}));
		this.consumeBudget(chatId);
	}

	async sendTyping(chatId: string, active: boolean, options?: { contextToken?: string }): Promise<void> {
		let ticket = this.typingTickets.get(chatId);
		if (!ticket && active) {
			const contextToken = options?.contextToken || this.lastContextTokens.get(chatId);
			const cfgResp = await this.fetchFn(`${this.baseUrl}/ilink/bot/getconfig`, {
				method: "POST",
				headers: buildHeaders(this.botToken),
				body: JSON.stringify({
					ilink_user_id: chatId,
					...(contextToken ? { context_token: contextToken } : {}),
					base_info: baseInfo(),
				}),
			});
			if (cfgResp.ok) {
				const cfg = (await cfgResp.json().catch(() => ({}))) as { typing_ticket?: string };
				if (typeof cfg.typing_ticket === "string" && cfg.typing_ticket.trim().length > 0) {
					ticket = cfg.typing_ticket.trim();
					this.typingTickets.set(chatId, ticket);
				}
			}
		}
		if (!ticket) return;
		await this.fetchFn(`${this.baseUrl}/ilink/bot/sendtyping`, {
			method: "POST",
			headers: buildHeaders(this.botToken),
			body: JSON.stringify({
				ilink_user_id: chatId,
				typing_ticket: ticket,
				status: active ? 1 : 2,
				base_info: baseInfo(),
			}),
		}).catch(() => undefined);
	}

	private async sendMediaArtifact(
		chatId: string,
		bytes: Buffer,
		mediaType: 1 | 3,
		contextToken: string,
		createItem: (ctx: {
			media: { encrypt_query_param: string; aes_key: string; encrypt_type: number };
			ciphertextSize: number;
		}) => Record<string, unknown>,
	): Promise<void> {
		const fileKey = randomBytes(16).toString("hex");
		const aesKey = randomBytes(16);
		const rawMd5 = createHash("md5").update(bytes).digest("hex");
		const ciphertext = encryptWeixinMedia(bytes, aesKey);

		const uploadUrlResp = await this.fetchFn(`${this.baseUrl}/ilink/bot/getuploadurl`, {
			method: "POST",
			headers: buildHeaders(this.botToken),
			body: JSON.stringify({
				filekey: fileKey,
				media_type: mediaType,
				to_user_id: chatId,
				rawsize: bytes.byteLength,
				rawfilemd5: rawMd5,
				filesize: ciphertext.byteLength,
				no_need_thumb: true,
				aeskey: aesKey.toString("hex"),
				base_info: baseInfo(),
			}),
		});
		if (!uploadUrlResp.ok) {
			throw new Error(`getuploadurl HTTP ${uploadUrlResp.status}`);
		}
		const uploadMeta = (await uploadUrlResp.json()) as {
			ret?: number;
			errcode?: number;
			errmsg?: string;
			upload_full_url?: string;
			upload_param?: string;
		};
		if (
			(uploadMeta.ret !== undefined && uploadMeta.ret !== 0) ||
			(uploadMeta.errcode !== undefined && uploadMeta.errcode !== 0)
		) {
			throw new Error(
				uploadMeta.errmsg || `getuploadurl failed (${String(uploadMeta.ret ?? uploadMeta.errcode)})`,
			);
		}
		const cdnUploadUrl = resolveWeixinCdnUploadUrl(uploadMeta, fileKey);

		const uploadController = new AbortController();
		const uploadTimer = setTimeout(() => uploadController.abort(), MEDIA_TIMEOUT_MS);
		let downloadParam = "";
		try {
			const cdnResp = await this.fetchFn(cdnUploadUrl, {
				method: "POST",
				headers: {
					"content-type": "application/octet-stream",
					"content-length": String(ciphertext.byteLength),
				},
				body: new Uint8Array(ciphertext),
				signal: uploadController.signal,
				redirect: "error",
			});
			if (!cdnResp.ok) {
				throw new Error(`微信 CDN 上传失败 (HTTP ${cdnResp.status})`);
			}
			downloadParam = cdnResp.headers.get("x-encrypted-param")?.trim() ?? "";
			if (downloadParam.length === 0) {
				throw new Error("微信 CDN 上传响应缺少 x-encrypted-param");
			}
		} finally {
			clearTimeout(uploadTimer);
		}

		const sendResp = await this.fetchFn(`${this.baseUrl}/ilink/bot/sendmessage`, {
			method: "POST",
			headers: buildHeaders(this.botToken),
			body: JSON.stringify({
				msg: {
					from_user_id: "",
					to_user_id: chatId,
					client_id: `facet-im-media-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
					message_type: 2,
					message_state: 2,
					context_token: contextToken,
					item_list: [
						createItem({
							media: {
								encrypt_query_param: downloadParam,
								aes_key: Buffer.from(aesKey.toString("hex"), "utf8").toString("base64"),
								encrypt_type: 1,
							},
							ciphertextSize: ciphertext.byteLength,
						}),
					],
				},
				base_info: baseInfo(),
			}),
		});
		if (!sendResp.ok) {
			throw new Error(`sendmessage(media) HTTP ${sendResp.status}`);
		}
		const sendBody = (await sendResp.json().catch(() => ({}))) as {
			ret?: number;
			errcode?: number;
			errmsg?: string;
		};
		if (
			(sendBody.ret !== undefined && sendBody.ret !== 0) ||
			(sendBody.errcode !== undefined && sendBody.errcode !== 0)
		) {
			throw new Error(
				sendBody.errmsg || `sendmessage(media) failed (${String(sendBody.ret ?? sendBody.errcode)})`,
			);
		}
	}

	private enqueueOutbox(chatId: string, item: PendingOutboxItem): void {
		const queue = this.pendingOutbox.get(chatId) ?? [];
		queue.push(item);
		this.pendingOutbox.set(chatId, queue);
	}

	private consumeBudget(chatId: string): void {
		const current = this.replyBudget.get(chatId) ?? WEIXIN_REPLY_BUDGET;
		this.replyBudget.set(chatId, Math.max(0, current - 1));
	}

	private async flushBudgetNotice(chatId: string, contextToken: string): Promise<void> {
		const pending = this.pendingOutbox.get(chatId);
		if (!pending || pending.length === 0) return;
		await this.sendTextDirect(
			chatId,
			`还有 ${String(pending.length)} 条没发出：微信每条用户消息最多回复 ${String(WEIXIN_REPLY_BUDGET)} 条，回复「继续」接着发。`,
			contextToken,
		);
		this.replyBudget.set(chatId, 0);
	}

	private async flushPendingOutbox(chatId: string, contextToken: string): Promise<void> {
		const queue = this.pendingOutbox.get(chatId);
		if (!queue || queue.length === 0) return;
		while (queue.length > 0) {
			const remaining = this.replyBudget.get(chatId) ?? WEIXIN_REPLY_BUDGET;
			if (remaining <= 1 && queue.length > 1) {
				await this.flushBudgetNotice(chatId, contextToken);
				return;
			}
			const next = queue.shift();
			if (!next) break;
			if (next.kind === "text") {
				await this.sendTextDirect(chatId, next.text, contextToken);
			} else if (next.kind === "image") {
				await this.sendMediaArtifact(chatId, next.image.bytes, 1, contextToken, ({ media, ciphertextSize }) => ({
					type: 2,
					image_item: { media, mid_size: ciphertextSize },
				}));
			} else {
				await this.sendMediaArtifact(chatId, next.file.bytes, 3, contextToken, ({ media }) => ({
					type: 4,
					file_item: { media, file_name: next.file.fileName, len: String(next.file.bytes.byteLength) },
				}));
			}
			this.consumeBudget(chatId);
		}
		this.pendingOutbox.delete(chatId);
	}

	private rememberMessageId(id: string): void {
		if (this.seenMessageIds.size >= SEEN_MESSAGE_MAX_SIZE) {
			const oldest = this.seenMessageIds.values().next().value;
			if (oldest !== undefined) this.seenMessageIds.delete(oldest);
		}
		this.seenMessageIds.add(id);
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 8_000);
		try {
			const response = await this.fetchFn(`${this.baseUrl}/ilink/bot/getupdates`, {
				method: "POST",
				headers: buildHeaders(this.botToken),
				body: JSON.stringify({ get_updates_buf: this.buf }),
				signal: controller.signal,
			});
			if (!response.ok) {
				return { ok: false, detail: `HTTP ${response.status}` };
			}
			const body = (await response.json().catch(() => ({}))) as { ret?: number; errmsg?: string };
			if (body.ret !== undefined && body.ret !== 0) {
				return { ok: false, detail: body.errmsg || `ret=${String(body.ret)}` };
			}
			return { ok: true };
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") {
				// 长轮询被主动超时中断说明服务端连接可达
				return { ok: true };
			}
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		} finally {
			clearTimeout(timer);
		}
	}

	private async pollLoop(): Promise<void> {
		let retryMs = RETRY_BASE_MS;
		while (this.running) {
			const controller = new AbortController();
			this.abortController = controller;
			const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
			try {
				const response = await this.fetchFn(`${this.baseUrl}/ilink/bot/getupdates`, {
					method: "POST",
					headers: buildHeaders(this.botToken),
					body: JSON.stringify({ get_updates_buf: this.buf, base_info: baseInfo() }),
					signal: controller.signal,
				});
				clearTimeout(timer);
				if (!response.ok) {
					throw new Error(`getupdates HTTP ${response.status}`);
				}
				const body = (await response.json()) as {
					ret?: number;
					errcode?: number;
					errmsg?: string;
					msgs?: Array<{
						message_id?: string | number;
						seq?: number | string;
						create_time_ms?: number | string;
						from_user_id?: string;
						context_token?: string;
						item_list?: unknown;
						message_type?: number;
					}>;
					get_updates_buf?: string;
				};
				const providerCode = body.errcode !== undefined && body.errcode !== 0 ? body.errcode : body.ret;
				if (providerCode !== undefined && providerCode !== 0) {
					if (String(providerCode) === "-14") {
						this.running = false;
						this.onStatus?.("error", "微信登录凭据已失效（-14），请移除账号后重新扫码");
						break;
					}
					throw new Error(body.errmsg || `getupdates ret=${String(providerCode)}`);
				}
				retryMs = RETRY_BASE_MS;
				this.onStatus?.("online");
				if (typeof body.get_updates_buf === "string" && body.get_updates_buf !== this.buf) {
					this.buf = body.get_updates_buf;
					this.onBufUpdate?.(this.buf);
				}
				for (const msg of orderWeixinMessages(body.msgs ?? [])) {
					// 跳过机器人自己发出的消息（message_type === 2）
					if (msg.message_type === 2 || !msg.from_user_id) {
						continue;
					}
					const msgId = String(msg.message_id ?? Date.now());
					if (this.seenMessageIds.has(msgId)) {
						continue;
					}
					this.rememberMessageId(msgId);

					const chatId = msg.from_user_id;
					if (msg.context_token) {
						this.lastContextTokens.set(chatId, msg.context_token);
					}
					// 每收到一条新用户消息即刷新回复预算
					this.replyBudget.set(chatId, WEIXIN_REPLY_BUDGET);

					const text = extractWeixinMessageText(msg.item_list);
					const imageItems = extractWeixinImageItems(msg.item_list);
					const fileItems = extractWeixinFileItems(msg.item_list);
					const replyQuote = extractWeixinReplyQuote(msg.item_list);

					// 若存在因 10 条预算暂存的剩余分段，且用户回复「继续」，直接续发
					if (
						imageItems.length === 0 &&
						fileItems.length === 0 &&
						isWeixinContinueCommand(text) &&
						(this.pendingOutbox.get(chatId)?.length ?? 0) > 0 &&
						msg.context_token
					) {
						await this.flushPendingOutbox(chatId, msg.context_token);
						continue;
					}

					let images: ImageBlock[] | undefined;
					let imageError: string | undefined;
					if (imageItems.length > 0) {
						try {
							const downloaded = await downloadWeixinImages(imageItems, this.fetchFn);
							if (downloaded.length > 0) images = downloaded;
						} catch (error) {
							imageError = error instanceof Error ? error.message : String(error);
						}
					}
					let files: InboundFile[] | undefined;
					let fileError: string | undefined;
					if (fileItems.length > 0) {
						try {
							const downloaded = await downloadWeixinFiles(fileItems, this.fetchFn);
							if (downloaded.length > 0) files = downloaded;
						} catch (error) {
							fileError = error instanceof Error ? error.message : String(error);
						}
					}
					if (
						text.length === 0 &&
						(images === undefined || images.length === 0) &&
						imageError === undefined &&
						(files === undefined || files.length === 0) &&
						fileError === undefined
					) {
						continue;
					}
					await this.onMessage({
						botId: this.botId,
						channel: "weixin",
						chatId,
						senderId: chatId,
						messageId: msgId,
						text,
						...(images === undefined ? {} : { images }),
						...(imageError === undefined ? {} : { imageError }),
						...(files === undefined ? {} : { files }),
						...(fileError === undefined ? {} : { fileError }),
						...(replyQuote === undefined ? {} : { replyQuote }),
						...(msg.context_token === undefined ? {} : { contextToken: msg.context_token }),
						timestamp: Number(msg.create_time_ms) || Date.now(),
					});
				}
			} catch (error) {
				clearTimeout(timer);
				if (!this.running) {
					break;
				}
				if (error instanceof Error && error.name === "AbortError") {
					// 长轮询正常超时，立即进入下一轮
					continue;
				}
				this.onStatus?.("error", error instanceof Error ? error.message : String(error));
				await new Promise((resolve) => setTimeout(resolve, retryMs));
				retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
			}
		}
	}
}

/**
 * 微信 iLink Bot 协议实现（扫码登录 + `getupdates` 长轮询 + `sendmessage` 回复）。
 *
 * 二维码使用 `qrcode` 在服务端本地生成内联 SVG，不依赖外部图片域名；`bot_token` 只由上层存进
 * Facet `ctx.secrets`，本模块不向前端暴露任何凭据。
 */
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import type { ImAdapter, InboundMessage } from "../types.ts";

/** 官方 iLink Bot API 基址。 */
export const DEFAULT_WEIXIN_BASE_URL = "https://ilinkai.weixin.qq.com";
/** 默认长轮询超时（毫秒）。 */
const POLL_TIMEOUT_MS = 40_000;
/** 失败退避基础延迟（毫秒）。 */
const RETRY_BASE_MS = 1_500;
/** 失败退避上限（毫秒）。 */
const RETRY_MAX_MS = 30_000;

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
		baseurl?: string;
	};
	if (body.status === "confirmed" && body.bot_token) {
		return {
			status: "confirmed",
			botToken: body.bot_token,
			ilinkBotId: body.ilink_bot_id || "wechat-bot",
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

/** 从 iLink 入站消息的 `item_list` 中提取纯文本。 */
export function extractWeixinMessageText(itemList: unknown): string {
	if (!Array.isArray(itemList)) {
		return "";
	}
	const parts: string[] = [];
	for (const item of itemList) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as { type?: unknown; text_item?: { text?: unknown } };
		if (entry.type === 1 && typeof entry.text_item?.text === "string") {
			parts.push(entry.text_item.text);
		}
	}
	return parts.join("\n").trim();
}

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
	}

	async sendText(
		chatId: string,
		text: string,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<void> {
		if (!options?.contextToken) {
			throw new Error("缺少微信 context_token，需先收到用户消息后再回复");
		}
		const endpoint = `${this.baseUrl}/ilink/bot/sendmessage`;
		const response = await this.fetchFn(endpoint, {
			method: "POST",
			headers: buildHeaders(this.botToken),
			body: JSON.stringify({
				msg: {
					from_user_id: "",
					to_user_id: chatId,
					client_id: `facet-im-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
					message_type: 2,
					message_state: 2,
					context_token: options.contextToken,
					item_list: [
						{
							type: 1,
							text_item: { text },
						},
					],
				},
			}),
		});
		if (!response.ok) {
			throw new Error(`sendmessage HTTP ${response.status}`);
		}
		const body = (await response.json().catch(() => ({}))) as { ret?: number; errmsg?: string };
		if (body.ret !== undefined && body.ret !== 0) {
			throw new Error(body.errmsg || `sendmessage failed (ret=${String(body.ret)})`);
		}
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
					body: JSON.stringify({ get_updates_buf: this.buf }),
					signal: controller.signal,
				});
				clearTimeout(timer);
				if (!response.ok) {
					throw new Error(`getupdates HTTP ${response.status}`);
				}
				const body = (await response.json()) as {
					ret?: number;
					errmsg?: string;
					msgs?: Array<{
						message_id?: string | number;
						from_user_id?: string;
						context_token?: string;
						item_list?: unknown;
						message_type?: number;
					}>;
					get_updates_buf?: string;
				};
				if (body.ret !== undefined && body.ret !== 0) {
					throw new Error(body.errmsg || `getupdates ret=${String(body.ret)}`);
				}
				retryMs = RETRY_BASE_MS;
				this.onStatus?.("online");
				if (typeof body.get_updates_buf === "string" && body.get_updates_buf !== this.buf) {
					this.buf = body.get_updates_buf;
					this.onBufUpdate?.(this.buf);
				}
				for (const msg of body.msgs ?? []) {
					// 跳过机器人自己发出的消息（message_type === 2）
					if (msg.message_type === 2 || !msg.from_user_id) {
						continue;
					}
					const text = extractWeixinMessageText(msg.item_list);
					if (text.length === 0) {
						continue;
					}
					await this.onMessage({
						botId: this.botId,
						channel: "weixin",
						chatId: msg.from_user_id,
						senderId: msg.from_user_id,
						messageId: String(msg.message_id ?? Date.now()),
						text,
						...(msg.context_token === undefined ? {} : { contextToken: msg.context_token }),
						timestamp: Date.now(),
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

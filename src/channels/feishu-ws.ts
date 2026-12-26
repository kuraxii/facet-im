/**
 * 飞书 WebSocket 长连接适配器（基于 `@larksuiteoapi/node-sdk`）。
 *
 * 使用 `WSClient` 建立主动出站长连接，无需公网域名或 Webhook 反向代理。
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import type { ImAdapter, InboundMessage } from "../types.ts";

/** 去重窗口上限：防止网络重传导致重复执行。 */
const DEDUPE_MAX_SIZE = 500;

/** 飞书消息事件中关心的结构。 */
interface FeishuMessageEvent {
	sender?: { sender_type?: string; sender_id?: { open_id?: string; user_id?: string } };
	message?: {
		message_id?: string;
		chat_id?: string;
		message_type?: string;
		content?: string;
		create_time?: string;
	};
}

/** 从飞书 `content` JSON 字符串中提取纯文本并清理 `@_user_N` 占位符。 */
function parseFeishuText(messageType: string | undefined, rawContent: string | undefined): string {
	if (!rawContent) {
		return "";
	}
	try {
		const parsed = JSON.parse(rawContent) as Record<string, unknown>;
		if (messageType === "text" && typeof parsed.text === "string") {
			return parsed.text.replace(/@_user_\d+\s*/g, "").trim();
		}
		if (messageType === "post" && Array.isArray(parsed.content)) {
			const lines: string[] = [];
			for (const row of parsed.content) {
				if (!Array.isArray(row)) continue;
				const parts: string[] = [];
				for (const node of row) {
					if (typeof node === "object" && node !== null && (node as { tag?: unknown }).tag === "text") {
						const t = (node as { text?: unknown }).text;
						if (typeof t === "string") parts.push(t);
					}
				}
				if (parts.length > 0) lines.push(parts.join(""));
			}
			return lines.join("\n").replace(/@_user_\d+\s*/g, "").trim();
		}
	} catch {
		return "";
	}
	return "";
}

/** 飞书适配器参数。 */
export interface FeishuWsAdapterOptions {
	/** 机器人唯一 ID */
	botId: string;
	/** 飞书应用 App ID */
	appId: string;
	/** 飞书应用 App Secret */
	appSecret: string;
	/** 连接状态变化回调 */
	onStatus?: (status: "online" | "error", error?: string) => void;
	/** 收到文本消息回调 */
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

/** 飞书 WebSocket 长连接适配器。 */
export class FeishuWsAdapter implements ImAdapter {
	private readonly botId: string;
	private readonly client: Lark.Client;
	private readonly wsClient: Lark.WSClient;
	private readonly onStatus: ((status: "online" | "error", error?: string) => void) | undefined;
	private readonly onMessage: (message: InboundMessage) => Promise<void> | void;
	private readonly seenMessageIds = new Set<string>();
	private started = false;

	constructor(options: FeishuWsAdapterOptions) {
		this.botId = options.botId;
		this.onStatus = options.onStatus;
		this.onMessage = options.onMessage;
		this.client = new Lark.Client({
			appId: options.appId,
			appSecret: options.appSecret,
			loggerLevel: Lark.LoggerLevel.error,
		});
		this.wsClient = new Lark.WSClient({
			appId: options.appId,
			appSecret: options.appSecret,
			loggerLevel: Lark.LoggerLevel.error,
		});
	}

	async start(): Promise<void> {
		if (this.started) {
			return;
		}
		this.started = true;
		try {
			const dispatcher = new Lark.EventDispatcher({}).register({
				"im.message.receive_v1": async (data: FeishuMessageEvent) => {
					const message = data.message;
					if (!message?.chat_id || !message.message_id) {
						return;
					}
					if (this.seenMessageIds.has(message.message_id)) {
						return;
					}
					this.rememberMessageId(message.message_id);
					if (data.sender?.sender_type === "app") {
						return;
					}
					const text = parseFeishuText(message.message_type, message.content);
					if (text.length === 0) {
						return;
					}
					const senderId =
						data.sender?.sender_id?.open_id ?? data.sender?.sender_id?.user_id ?? message.chat_id;
					await this.onMessage({
						botId: this.botId,
						channel: "feishu",
						chatId: message.chat_id,
						senderId,
						messageId: message.message_id,
						text,
						timestamp: Number(message.create_time) || Date.now(),
					});
				},
			});
			await this.wsClient.start({ eventDispatcher: dispatcher });
			this.onStatus?.("online");
		} catch (error) {
			this.started = false;
			const detail = error instanceof Error ? error.message : String(error);
			this.onStatus?.("error", detail);
			throw error;
		}
	}

	async stop(): Promise<void> {
		this.started = false;
		const closeable = this.wsClient as unknown as { close?: () => void };
		closeable.close?.();
	}

	async sendText(
		chatId: string,
		text: string,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<void> {
		const content = JSON.stringify({ text });
		if (options?.replyTo) {
			await this.client.im.v1.message.reply({
				path: { message_id: options.replyTo },
				data: { content, msg_type: "text" },
			});
			return;
		}
		await this.client.im.v1.message.create({
			params: { receive_id_type: "chat_id" },
			data: { receive_id: chatId, content, msg_type: "text" },
		});
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		try {
			// 调用轻量化 bot/v3/info 探测 AppID/AppSecret 是否有效
			const res = (await this.client.request({
				method: "GET",
				url: "/open-apis/bot/v3/info",
			})) as { code?: number; msg?: string };
			if (res.code !== undefined && res.code !== 0) {
				return { ok: false, detail: res.msg || `code=${String(res.code)}` };
			}
			return { ok: true };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private rememberMessageId(id: string): void {
		if (this.seenMessageIds.size >= DEDUPE_MAX_SIZE) {
			const first = this.seenMessageIds.values().next().value;
			if (first !== undefined) {
				this.seenMessageIds.delete(first);
			}
		}
		this.seenMessageIds.add(id);
	}
}

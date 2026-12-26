/**
 * 钉钉 Stream 长连接适配器（基于 `dingtalk-stream`）。
 *
 * 无需公网回调 URL，收到机器人消息后立即 ACK 并缓存 `sessionWebhook`，
 * 出站优先走 `sessionWebhook` 回复纯文本；健康检查校验连接态与 OAuth accessToken。
 */
import { DWClient, TOPIC_ROBOT } from "dingtalk-stream";
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

/** 钉钉适配器初始化选项。 */
export interface DingtalkStreamAdapterOptions {
	botId: string;
	clientId: string;
	clientSecret: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

interface DingtalkInboundPayload {
	msgId?: string;
	msgtype?: string;
	text?: { content?: string };
	senderStaffId?: string;
	senderId?: string;
	conversationId?: string;
	sessionWebhook?: string;
	sessionWebhookExpiredTime?: number;
	createAt?: number;
}

/** 钉钉 Stream 长连接机器人适配器。 */
export class DingtalkStreamAdapter implements ImAdapter {
	private readonly opts: DingtalkStreamAdapterOptions;
	private client: DWClient | undefined;
	private readonly webhooks = new Map<string, { url: string; expiredAt?: number }>();
	private stopped = false;

	constructor(options: DingtalkStreamAdapterOptions) {
		this.opts = options;
	}

	async start(): Promise<void> {
		this.stopped = false;
		await this.verifyAccessToken();
		const client = new DWClient({
			clientId: this.opts.clientId,
			clientSecret: this.opts.clientSecret,
			keepAlive: true,
			debug: false,
		});
		client.registerCallbackListener(TOPIC_ROBOT, (res) => {
			if (this.stopped) return;
			const ackId = res?.headers?.messageId;
			if (ackId) {
				try {
					client.socketCallBackResponse(ackId, { success: true });
				} catch {
					// ACK 异常不阻塞入站处理
				}
			}
			let payload: DingtalkInboundPayload | undefined;
			try {
				payload = (typeof res?.data === "string" ? JSON.parse(res.data) : res?.data) as DingtalkInboundPayload;
			} catch {
				return;
			}
			const text = payload?.text?.content?.trim() ?? "";
			const chatId = payload?.conversationId?.trim() || payload?.senderStaffId?.trim() || payload?.senderId?.trim() || "";
			if (!text || !chatId) return;
			if (payload?.sessionWebhook) {
				this.webhooks.set(chatId, {
					url: payload.sessionWebhook,
					expiredAt: payload.sessionWebhookExpiredTime,
				});
			}
			const inbound: InboundMessage = {
				botId: this.opts.botId,
				channel: "dingtalk",
				chatId,
				senderId: payload?.senderStaffId || payload?.senderId || chatId,
				messageId: payload?.msgId || ackId || String(Date.now()),
				text,
				timestamp: typeof payload?.createAt === "number" ? payload.createAt : Date.now(),
			};
			void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
		});
		this.client = client;
		await client.connect();
		this.opts.onStatus("online");
	}

	async stop(): Promise<void> {
		this.stopped = true;
		const client = this.client;
		this.client = undefined;
		if (client !== undefined) {
			try {
				client.disconnect();
			} catch {
				// 忽略断开阶段异常
			}
		}
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		const hook = this.webhooks.get(chatId);
		if (hook === undefined) {
			throw new Error("未找到钉钉会话 sessionWebhook，请先在钉钉里向机器人发一条消息");
		}
		if (typeof hook.expiredAt === "number" && Date.now() >= hook.expiredAt) {
			throw new Error("钉钉 sessionWebhook 已过期，请重新发消息激活会话");
		}
		const response = await fetch(hook.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				msgtype: "text",
				text: { content: text },
			}),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			throw new Error(`钉钉消息发送失败 (${String(response.status)}): ${detail}`);
		}
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		if (this.client === undefined || !this.client.connected) {
			return { ok: false, detail: "钉钉 Stream 未连接" };
		}
		try {
			await this.verifyAccessToken();
			return { ok: true };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private async verifyAccessToken(): Promise<void> {
		const response = await fetch("https://api.dingtalk.com/v1.0/oauth2/accessToken", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				appKey: this.opts.clientId,
				appSecret: this.opts.clientSecret,
			}),
		});
		const data = (await response.json().catch(() => ({}))) as { accessToken?: string; message?: string };
		if (!response.ok || !data.accessToken) {
			throw new Error(data.message || `钉钉凭据校验失败 (HTTP ${String(response.status)})`);
		}
	}
}

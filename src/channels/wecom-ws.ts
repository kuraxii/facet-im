/**
 * 企业微信智能机器人 WebSocket 长连接适配器（基于 `@wecom/aibot-node-sdk`）。
 *
 * 复用官方 `WSClient`，监听 `authenticated`、`disconnected`、`reconnecting`、`error` 与
 * `message` 事件；按 `chatId` 缓存最近入站帧以便优先调用 `replyStream` 回发。
 */
import { generateReqId, WSAuthFailureError, WSClient, WSReconnectExhaustedError } from "@wecom/aibot-node-sdk";
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

/** 企微智能机器人适配器初始化选项。 */
export interface WecomWsAdapterOptions {
	botId: string;
	wecomBotId: string;
	secret: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

const CONNECT_TIMEOUT_MS = 20_000;

/** 企业微信智能机器人 WebSocket 适配器。 */
export class WecomWsAdapter implements ImAdapter {
	private readonly opts: WecomWsAdapterOptions;
	private client: WSClient | undefined;
	private authenticated = false;
	private stopped = false;
	private readonly lastFrames = new Map<string, unknown>();

	constructor(options: WecomWsAdapterOptions) {
		this.opts = options;
	}

	async start(): Promise<void> {
		this.stopped = false;
		this.authenticated = false;
		const client = new WSClient({
			botId: this.opts.wecomBotId,
			secret: this.opts.secret,
			maxReconnectAttempts: 10,
			logger: {
				debug() {},
				info() {},
				warn() {},
				error() {},
			},
		});
		this.client = client;

		const ready = new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (err?: Error): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (err) reject(err);
				else resolve();
			};
			const timer = setTimeout(() => finish(new Error("企业微信 WebSocket 连接与认证超时")), CONNECT_TIMEOUT_MS);

			client.on("authenticated", () => {
				if (this.stopped || this.client !== client) return;
				this.authenticated = true;
				this.opts.onStatus("online");
				finish();
			});
			client.on("disconnected", () => {
				if (this.stopped || this.client !== client) return;
				this.authenticated = false;
				this.opts.onStatus("connecting");
			});
			client.on("reconnecting", () => {
				if (this.stopped || this.client !== client) return;
				this.authenticated = false;
				this.opts.onStatus("connecting");
			});
			client.on("error", (error: unknown) => {
				if (this.stopped || this.client !== client) return;
				const msg = error instanceof Error ? error.message : String(error);
				if (error instanceof WSAuthFailureError || error instanceof WSReconnectExhaustedError) {
					this.authenticated = false;
					this.opts.onStatus("error", msg);
					finish(new Error(msg));
					return;
				}
				if (!settled && /authentication failed/i.test(msg)) {
					this.opts.onStatus("error", msg);
					finish(new Error(msg));
					return;
				}
				this.opts.onStatus("error", msg);
			});
			client.on("message", (frame: unknown) => {
				if (this.stopped || this.client !== client) return;
				this.handleFrame(frame);
			});
		});

		client.connect();
		await ready;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.authenticated = false;
		const client = this.client;
		this.client = undefined;
		if (client !== undefined) {
			try {
				client.disconnect();
			} catch {
				// 忽略断开异常
			}
		}
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		const client = this.client;
		if (client === undefined || !this.authenticated) {
			throw new Error("企业微信智能机器人未连接");
		}
		const frame = this.lastFrames.get(chatId);
		if (frame !== undefined && typeof client.replyStream === "function") {
			const streamId = generateReqId("facet");
			await client.replyStream(frame as never, streamId, text, true);
			return;
		}
		await client.sendMessage(chatId, { msgtype: "markdown", markdown: { content: text } });
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		if (this.client === undefined || !this.authenticated) {
			return { ok: false, detail: "企业微信 WebSocket 未认证" };
		}
		return { ok: true };
	}

	private handleFrame(frame: unknown): void {
		const record = frame as {
			headers?: { req_id?: string };
			body?: {
				msgid?: string;
				chattype?: string;
				chatid?: string;
				from?: { userid?: string };
				msgtype?: string;
				text?: { content?: string };
				create_time?: number;
			};
		};
		const body = record?.body;
		if (body === undefined) return;
		const rawText = body.text?.content?.trim() ?? "";
		if (!rawText) return;
		const senderId = body.from?.userid?.trim() ?? "";
		const chatId = body.chattype === "group" ? body.chatid?.trim() || senderId : senderId || body.chatid?.trim() || "";
		if (!chatId) return;
		this.lastFrames.set(chatId, frame);
		const inbound: InboundMessage = {
			botId: this.opts.botId,
			channel: "wecom",
			chatId,
			senderId: senderId || chatId,
			messageId: body.msgid || record.headers?.req_id || String(Date.now()),
			text: rawText,
			timestamp: typeof body.create_time === "number" ? body.create_time * 1000 : Date.now(),
		};
		void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
	}
}

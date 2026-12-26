/**
 * Slack Socket Mode 适配器（`apps.connections.open` + `ws` + `chat.postMessage`）。
 */
import WebSocket from "ws";
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

/** 剥离 Slack 文本中的机器人 `@` 提及标记。 */
export function stripSlackBotMention(text: string, botUserId: string): string {
	if (!botUserId) return text.trim();
	return text
		.split(`<@${botUserId}>`).join("")
		.split(`<@${botUserId.toLowerCase()}>`).join("")
		.split(`<@${botUserId.toUpperCase()}>`).join("")
		.trim();
}

/** Slack 适配器初始化选项。 */
export interface SlackSocketAdapterOptions {
	botId: string;
	botToken: string;
	appToken: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

const SLACK_API_BASE = "https://slack.com/api";

/** Slack Socket Mode 机器人适配器。 */
export class SlackSocketAdapter implements ImAdapter {
	private readonly opts: SlackSocketAdapterOptions;
	private socket: WebSocket | undefined;
	private botUserId = "";
	private stopped = false;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly threadTsByChat = new Map<string, string>();

	constructor(options: SlackSocketAdapterOptions) {
		this.opts = options;
	}

	async start(): Promise<void> {
		this.stopped = false;
		const auth = await this.callApi<{ ok?: boolean; error?: string; user_id?: string }>(
			"auth.test",
			this.opts.botToken,
		);
		if (!auth.ok || !auth.user_id) {
			throw new Error(auth.error || "Slack auth.test 校验失败");
		}
		this.botUserId = auth.user_id;
		await this.connectSocket();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.reconnectTimer !== undefined) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
		const ws = this.socket;
		this.socket = undefined;
		if (ws !== undefined) {
			try {
				ws.close();
			} catch {
				// 忽略关闭异常
			}
		}
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		const threadTs = this.threadTsByChat.get(chatId);
		const res = await this.callApi<{ ok?: boolean; error?: string }>("chat.postMessage", this.opts.botToken, {
			channel: chatId,
			text,
			...(threadTs ? { thread_ts: threadTs } : {}),
		});
		if (!res.ok) {
			throw new Error(res.error || "Slack chat.postMessage 发送失败");
		}
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		try {
			const auth = await this.callApi<{ ok?: boolean; error?: string }>("auth.test", this.opts.botToken);
			if (!auth.ok) {
				return { ok: false, detail: auth.error || "Slack auth.test 失败" };
			}
			return { ok: this.socket?.readyState === WebSocket.OPEN, ...(this.socket?.readyState === WebSocket.OPEN ? {} : { detail: "Socket Mode 未连接" }) };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private async connectSocket(): Promise<void> {
		if (this.stopped) return;
		const opened = await this.callApi<{ ok?: boolean; error?: string; url?: string }>(
			"apps.connections.open",
			this.opts.appToken,
		);
		if (!opened.ok || !opened.url) {
			throw new Error(opened.error || "Slack apps.connections.open 失败");
		}
		const ws = new WebSocket(opened.url);
		this.socket = ws;

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			ws.once("open", () => {
				if (this.stopped || this.socket !== ws) return;
				this.opts.onStatus("online");
				settled = true;
				resolve();
			});
			ws.once("error", (err) => {
				if (!settled) {
					settled = true;
					reject(err);
				}
			});
			ws.on("message", (raw) => {
				if (this.stopped || this.socket !== ws) return;
				this.handleEnvelope(ws, String(raw));
			});
			ws.on("close", () => {
				if (this.stopped || this.socket !== ws) return;
				this.opts.onStatus("connecting");
				this.scheduleReconnect();
			});
		});
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer !== undefined) return;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			void this.connectSocket().catch((error: unknown) => {
				if (!this.stopped) {
					this.opts.onStatus("error", error instanceof Error ? error.message : String(error));
					this.scheduleReconnect();
				}
			});
		}, 3000);
	}

	private handleEnvelope(ws: WebSocket, raw: string): void {
		let frame: {
			type?: string;
			envelope_id?: string;
			payload?: {
				event?: {
					type?: string;
					channel?: string;
					channel_type?: string;
					user?: string;
					bot_id?: string;
					subtype?: string;
					text?: string;
					ts?: string;
					thread_ts?: string;
				};
			};
		};
		try {
			frame = JSON.parse(raw);
		} catch {
			return;
		}
		if (frame.envelope_id) {
			try {
				ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
			} catch {
				// 忽略 ACK 异常
			}
		}
		if (frame.type === "disconnect") {
			ws.close();
			return;
		}
		if (frame.type !== "events_api") return;
		const event = frame.payload?.event;
		if (!event || event.bot_id || event.subtype || event.user === this.botUserId) return;
		const isDirect = event.type === "message" && event.channel_type === "im";
		const isMention = event.type === "app_mention";
		if (!isDirect && !isMention) return;
		const chatId = event.channel ?? "";
		const text = stripSlackBotMention(event.text ?? "", this.botUserId);
		if (!chatId || !text) return;
		if (event.thread_ts) {
			this.threadTsByChat.set(chatId, event.thread_ts);
		} else {
			this.threadTsByChat.delete(chatId);
		}
		const inbound: InboundMessage = {
			botId: this.opts.botId,
			channel: "slack",
			chatId,
			senderId: event.user ?? chatId,
			messageId: event.ts ?? String(Date.now()),
			text,
			timestamp: Date.now(),
		};
		void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
	}

	private async callApi<T>(method: string, token: string, body?: Record<string, unknown>): Promise<T> {
		const response = await fetch(`${SLACK_API_BASE}/${method}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json; charset=utf-8",
			},
			body: body ? JSON.stringify(body) : "{}",
		});
		return (await response.json()) as T;
	}
}

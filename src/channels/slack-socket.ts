/**
 * Slack Socket Mode 适配器（`apps.connections.open` + `ws` + `chat.postMessage`）。
 */
import WebSocket from "ws";
import { fetchFileFromUrl } from "../file-utils.ts";
import { fetchImageBlockFromUrl } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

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

	async sendImage(chatId: string, image: OutboundImage): Promise<void> {
		const ticket = await this.callFormApi<{ ok?: boolean; error?: string; upload_url?: string; file_id?: string }>(
			"files.getUploadURLExternal",
			this.opts.botToken,
			{ filename: image.fileName, length: String(image.bytes.byteLength) },
		);
		if (!ticket.ok || !ticket.upload_url || !ticket.file_id) {
			throw new Error(ticket.error || "Slack files.getUploadURLExternal 失败");
		}
		const uploadResp = await fetch(ticket.upload_url, {
			method: "POST",
			headers: { "content-type": image.mimeType },
			body: new Uint8Array(image.bytes),
		});
		if (!uploadResp.ok) {
			throw new Error(`Slack 文件上传失败 (HTTP ${String(uploadResp.status)})`);
		}
		const threadTs = this.threadTsByChat.get(chatId);
		const completed = await this.callApi<{ ok?: boolean; error?: string }>(
			"files.completeUploadExternal",
			this.opts.botToken,
			{
				files: [{ id: ticket.file_id, title: image.fileName }],
				channel_id: chatId,
				...(threadTs ? { thread_ts: threadTs } : {}),
			},
		);
		if (!completed.ok) {
			throw new Error(completed.error || "Slack files.completeUploadExternal 失败");
		}
	}

	async sendFile(chatId: string, file: OutboundFile): Promise<void> {
		await this.sendImage(chatId, file);
	}

	async sendStatusReaction(chatId: string, messageId: string, active: boolean): Promise<void> {
		await this.callApi(active ? "reactions.add" : "reactions.remove", this.opts.botToken, {
			channel: chatId,
			timestamp: messageId,
			name: "hourglass_flowing_sand",
		}).catch(() => undefined);
	}

	async sendEditableText(chatId: string, text: string): Promise<string | undefined> {
		const threadTs = this.threadTsByChat.get(chatId);
		const res = await this.callApi<{ ok?: boolean; ts?: string }>("chat.postMessage", this.opts.botToken, {
			channel: chatId,
			text,
			...(threadTs ? { thread_ts: threadTs } : {}),
		});
		return res.ok ? res.ts : undefined;
	}

	async editText(chatId: string, messageId: string, text: string): Promise<void> {
		await this.callApi("chat.update", this.opts.botToken, {
			channel: chatId,
			ts: messageId,
			text,
		}).catch(() => undefined);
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
					files?: Array<{
						name?: string;
						mimetype?: string;
						url_private_download?: string;
						url_private?: string;
					}>;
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
		if (!event || event.bot_id || event.user === this.botUserId) return;
		if (event.subtype && event.subtype !== "file_share") return;
		const isDirect = event.type === "message" && event.channel_type === "im";
		const isMention = event.type === "app_mention";
		if (!isDirect && !isMention) return;
		const chatId = event.channel ?? "";
		const text = stripSlackBotMention(event.text ?? "", this.botUserId);
		const imageFiles = (event.files ?? []).filter((f) => {
			const url = f.url_private_download ?? f.url_private;
			return Boolean(url) && Boolean(f.mimetype?.startsWith("image/"));
		});
		const otherFiles = (event.files ?? []).filter((f) => {
			const url = f.url_private_download ?? f.url_private;
			return Boolean(url) && !imageFiles.includes(f);
		});
		if (!chatId || (!text && imageFiles.length === 0 && otherFiles.length === 0)) return;
		if (event.thread_ts) {
			this.threadTsByChat.set(chatId, event.thread_ts);
		} else {
			this.threadTsByChat.delete(chatId);
		}
		void (async () => {
			let images: ImageBlock[] | undefined;
			let imageError: string | undefined;
			if (imageFiles.length > 0) {
				try {
					const loaded: ImageBlock[] = [];
					for (const [idx, file] of imageFiles.entries()) {
						const url = (file.url_private_download ?? file.url_private) as string;
						loaded.push(
							await fetchImageBlockFromUrl(url, {
								headers: { authorization: `Bearer ${this.opts.botToken}` },
								name: file.name || `slack-image-${idx + 1}.png`,
								fallbackMimeType: file.mimetype,
							}),
						);
					}
					if (loaded.length > 0) images = loaded;
				} catch (error) {
					imageError = error instanceof Error ? error.message : String(error);
				}
			}
			let files: InboundFile[] | undefined;
			let fileError: string | undefined;
			if (otherFiles.length > 0) {
				try {
					const loaded: InboundFile[] = [];
					for (const [idx, file] of otherFiles.entries()) {
						const url = (file.url_private_download ?? file.url_private) as string;
						loaded.push(
							await fetchFileFromUrl(url, {
								headers: { authorization: `Bearer ${this.opts.botToken}` },
								name: file.name || `slack-file-${idx + 1}.bin`,
								fallbackMimeType: file.mimetype,
							}),
						);
					}
					if (loaded.length > 0) files = loaded;
				} catch (error) {
					fileError = error instanceof Error ? error.message : String(error);
				}
			}
			const inbound: InboundMessage = {
				botId: this.opts.botId,
				channel: "slack",
				chatId,
				senderId: event.user ?? chatId,
				messageId: event.ts ?? String(Date.now()),
				text,
				...(images === undefined ? {} : { images }),
				...(imageError === undefined ? {} : { imageError }),
				...(files === undefined ? {} : { files }),
				...(fileError === undefined ? {} : { fileError }),
				timestamp: Date.now(),
			};
			await this.opts.onMessage(inbound);
		})().catch(() => undefined);
	}

	private async callFormApi<T>(method: string, token: string, fields: Record<string, string>): Promise<T> {
		const params = new URLSearchParams(fields);
		const response = await fetch(`${SLACK_API_BASE}/${method}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: params.toString(),
		});
		return (await response.json()) as T;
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

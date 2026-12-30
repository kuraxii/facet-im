/**
 * Discord Gateway WebSocket 适配器（`OP 10 Hello` / `OP 1 Heartbeat` / `OP 2 Identify` / REST send）。
 */
import WebSocket from "ws";
import { fetchFileFromUrl } from "../file-utils.ts";
import { fetchImageBlockFromUrl } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

const DISCORD_API_BASE = "https://discord.com/api/v10";
// GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
const GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

/** 剥离 Discord 文本中的机器人 `@` 提及。 */
export function stripDiscordBotMention(text: string, botId: string): string {
	if (!botId) return text.trim();
	return text.split(`<@${botId}>`).join("").split(`<@!${botId}>`).join("").trim();
}

/** Discord 适配器初始化选项。 */
export interface DiscordGatewayAdapterOptions {
	botId: string;
	botToken: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

/** Discord Gateway v10 机器人适配器。 */
export class DiscordGatewayAdapter implements ImAdapter {
	private readonly opts: DiscordGatewayAdapterOptions;
	private socket: WebSocket | undefined;
	private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private seq: number | null = null;
	private selfId = "";
	private stopped = false;

	constructor(options: DiscordGatewayAdapterOptions) {
		this.opts = options;
	}

	async start(): Promise<void> {
		this.stopped = false;
		const me = await this.callApi<{ id?: string; message?: string }>("/users/@me");
		if (!me.id) {
			throw new Error(me.message || "Discord Bot Token 校验失败");
		}
		this.selfId = me.id;
		await this.connectGateway();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.clearTimers();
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

	async sendText(chatId: string, text: string, options?: { replyTo?: string }): Promise<void> {
		const body: Record<string, unknown> = { content: text };
		if (options?.replyTo) {
			body.message_reference = { message_id: options.replyTo, fail_if_not_exists: false };
		}
		await this.callApi(`/channels/${encodeURIComponent(chatId)}/messages`, {
			method: "POST",
			body: JSON.stringify(body),
		});
	}

	async sendImage(chatId: string, image: OutboundImage, options?: { replyTo?: string }): Promise<void> {
		const form = new FormData();
		const payload: Record<string, unknown> = {
			attachments: [{ id: 0, filename: image.fileName }],
		};
		if (options?.replyTo) {
			payload.message_reference = { message_id: options.replyTo, fail_if_not_exists: false };
		}
		form.append("payload_json", JSON.stringify(payload));
		form.append("files[0]", new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), image.fileName);
		const response = await fetch(`${DISCORD_API_BASE}/channels/${encodeURIComponent(chatId)}/messages`, {
			method: "POST",
			headers: { authorization: `Bot ${this.opts.botToken}` },
			body: form,
		});
		if (!response.ok) {
			const data = (await response.json().catch(() => ({}))) as { message?: string };
			throw new Error(data.message || `Discord 图片发送失败 (${String(response.status)})`);
		}
	}

	async sendFile(chatId: string, file: OutboundFile, options?: { replyTo?: string }): Promise<void> {
		await this.sendImage(chatId, file, options);
	}

	async sendTyping(chatId: string, active: boolean): Promise<void> {
		if (!active) return;
		await fetch(`${DISCORD_API_BASE}/channels/${encodeURIComponent(chatId)}/typing`, {
			method: "POST",
			headers: { authorization: `Bot ${this.opts.botToken}` },
		}).catch(() => undefined);
	}

	async sendEditableText(chatId: string, text: string, options?: { replyTo?: string }): Promise<string | undefined> {
		const body: Record<string, unknown> = { content: text };
		if (options?.replyTo) {
			body.message_reference = { message_id: options.replyTo, fail_if_not_exists: false };
		}
		const res = await this.callApi<{ id?: string }>(`/channels/${encodeURIComponent(chatId)}/messages`, {
			method: "POST",
			body: JSON.stringify(body),
		});
		return res.id;
	}

	async editText(chatId: string, messageId: string, text: string): Promise<void> {
		await this.callApi(
			`/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
			{ method: "PATCH", body: JSON.stringify({ content: text }) },
		).catch(() => undefined);
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		try {
			const me = await this.callApi<{ id?: string }>("/users/@me");
			if (!me.id) return { ok: false, detail: "Discord Token 无效" };
			const connected = this.socket?.readyState === WebSocket.OPEN;
			return { ok: connected, ...(connected ? {} : { detail: "Discord Gateway 未连接" }) };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private clearTimers(): void {
		if (this.heartbeatTimer !== undefined) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = undefined;
		}
		if (this.reconnectTimer !== undefined) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer !== undefined) return;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			void this.connectGateway().catch((error: unknown) => {
				if (!this.stopped) {
					this.opts.onStatus("error", error instanceof Error ? error.message : String(error));
					this.scheduleReconnect();
				}
			});
		}, 3000);
	}

	private async connectGateway(): Promise<void> {
		if (this.stopped) return;
		this.clearTimers();
		const gateway = await this.callApi<{ url?: string }>("/gateway/bot");
		if (!gateway.url) {
			throw new Error("无法获取 Discord Gateway 地址");
		}
		const url = new URL(gateway.url);
		url.searchParams.set("v", "10");
		url.searchParams.set("encoding", "json");
		const ws = new WebSocket(url.href);
		this.socket = ws;

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (err?: Error): void => {
				if (settled) return;
				settled = true;
				if (err) reject(err);
				else resolve();
			};

			ws.on("message", (raw) => {
				if (this.stopped || this.socket !== ws) return;
				let payload: { op: number; t?: string | null; s?: number | null; d?: Record<string, unknown> };
				try {
					payload = JSON.parse(String(raw));
				} catch {
					return;
				}
				if (typeof payload.s === "number") {
					this.seq = payload.s;
				}
				if (payload.op === 10) {
					const interval = Number(payload.d?.heartbeat_interval ?? 45_000);
					this.heartbeatTimer = setInterval(() => {
						if (ws.readyState === WebSocket.OPEN) {
							ws.send(JSON.stringify({ op: 1, d: this.seq }));
						}
					}, interval);
					ws.send(
						JSON.stringify({
							op: 2,
							d: {
								token: this.opts.botToken,
								intents: GATEWAY_INTENTS,
								properties: { os: process.platform, browser: "facet-im", device: "facet-im" },
							},
						}),
					);
					return;
				}
				if (payload.op === 7 || payload.op === 9) {
					ws.close();
					return;
				}
				if (payload.op !== 0) return;
				if (payload.t === "READY") {
					const user = payload.d?.user as { id?: string } | undefined;
					if (user?.id) this.selfId = user.id;
					this.opts.onStatus("online");
					finish();
					return;
				}
				if (payload.t === "MESSAGE_CREATE") {
					this.handleMessageCreate(payload.d);
				}
			});

			ws.once("error", (err) => {
				finish(err instanceof Error ? err : new Error(String(err)));
			});

			ws.on("close", (code) => {
				if (this.heartbeatTimer !== undefined) {
					clearInterval(this.heartbeatTimer);
					this.heartbeatTimer = undefined;
				}
				if (this.stopped || this.socket !== ws) return;
				if (code === 4004) {
					const err = new Error("Discord Bot Token 无效");
					this.opts.onStatus("error", err.message);
					finish(err);
					return;
				}
				if (code === 4013 || code === 4014) {
					const err = new Error("Discord Gateway Intents 未开启（请在 Developer Portal 启用 Message Content Intent）");
					this.opts.onStatus("error", err.message);
					finish(err);
					return;
				}
				this.opts.onStatus("connecting");
				finish();
				this.scheduleReconnect();
			});
		});
	}

	private handleMessageCreate(data: Record<string, unknown> | undefined): void {
		if (!data) return;
		const author = data.author as { id?: string; bot?: boolean } | undefined;
		if (!author || author.bot || author.id === this.selfId) return;
		const channelId = typeof data.channel_id === "string" ? data.channel_id : "";
		const rawContent = typeof data.content === "string" ? data.content : "";
		const isGuild = typeof data.guild_id === "string" && data.guild_id.length > 0;
		const mentioned =
			Array.isArray(data.mentions) &&
			data.mentions.some((m) => (m as { id?: string })?.id === this.selfId);
		if (isGuild && !mentioned) return;
		const text = isGuild ? stripDiscordBotMention(rawContent, this.selfId) : rawContent.trim();
		const refMsg = data.referenced_message as { content?: unknown } | undefined;
		const replyQuote = typeof refMsg?.content === "string" && refMsg.content.trim().length > 0 ? refMsg.content.trim() : undefined;
		const attachments = Array.isArray(data.attachments)
			? (data.attachments as Array<{ url?: string; content_type?: string; filename?: string }>)
			: [];
		const imageAttachments = attachments.filter((att) => {
			if (!att?.url) return false;
			return (
				Boolean(att.content_type?.toLowerCase().startsWith("image/")) ||
				/\.(png|jpe?g|gif|webp)(\?|$)/i.test(att.filename ?? att.url)
			);
		});
		const fileAttachments = attachments.filter((att) => Boolean(att?.url) && !imageAttachments.includes(att));
		if (!channelId || (!text && imageAttachments.length === 0 && fileAttachments.length === 0)) return;
		void (async () => {
			let images: ImageBlock[] | undefined;
			let imageError: string | undefined;
			if (imageAttachments.length > 0) {
				try {
					const loaded: ImageBlock[] = [];
					for (const [idx, att] of imageAttachments.entries()) {
						loaded.push(
							await fetchImageBlockFromUrl(att.url as string, {
								name: att.filename || `discord-image-${idx + 1}.png`,
								fallbackMimeType: att.content_type,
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
			if (fileAttachments.length > 0) {
				try {
					const loaded: InboundFile[] = [];
					for (const [idx, att] of fileAttachments.entries()) {
						loaded.push(
							await fetchFileFromUrl(att.url as string, {
								name: att.filename || `discord-file-${idx + 1}.bin`,
								fallbackMimeType: att.content_type,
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
				channel: "discord",
				chatId: channelId,
				senderId: author.id ?? channelId,
				messageId: typeof data.id === "string" ? data.id : String(Date.now()),
				text,
				...(images === undefined ? {} : { images }),
				...(imageError === undefined ? {} : { imageError }),
				...(files === undefined ? {} : { files }),
				...(fileError === undefined ? {} : { fileError }),
				...(replyQuote === undefined ? {} : { replyQuote }),
				timestamp: Date.now(),
			};
			await this.opts.onMessage(inbound);
		})().catch(() => undefined);
	}

	private async callApi<T>(path: string, init?: RequestInit): Promise<T> {
		const response = await fetch(`${DISCORD_API_BASE}${path}`, {
			...init,
			headers: {
				authorization: `Bot ${this.opts.botToken}`,
				"content-type": "application/json",
				...(init?.headers ?? {}),
			},
		});
		const data = (await response.json().catch(() => ({}))) as T & { message?: string };
		if (!response.ok) {
			throw new Error(data.message || `Discord API 请求失败 (${String(response.status)})`);
		}
		return data;
	}
}

/**
 * 企业微信智能机器人 WebSocket 长连接适配器（基于 `@wecom/aibot-node-sdk`）。
 *
 * 复用官方 `WSClient`，监听 `authenticated`、`disconnected`、`reconnecting`、`error` 与
 * `message` 事件；按 `chatId` 缓存最近入站帧以便优先调用 `replyStream` 回发。
 */
import { generateReqId, WSAuthFailureError, WSClient, WSReconnectExhaustedError } from "@wecom/aibot-node-sdk";
import { sanitizeFileName } from "../file-utils.ts";
import { bufferToImageBlock } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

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

	async sendImage(chatId: string, image: OutboundImage): Promise<void> {
		const client = this.client as
			| (WSClient & {
					uploadMedia?: (buf: Buffer, opts: { type: string; filename: string }) => Promise<{ media_id?: string }>;
					sendMediaMessage?: (target: string, type: string, mediaId: string) => Promise<unknown>;
			  })
			| undefined;
		if (client === undefined || !this.authenticated) {
			throw new Error("企业微信智能机器人未连接");
		}
		if (typeof client.uploadMedia !== "function" || typeof client.sendMediaMessage !== "function") {
			throw new Error("当前企业微信 SDK 不支持图片发送");
		}
		const uploaded = await client.uploadMedia(image.bytes, { type: "image", filename: image.fileName });
		if (!uploaded?.media_id) {
			throw new Error("企业微信图片上传未返回 media_id");
		}
		await client.sendMediaMessage(chatId, "image", uploaded.media_id);
	}

	async sendFile(chatId: string, file: OutboundFile): Promise<void> {
		const client = this.client as
			| (WSClient & {
					uploadMedia?: (buf: Buffer, opts: { type: string; filename: string }) => Promise<{ media_id?: string }>;
					sendMediaMessage?: (target: string, type: string, mediaId: string) => Promise<unknown>;
			  })
			| undefined;
		if (client === undefined || !this.authenticated) {
			throw new Error("企业微信智能机器人未连接");
		}
		if (typeof client.uploadMedia !== "function" || typeof client.sendMediaMessage !== "function") {
			throw new Error("当前企业微信 SDK 不支持文件发送");
		}
		const uploaded = await client.uploadMedia(file.bytes, { type: "file", filename: file.fileName });
		if (!uploaded?.media_id) {
			throw new Error("企业微信文件上传未返回 media_id");
		}
		await client.sendMediaMessage(chatId, "file", uploaded.media_id);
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
				image?: { url?: string; aeskey?: string };
				file?: { url?: string; aeskey?: string; name?: string };
				mixed?: {
					msg_item?: Array<{
						msgtype?: string;
						text?: { content?: string };
						image?: { url?: string; aeskey?: string };
					}>;
				};
				create_time?: number;
			};
		};
		const body = record?.body;
		if (body === undefined) return;
		const textParts: string[] = [];
		const imageRefs: Array<{ url: string; aeskey?: string }> = [];
		if (typeof body.text?.content === "string" && body.text.content.trim().length > 0) {
			textParts.push(body.text.content.trim());
		}
		if (typeof body.image?.url === "string" && body.image.url.trim().length > 0) {
			imageRefs.push({ url: body.image.url.trim(), aeskey: body.image.aeskey });
		}
		if (Array.isArray(body.mixed?.msg_item)) {
			for (const item of body.mixed.msg_item) {
				if (item.msgtype === "text" && typeof item.text?.content === "string" && item.text.content.trim().length > 0) {
					textParts.push(item.text.content.trim());
				} else if (item.msgtype === "image" && typeof item.image?.url === "string" && item.image.url.trim().length > 0) {
					imageRefs.push({ url: item.image.url.trim(), aeskey: item.image.aeskey });
				}
			}
		}
		const rawText = textParts.join("\n").trim();
		const fileRef =
			typeof body.file?.url === "string" && body.file.url.trim().length > 0
				? { url: body.file.url.trim(), aeskey: body.file.aeskey, name: body.file.name }
				: undefined;
		if (!rawText && imageRefs.length === 0 && !fileRef) return;
		const senderId = body.from?.userid?.trim() ?? "";
		const chatId = body.chattype === "group" ? body.chatid?.trim() || senderId : senderId || body.chatid?.trim() || "";
		if (!chatId) return;
		this.lastFrames.set(chatId, frame);
		const client = this.client as
			| (WSClient & { downloadFile?: (url: string, aeskey?: string) => Promise<{ buffer: Buffer; filename?: string }> })
			| undefined;
		void (async () => {
			let images: ImageBlock[] | undefined;
			let imageError: string | undefined;
			if (imageRefs.length > 0) {
				try {
					if (typeof client?.downloadFile !== "function") {
						throw new Error("当前企业微信 SDK 不支持图片下载");
					}
					const loaded: ImageBlock[] = [];
					for (const [idx, ref] of imageRefs.entries()) {
						const downloaded = await client.downloadFile(ref.url, ref.aeskey);
						loaded.push(
							bufferToImageBlock(downloaded.buffer, { name: downloaded.filename || `wecom-image-${idx + 1}.png` }),
						);
					}
					if (loaded.length > 0) images = loaded;
				} catch (error) {
					imageError = error instanceof Error ? error.message : String(error);
				}
			}
			let files: InboundFile[] | undefined;
			let fileError: string | undefined;
			if (fileRef !== undefined) {
				try {
					if (typeof client?.downloadFile !== "function") {
						throw new Error("当前企业微信 SDK 不支持文件下载");
					}
					const downloaded = await client.downloadFile(fileRef.url, fileRef.aeskey);
					files = [{ name: sanitizeFileName(fileRef.name || downloaded.filename || "wecom-file.bin"), bytes: downloaded.buffer }];
				} catch (error) {
					fileError = error instanceof Error ? error.message : String(error);
				}
			}
			const inbound: InboundMessage = {
				botId: this.opts.botId,
				channel: "wecom",
				chatId,
				senderId: senderId || chatId,
				messageId: body.msgid || record.headers?.req_id || String(Date.now()),
				text: rawText,
				...(images === undefined ? {} : { images }),
				...(imageError === undefined ? {} : { imageError }),
				...(files === undefined ? {} : { files }),
				...(fileError === undefined ? {} : { fileError }),
				timestamp: typeof body.create_time === "number" ? body.create_time * 1000 : Date.now(),
			};
			await this.opts.onMessage(inbound);
		})().catch(() => undefined);
	}
}

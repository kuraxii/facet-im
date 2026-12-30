/**
 * Telegram Bot 长轮询适配器（`getMe` / `getUpdates` / `sendMessage`）。
 */
import { fetchFileFromUrl } from "../file-utils.ts";
import { fetchImageBlockFromUrl } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

const DEFAULT_API_BASE = "https://api.telegram.org";

/** Telegram 适配器初始化选项。 */
export interface TelegramPollAdapterOptions {
	botId: string;
	botToken: string;
	apiBaseUrl?: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

interface TelegramUpdate {
	update_id: number;
	message?: {
		message_id: number;
		date: number;
		text?: string;
		caption?: string;
		photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>;
		document?: { file_id: string; mime_type?: string; file_name?: string };
		reply_to_message?: { text?: string; caption?: string };
		from?: { id: number; is_bot?: boolean };
		chat: { id: number; type: string };
	};
}

/** 剥离群聊中斜杠命令尾部的 `@botname` 后缀。 */
export function normalizeTelegramCommand(text: string, botUsername: string): string {
	const trimmed = text.trim();
	if (!botUsername || !trimmed.startsWith("/")) return trimmed;
	const suffix = `@${botUsername}`;
	const spaceIdx = trimmed.indexOf(" ");
	const head = spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed;
	if (head.toLowerCase().endsWith(suffix.toLowerCase())) {
		const cleanHead = head.slice(0, -suffix.length);
		return spaceIdx >= 0 ? `${cleanHead}${trimmed.slice(spaceIdx)}` : cleanHead;
	}
	return trimmed;
}

/** Telegram 长轮询适配器。 */
export class TelegramPollAdapter implements ImAdapter {
	private readonly opts: TelegramPollAdapterOptions;
	private readonly baseUrl: string;
	private botUsername = "";
	private offset = 0;
	private stopped = false;
	private abortController: AbortController | undefined;

	constructor(options: TelegramPollAdapterOptions) {
		this.opts = options;
		this.baseUrl = (options.apiBaseUrl?.trim() || DEFAULT_API_BASE).replace(/\/+$/, "");
	}

	async start(): Promise<void> {
		this.stopped = false;
		const me = await this.callApi<{ ok?: boolean; description?: string; result?: { username?: string } }>("getMe");
		if (!me.ok) {
			throw new Error(me.description || "Telegram getMe 校验失败");
		}
		this.botUsername = me.result?.username ?? "";
		this.opts.onStatus("online");
		this.abortController = new AbortController();
		void this.pollLoop(this.abortController.signal);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.abortController?.abort();
		this.abortController = undefined;
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string, options?: { replyTo?: string }): Promise<void> {
		const replyToId = options?.replyTo ? Number(options.replyTo) : undefined;
		const res = await this.callApi<{ ok?: boolean; description?: string }>("sendMessage", {
			chat_id: chatId,
			text,
			...(Number.isSafeInteger(replyToId) ? { reply_to_message_id: replyToId } : {}),
		});
		if (!res.ok) {
			throw new Error(res.description || "Telegram sendMessage 发送失败");
		}
	}

	async sendImage(chatId: string, image: OutboundImage, options?: { replyTo?: string }): Promise<void> {
		const replyToId = options?.replyTo ? Number(options.replyTo) : undefined;
		const form = new FormData();
		form.append("chat_id", chatId);
		if (Number.isSafeInteger(replyToId)) {
			form.append("reply_to_message_id", String(replyToId));
		}
		form.append("photo", new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), image.fileName);
		const response = await fetch(`${this.baseUrl}/bot${this.opts.botToken}/sendPhoto`, {
			method: "POST",
			body: form,
		});
		const data = (await response.json().catch(() => ({}))) as { ok?: boolean; description?: string };
		if (!response.ok || !data.ok) {
			throw new Error(data.description || `Telegram sendPhoto 发送失败 (HTTP ${String(response.status)})`);
		}
	}

	async sendFile(chatId: string, file: OutboundFile, options?: { replyTo?: string }): Promise<void> {
		const replyToId = options?.replyTo ? Number(options.replyTo) : undefined;
		const form = new FormData();
		form.append("chat_id", chatId);
		if (Number.isSafeInteger(replyToId)) {
			form.append("reply_to_message_id", String(replyToId));
		}
		form.append("document", new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName);
		const response = await fetch(`${this.baseUrl}/bot${this.opts.botToken}/sendDocument`, {
			method: "POST",
			body: form,
		});
		const data = (await response.json().catch(() => ({}))) as { ok?: boolean; description?: string };
		if (!response.ok || !data.ok) {
			throw new Error(data.description || `Telegram sendDocument 发送失败 (HTTP ${String(response.status)})`);
		}
	}

	async sendTyping(chatId: string, active: boolean): Promise<void> {
		if (!active) return;
		await this.callApi("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => undefined);
	}

	async sendEditableText(chatId: string, text: string, options?: { replyTo?: string }): Promise<string | undefined> {
		const replyToId = options?.replyTo ? Number(options.replyTo) : undefined;
		const res = await this.callApi<{ ok?: boolean; result?: { message_id?: number } }>("sendMessage", {
			chat_id: chatId,
			text,
			...(Number.isSafeInteger(replyToId) ? { reply_to_message_id: replyToId } : {}),
		});
		return res.ok && res.result?.message_id !== undefined ? String(res.result.message_id) : undefined;
	}

	async editText(chatId: string, messageId: string, text: string): Promise<void> {
		await this.callApi("editMessageText", {
			chat_id: chatId,
			message_id: Number(messageId),
			text,
		}).catch(() => undefined);
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		try {
			const me = await this.callApi<{ ok?: boolean; description?: string }>("getMe");
			if (!me.ok) return { ok: false, detail: me.description || "Telegram getMe 失败" };
			return { ok: true };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private async pollLoop(signal: AbortSignal): Promise<void> {
		let backoffMs = 1000;
		while (!this.stopped && !signal.aborted) {
			try {
				const res = await this.callApi<{ ok?: boolean; description?: string; result?: TelegramUpdate[] }>(
					"getUpdates",
					{ timeout: 25, offset: this.offset, allowed_updates: ["message"] },
					signal,
				);
				if (!res.ok) {
					throw new Error(res.description || "Telegram getUpdates 失败");
				}
				backoffMs = 1000;
				for (const update of res.result ?? []) {
					if (update.update_id >= this.offset) {
						this.offset = update.update_id + 1;
					}
					const msg = update.message;
					if (!msg || msg.from?.is_bot) continue;
					const rawText = msg.text ?? msg.caption ?? "";
					const text = rawText ? normalizeTelegramCommand(rawText, this.botUsername) : "";
					const replyQuote = (msg.reply_to_message?.text ?? msg.reply_to_message?.caption ?? "").trim() || undefined;
					const photoFileId =
						Array.isArray(msg.photo) && msg.photo.length > 0
							? msg.photo[msg.photo.length - 1]?.file_id
							: msg.document?.mime_type?.startsWith("image/")
								? msg.document.file_id
								: undefined;
					const docFile =
						msg.document && !msg.document.mime_type?.startsWith("image/") ? msg.document : undefined;
					if (!text && !photoFileId && !docFile) continue;
					let images: ImageBlock[] | undefined;
					let imageError: string | undefined;
					if (photoFileId) {
						try {
							images = [
								await this.downloadTelegramImage(
									photoFileId,
									msg.document?.file_name,
									msg.document?.mime_type,
								),
							];
						} catch (error) {
							imageError = error instanceof Error ? error.message : String(error);
						}
					}
					let files: InboundFile[] | undefined;
					let fileError: string | undefined;
					if (docFile) {
						try {
							files = [
								await this.downloadTelegramDocument(docFile.file_id, docFile.file_name, docFile.mime_type),
							];
						} catch (error) {
							fileError = error instanceof Error ? error.message : String(error);
						}
					}
					const inbound: InboundMessage = {
						botId: this.opts.botId,
						channel: "telegram",
						chatId: String(msg.chat.id),
						senderId: String(msg.from?.id ?? msg.chat.id),
						messageId: String(msg.message_id),
						text,
						...(images === undefined ? {} : { images }),
						...(imageError === undefined ? {} : { imageError }),
						...(files === undefined ? {} : { files }),
						...(fileError === undefined ? {} : { fileError }),
						...(replyQuote === undefined ? {} : { replyQuote }),
						timestamp: msg.date * 1000,
					};
					void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
				}
			} catch (error) {
				if (this.stopped || signal.aborted) return;
				this.opts.onStatus("error", error instanceof Error ? error.message : String(error));
				await new Promise((resolve) => setTimeout(resolve, backoffMs));
				backoffMs = Math.min(backoffMs * 2, 30_000);
			}
		}
	}

	private async resolveTelegramFileUrl(fileId: string): Promise<string> {
		const meta = await this.callApi<{ ok?: boolean; description?: string; result?: { file_path?: string } }>("getFile", {
			file_id: fileId,
		});
		if (!meta.ok || !meta.result?.file_path) {
			throw new Error(meta.description || "Telegram getFile 未返回文件路径");
		}
		return `${this.baseUrl}/file/bot${this.opts.botToken}/${meta.result.file_path}`;
	}

	private async downloadTelegramImage(
		fileId: string,
		fileName?: string,
		fallbackMimeType?: string,
	): Promise<ImageBlock> {
		const url = await this.resolveTelegramFileUrl(fileId);
		return fetchImageBlockFromUrl(url, { name: fileName, fallbackMimeType });
	}

	private async downloadTelegramDocument(
		fileId: string,
		fileName?: string,
		fallbackMimeType?: string,
	): Promise<InboundFile> {
		const url = await this.resolveTelegramFileUrl(fileId);
		return fetchFileFromUrl(url, { name: fileName, fallbackMimeType });
	}

	private async callApi<T>(method: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
		const url = `${this.baseUrl}/bot${this.opts.botToken}/${method}`;
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: body ? JSON.stringify(body) : "{}",
			signal,
		});
		return (await response.json()) as T;
	}
}

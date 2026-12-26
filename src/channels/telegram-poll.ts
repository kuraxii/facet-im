/**
 * Telegram Bot 长轮询适配器（`getMe` / `getUpdates` / `sendMessage`）。
 */
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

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
					if (!msg || msg.from?.is_bot || !msg.text) continue;
					const text = normalizeTelegramCommand(msg.text, this.botUsername);
					if (!text) continue;
					const inbound: InboundMessage = {
						botId: this.opts.botId,
						channel: "telegram",
						chatId: String(msg.chat.id),
						senderId: String(msg.from?.id ?? msg.chat.id),
						messageId: String(msg.message_id),
						text,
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

/**
 * Matrix Client-Server v3 `/sync` 长轮询适配器。
 */
import { randomUUID } from "node:crypto";
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

/** 校验并归一化 Matrix Homeserver 地址。 */
export function validateMatrixHomeserver(value: string): string | undefined {
	const raw = value.trim();
	if (!raw) return undefined;
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
		if (url.username || url.password || url.hash) return undefined;
		return url.href.replace(/\/+$/, "");
	} catch {
		return undefined;
	}
}

/** Matrix 适配器初始化选项。 */
export interface MatrixSyncAdapterOptions {
	botId: string;
	homeserverUrl: string;
	accessToken: string;
	userId?: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

interface MatrixSyncResponse {
	next_batch?: string;
	rooms?: {
		invite?: Record<string, unknown>;
		join?: Record<
			string,
			{
				timeline?: {
					events?: Array<{
						type?: string;
						event_id?: string;
						sender?: string;
						origin_server_ts?: number;
						content?: { msgtype?: string; body?: string };
					}>;
				};
			}
		>;
	};
}

/** Matrix 长轮询适配器。 */
export class MatrixSyncAdapter implements ImAdapter {
	private readonly opts: MatrixSyncAdapterOptions;
	private readonly baseUrl: string;
	private userId = "";
	private since = "";
	private stopped = false;
	private abortController: AbortController | undefined;

	constructor(options: MatrixSyncAdapterOptions) {
		const validated = validateMatrixHomeserver(options.homeserverUrl);
		if (validated === undefined) {
			throw new Error("Matrix Homeserver URL 格式无效（须为 http/https 地址）");
		}
		this.opts = options;
		this.baseUrl = validated;
		this.userId = options.userId?.trim() ?? "";
	}

	async start(): Promise<void> {
		this.stopped = false;
		const whoami = await this.callApi<{ user_id?: string }>("GET", "/_matrix/client/v3/account/whoami");
		if (!whoami.user_id) {
			throw new Error("Matrix accessToken 校验失败");
		}
		this.userId = whoami.user_id;
		// 初始 sync 只获取 next_batch 游标，跳过历史消息
		const initial = await this.callApi<MatrixSyncResponse>("GET", "/_matrix/client/v3/sync?timeout=0");
		this.since = initial.next_batch ?? "";
		this.opts.onStatus("online");
		this.abortController = new AbortController();
		void this.syncLoop(this.abortController.signal);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.abortController?.abort();
		this.abortController = undefined;
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		const txnId = randomUUID();
		await this.callApi(
			"PUT",
			`/_matrix/client/v3/rooms/${encodeURIComponent(chatId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
			{ msgtype: "m.text", body: text },
		);
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		try {
			const whoami = await this.callApi<{ user_id?: string }>("GET", "/_matrix/client/v3/account/whoami");
			return { ok: Boolean(whoami.user_id), ...(whoami.user_id ? {} : { detail: "Matrix whoami 返回空" }) };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private async syncLoop(signal: AbortSignal): Promise<void> {
		let backoffMs = 1000;
		while (!this.stopped && !signal.aborted) {
			try {
				const query = this.since
					? `?timeout=30000&since=${encodeURIComponent(this.since)}`
					: "?timeout=30000";
				const data = await this.callApi<MatrixSyncResponse>("GET", `/_matrix/client/v3/sync${query}`, undefined, signal);
				backoffMs = 1000;
				if (data.next_batch) {
					this.since = data.next_batch;
				}
				for (const roomId of Object.keys(data.rooms?.invite ?? {})) {
					await this.callApi("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`, {}).catch(
						() => undefined,
					);
				}
				for (const [roomId, room] of Object.entries(data.rooms?.join ?? {})) {
					for (const event of room.timeline?.events ?? []) {
						if (event.type !== "m.room.message") continue;
						if (event.sender === this.userId) continue;
						if (event.content?.msgtype !== "m.text") continue;
						const body = event.content.body?.trim() ?? "";
						if (!body) continue;
						const inbound: InboundMessage = {
							botId: this.opts.botId,
							channel: "matrix",
							chatId: roomId,
							senderId: event.sender ?? roomId,
							messageId: event.event_id ?? randomUUID(),
							text: body,
							timestamp: event.origin_server_ts ?? Date.now(),
						};
						void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
					}
				}
			} catch (error) {
				if (this.stopped || signal.aborted) return;
				this.opts.onStatus("error", error instanceof Error ? error.message : String(error));
				await new Promise((resolve) => setTimeout(resolve, backoffMs));
				backoffMs = Math.min(backoffMs * 2, 30_000);
			}
		}
	}

	private async callApi<T>(method: string, path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
		const response = await fetch(`${this.baseUrl}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${this.opts.accessToken}`,
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal,
		});
		const data = (await response.json().catch(() => ({}))) as T & { error?: string };
		if (!response.ok) {
			throw new Error(data.error || `Matrix API 请求失败 (${String(response.status)})`);
		}
		return data;
	}
}

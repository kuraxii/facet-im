/**
 * Matrix Client-Server v3 `/sync` 长轮询适配器。
 */
import { randomUUID } from "node:crypto";
import { fetchFileFromUrl } from "../file-utils.ts";
import { fetchImageBlockFromUrl } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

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
						content?: {
							msgtype?: string;
							body?: string;
							url?: string;
							info?: { mimetype?: string };
						};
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

	async sendImage(chatId: string, image: OutboundImage): Promise<void> {
		const uploadResp = await fetch(
			`${this.baseUrl}/_matrix/media/v3/upload?filename=${encodeURIComponent(image.fileName)}`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${this.opts.accessToken}`,
					"content-type": image.mimeType,
				},
				body: new Uint8Array(image.bytes),
			},
		);
		const uploadData = (await uploadResp.json().catch(() => ({}))) as { content_uri?: string; error?: string };
		if (!uploadResp.ok || !uploadData.content_uri) {
			throw new Error(uploadData.error || `Matrix 媒体上传失败 (HTTP ${String(uploadResp.status)})`);
		}
		const txnId = randomUUID();
		await this.callApi(
			"PUT",
			`/_matrix/client/v3/rooms/${encodeURIComponent(chatId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
			{
				msgtype: "m.image",
				body: image.fileName,
				url: uploadData.content_uri,
				info: { mimetype: image.mimeType, size: image.bytes.byteLength },
			},
		);
	}

	async sendFile(chatId: string, file: OutboundFile): Promise<void> {
		const uploadResp = await fetch(
			`${this.baseUrl}/_matrix/media/v3/upload?filename=${encodeURIComponent(file.fileName)}`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${this.opts.accessToken}`,
					"content-type": file.mimeType,
				},
				body: new Uint8Array(file.bytes),
			},
		);
		const uploadData = (await uploadResp.json().catch(() => ({}))) as { content_uri?: string; error?: string };
		if (!uploadResp.ok || !uploadData.content_uri) {
			throw new Error(uploadData.error || `Matrix 文件上传失败 (HTTP ${String(uploadResp.status)})`);
		}
		const txnId = randomUUID();
		await this.callApi(
			"PUT",
			`/_matrix/client/v3/rooms/${encodeURIComponent(chatId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
			{
				msgtype: "m.file",
				body: file.fileName,
				url: uploadData.content_uri,
				info: { mimetype: file.mimeType, size: file.bytes.byteLength },
			},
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
						const msgtype = event.content?.msgtype;
						if (msgtype !== "m.text" && msgtype !== "m.image" && msgtype !== "m.file") continue;
						const body = event.content?.body?.trim() ?? "";
						if (msgtype === "m.text" && !body) continue;
						const mxcUrl = msgtype === "m.image" || msgtype === "m.file" ? event.content?.url?.trim() : undefined;
						if ((msgtype === "m.image" || msgtype === "m.file") && !mxcUrl) continue;
						let images: ImageBlock[] | undefined;
						let imageError: string | undefined;
						let files: InboundFile[] | undefined;
						let fileError: string | undefined;
						if (msgtype === "m.image" && mxcUrl) {
							try {
								images = [
									await this.downloadMatrixImage(mxcUrl, body || "matrix-image.png", event.content?.info?.mimetype),
								];
							} catch (error) {
								imageError = error instanceof Error ? error.message : String(error);
							}
						} else if (msgtype === "m.file" && mxcUrl) {
							try {
								files = [
									await this.downloadMatrixFile(mxcUrl, body || "matrix-file.bin", event.content?.info?.mimetype),
								];
							} catch (error) {
								fileError = error instanceof Error ? error.message : String(error);
							}
						}
						const inbound: InboundMessage = {
							botId: this.opts.botId,
							channel: "matrix",
							chatId: roomId,
							senderId: event.sender ?? roomId,
							messageId: event.event_id ?? randomUUID(),
							text: msgtype === "m.text" ? body : "",
							...(images === undefined ? {} : { images }),
							...(imageError === undefined ? {} : { imageError }),
							...(files === undefined ? {} : { files }),
							...(fileError === undefined ? {} : { fileError }),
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

	private async downloadMatrixImage(
		mxcUrl: string,
		fileName: string,
		fallbackMimeType?: string,
	): Promise<ImageBlock> {
		const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxcUrl);
		if (!match?.[1] || !match[2]) {
			throw new Error("无效的 Matrix mxc:// 媒体地址");
		}
		const serverName = encodeURIComponent(match[1]);
		const mediaId = encodeURIComponent(match[2]);
		const headers = { authorization: `Bearer ${this.opts.accessToken}` };
		// 优先尝试 Matrix v1.11 鉴权下载端点，失败后回退 legacy v3 端点
		try {
			return await fetchImageBlockFromUrl(
				`${this.baseUrl}/_matrix/client/v1/media/download/${serverName}/${mediaId}`,
				{ headers, name: fileName, fallbackMimeType },
			);
		} catch {
			return await fetchImageBlockFromUrl(
				`${this.baseUrl}/_matrix/media/v3/download/${serverName}/${mediaId}`,
				{ headers, name: fileName, fallbackMimeType },
			);
		}
	}

	private async downloadMatrixFile(
		mxcUrl: string,
		fileName: string,
		fallbackMimeType?: string,
	): Promise<InboundFile> {
		const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxcUrl);
		if (!match?.[1] || !match[2]) {
			throw new Error("无效的 Matrix mxc:// 媒体地址");
		}
		const serverName = encodeURIComponent(match[1]);
		const mediaId = encodeURIComponent(match[2]);
		const headers = { authorization: `Bearer ${this.opts.accessToken}` };
		try {
			return await fetchFileFromUrl(
				`${this.baseUrl}/_matrix/client/v1/media/download/${serverName}/${mediaId}`,
				{ headers, name: fileName, fallbackMimeType },
			);
		} catch {
			return await fetchFileFromUrl(
				`${this.baseUrl}/_matrix/media/v3/download/${serverName}/${mediaId}`,
				{ headers, name: fileName, fallbackMimeType },
			);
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

/**
 * 钉钉 Stream 长连接适配器（基于 `dingtalk-stream`）。
 *
 * 无需公网回调 URL，收到机器人消息后立即 ACK 并缓存 `sessionWebhook`，
 * 出站优先走 `sessionWebhook` 回复纯文本；健康检查校验连接态与 OAuth accessToken。
 */
import { DWClient, TOPIC_ROBOT } from "dingtalk-stream";
import { fetchFileFromUrl } from "../file-utils.ts";
import { fetchImageBlockFromUrl } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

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
	robotCode?: string;
	conversationType?: string;
	text?: { content?: string };
	content?: {
		downloadCode?: string;
		fileName?: string;
		richText?: Array<{ text?: string; type?: string; downloadCode?: string }>;
	};
	senderStaffId?: string;
	senderId?: string;
	conversationId?: string;
	sessionWebhook?: string;
	sessionWebhookExpiredTime?: number;
	createAt?: number;
}

interface DingtalkChatTarget {
	conversationType: "1" | "2";
	openConversationId?: string;
	userId?: string;
	robotCode: string;
}

function extractDingtalkTextAndDownloadCodes(payload: DingtalkInboundPayload): {
	text: string;
	downloadCodes: string[];
} {
	const downloadCodes: string[] = [];
	if (payload.msgtype === "picture" && typeof payload.content?.downloadCode === "string") {
		downloadCodes.push(payload.content.downloadCode);
	}
	const textParts: string[] = [];
	if (typeof payload.text?.content === "string" && payload.text.content.trim().length > 0) {
		textParts.push(payload.text.content.trim());
	}
	if (payload.msgtype === "richText" && Array.isArray(payload.content?.richText)) {
		for (const part of payload.content.richText) {
			if (typeof part.text === "string" && part.text.trim().length > 0) {
				textParts.push(part.text.trim());
			}
			if (part.type === "picture" && typeof part.downloadCode === "string" && part.downloadCode.trim().length > 0) {
				downloadCodes.push(part.downloadCode.trim());
			}
		}
	}
	return { text: textParts.join("\n").trim(), downloadCodes };
}

/** 钉钉 Stream 长连接机器人适配器。 */
export class DingtalkStreamAdapter implements ImAdapter {
	private readonly opts: DingtalkStreamAdapterOptions;
	private client: DWClient | undefined;
	private readonly webhooks = new Map<string, { url: string; expiredAt?: number }>();
	private readonly chatTargets = new Map<string, DingtalkChatTarget>();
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
			const { text, downloadCodes } = extractDingtalkTextAndDownloadCodes(payload ?? {});
			const fileDownloadCode =
				payload?.msgtype === "file" && typeof payload.content?.downloadCode === "string"
					? payload.content.downloadCode
					: undefined;
			const chatId = payload?.conversationId?.trim() || payload?.senderStaffId?.trim() || payload?.senderId?.trim() || "";
			if (!chatId || (text.length === 0 && downloadCodes.length === 0 && !fileDownloadCode)) return;
			if (payload?.sessionWebhook) {
				this.webhooks.set(chatId, {
					url: payload.sessionWebhook,
					expiredAt: payload.sessionWebhookExpiredTime,
				});
			}
			const robotCode = payload?.robotCode?.trim() || this.opts.clientId;
			this.chatTargets.set(chatId, {
				conversationType: payload?.conversationType === "2" ? "2" : "1",
				...(payload?.conversationId ? { openConversationId: payload.conversationId } : {}),
				...(payload?.senderStaffId || payload?.senderId ? { userId: payload.senderStaffId || payload.senderId } : {}),
				robotCode,
			});
			void (async () => {
				let images: ImageBlock[] | undefined;
				let imageError: string | undefined;
				if (downloadCodes.length > 0) {
					try {
						const loaded: ImageBlock[] = [];
						for (const [idx, code] of downloadCodes.entries()) {
							loaded.push(await this.downloadInboundImage(robotCode, code, idx + 1));
						}
						if (loaded.length > 0) images = loaded;
					} catch (error) {
						imageError = error instanceof Error ? error.message : String(error);
					}
				}
				let files: InboundFile[] | undefined;
				let fileError: string | undefined;
				if (fileDownloadCode) {
					try {
						files = [await this.downloadInboundFile(robotCode, fileDownloadCode, payload?.content?.fileName)];
					} catch (error) {
						fileError = error instanceof Error ? error.message : String(error);
					}
				}
				const inbound: InboundMessage = {
					botId: this.opts.botId,
					channel: "dingtalk",
					chatId,
					senderId: payload?.senderStaffId || payload?.senderId || chatId,
					messageId: payload?.msgId || ackId || String(Date.now()),
					text,
					...(images === undefined ? {} : { images }),
					...(imageError === undefined ? {} : { imageError }),
					...(files === undefined ? {} : { files }),
					...(fileError === undefined ? {} : { fileError }),
					timestamp: typeof payload?.createAt === "number" ? payload.createAt : Date.now(),
				};
				await this.opts.onMessage(inbound);
			})().catch(() => undefined);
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

	async sendImage(chatId: string, image: OutboundImage): Promise<void> {
		const target = this.chatTargets.get(chatId);
		if (target === undefined) {
			throw new Error("未找到钉钉会话目标，请先在钉钉里向机器人发一条消息");
		}
		const token = await this.verifyAccessToken();
		const uploadUrl = new URL("https://oapi.dingtalk.com/media/upload");
		uploadUrl.searchParams.set("access_token", token);
		uploadUrl.searchParams.set("type", "image");
		const form = new FormData();
		form.append("media", new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), image.fileName);
		const uploadResp = await fetch(uploadUrl, { method: "POST", body: form });
		const uploadData = (await uploadResp.json().catch(() => ({}))) as {
			errcode?: number;
			errmsg?: string;
			media_id?: string;
		};
		if (!uploadResp.ok || !uploadData.media_id || (uploadData.errcode !== undefined && uploadData.errcode !== 0)) {
			throw new Error(uploadData.errmsg || `钉钉图片上传失败 (HTTP ${String(uploadResp.status)})`);
		}

		const isGroup = target.conversationType === "2" && Boolean(target.openConversationId);
		const endpoint = isGroup
			? "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
			: "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
		const sendResp = await fetch(endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-acs-dingtalk-access-token": token,
			},
			body: JSON.stringify({
				robotCode: target.robotCode,
				msgKey: "sampleImageMsg",
				msgParam: JSON.stringify({ photoURL: uploadData.media_id }),
				...(isGroup ? { openConversationId: target.openConversationId } : { userIds: [target.userId ?? chatId] }),
			}),
		});
		if (!sendResp.ok) {
			const detail = await sendResp.text().catch(() => "");
			throw new Error(`钉钉图片发送失败 (${String(sendResp.status)}): ${detail}`);
		}
	}

	async sendFile(chatId: string, file: OutboundFile): Promise<void> {
		const target = this.chatTargets.get(chatId);
		if (target === undefined) {
			throw new Error("未找到钉钉会话目标，请先在钉钉里向机器人发一条消息");
		}
		const token = await this.verifyAccessToken();
		const uploadUrl = new URL("https://oapi.dingtalk.com/media/upload");
		uploadUrl.searchParams.set("access_token", token);
		uploadUrl.searchParams.set("type", "file");
		const form = new FormData();
		form.append("media", new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName);
		const uploadResp = await fetch(uploadUrl, { method: "POST", body: form });
		const uploadData = (await uploadResp.json().catch(() => ({}))) as {
			errcode?: number;
			errmsg?: string;
			media_id?: string;
		};
		if (!uploadResp.ok || !uploadData.media_id || (uploadData.errcode !== undefined && uploadData.errcode !== 0)) {
			throw new Error(uploadData.errmsg || `钉钉文件上传失败 (HTTP ${String(uploadResp.status)})`);
		}
		const isGroup = target.conversationType === "2" && Boolean(target.openConversationId);
		const endpoint = isGroup
			? "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
			: "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
		const ext = file.fileName.split(".").at(-1)?.toLowerCase() || "bin";
		const sendResp = await fetch(endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-acs-dingtalk-access-token": token,
			},
			body: JSON.stringify({
				robotCode: target.robotCode,
				msgKey: "sampleFile",
				msgParam: JSON.stringify({ mediaId: uploadData.media_id, fileName: file.fileName, fileType: ext }),
				...(isGroup ? { openConversationId: target.openConversationId } : { userIds: [target.userId ?? chatId] }),
			}),
		});
		if (!sendResp.ok) {
			const detail = await sendResp.text().catch(() => "");
			throw new Error(`钉钉文件发送失败 (${String(sendResp.status)}): ${detail}`);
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

	private async downloadInboundImage(robotCode: string, downloadCode: string, index: number): Promise<ImageBlock> {
		const token = await this.verifyAccessToken();
		const resp = await fetch("https://api.dingtalk.com/v1.0/robot/messageFiles/download", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-acs-dingtalk-access-token": token,
			},
			body: JSON.stringify({ downloadCode, robotCode }),
		});
		const data = (await resp.json().catch(() => ({}))) as { downloadUrl?: string; message?: string };
		if (!resp.ok || !data.downloadUrl) {
			throw new Error(data.message || `获取钉钉图片下载地址失败 (HTTP ${String(resp.status)})`);
		}
		return fetchImageBlockFromUrl(data.downloadUrl, { name: `dingtalk-image-${index}.png` });
	}

	private async downloadInboundFile(robotCode: string, downloadCode: string, fileName?: string): Promise<InboundFile> {
		const token = await this.verifyAccessToken();
		const resp = await fetch("https://api.dingtalk.com/v1.0/robot/messageFiles/download", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-acs-dingtalk-access-token": token,
			},
			body: JSON.stringify({ downloadCode, robotCode }),
		});
		const data = (await resp.json().catch(() => ({}))) as { downloadUrl?: string; message?: string };
		if (!resp.ok || !data.downloadUrl) {
			throw new Error(data.message || `获取钉钉文件下载地址失败 (HTTP ${String(resp.status)})`);
		}
		return fetchFileFromUrl(data.downloadUrl, { name: fileName || "dingtalk-file.bin" });
	}

	private async verifyAccessToken(): Promise<string> {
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
		return data.accessToken;
	}
}

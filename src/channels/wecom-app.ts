/**
 * 企业微信自建应用回调 + `cgi-bin` 主动发送适配器。
 *
 * 按 `host:port` 共享 HTTP 回调监听（同端口支持多机器人，全部停止后自动关闭）；
 * 使用 `@wecom/aibot-node-sdk` 的 `WecomCrypto` 完成 GET `echostr` 验签解密与 POST XML/JSON
 * 回调解密，出站通过 `/cgi-bin/gettoken` 与 `/cgi-bin/message/send` 发送纯文本。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WecomCrypto } from "@wecom/aibot-node-sdk";
import { fetchImageBlockFromUrl } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

/** 企微自建应用默认 API 地址。 */
export const WECOM_APP_DEFAULT_API_BASE = "https://qyapi.weixin.qq.com";
/** 企微文本消息 UTF-8 字节上限。 */
export const WECOM_APP_TEXT_MAX_BYTES = 2048;

/** 解析企微 XML 回调消息体（支持 CDATA 与纯值标签）。 */
export function parseWecomAppXmlBody(xml: string): Record<string, string> {
	const result: Record<string, string> = {};
	const source = xml ?? "";
	for (const match of source.matchAll(/<([\w:-]+)><!\[CDATA\[([\s\S]*?)\]\]><\/\1>/g)) {
		if (match[1] !== undefined) result[match[1]] = match[2] ?? "";
	}
	for (const match of source.matchAll(/<([\w:-]+)>([^<>]*)<\/\1>/g)) {
		if (match[1] !== undefined && result[match[1]] === undefined) {
			result[match[1]] = match[2] ?? "";
		}
	}
	return result;
}

/** 按 UTF-8 字节上限安全切分文本，避免切断多字节字符。 */
export function splitUtf8ByBytes(text: string, maxBytes: number = WECOM_APP_TEXT_MAX_BYTES): string[] {
	if (text === "") return [""];
	const chunks: string[] = [];
	let current = "";
	let currentBytes = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char, "utf8");
		if (currentBytes + size > maxBytes && current.length > 0) {
			chunks.push(current);
			current = char;
			currentBytes = size;
			continue;
		}
		current += char;
		currentBytes += size;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

/** 规范化解密后的企微自建应用明文回调（兼容 XML 与 JSON，支持文本与图片消息）。 */
export function parseWecomAppPlainMessage(raw: string): {
	msgId: string;
	chatId: string;
	senderId: string;
	text: string;
	imageMediaId?: string;
	imageUrl?: string;
	timestamp: number;
} | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
		const xml = parseWecomAppXmlBody(trimmed);
		const msgType = (xml.MsgType ?? xml.msgtype ?? "").toLowerCase();
		const text = (xml.Content ?? "").trim();
		const imageMediaId = (xml.MediaId ?? xml.mediaId ?? "").trim() || undefined;
		const imageUrl = (xml.PicUrl ?? xml.picUrl ?? "").trim() || undefined;
		const sender = (xml.FromUserName ?? "").trim();
		const chatId = (xml.ChatId ?? "").trim() || sender;
		if (!chatId) return undefined;
		if (msgType === "text" && !text) return undefined;
		if (msgType === "image" && !imageMediaId && !imageUrl) return undefined;
		if (msgType !== "text" && msgType !== "image") return undefined;
		const createSec = Number(xml.CreateTime ?? xml.createTime ?? 0);
		return {
			msgId: xml.MsgId || xml.msgid || String(Date.now()),
			chatId,
			senderId: sender || chatId,
			text: msgType === "text" ? text : "",
			...(msgType === "image" && imageMediaId ? { imageMediaId } : {}),
			...(msgType === "image" && imageUrl ? { imageUrl } : {}),
			timestamp: Number.isFinite(createSec) && createSec > 0 ? createSec * 1000 : Date.now(),
		};
	}
	try {
		const data = JSON.parse(trimmed) as {
			msgid?: string;
			msgtype?: string;
			createTime?: number;
			from?: { userid?: string };
			chatid?: string;
			text?: { content?: string };
			image?: { media_id?: string; url?: string };
		};
		const msgType = String(data.msgtype ?? "").toLowerCase();
		const text = String(data.text?.content ?? "").trim();
		const imageMediaId = typeof data.image?.media_id === "string" ? data.image.media_id.trim() || undefined : undefined;
		const imageUrl = typeof data.image?.url === "string" ? data.image.url.trim() || undefined : undefined;
		const sender = String(data.from?.userid ?? "").trim();
		const chatId = String(data.chatid ?? "").trim() || sender;
		if (!chatId) return undefined;
		if (msgType === "text" && !text) return undefined;
		if (msgType === "image" && !imageMediaId && !imageUrl) return undefined;
		if (msgType !== "text" && msgType !== "image") return undefined;
		return {
			msgId: data.msgid || String(Date.now()),
			chatId,
			senderId: sender || chatId,
			text: msgType === "text" ? text : "",
			...(msgType === "image" && imageMediaId ? { imageMediaId } : {}),
			...(msgType === "image" && imageUrl ? { imageUrl } : {}),
			timestamp: typeof data.createTime === "number" ? data.createTime * 1000 : Date.now(),
		};
	} catch {
		return undefined;
	}
}

interface CallbackRoute {
	botId: string;
	crypto: WecomCrypto;
	onInbound: (plain: string) => void;
}

interface SharedListener {
	server: Server;
	routes: Map<string, CallbackRoute>;
}

const SHARED_LISTENERS = new Map<string, SharedListener>();

function writePlain(res: ServerResponse, status: number, body: string): void {
	if (res.writableEnded || res.destroyed) return;
	res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
	res.end(body);
}

async function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buf.length;
		if (size > maxBytes) {
			throw new Error("Request body too large");
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function registerSharedRoute(host: string, port: number, routePath: string, route: CallbackRoute): Promise<void> {
	const key = `${host}:${String(port)}`;
	let entry = SHARED_LISTENERS.get(key);
	if (entry === undefined) {
		const routes = new Map<string, CallbackRoute>();
		const server = createServer((req, res) => {
			void (async () => {
				const url = new URL(req.url ?? "/", `http://${host}:${String(port)}`);
				const matched = routes.get(url.pathname);
				if (matched === undefined) {
					writePlain(res, 404, "not found");
					return;
				}
				const signature = url.searchParams.get("msg_signature") ?? "";
				const timestamp = url.searchParams.get("timestamp") ?? "";
				const nonce = url.searchParams.get("nonce") ?? "";
				if (req.method === "GET") {
					const echostr = url.searchParams.get("echostr") ?? "";
					if (!matched.crypto.verifySignature(signature, timestamp, nonce, echostr)) {
						writePlain(res, 403, "invalid signature");
						return;
					}
					writePlain(res, 200, matched.crypto.decrypt(echostr));
					return;
				}
				if (req.method === "POST") {
					const body = await readBody(req);
					let encrypt = "";
					if (body.trim().startsWith("<")) {
						const xml = parseWecomAppXmlBody(body);
						encrypt = xml.Encrypt ?? xml.encrypt ?? "";
					} else {
						const json = JSON.parse(body) as { encrypt?: string };
						encrypt = json.encrypt ?? "";
					}
					if (!encrypt || !matched.crypto.verifySignature(signature, timestamp, nonce, encrypt)) {
						writePlain(res, 403, "invalid signature");
						return;
					}
					const plain = matched.crypto.decrypt(encrypt);
					matched.onInbound(plain);
					writePlain(res, 200, "success");
					return;
				}
				writePlain(res, 405, "method not allowed");
			})().catch(() => writePlain(res, 500, "internal error"));
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, host, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		entry = { server, routes };
		SHARED_LISTENERS.set(key, entry);
	}
	entry.routes.set(routePath, route);
}

async function unregisterSharedRoute(host: string, port: number, routePath: string): Promise<void> {
	const key = `${host}:${String(port)}`;
	const entry = SHARED_LISTENERS.get(key);
	if (entry === undefined) return;
	entry.routes.delete(routePath);
	if (entry.routes.size === 0) {
		SHARED_LISTENERS.delete(key);
		await new Promise<void>((resolve) => entry.server.close(() => resolve()));
	}
}

/** 企微自建应用回调路径。 */
export function wecomAppCallbackPath(botId: string, callbackSecret: string): string {
	return `/wecom-app-callback/${botId}/${callbackSecret}`;
}

/** 企微自建应用适配器初始化选项。 */
export interface WecomAppAdapterOptions {
	botId: string;
	corpId: string;
	corpSecret: string;
	agentId: string;
	token: string;
	encodingAESKey: string;
	callbackHost?: string;
	callbackPort?: number;
	callbackSecret: string;
	apiBaseUrl?: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

/** 企业微信自建应用适配器。 */
export class WecomAppAdapter implements ImAdapter {
	private readonly opts: WecomAppAdapterOptions;
	private readonly baseUrl: string;
	private readonly host: string;
	private readonly port: number;
	private readonly routePath: string;
	private accessToken: string | undefined;
	private tokenExpiresAt = 0;
	private listening = false;

	constructor(options: WecomAppAdapterOptions) {
		this.opts = options;
		this.baseUrl = (options.apiBaseUrl?.trim() || WECOM_APP_DEFAULT_API_BASE).replace(/\/+$/, "");
		this.host = options.callbackHost?.trim() || "127.0.0.1";
		this.port = options.callbackPort ?? 30987;
		this.routePath = wecomAppCallbackPath(options.botId, options.callbackSecret);
	}

	async start(): Promise<void> {
		const crypto = new WecomCrypto(this.opts.token, this.opts.encodingAESKey, this.opts.corpId);
		await this.getAccessToken(true);
		await registerSharedRoute(this.host, this.port, this.routePath, {
			botId: this.opts.botId,
			crypto,
			onInbound: (plain) => {
				const parsed = parseWecomAppPlainMessage(plain);
				if (parsed === undefined) return;
				void (async () => {
					let images: ImageBlock[] | undefined;
					let imageError: string | undefined;
					if (parsed.imageMediaId || parsed.imageUrl) {
						try {
							const downloadUrl = parsed.imageMediaId
								? `${this.baseUrl}/cgi-bin/media/get?access_token=${encodeURIComponent(await this.getAccessToken(false))}&media_id=${encodeURIComponent(parsed.imageMediaId)}`
								: (parsed.imageUrl as string);
							images = [await fetchImageBlockFromUrl(downloadUrl, { name: "wecom-app-image.png" })];
						} catch (error) {
							imageError = error instanceof Error ? error.message : String(error);
						}
					}
					const inbound: InboundMessage = {
						botId: this.opts.botId,
						channel: "wecom-app",
						chatId: parsed.chatId,
						senderId: parsed.senderId,
						messageId: parsed.msgId,
						text: parsed.text,
						...(images === undefined ? {} : { images }),
						...(imageError === undefined ? {} : { imageError }),
						timestamp: parsed.timestamp,
					};
					await this.opts.onMessage(inbound);
				})().catch(() => undefined);
			},
		});
		this.listening = true;
		this.opts.onStatus("online");
	}

	async stop(): Promise<void> {
		this.listening = false;
		await unregisterSharedRoute(this.host, this.port, this.routePath);
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		const token = await this.getAccessToken(false);
		const chunks = splitUtf8ByBytes(text, WECOM_APP_TEXT_MAX_BYTES);
		for (const chunk of chunks) {
			const response = await fetch(`${this.baseUrl}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					touser: chatId,
					msgtype: "text",
					agentid: Number(this.opts.agentId) || this.opts.agentId,
					text: { content: chunk },
				}),
			});
			const data = (await response.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
			if (!response.ok || (data.errcode !== undefined && data.errcode !== 0)) {
				if (data.errcode === 40014 || data.errcode === 42001) {
					this.accessToken = undefined;
				}
				throw new Error(data.errmsg || `企微自建应用发送失败 (${String(data.errcode ?? response.status)})`);
			}
		}
	}

	async sendImage(chatId: string, image: OutboundImage): Promise<void> {
		const token = await this.getAccessToken(false);
		const form = new FormData();
		form.append("media", new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), image.fileName);
		const uploadResp = await fetch(
			`${this.baseUrl}/cgi-bin/media/upload?access_token=${encodeURIComponent(token)}&type=image`,
			{ method: "POST", body: form },
		);
		const uploadData = (await uploadResp.json().catch(() => ({}))) as {
			errcode?: number;
			errmsg?: string;
			media_id?: string;
		};
		if (!uploadResp.ok || !uploadData.media_id || (uploadData.errcode !== undefined && uploadData.errcode !== 0)) {
			throw new Error(uploadData.errmsg || `企微自建应用图片上传失败 (${String(uploadData.errcode ?? uploadResp.status)})`);
		}
		const sendResp = await fetch(`${this.baseUrl}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				touser: chatId,
				msgtype: "image",
				agentid: Number(this.opts.agentId) || this.opts.agentId,
				image: { media_id: uploadData.media_id },
			}),
		});
		const sendData = (await sendResp.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
		if (!sendResp.ok || (sendData.errcode !== undefined && sendData.errcode !== 0)) {
			if (sendData.errcode === 40014 || sendData.errcode === 42001) {
				this.accessToken = undefined;
			}
			throw new Error(sendData.errmsg || `企微自建应用图片发送失败 (${String(sendData.errcode ?? sendResp.status)})`);
		}
	}

	async sendFile(chatId: string, file: OutboundFile): Promise<void> {
		const token = await this.getAccessToken(false);
		const form = new FormData();
		form.append("media", new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName);
		const uploadResp = await fetch(
			`${this.baseUrl}/cgi-bin/media/upload?access_token=${encodeURIComponent(token)}&type=file`,
			{ method: "POST", body: form },
		);
		const uploadData = (await uploadResp.json().catch(() => ({}))) as {
			errcode?: number;
			errmsg?: string;
			media_id?: string;
		};
		if (!uploadResp.ok || !uploadData.media_id || (uploadData.errcode !== undefined && uploadData.errcode !== 0)) {
			throw new Error(uploadData.errmsg || `企微自建应用文件上传失败 (${String(uploadData.errcode ?? uploadResp.status)})`);
		}
		const sendResp = await fetch(`${this.baseUrl}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				touser: chatId,
				msgtype: "file",
				agentid: Number(this.opts.agentId) || this.opts.agentId,
				file: { media_id: uploadData.media_id },
			}),
		});
		const sendData = (await sendResp.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
		if (!sendResp.ok || (sendData.errcode !== undefined && sendData.errcode !== 0)) {
			if (sendData.errcode === 40014 || sendData.errcode === 42001) {
				this.accessToken = undefined;
			}
			throw new Error(sendData.errmsg || `企微自建应用文件发送失败 (${String(sendData.errcode ?? sendResp.status)})`);
		}
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		if (!this.listening) {
			return { ok: false, detail: "回调服务未启动" };
		}
		try {
			await this.getAccessToken(true);
			return { ok: true };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private async getAccessToken(force: boolean): Promise<string> {
		if (!force && this.accessToken !== undefined && Date.now() < this.tokenExpiresAt) {
			return this.accessToken;
		}
		const url = `${this.baseUrl}/cgi-bin/gettoken?corpid=${encodeURIComponent(this.opts.corpId)}&corpsecret=${encodeURIComponent(this.opts.corpSecret)}`;
		const response = await fetch(url);
		const data = (await response.json().catch(() => ({}))) as {
			errcode?: number;
			errmsg?: string;
			access_token?: string;
			expires_in?: number;
		};
		if (!response.ok || !data.access_token) {
			throw new Error(data.errmsg || `获取企微 access_token 失败 (${String(data.errcode ?? response.status)})`);
		}
		this.accessToken = data.access_token;
		const ttlSec = typeof data.expires_in === "number" && data.expires_in > 300 ? data.expires_in - 300 : 3600;
		this.tokenExpiresAt = Date.now() + ttlSec * 1000;
		return data.access_token;
	}
}

/**
 * WhatsApp Web 多设备适配器（基于 `@whiskeysockets/baileys`）。
 *
 * 支持扫码登录并把凭据持久化到 `<dataDir>/whatsapp/<botId>`；断开时按 `DisconnectReason`
 * 决定自动重连或提示重新扫码。
 */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import makeWASocket, {
	DisconnectReason,
	jidNormalizedUser,
	useMultiFileAuthState,
	type WASocket,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

/** WhatsApp 凭据目录路径。 */
export function whatsappAuthDir(dataDir: string, botId: string): string {
	return join(dataDir, "whatsapp", botId);
}

/** 清理某个 WhatsApp 机器人的本地 auth 目录。 */
export async function removeWhatsappAuthDir(dataDir: string, botId: string): Promise<void> {
	await rm(whatsappAuthDir(dataDir, botId), { recursive: true, force: true }).catch(() => undefined);
}

const SILENT_LOGGER = {
	level: "silent",
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
	fatal() {},
	child() {
		return this;
	},
};

function extractWhatsappText(message: unknown): string {
	const msg = message as {
		conversation?: string;
		extendedTextMessage?: { text?: string };
	} | undefined;
	return (msg?.conversation ?? msg?.extendedTextMessage?.text ?? "").trim();
}

function disconnectStatusCode(error: unknown): number | undefined {
	const err = error as { output?: { statusCode?: number }; data?: { statusCode?: number }; statusCode?: number } | undefined;
	return err?.output?.statusCode ?? err?.data?.statusCode ?? err?.statusCode;
}

/** WhatsApp 扫码登录回调选项。 */
export interface StartWhatsAppQrOptions {
	botId: string;
	dataDir: string;
	onQrSvg: (qrSvg: string) => void;
	onConnected: (info: { accountJid: string; name: string }) => void;
	onError: (message: string) => void;
}

/** 启动一次 WhatsApp 扫码登录临时会话，返回取消句柄。 */
export async function startWhatsAppQrSession(options: StartWhatsAppQrOptions): Promise<{ cancel: () => Promise<void> }> {
	const authDir = whatsappAuthDir(options.dataDir, options.botId);
	await mkdir(authDir, { recursive: true });
	const { state, saveCreds } = await useMultiFileAuthState(authDir);
	let cancelled = false;
	let completed = false;
	const socket = makeWASocket({
		auth: state,
		logger: SILENT_LOGGER as never,
		printQRInTerminal: false,
	});

	socket.ev.on("creds.update", () => {
		void saveCreds().catch(() => undefined);
	});
	socket.ev.on("connection.update", (update) => {
		if (cancelled) return;
		if (update.qr) {
			void QRCode.toString(update.qr, { type: "svg", margin: 1 })
				.then((svg) => {
					if (!cancelled) options.onQrSvg(svg);
				})
				.catch((error: unknown) => {
					options.onError(error instanceof Error ? error.message : String(error));
				});
		}
		if (update.connection === "open") {
			completed = true;
			const rawJid = socket.user?.id ?? state.creds.me?.id ?? "";
			const accountJid = rawJid ? jidNormalizedUser(rawJid) : options.botId;
			const name = socket.user?.name?.trim() || state.creds.me?.name?.trim() || "WhatsApp 机器人";
			socket.end(undefined);
			options.onConnected({ accountJid, name });
			return;
		}
		if (update.connection === "close" && !completed && !cancelled) {
			const code = disconnectStatusCode(update.lastDisconnect?.error);
			if (code === DisconnectReason.loggedOut) {
				options.onError("WhatsApp 已拒绝或注销登录");
			}
		}
	});

	return {
		cancel: async () => {
			cancelled = true;
			try {
				socket.end(undefined);
			} catch {
				// 忽略关闭异常
			}
			if (!completed) {
				await removeWhatsappAuthDir(options.dataDir, options.botId);
			}
		},
	};
}

/** WhatsApp 正式运行适配器选项。 */
export interface WhatsAppAdapterOptions {
	botId: string;
	dataDir: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

/** WhatsApp Baileys 长连接适配器。 */
export class WhatsAppBaileysAdapter implements ImAdapter {
	private readonly opts: WhatsAppAdapterOptions;
	private socket: WASocket | undefined;
	private connected = false;
	private stopped = false;
	private startedAtSec = 0;

	constructor(options: WhatsAppAdapterOptions) {
		this.opts = options;
	}

	async start(): Promise<void> {
		this.stopped = false;
		this.connected = false;
		this.startedAtSec = Math.floor(Date.now() / 1000);
		const authDir = whatsappAuthDir(this.opts.dataDir, this.opts.botId);
		await mkdir(authDir, { recursive: true });
		const { state, saveCreds } = await useMultiFileAuthState(authDir);
		const socket = makeWASocket({
			auth: state,
			logger: SILENT_LOGGER as never,
			printQRInTerminal: false,
		});
		this.socket = socket;

		socket.ev.on("creds.update", () => {
			void saveCreds().catch(() => undefined);
		});
		socket.ev.on("messages.upsert", ({ messages, type }) => {
			if (this.stopped || type !== "notify") return;
			for (const entry of messages) {
				if (entry.key.fromMe) continue;
				const ts = Number(entry.messageTimestamp ?? 0);
				if (Number.isFinite(ts) && ts > 0 && ts < this.startedAtSec - 5) continue;
				const chatId = entry.key.remoteJid ?? "";
				const text = extractWhatsappText(entry.message);
				if (!chatId || !text) continue;
				const inbound: InboundMessage = {
					botId: this.opts.botId,
					channel: "whatsapp",
					chatId,
					senderId: entry.key.participant ?? chatId,
					messageId: entry.key.id ?? String(Date.now()),
					text,
					timestamp: ts > 0 ? ts * 1000 : Date.now(),
				};
				void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
			}
		});

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			socket.ev.on("connection.update", (update) => {
				if (this.stopped || this.socket !== socket) return;
				if (update.connection === "open") {
					this.connected = true;
					this.opts.onStatus("online");
					if (!settled) {
						settled = true;
						resolve();
					}
					return;
				}
				if (update.qr) {
					const msg = "WhatsApp 登录凭证已失效，请移除后重新扫码";
					this.connected = false;
					this.opts.onStatus("error", msg);
					if (!settled) {
						settled = true;
						reject(new Error(msg));
					}
					return;
				}
				if (update.connection === "close") {
					this.connected = false;
					const code = disconnectStatusCode(update.lastDisconnect?.error);
					if (code === DisconnectReason.loggedOut) {
						const msg = "WhatsApp 已登出，请移除后重新扫码";
						this.opts.onStatus("error", msg);
						if (!settled) {
							settled = true;
							reject(new Error(msg));
						}
					} else {
						this.opts.onStatus("connecting");
						if (!settled) {
							settled = true;
							resolve();
						}
						setTimeout(() => {
							if (!this.stopped) void this.start().catch(() => undefined);
						}, 3000);
					}
				}
			});
		});
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.connected = false;
		const socket = this.socket;
		this.socket = undefined;
		if (socket !== undefined) {
			try {
				socket.end(undefined);
			} catch {
				// 忽略断开异常
			}
		}
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		const socket = this.socket;
		if (socket === undefined || !this.connected) {
			throw new Error("WhatsApp 未连接");
		}
		await socket.sendMessage(chatId, { text });
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		if (this.socket === undefined || !this.connected) {
			return { ok: false, detail: "WhatsApp Web 未连接" };
		}
		return { ok: true };
	}
}

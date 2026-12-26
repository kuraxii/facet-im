/**
 * QQ 官方机器人适配器（基于 `@tencent-connect/qqbot-nodejs` WebSocket 通道）。
 */
import { contentSanitizer, QQBot, type ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

/** QQ 机器人适配器初始化选项。 */
export interface QqBotAdapterOptions {
	botId: string;
	appId: string;
	appSecret: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

const CONNECT_TIMEOUT_MS = 20_000;

/** QQ 官方机器人 WebSocket 适配器。 */
export class QqBotAdapter implements ImAdapter {
	private readonly opts: QqBotAdapterOptions;
	private bot: QQBot | undefined;
	private ready = false;
	private stopped = false;
	private readonly replyTargets = new Map<string, ReplyTarget>();

	constructor(options: QqBotAdapterOptions) {
		this.opts = options;
	}

	async start(): Promise<void> {
		this.stopped = false;
		this.ready = false;
		const bot = new QQBot({
			appId: this.opts.appId,
			appSecret: this.opts.appSecret,
			accountId: this.opts.botId,
			transport: "websocket",
			tokenPrefetch: "sync",
			markdownSupport: false,
			logger: {
				error() {},
				warn() {},
				info() {},
				debug() {},
			},
		});
		this.bot = bot;
		bot.use(contentSanitizer({ parseFaceTags: true }));

		const readyPromise = new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (err?: Error): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (err) reject(err);
				else resolve();
			};
			const timer = setTimeout(() => finish(new Error("QQ WebSocket 连接超时")), CONNECT_TIMEOUT_MS);

			const markReady = (): void => {
				if (this.stopped || this.bot !== bot) return;
				this.ready = true;
				this.opts.onStatus("online");
				finish();
			};
			bot.on("ready", markReady);
			bot.on("resumed", markReady);
			bot.on("disconnected", ({ willReconnect, reason }) => {
				if (this.stopped || this.bot !== bot) return;
				this.ready = false;
				this.opts.onStatus(willReconnect ? "connecting" : "error", reason || undefined);
				if (!willReconnect) {
					finish(new Error(reason || "QQ 连接已断开"));
				}
			});
			bot.on("error", (error: unknown) => {
				if (this.stopped || this.bot !== bot) return;
				const msg = error instanceof Error ? error.message : String(error);
				this.opts.onStatus("error", msg);
				finish(new Error(msg));
			});
			bot.on("message", (_ctx, msg) => {
				if (this.stopped || this.bot !== bot) return;
				const text = typeof msg.content === "string" ? msg.content.trim() : "";
				const target = msg.replyTarget;
				const chatId = target?.targetId || msg.senderId || "";
				if (!text || !chatId || !target) return;
				this.replyTargets.set(chatId, target);
				const inbound: InboundMessage = {
					botId: this.opts.botId,
					channel: "qq",
					chatId,
					senderId: msg.senderId || chatId,
					messageId: target.msgId || String(Date.now()),
					text,
					timestamp: Date.now(),
				};
				void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
			});
		});

		void bot.start().catch((error: unknown) => {
			if (!this.stopped) {
				this.ready = false;
				this.opts.onStatus("error", error instanceof Error ? error.message : String(error));
			}
		});
		await readyPromise;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.ready = false;
		const bot = this.bot;
		this.bot = undefined;
		if (bot !== undefined) {
			try {
				bot.stop();
			} catch {
				// 忽略断开异常
			}
		}
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		const bot = this.bot;
		if (bot === undefined || !this.ready) {
			throw new Error("QQ 机器人未连接");
		}
		const target = this.replyTargets.get(chatId);
		if (target === undefined) {
			throw new Error("未找到 QQ 会话目标，请先向机器人发送消息");
		}
		await bot.sendText(target, text);
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		if (this.bot === undefined || !this.ready) {
			return { ok: false, detail: "QQ WebSocket 未就绪" };
		}
		return { ok: true };
	}
}

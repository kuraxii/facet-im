/**
 * 机器人生命周期管理器与 RPC 注册表。
 *
 * 统一托管微信与飞书适配器实例，维护实时连接状态、更新侧栏角标，并向前端暴露完整管理 RPC。
 */
import { randomUUID } from "node:crypto";
import { ImBridge } from "./bridge.ts";
import { FeishuWsAdapter } from "./channels/feishu-ws.ts";
import {
	DEFAULT_WEIXIN_BASE_URL,
	pollWeixinQrStatus,
	startWeixinQrLogin,
	WeixinIlinkAdapter,
} from "./channels/weixin-ilink.ts";
import { ImStateStore } from "./store.ts";
import type {
	BotConfig,
	BotConnectionStatus,
	BotRuntimeView,
	FacetPluginRuntimeContext,
	ImAdapter,
	ModelRef,
	ThinkingLevel,
} from "./types.ts";
import { type ActiveQrViewState, buildImViewDocument } from "./view.ts";

interface RuntimeMeta {
	status: BotConnectionStatus;
	error?: string;
	lastCheckedAt?: number;
}

/** 构造凭据存储键。 */
function weixinTokenKey(botId: string): string {
	return `weixin:${botId}:token`;
}

function feishuSecretKey(botId: string): string {
	return `feishu:${botId}:secret`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 管理所有 IM 机器人实例与前端 RPC。 */
export class ImManager {
	private readonly ctx: FacetPluginRuntimeContext;
	private readonly store: ImStateStore;
	private readonly bridge: ImBridge;
	private readonly adapters = new Map<string, ImAdapter>();
	private readonly metas = new Map<string, RuntimeMeta>();
	private readonly pendingQr = new Map<string, { baseUrl: string }>();
	private activeQr: ActiveQrViewState | undefined;
	private readonly expandedSessionBotIds = new Set<string>();

	constructor(ctx: FacetPluginRuntimeContext) {
		this.ctx = ctx;
		this.store = new ImStateStore(ctx.dataDir);
		this.bridge = new ImBridge({
			ctx,
			store: this.store,
			getAdapter: (botId) => this.adapters.get(botId),
			onStateChanged: () => this.ctx.emitChanged(),
		});
	}

	/** 启动：读取持久化配置、注册 RPC 并自动拉起全部已启用机器人。 */
	async start(): Promise<void> {
		await this.store.load();
		this.registerRpcs();
		for (const bot of this.store.listBots()) {
			if (bot.enabled) {
				void this.startBot(bot.id);
			} else {
				this.setMeta(bot.id, { status: "offline" });
			}
		}
		this.syncBadge();
	}

	/** 关闭：优雅停止所有活跃机器人适配器。 */
	async stop(): Promise<void> {
		const entries = [...this.adapters.entries()];
		this.adapters.clear();
		await Promise.all(entries.map(async ([, adapter]) => await adapter.stop().catch(() => undefined)));
	}

	private registerRpcs(): void {
		this.ctx.registerRpc("ui.render", (params) => {
			const input = isRecord(params) ? params : {};
			const navId = typeof input.navId === "string" ? input.navId : undefined;
			return buildImViewDocument({
				navId,
				bots: this.listViews(),
				activeQr: this.activeQr,
				expandedSessionBotIds: this.expandedSessionBotIds,
				listBindings: (botId) => this.store.listBindings(botId),
			});
		});

		this.ctx.registerRpc("ui.toggleSessions", (params) => {
			const input = isRecord(params) ? params : {};
			const botId = typeof input.botId === "string" ? input.botId : "";
			if (botId.length > 0) {
				if (this.expandedSessionBotIds.has(botId)) {
					this.expandedSessionBotIds.delete(botId);
				} else {
					this.expandedSessionBotIds.add(botId);
				}
			}
			return { expanded: this.expandedSessionBotIds.has(botId) };
		});

		this.ctx.registerRpc("getState", () => ({
			bots: this.listViews(),
		}));

		this.ctx.registerRpc("weixin.qrStart", async (params) => {
			const input = isRecord(params) ? params : {};
			const baseUrl =
				typeof input.baseUrl === "string" && input.baseUrl.trim().length > 0
					? input.baseUrl.trim()
					: DEFAULT_WEIXIN_BASE_URL;
			const started = await startWeixinQrLogin(baseUrl);
			this.pendingQr.set(started.qrcode, { baseUrl });
			this.activeQr = { qrcode: started.qrcode, qrSvg: started.qrSvg, status: "wait" };
			this.ctx.emitChanged();
			return started;
		});

		this.ctx.registerRpc("weixin.qrCancel", () => {
			if (this.activeQr !== undefined) {
				this.pendingQr.delete(this.activeQr.qrcode);
				this.activeQr = undefined;
				this.ctx.emitChanged();
			}
			return { ok: true };
		});

		this.ctx.registerRpc("weixin.qrPoll", async (params) => {
			const input = isRecord(params) ? params : {};
			const qrcode = typeof input.qrcode === "string" ? input.qrcode.trim() : "";
			if (qrcode.length === 0) {
				throw new Error("qrcode is required");
			}
			const pending = this.pendingQr.get(qrcode);
			const baseUrl = pending?.baseUrl ?? DEFAULT_WEIXIN_BASE_URL;
			const result = await pollWeixinQrStatus(qrcode, baseUrl);
			if (result.status !== "confirmed") {
				if (result.status === "expired") {
					this.pendingQr.delete(qrcode);
					if (this.activeQr?.qrcode === qrcode) {
						this.activeQr = { ...this.activeQr, status: "expired" };
						this.ctx.emitChanged();
					}
				} else if (result.status === "scaned" && this.activeQr?.qrcode === qrcode && this.activeQr.status !== "scaned") {
					this.activeQr = { ...this.activeQr, status: "scaned" };
					this.ctx.emitChanged();
				}
				return result;
			}
			this.pendingQr.delete(qrcode);
			if (this.activeQr?.qrcode === qrcode) {
				this.activeQr = undefined;
			}
			const botId = `wx-${randomUUID().slice(0, 8)}`;
			const bot: BotConfig = {
				id: botId,
				channel: "weixin",
				name: "微信机器人",
				enabled: true,
				accountLabel: result.ilinkBotId,
				baseUrl: result.baseUrl,
				createdAt: Date.now(),
			};
			await this.ctx.secrets.set(weixinTokenKey(botId), result.botToken);
			await this.store.upsertBot(bot);
			void this.startBot(botId);
			this.ctx.emitChanged();
			return {
				status: "confirmed",
				bot: this.viewOf(bot),
				toast: { message: "微信机器人已上线", tone: "ok" },
			};
		});

		this.ctx.registerRpc("feishu.addBot", async (params) => {
			const input = isRecord(params) ? params : {};
			const name = typeof input.name === "string" && input.name.trim().length > 0 ? input.name.trim() : "飞书机器人";
			const appId = typeof input.appId === "string" ? input.appId.trim() : "";
			const appSecret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
			if (appId.length === 0 || appSecret.length === 0) {
				throw new Error("App ID 和 App Secret 均不能为空");
			}
			const botId = `fs-${randomUUID().slice(0, 8)}`;
			const bot: BotConfig = {
				id: botId,
				channel: "feishu",
				name,
				enabled: true,
				accountLabel: appId,
				createdAt: Date.now(),
			};
			await this.ctx.secrets.set(feishuSecretKey(botId), appSecret);
			await this.store.upsertBot(bot);
			void this.startBot(botId);
			this.ctx.emitChanged();
			return {
				bot: this.viewOf(bot),
				bots: this.listViews(),
				toast: { message: "飞书机器人已添加", tone: "ok" },
			};
		});

		this.ctx.registerRpc("bot.update", async (params) => {
			const input = isRecord(params) ? params : {};
			const botId = typeof input.botId === "string" ? input.botId : "";
			const patch: Partial<BotConfig> = {};
			if (typeof input.name === "string" && input.name.trim().length > 0) {
				patch.name = input.name.trim();
			}
			if (input.cwd === null || input.cwd === "") {
				patch.cwd = undefined;
			} else if (typeof input.cwd === "string") {
				patch.cwd = input.cwd.trim();
			}
			if (input.model === null) {
				patch.model = undefined;
			} else if (
				isRecord(input.model) &&
				typeof input.model.provider === "string" &&
				typeof input.model.id === "string"
			) {
				patch.model = { provider: input.model.provider, id: input.model.id } satisfies ModelRef;
			}
			if (input.thinkingLevel === null || input.thinkingLevel === "") {
				patch.thinkingLevel = undefined;
			} else if (typeof input.thinkingLevel === "string") {
				patch.thinkingLevel = input.thinkingLevel as ThinkingLevel;
			}
			const updated = await this.store.patchBot(botId, patch);
			if (updated === undefined) {
				throw new Error(`Bot not found: ${botId}`);
			}
			this.ctx.emitChanged();
			return { bot: this.viewOf(updated), bots: this.listViews() };
		});

		this.ctx.registerRpc("bot.toggle", async (params) => {
			const input = isRecord(params) ? params : {};
			const botId = typeof input.botId === "string" ? input.botId : "";
			const enabled = input.enabled === true;
			const updated = await this.store.patchBot(botId, { enabled });
			if (updated === undefined) {
				throw new Error(`Bot not found: ${botId}`);
			}
			if (enabled) {
				await this.startBot(botId);
			} else {
				await this.stopBot(botId);
				this.setMeta(botId, { status: "offline" });
			}
			this.syncBadge();
			this.ctx.emitChanged();
			return { bot: this.viewOf(updated), bots: this.listViews() };
		});

		this.ctx.registerRpc("bot.check", async (params) => {
			const input = isRecord(params) ? params : {};
			const botId = typeof input.botId === "string" ? input.botId : "";
			const adapter = this.adapters.get(botId);
			const now = Date.now();
			if (adapter === undefined) {
				this.setMeta(botId, { status: "offline", lastCheckedAt: now });
				this.syncBadge();
				return {
					ok: false,
					detail: "机器人未启动",
					bots: this.listViews(),
					toast: { message: "机器人未启动", tone: "warn" },
				};
			}
			const health = await adapter.checkHealth();
			this.setMeta(botId, {
				status: health.ok ? "online" : "error",
				...(health.ok ? {} : { error: health.detail }),
				lastCheckedAt: now,
			});
			this.syncBadge();
			this.ctx.emitChanged();
			return {
				...health,
				bots: this.listViews(),
				toast: {
					message: health.ok ? "连接正常" : health.detail || "连接异常",
					tone: health.ok ? "ok" : "err",
				},
			};
		});

		this.ctx.registerRpc("bot.remove", async (params) => {
			const input = isRecord(params) ? params : {};
			const botId = typeof input.botId === "string" ? input.botId : "";
			const bot = this.store.getBot(botId);
			if (bot === undefined) {
				throw new Error(`Bot not found: ${botId}`);
			}
			await this.stopBot(botId);
			await this.ctx.sessions.deleteOwnedSessions(botId).catch(() => undefined);
			if (bot.channel === "weixin") {
				await this.ctx.secrets.delete(weixinTokenKey(botId));
			} else {
				await this.ctx.secrets.delete(feishuSecretKey(botId));
			}
			await this.store.removeBot(botId);
			this.expandedSessionBotIds.delete(botId);
			this.metas.delete(botId);
			this.syncBadge();
			this.ctx.emitChanged();
			return { bots: this.listViews() };
		});

		this.ctx.registerRpc("bot.sessions", (params) => {
			const input = isRecord(params) ? params : {};
			const botId = typeof input.botId === "string" ? input.botId : "";
			return { sessions: this.store.listBindings(botId) };
		});
	}

	private async startBot(botId: string): Promise<void> {
		const bot = this.store.getBot(botId);
		if (bot === undefined) {
			return;
		}
		await this.stopBot(botId);
		this.setMeta(botId, { status: "connecting" });
		this.syncBadge();

		try {
			let adapter: ImAdapter;
			if (bot.channel === "weixin") {
				const token = await this.ctx.secrets.get(weixinTokenKey(botId));
				if (!token) {
					throw new Error("缺少微信 bot_token，请重新扫码绑定");
				}
				adapter = new WeixinIlinkAdapter({
					botId,
					botToken: token,
					baseUrl: bot.baseUrl,
					initialBuf: bot.getUpdatesBuf,
					onBufUpdate: (buf) => {
						void this.store.patchBot(botId, { getUpdatesBuf: buf });
					},
					onStatus: (status, error) => {
						this.setMeta(botId, { status, ...(error === undefined ? {} : { error }), lastCheckedAt: Date.now() });
						this.syncBadge();
						this.ctx.emitChanged();
					},
					onMessage: (message) => this.bridge.handleMessage(message),
				});
			} else {
				const secret = await this.ctx.secrets.get(feishuSecretKey(botId));
				if (!secret) {
					throw new Error("缺少飞书 App Secret，请移除后重新添加");
				}
				adapter = new FeishuWsAdapter({
					botId,
					appId: bot.accountLabel,
					appSecret: secret,
					onStatus: (status, error) => {
						this.setMeta(botId, { status, ...(error === undefined ? {} : { error }), lastCheckedAt: Date.now() });
						this.syncBadge();
						this.ctx.emitChanged();
					},
					onMessage: (message) => this.bridge.handleMessage(message),
				});
			}
			this.adapters.set(botId, adapter);
			await adapter.start();
			this.setMeta(botId, { status: "online", lastCheckedAt: Date.now() });
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			this.adapters.delete(botId);
			this.setMeta(botId, { status: "error", error: detail, lastCheckedAt: Date.now() });
			this.ctx.log.error(`Failed to start bot ${botId}`, error);
		}
		this.syncBadge();
		this.ctx.emitChanged();
	}

	private async stopBot(botId: string): Promise<void> {
		const adapter = this.adapters.get(botId);
		if (adapter !== undefined) {
			this.adapters.delete(botId);
			await adapter.stop().catch(() => undefined);
		}
	}

	private setMeta(botId: string, meta: RuntimeMeta): void {
		this.metas.set(botId, meta);
	}

	private syncBadge(): void {
		const hasError = this.store.listBots().some((bot) => bot.enabled && this.metas.get(bot.id)?.status === "error");
		this.ctx.setBadge(hasError ? { tone: "err" } : undefined);
	}

	private viewOf(bot: BotConfig): BotRuntimeView {
		const meta = this.metas.get(bot.id) ?? { status: bot.enabled ? "offline" : "offline" };
		return {
			...bot,
			status: meta.status,
			...(meta.error === undefined ? {} : { error: meta.error }),
			...(meta.lastCheckedAt === undefined ? {} : { lastCheckedAt: meta.lastCheckedAt }),
			sessionCount: this.store.listBindings(bot.id).length,
		};
	}

	private listViews(): BotRuntimeView[] {
		return this.store.listBots().map((bot) => this.viewOf(bot));
	}
}

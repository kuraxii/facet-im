/**
 * 机器人生命周期管理器与 RPC 注册表（完整支持 13 个 IM 渠道）。
 *
 * 统一托管所有渠道适配器实例、微信与 WhatsApp 扫码会话、实时连接状态、侧栏角标以及
 * 供 Facet 声明式原生页面消费的 `ui.render` / `channel.addBot` / `bot.*` RPC。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { ImBridge } from "./bridge.ts";
import { botSecretKey, deleteBotSecrets, getChannelSpec } from "./channels/catalog.ts";
import { createAdapterForBot } from "./channels/factory.ts";
import { DEFAULT_WEIXIN_BASE_URL, pollWeixinQrStatus, startWeixinQrLogin } from "./channels/weixin-ilink.ts";
import { removeWhatsappAuthDir, startWhatsAppQrSession } from "./channels/whatsapp-baileys.ts";
import { CONTEXT_GUIDANCE_MAX_LENGTH, CONTEXT_SOURCE_FIELDS } from "./context-guidance.ts";
import { detectImageMimeType } from "./image-utils.ts";
import { ImStateStore } from "./store.ts";
import type {
	BotChannel,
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

interface PendingWhatsAppQr {
	botId: string;
	cancel: () => Promise<void>;
	state: ActiveQrViewState;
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
	private activeWeixinQr: ActiveQrViewState | undefined;
	private pendingWhatsAppQr: PendingWhatsAppQr | undefined;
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
		this.registerMcpTools();
		for (const bot of this.store.listBots()) {
			if (bot.enabled) {
				void this.startBot(bot.id);
			} else {
				this.setMeta(bot.id, { status: "offline" });
			}
		}
		this.syncBadge();
	}

	/** 关闭：优雅停止所有活跃适配器与未完成的扫码会话。 */
	async stop(): Promise<void> {
		if (this.pendingWhatsAppQr !== undefined) {
			const wa = this.pendingWhatsAppQr;
			this.pendingWhatsAppQr = undefined;
			await wa.cancel().catch(() => undefined);
		}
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
				activeWeixinQr: this.activeWeixinQr,
				activeWhatsAppQr: this.pendingWhatsAppQr?.state,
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

		// 通用表单渠道添加 RPC（覆盖 feishu / dingtalk / wecom / wecom-app / qq / slack / telegram / discord / matrix / imessage / email）
		this.ctx.registerRpc("channel.addBot", async (params) => {
			const input = isRecord(params) ? params : {};
			const channel = typeof input.channel === "string" ? input.channel.trim() : "";
			return await this.addFormBot(channel, input);
		});

		// 兼容旧飞书直连 RPC
		this.ctx.registerRpc("feishu.addBot", async (params) => {
			const input = isRecord(params) ? params : {};
			return await this.addFormBot("feishu", input);
		});

		// 微信扫码登录流
		this.ctx.registerRpc("weixin.qrStart", async (params) => {
			const input = isRecord(params) ? params : {};
			const baseUrl =
				typeof input.baseUrl === "string" && input.baseUrl.trim().length > 0
					? input.baseUrl.trim()
					: DEFAULT_WEIXIN_BASE_URL;
			const started = await startWeixinQrLogin(baseUrl);
			this.pendingQr.set(started.qrcode, { baseUrl });
			this.activeWeixinQr = { qrcode: started.qrcode, qrSvg: started.qrSvg, status: "wait" };
			this.ctx.emitChanged();
			return started;
		});

		this.ctx.registerRpc("weixin.qrCancel", () => {
			if (this.activeWeixinQr !== undefined) {
				this.pendingQr.delete(this.activeWeixinQr.qrcode);
				this.activeWeixinQr = undefined;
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
					if (this.activeWeixinQr?.qrcode === qrcode) {
						this.activeWeixinQr = { ...this.activeWeixinQr, status: "expired" };
						this.ctx.emitChanged();
					}
				} else if (
					result.status === "scaned" &&
					this.activeWeixinQr?.qrcode === qrcode &&
					this.activeWeixinQr.status !== "scaned"
				) {
					this.activeWeixinQr = { ...this.activeWeixinQr, status: "scaned" };
					this.ctx.emitChanged();
				}
				return result;
			}
			this.pendingQr.delete(qrcode);
			if (this.activeWeixinQr?.qrcode === qrcode) {
				this.activeWeixinQr = undefined;
			}
			const botId = `wx-${randomUUID().slice(0, 8)}`;
			const bot: BotConfig = {
				id: botId,
				channel: "weixin",
				name: "微信",
				enabled: true,
				accountLabel: result.ilinkBotId,
				baseUrl: result.baseUrl,
				...(result.ownerUserId === undefined ? {} : { ownerUserId: result.ownerUserId }),
				createdAt: Date.now(),
			};
			await this.ctx.secrets.set(botSecretKey("weixin", botId, "token"), result.botToken);
			await this.store.upsertBot(bot);
			void this.startBot(botId);
			this.ctx.emitChanged();
			return {
				status: "confirmed",
				bot: this.viewOf(bot),
				toast: { message: "微信已上线", tone: "ok" },
			};
		});

		// WhatsApp 扫码登录流
		this.ctx.registerRpc("whatsapp.qrStart", async () => {
			if (this.pendingWhatsAppQr !== undefined) {
				const prev = this.pendingWhatsAppQr;
				this.pendingWhatsAppQr = undefined;
				await prev.cancel().catch(() => undefined);
			}
			const botId = `wa-${randomUUID().slice(0, 8)}`;
			const state: ActiveQrViewState = { qrcode: botId, qrSvg: "", status: "wait" };
			const session = await startWhatsAppQrSession({
				botId,
				dataDir: this.ctx.dataDir,
				onQrSvg: (qrSvg) => {
					if (this.pendingWhatsAppQr?.botId !== botId) return;
					this.pendingWhatsAppQr.state = { qrcode: botId, qrSvg, status: "wait" };
					this.ctx.emitChanged();
				},
				onConnected: ({ accountJid, name }) => {
					if (this.pendingWhatsAppQr?.botId !== botId) return;
					this.pendingWhatsAppQr = undefined;
					const bot: BotConfig = {
						id: botId,
						channel: "whatsapp",
						name,
						enabled: true,
						accountLabel: accountJid,
						createdAt: Date.now(),
					};
					void this.store.upsertBot(bot).then(() => {
						void this.startBot(botId);
						this.ctx.emitChanged();
					});
				},
				onError: (message) => {
					if (this.pendingWhatsAppQr?.botId !== botId) return;
					this.pendingWhatsAppQr.state = { ...this.pendingWhatsAppQr.state, status: "expired" };
					this.ctx.log.warn(`WhatsApp QR error: ${message}`);
					this.ctx.emitChanged();
				},
			});
			this.pendingWhatsAppQr = { botId, cancel: session.cancel, state };
			this.ctx.emitChanged();
			return { botId };
		});

		this.ctx.registerRpc("whatsapp.qrCancel", async () => {
			if (this.pendingWhatsAppQr !== undefined) {
				const prev = this.pendingWhatsAppQr;
				this.pendingWhatsAppQr = undefined;
				await prev.cancel().catch(() => undefined);
				this.ctx.emitChanged();
			}
			return { ok: true };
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
			if (input.allowSenders === null || input.allowSenders === "") {
				patch.allowSenders = undefined;
			} else if (Array.isArray(input.allowSenders)) {
				const list = input.allowSenders
					.filter((v): v is string => typeof v === "string")
					.map((v) => v.trim())
					.filter((v) => v.length > 0);
				patch.allowSenders = list.length > 0 ? list : undefined;
			} else if (typeof input.allowSenders === "string") {
				const list = input.allowSenders
					.split(/[,\n]/)
					.map((v) => v.trim())
					.filter((v) => v.length > 0);
				patch.allowSenders = list.length > 0 ? list : undefined;
			}
			if (input.contextEnhancement === null) {
				patch.contextEnhancement = undefined;
			} else if (isRecord(input.contextEnhancement)) {
				const enabled = input.contextEnhancement.enabled !== false;
				const rawFields = Array.isArray(input.contextEnhancement.fields)
					? input.contextEnhancement.fields.filter(
							(f): f is (typeof CONTEXT_SOURCE_FIELDS)[number] =>
								typeof f === "string" && CONTEXT_SOURCE_FIELDS.includes(f as never),
						)
					: undefined;
				const rawGuidance =
					typeof input.contextEnhancement.guidance === "string"
						? input.contextEnhancement.guidance.trim().slice(0, CONTEXT_GUIDANCE_MAX_LENGTH)
						: undefined;
				patch.contextEnhancement = {
					enabled,
					...(rawFields && rawFields.length > 0 ? { fields: rawFields } : {}),
					...(rawGuidance ? { guidance: rawGuidance } : {}),
				};
			}
			const updated = await this.store.patchBot(botId, patch);
			if (updated === undefined) {
				throw new Error(`Bot not found: ${botId}`);
			}
			this.ctx.emitChanged();
			return { bot: this.viewOf(updated), bots: this.listViews() };
		});

		// 主动推送 RPC：允许外部/自动化向指定渠道的聊天主动发送文本、图片或文件
		this.ctx.registerRpc("bot.sendProactive", async (params) => {
			return await this.sendProactive(isRecord(params) ? params : {});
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
					detail: "未启动",
					bots: this.listViews(),
					toast: { message: "未启动", tone: "warn" },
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
			await deleteBotSecrets(this.ctx.secrets, bot);
			if (bot.channel === "whatsapp") {
				await removeWhatsappAuthDir(this.ctx.dataDir, botId);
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

	/** 向宿主内置 MCP 注册 IM 渠道查询与主动推送工具（宿主不支持时安静跳过）。 */
	private registerMcpTools(): void {
		if (typeof this.ctx.registerMcpTool !== "function") {
			return;
		}
		this.ctx.registerMcpTool({
			name: "list_channels",
			description:
				"List configured IM channels (WeChat, Feishu, Telegram, etc.), their online status, and recent bound chat targets for proactive messaging.",
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			allowInAutomation: true,
			execute: () => ({
				channels: this.listViews().map((item) => ({
					botId: item.id,
					channel: item.channel,
					name: item.name,
					enabled: item.enabled,
					status: item.status,
					running: this.adapters.has(item.id),
					chats: this.store.listBindings(item.id).map((binding) => ({
						chatId: binding.chatId,
						title: binding.title,
						updatedAt: binding.updatedAt,
					})),
				})),
			}),
		});

		this.ctx.registerMcpTool({
			name: "send_message",
			description:
				"Proactively send a text message, local image (`imagePath`), and/or local file (`filePath`) to a running IM channel. " +
				"Omit `botId` when only one channel is running; omit `chatId` to send to the most recent bound chat.",
			inputSchema: {
				type: "object",
				properties: {
					botId: {
						type: "string",
						description: "Target channel instance id from `list_channels`; optional if only one channel is running.",
					},
					chatId: {
						type: "string",
						description: "Optional target chat id; defaults to the most recent bound chat on that channel.",
					},
					text: { type: "string", description: "Optional message text to send." },
					imagePath: { type: "string", description: "Optional absolute path to a local image file to send." },
					filePath: { type: "string", description: "Optional absolute path to a local file to send." },
				},
				additionalProperties: false,
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
			allowInAutomation: true,
			execute: async (args) => await this.sendProactive(args),
		});
	}

	private async sendProactive(input: Record<string, unknown>): Promise<{ ok: true; botId: string; chatId: string }> {
		let botId = typeof input.botId === "string" ? input.botId.trim() : "";
		if (!botId) {
			const runningIds = [...this.adapters.keys()];
			if (runningIds.length === 1) {
				botId = runningIds[0]!;
			} else if (runningIds.length === 0) {
				throw new Error("当前没有运行中的 IM 渠道");
			} else {
				throw new Error(`存在多个运行中的 IM 渠道（${runningIds.join(", ")}），请显式指定 botId`);
			}
		}
		const adapter = this.adapters.get(botId);
		if (adapter === undefined) {
			throw new Error(`渠道未运行或不存在: ${botId}`);
		}
		const bindings = this.store.listBindings(botId);
		const requestedChatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
		const binding = requestedChatId ? bindings.find((b) => b.chatId === requestedChatId) : bindings[0];
		const chatId = requestedChatId || binding?.chatId || "";
		if (!chatId) {
			throw new Error("未找到可推送的目标聊天，请先发送一条消息或显式指定 chatId");
		}
		const text = typeof input.text === "string" ? input.text.trim() : "";
		const imagePath = typeof input.imagePath === "string" ? input.imagePath.trim() : "";
		const filePath = typeof input.filePath === "string" ? input.filePath.trim() : "";
		if (!text && !imagePath && !filePath) {
			throw new Error("text、imagePath、filePath 至少需要提供一项");
		}
		const sendOpts = binding?.contextToken ? { contextToken: binding.contextToken } : undefined;
		if (text.length > 0) {
			await adapter.sendText(chatId, text, sendOpts);
		}
		if (imagePath.length > 0) {
			if (adapter.sendImage === undefined) {
				throw new Error("当前渠道不支持主动发送图片");
			}
			const bytes = await readFile(imagePath);
			const mimeType = detectImageMimeType(bytes) ?? "image/png";
			await adapter.sendImage(chatId, { bytes, mimeType, fileName: basename(imagePath) }, sendOpts);
		}
		if (filePath.length > 0) {
			if (adapter.sendFile === undefined) {
				throw new Error("当前渠道不支持主动发送文件");
			}
			const bytes = await readFile(filePath);
			await adapter.sendFile(
				chatId,
				{ bytes, mimeType: "application/octet-stream", fileName: basename(filePath) },
				sendOpts,
			);
		}
		return { ok: true, botId, chatId };
	}

	private async addFormBot(channelId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
		const spec = getChannelSpec(channelId);
		if (spec === undefined || spec.authMode !== "form") {
			throw new Error(`不支持通过表单添加的渠道: ${channelId}`);
		}
		for (const field of spec.fields) {
			if (field.required) {
				const raw = typeof input[field.name] === "string" ? String(input[field.name]).trim() : "";
				if (raw.length === 0) {
					throw new Error(`${field.label} 不能为空`);
				}
			}
		}
		const botId = `${spec.id.slice(0, 2)}-${randomUUID().slice(0, 8)}`;
		const name =
			typeof input.name === "string" && input.name.trim().length > 0 ? input.name.trim() : spec.defaultName;
		const channelConfig: Record<string, string> = {};
		for (const key of spec.configFields) {
			const val = typeof input[key] === "string" ? String(input[key]).trim() : "";
			if (val.length > 0) {
				channelConfig[key] = val;
			}
		}
		if (spec.id === "wecom-app") {
			channelConfig.callbackSecret = randomBytes(16).toString("hex");
			channelConfig.callbackHost = channelConfig.callbackHost || "127.0.0.1";
			channelConfig.callbackPort = channelConfig.callbackPort || "30987";
		}
		const accountLabel =
			(typeof input[spec.accountField] === "string" ? String(input[spec.accountField]).trim() : "") ||
			channelConfig[spec.accountField] ||
			name;

		for (const secretField of spec.secretFields) {
			const secretVal = typeof input[secretField] === "string" ? String(input[secretField]).trim() : "";
			if (secretVal.length > 0) {
				await this.ctx.secrets.set(botSecretKey(spec.id as BotChannel, botId, secretField), secretVal);
			}
		}

		const bot: BotConfig = {
			id: botId,
			channel: spec.id,
			name,
			enabled: true,
			accountLabel,
			...(Object.keys(channelConfig).length > 0 ? { channelConfig } : {}),
			createdAt: Date.now(),
		};
		await this.store.upsertBot(bot);
		void this.startBot(botId);
		this.ctx.emitChanged();
		return {
			bot: this.viewOf(bot),
			bots: this.listViews(),
			toast: { message: `${spec.label}已接入`, tone: "ok" },
		};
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
			const adapter = await createAdapterForBot({
				ctx: this.ctx,
				bot,
				onBufUpdate: (buf) => {
					void this.store.patchBot(botId, { getUpdatesBuf: buf });
				},
				onStatus: (status, error) => {
					this.setMeta(botId, {
						status,
						...(error === undefined ? {} : { error }),
						lastCheckedAt: Date.now(),
					});
					this.syncBadge();
					this.ctx.emitChanged();
				},
				onMessage: (message) => this.bridge.handleMessage(message),
			});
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
		const meta = this.metas.get(bot.id) ?? { status: "offline" as const };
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

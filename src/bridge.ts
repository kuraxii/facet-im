/**
 * IM 消息 ↔ Facet 会话桥接器。
 *
 * 负责访问白名单校验、指令处理（含 `/compact`、`/clear`、`/history`、`/sessions`、`/session`、
 * `/steer`、`/batch`）、文件落盘与视觉模型降级、引用上下文拼装、实时输入态/表情/流式编辑反馈、
 * 以及回合终局的文本/图片/文件回发。
 */
import { join } from "node:path";
import { getChannelSpec } from "./channels/catalog.ts";
import { extractAssistantText, IM_HELP_TEXT, parseImCommand, splitMessageChunks } from "./commands.ts";
import {
	renderImSourceBlock,
	renderReplyQuoteBlock,
	resolveEffectiveGuidance,
	SessionGuidanceTracker,
} from "./context-guidance.ts";
import {
	IMAGE_FILE_FALLBACK_PROMPT,
	imageBlocksToInboundFiles,
	isModelImageUnsupportedError,
	resolveOutboundFiles,
	saveInboundFilesToDisk,
} from "./file-utils.ts";
import {
	extractAssistantImageBlocks,
	extractToolResultImageBlocks,
	resolveOutboundImages,
} from "./image-utils.ts";
import { chatBindingKey, type ImStateStore } from "./store.ts";
import type {
	BotConfig,
	ChatBinding,
	FacetPluginRuntimeContext,
	ImAdapter,
	ImageBlock,
	InboundFile,
	InboundMessage,
	SessionHistoryEntry,
	SessionListItem,
	SessionSnapshot,
} from "./types.ts";

/** 纯图片消息没有配文时使用的默认提示词。 */
const DEFAULT_IMAGE_PROMPT = "请分析这张图片。";
/** 纯文件消息没有配文时使用的默认提示词。 */
const DEFAULT_FILE_PROMPT = "请阅读并分析我发送的文件。";
/** 批量收集单批次上限。 */
const MAX_BATCH_MESSAGES = 10;
/** 「正在输入」状态保活间隔（毫秒）。 */
const TYPING_KEEPALIVE_MS = 5_000;
/** 流式可编辑草稿刷新节流间隔（毫秒）。 */
const STREAM_EDIT_THROTTLE_MS = 1_200;

/** 单个聊天正在运行的回合句柄。 */
interface ActiveTurn {
	sessionId: string;
	aborted: boolean;
}

/** 桥接器依赖。 */
export interface ImBridgeOptions {
	/** Facet 运行时上下文 */
	ctx: FacetPluginRuntimeContext;
	/** 插件状态存储 */
	store: ImStateStore;
	/** 按机器人 ID 获取当前活跃适配器 */
	getAdapter: (botId: string) => ImAdapter | undefined;
	/** 配置变更后通知前端刷新 */
	onStateChanged?: () => void;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** 校验入站发送者是否在机器人允许的白名单内。 */
export function isSenderAllowed(bot: BotConfig, senderId: string): boolean {
	const normalized = senderId.trim().toLowerCase();
	if (!normalized) return false;
	if (Array.isArray(bot.allowSenders) && bot.allowSenders.length > 0) {
		return bot.allowSenders.some((item) => item.trim().toLowerCase() === normalized);
	}
	if (bot.channel === "weixin" && typeof bot.ownerUserId === "string" && bot.ownerUserId.trim().length > 0) {
		return bot.ownerUserId.trim().toLowerCase() === normalized;
	}
	return true;
}

function extractEntryText(entry: SessionHistoryEntry): { role: string; text: string } | undefined {
	if (entry.type !== "message" || !entry.message) return undefined;
	const role = entry.message.role;
	if (role !== "user" && role !== "assistant") return undefined;
	const content = entry.message.content;
	if (typeof content === "string" && content.trim().length > 0) {
		return { role, text: content.trim() };
	}
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const block of content) {
			if (typeof block !== "object" || block === null) continue;
			const item = block as { type?: unknown; text?: unknown };
			if (item.type === "text" && typeof item.text === "string" && item.text.trim().length > 0) {
				parts.push(item.text.trim());
			}
		}
		if (parts.length > 0) return { role, text: parts.join("\n") };
	}
	return undefined;
}

/** 统一调度来自所有 IM 渠道的入站消息并桥接到 Facet 会话。 */
export class ImBridge {
	private readonly ctx: FacetPluginRuntimeContext;
	private readonly store: ImStateStore;
	private readonly getAdapter: (botId: string) => ImAdapter | undefined;
	private readonly onStateChanged: (() => void) | undefined;
	private readonly chatQueues = new Map<string, Promise<void>>();
	private readonly activeTurns = new Map<string, ActiveTurn>();
	private readonly batchBuffers = new Map<string, string[]>();
	private readonly sessionListCache = new Map<string, SessionListItem[]>();
	private readonly guidanceTracker = new SessionGuidanceTracker();

	constructor(options: ImBridgeOptions) {
		this.ctx = options.ctx;
		this.store = options.store;
		this.getAdapter = options.getAdapter;
		this.onStateChanged = options.onStateChanged;
	}

	/** 处理一条归一化后的 IM 入站消息。 */
	async handleMessage(message: InboundMessage): Promise<void> {
		const bot = this.store.getBot(message.botId);
		const adapter = this.getAdapter(message.botId);
		if (bot === undefined || !bot.enabled || adapter === undefined) {
			return;
		}
		if (!isSenderAllowed(bot, message.senderId)) {
			this.ctx.log.warn("Rejected unauthorized IM sender", {
				botId: bot.id,
				channel: bot.channel,
				senderId: message.senderId,
			});
			return;
		}
		const text = message.text.trim();
		const images = message.images ?? [];
		const files = message.files ?? [];
		if (text.length === 0 && images.length === 0 && files.length === 0) {
			const errors = [
				message.imageError ? `图片接收失败：${message.imageError}` : undefined,
				message.fileError ? `文件接收失败：${message.fileError}` : undefined,
			].filter((x): x is string => Boolean(x));
			if (errors.length > 0) {
				await this.reply(adapter, message, errors.join("\n"));
			}
			return;
		}
		const key = chatBindingKey(message.botId, message.chatId);

		// 记录微信等渠道最新的 context_token，确保随时可回复
		if (message.contextToken !== undefined) {
			const existing = this.store.getBinding(message.botId, message.chatId);
			if (existing !== undefined && existing.contextToken !== message.contextToken) {
				await this.store.setBinding({ ...existing, contextToken: message.contextToken, updatedAt: Date.now() });
			}
		}

		// 带图片或文件的消息始终视为普通对话，不当作斜杠指令解析
		const cmd = images.length === 0 && files.length === 0 ? parseImCommand(text) : undefined;
		if (cmd?.kind === "stop") {
			await this.handleStop(bot, adapter, message, key);
			return;
		}
		if (cmd?.kind === "steer") {
			await this.handleSteer(adapter, message, key, cmd.text);
			return;
		}

		// 批量输入收集模式（仅拦截纯文本与 /batch /send /cancel）
		if (cmd?.kind === "batch") {
			if (this.batchBuffers.has(key)) {
				await this.reply(adapter, message, "已在批量收集模式中，发 /send 提交或 /cancel 取消。");
				return;
			}
			this.batchBuffers.set(key, []);
			await this.reply(
				adapter,
				message,
				`已开启批量收集（最多 ${String(MAX_BATCH_MESSAGES)} 条文字），发送完毕后发 /send 提交，或 /cancel 取消。`,
			);
			return;
		}
		if (cmd?.kind === "cancel") {
			if (this.batchBuffers.delete(key)) {
				await this.reply(adapter, message, "已取消当前批量输入。");
				return;
			}
			await this.handleStop(bot, adapter, message, key);
			return;
		}
		if (cmd?.kind === "send") {
			const collected = this.batchBuffers.get(key);
			this.batchBuffers.delete(key);
			if (!collected || collected.length === 0) {
				await this.reply(adapter, message, "当前没有待提交的批量内容。");
				return;
			}
			const mergedText = collected.join("\n\n");
			await this.enqueueTurn(key, async () => {
				await this.handlePrompt(bot, adapter, message, mergedText, [], [], key);
			});
			return;
		}
		if (this.batchBuffers.has(key) && cmd === undefined && images.length === 0 && files.length === 0) {
			const list = this.batchBuffers.get(key) as string[];
			if (list.length >= MAX_BATCH_MESSAGES) {
				await this.reply(adapter, message, `已达单批次 ${String(MAX_BATCH_MESSAGES)} 条上限，请发 /send 提交或 /cancel 取消。`);
				return;
			}
			list.push(text);
			await this.reply(adapter, message, `已暂存第 ${String(list.length)} 条，继续输入或发 /send 提交。`);
			return;
		}

		await this.enqueueTurn(key, async () => {
			if (cmd !== undefined) {
				await this.handleCommand(bot, adapter, message, cmd, key);
			} else {
				await this.handlePrompt(bot, adapter, message, text, images, files, key);
			}
		});
	}

	private async enqueueTurn(key: string, task: () => Promise<void>): Promise<void> {
		const prev = this.chatQueues.get(key) ?? Promise.resolve();
		const next = prev
			.then(task)
			.catch((error: unknown) => {
				this.ctx.log.error("Failed to handle IM message", error);
			});
		this.chatQueues.set(key, next);
		await next;
	}

	private async reply(
		adapter: ImAdapter,
		message: InboundMessage,
		text: string,
	): Promise<void> {
		const maxChars = getChannelSpec(message.channel)?.maxChunkChars ?? 3500;
		const chunks = splitMessageChunks(text, maxChars);
		for (const chunk of chunks) {
			await adapter.sendText(message.chatId, chunk, {
				replyTo: message.messageId,
				contextToken: message.contextToken,
			});
		}
	}

	private async handleStop(
		_bot: BotConfig,
		adapter: ImAdapter,
		message: InboundMessage,
		key: string,
	): Promise<void> {
		const active = this.activeTurns.get(key);
		if (active === undefined) {
			await this.reply(adapter, message, "当前没有运行中的任务。");
			return;
		}
		active.aborted = true;
		await this.ctx.sessions.abortSession(active.sessionId).catch(() => undefined);
		await this.reply(adapter, message, "已发送中止请求。");
	}

	private async handleSteer(
		adapter: ImAdapter,
		message: InboundMessage,
		key: string,
		steerText: string | undefined,
	): Promise<void> {
		if (!steerText) {
			await this.reply(adapter, message, "用法：/steer <补充纠偏指令>");
			return;
		}
		const active = this.activeTurns.get(key);
		if (active === undefined) {
			await this.reply(adapter, message, "当前没有运行中的任务，请直接发送消息。");
			return;
		}
		try {
			await this.ctx.sessions.sendMessage(active.sessionId, steerText, { streamingBehavior: "steer" });
			await this.reply(adapter, message, "已发送即时纠偏指令。");
		} catch (error) {
			await this.reply(adapter, message, `纠偏发送失败：${errorText(error)}`);
		}
	}

	private async handleCommand(
		bot: BotConfig,
		adapter: ImAdapter,
		message: InboundMessage,
		cmd: NonNullable<ReturnType<typeof parseImCommand>>,
		key: string,
	): Promise<void> {
		switch (cmd.kind) {
			case "help":
				await this.reply(adapter, message, IM_HELP_TEXT);
				return;
			case "new":
			case "clear": {
				const binding = await this.createAndBindSession(bot, message);
				await this.reply(
					adapter,
					message,
					cmd.kind === "clear" ? `已清空上下文，新会话：${binding.title}` : `已新建会话：${binding.title}`,
				);
				return;
			}
			case "compact": {
				if (typeof this.ctx.sessions.compactSession !== "function") {
					await this.reply(adapter, message, "当前宿主版本暂不支持 /compact 压缩指令。");
					return;
				}
				const { snapshot } = await this.ensureSession(bot, message);
				try {
					await this.ctx.sessions.compactSession(snapshot.id, cmd.instructions);
					await this.reply(adapter, message, "已完成当前会话的上下文压缩。");
				} catch (error) {
					await this.reply(adapter, message, `上下文压缩失败：${errorText(error)}`);
				}
				return;
			}
			case "history": {
				if (typeof this.ctx.sessions.getSessionHistory !== "function") {
					await this.reply(adapter, message, "当前宿主版本暂不支持 /history 指令。");
					return;
				}
				const { snapshot } = await this.ensureSession(bot, message);
				const entries = await this.ctx.sessions.getSessionHistory(snapshot.id, cmd.count * 4).catch(() => []);
				const lines = entries
					.map(extractEntryText)
					.filter((item): item is { role: string; text: string } => item !== undefined)
					.slice(-cmd.count)
					.map((item) => {
						const label = item.role === "user" ? "用户" : "助手";
						const preview = item.text.length > 300 ? `${item.text.slice(0, 300)}…` : item.text;
						return `[${label}] ${preview}`;
					});
				await this.reply(
					adapter,
					message,
					lines.length > 0 ? lines.join("\n\n") : "当前会话暂无历史消息。",
				);
				return;
			}
			case "sessions": {
				const combined = await this.collectSelectableSessions(bot.id);
				this.sessionListCache.set(key, combined);
				if (combined.length === 0) {
					await this.reply(adapter, message, "暂无可切换的会话。");
					return;
				}
				const rows = combined.map((item, idx) => {
					const title = item.summary.name?.trim() || item.summary.firstMessage?.trim() || item.summary.id;
					const shortTitle = title.length > 48 ? `${title.slice(0, 48)}…` : title;
					return `${String(idx + 1)}. ${shortTitle} (${item.summary.id.slice(0, 8)})`;
				});
				await this.reply(
					adapter,
					message,
					`可用会话（最多 15 条）：\n${rows.join("\n")}\n\n发送 /session <序号|ID|关键词> 切换绑定。`,
				);
				return;
			}
			case "session": {
				if (!cmd.target) {
					await this.reply(adapter, message, "用法：/session <序号|ID|关键词>（可先发 /sessions 查看列表）");
					return;
				}
				const candidates = this.sessionListCache.get(key) ?? (await this.collectSelectableSessions(bot.id));
				const idx = /^\d+$/.test(cmd.target) ? Number.parseInt(cmd.target, 10) - 1 : -1;
				const q = cmd.target.toLowerCase();
				const matched =
					idx >= 0 && idx < candidates.length
						? candidates[idx]
						: candidates.find(
								(item) =>
									item.summary.id.toLowerCase() === q ||
									item.summary.id.toLowerCase().startsWith(q) ||
									(item.summary.name?.toLowerCase().includes(q) ?? false) ||
									(item.summary.firstMessage?.toLowerCase().includes(q) ?? false),
							);
				if (matched === undefined) {
					await this.reply(adapter, message, `未找到匹配「${cmd.target}」的会话，可先发 /sessions 查看列表。`);
					return;
				}
				try {
					const snapshot = await this.ctx.sessions.openSession(matched.summary.path, {
						cwd: matched.summary.cwd || bot.cwd,
					});
					const title = matched.summary.name?.trim() || matched.summary.firstMessage?.trim() || matched.summary.id;
					const binding: ChatBinding = {
						botId: bot.id,
						chatId: message.chatId,
						title,
						sessionFile: snapshot.file ?? matched.summary.path,
						sessionId: snapshot.id,
						...(message.contextToken === undefined ? {} : { contextToken: message.contextToken }),
						...(matched.summary.cwd ? { cwd: matched.summary.cwd } : {}),
						updatedAt: Date.now(),
					};
					await this.store.setBinding(binding);
					this.onStateChanged?.();
					await this.reply(adapter, message, `已切换到会话：${title}`);
				} catch (error) {
					await this.reply(adapter, message, `切换会话失败：${errorText(error)}`);
				}
				return;
			}
			case "status": {
				const binding = this.store.getBinding(bot.id, message.chatId);
				const modelText = bot.model === undefined ? "默认模型" : `${bot.model.provider}/${bot.model.id}`;
				const lines = [
					`渠道：${bot.name} (${bot.channel})`,
					`模型：${modelText}`,
					`思考档位：${bot.thinkingLevel ?? "默认"}`,
					`工作目录：${binding?.cwd ?? bot.cwd ?? "宿主默认"}`,
					`绑定会话：${binding?.title ?? "尚未创建"}`,
				];
				await this.reply(adapter, message, lines.join("\n"));
				return;
			}
			case "cwd": {
				if (cmd.path === undefined) {
					await this.reply(adapter, message, `当前工作目录：${bot.cwd ?? "宿主默认"}\n用法：/cwd <绝对路径>`);
					return;
				}
				await this.store.patchBot(bot.id, { cwd: cmd.path });
				this.onStateChanged?.();
				await this.reply(adapter, message, `已更新默认工作目录为：${cmd.path}（对后续新建会话生效）`);
				return;
			}
			case "thinking": {
				if (cmd.level === undefined) {
					await this.reply(
						adapter,
						message,
						"用法：/thinking <off|minimal|low|medium|high|xhigh|max>",
					);
					return;
				}
				await this.store.patchBot(bot.id, { thinkingLevel: cmd.level });
				const binding = this.store.getBinding(bot.id, message.chatId);
				if (binding?.sessionId !== undefined) {
					await this.ctx.sessions.setThinkingLevel(binding.sessionId, cmd.level).catch(() => undefined);
				}
				this.onStateChanged?.();
				await this.reply(adapter, message, `思考档位已切换为：${cmd.level}`);
				return;
			}
			case "model": {
				const models = await this.ctx.sessions.listModels();
				if (cmd.query === undefined) {
					const list = models
						.slice(0, 15)
						.map((m) => `- ${m.provider}/${m.id}`)
						.join("\n");
					await this.reply(adapter, message, `可用模型（前 15 个）：\n${list || "暂无可用模型"}\n\n用法：/model <关键词>`);
					return;
				}
				const q = cmd.query.toLowerCase();
				const matched = models.find(
					(m) =>
						`${m.provider}/${m.id}`.toLowerCase().includes(q) ||
						(m.name?.toLowerCase().includes(q) ?? false),
				);
				if (matched === undefined) {
					await this.reply(adapter, message, `未找到匹配「${cmd.query}」的模型。`);
					return;
				}
				const ref = { provider: matched.provider, id: matched.id };
				await this.store.patchBot(bot.id, { model: ref });
				const binding = this.store.getBinding(bot.id, message.chatId);
				if (binding?.sessionId !== undefined) {
					await this.ctx.sessions.setModel(binding.sessionId, ref).catch(() => undefined);
				}
				this.onStateChanged?.();
				await this.reply(adapter, message, `模型已切换为：${ref.provider}/${ref.id}`);
				return;
			}
			case "stop":
			case "steer":
			case "batch":
			case "send":
			case "cancel":
				return;
		}
	}

	private async collectSelectableSessions(botId: string): Promise<SessionListItem[]> {
		const [owned, visible] = await Promise.all([
			Promise.resolve(this.ctx.sessions.listOwnedSessions(botId)),
			Promise.resolve(this.ctx.sessions.listSessions()),
		]);
		const byPath = new Map<string, SessionListItem>();
		for (const item of [...owned, ...visible]) {
			if (!byPath.has(item.summary.path)) {
				byPath.set(item.summary.path, item);
			}
		}
		return [...byPath.values()]
			.sort((a, b) => (b.summary.modified ?? 0) - (a.summary.modified ?? 0))
			.slice(0, 15);
	}

	private async createAndBindSession(bot: BotConfig, message: InboundMessage): Promise<ChatBinding> {
		const shortChat = message.chatId.slice(-6);
		const title = `${bot.name} · ${shortChat}`;
		const snapshot = await this.ctx.sessions.createSession({
			...(bot.cwd === undefined ? {} : { cwd: bot.cwd }),
			name: title,
			...(bot.model === undefined ? {} : { model: bot.model }),
			...(bot.thinkingLevel === undefined ? {} : { thinkingLevel: bot.thinkingLevel }),
			scope: bot.id,
			hidden: true,
		});
		const binding: ChatBinding = {
			botId: bot.id,
			chatId: message.chatId,
			title,
			sessionFile: snapshot.file ?? snapshot.id,
			sessionId: snapshot.id,
			...(message.contextToken === undefined ? {} : { contextToken: message.contextToken }),
			...(bot.cwd === undefined ? {} : { cwd: bot.cwd }),
			updatedAt: Date.now(),
		};
		await this.store.setBinding(binding);
		this.onStateChanged?.();
		return binding;
	}

	private async ensureSession(bot: BotConfig, message: InboundMessage): Promise<{ binding: ChatBinding; snapshot: SessionSnapshot }> {
		const existing = this.store.getBinding(bot.id, message.chatId);
		if (existing !== undefined) {
			try {
				const snapshot = await this.ctx.sessions.openSession(existing.sessionFile, {
					...(existing.cwd ?? bot.cwd ? { cwd: existing.cwd ?? bot.cwd } : {}),
					scope: bot.id,
					hidden: true,
				});
				const updated: ChatBinding = {
					...existing,
					sessionId: snapshot.id,
					sessionFile: snapshot.file ?? existing.sessionFile,
					...(message.contextToken === undefined ? {} : { contextToken: message.contextToken }),
					updatedAt: Date.now(),
				};
				await this.store.setBinding(updated);
				return { binding: updated, snapshot };
			} catch {
				// 历史会话已失效，自动回退新建
			}
		}
		const created = await this.createAndBindSession(bot, message);
		return { binding: created, snapshot: { id: created.sessionId ?? created.sessionFile, file: created.sessionFile } };
	}

	private async handlePrompt(
		bot: BotConfig,
		adapter: ImAdapter,
		message: InboundMessage,
		text: string,
		images: ImageBlock[],
		files: InboundFile[],
		key: string,
	): Promise<void> {
		const { binding, snapshot } = await this.ensureSession(bot, message);
		const sessionId = snapshot.id;
		const effectiveCwd = binding.cwd ?? bot.cwd;
		const inboxDir = effectiveCwd ? join(effectiveCwd, ".facet-im-inbox") : join(this.ctx.dataDir, "inbox", bot.id);

		// 1. 拼装首轮 IM 引导词、来源元数据、引用上下文与落盘文件清单
		const promptParts: string[] = [];
		const supportsMedia = adapter.sendImage !== undefined || adapter.sendFile !== undefined;
		const effectiveGuidance = resolveEffectiveGuidance(bot.channel, supportsMedia, bot.contextEnhancement);
		const guidanceBlock = this.guidanceTracker.consumeIfChanged(sessionId, effectiveGuidance);
		if (guidanceBlock !== undefined) {
			promptParts.push(guidanceBlock);
		}
		const sourceBlock = renderImSourceBlock(
			{
				channel: message.channel,
				senderId: message.senderId,
				chatId: message.chatId,
				botId: bot.id,
				timestamp: message.timestamp,
			},
			bot.contextEnhancement,
		);
		if (sourceBlock !== undefined) {
			promptParts.push(sourceBlock);
		}
		const replyBlock = renderReplyQuoteBlock(message.replyQuote);
		if (replyBlock !== undefined) {
			promptParts.push(replyBlock);
		}
		if (text.length > 0) {
			promptParts.push(text);
		} else if (images.length > 0) {
			promptParts.push(DEFAULT_IMAGE_PROMPT);
		} else if (files.length > 0) {
			promptParts.push(DEFAULT_FILE_PROMPT);
		}
		if (files.length > 0) {
			const saved = await saveInboundFilesToDisk(files, inboxDir);
			if (saved.length > 0) {
				const list = saved.map((f) => `- ${f.name}: ${f.path} (${String(f.size)} bytes)`).join("\n");
				promptParts.push(`[用户发送的文件已保存到本地]\n${list}`);
			}
		}
		const promptText = promptParts.join("\n\n");

		const releaseHold = this.ctx.sessions.holdSession(sessionId);
		const active: ActiveTurn = { sessionId, aborted: false };
		this.activeTurns.set(key, active);

		// 2. 启动实时反馈（表情回应 + 定时 typing 保活）
		if (adapter.sendStatusReaction) {
			void adapter.sendStatusReaction(message.chatId, message.messageId, true).catch(() => undefined);
		}
		let typingTimer: ReturnType<typeof setInterval> | undefined;
		if (adapter.sendTyping) {
			const pingTyping = (): void => {
				void adapter.sendTyping?.(message.chatId, true, { contextToken: message.contextToken }).catch(() => undefined);
			};
			pingTyping();
			typingTimer = setInterval(pingTyping, TYPING_KEEPALIVE_MS);
		}

		// 3. 流式文本与媒体收集（支持可编辑草稿节流刷新）
		const maxChars = getChannelSpec(message.channel)?.maxChunkChars ?? 3500;
		const canStreamEdit = typeof adapter.sendEditableText === "function" && typeof adapter.editText === "function";
		let draftMessageId: string | undefined;
		let lastEditedText = "";
		let lastEditAt = 0;
		let streamDeltaAccum = "";
		let lastAssistantText = "";
		const assistantImagesByMessage = new Map<string, ImageBlock[]>();
		const toolResultImages: ImageBlock[] = [];
		let noticeError: string | undefined;
		let finishResolve!: () => void;
		let finished = false;
		const finish = (): void => {
			if (finished) return;
			finished = true;
			finishResolve();
		};
		const done = new Promise<void>((resolve) => {
			finishResolve = resolve;
		});

		const maybeFlushDraft = (candidate: string): void => {
			if (!canStreamEdit || active.aborted) return;
			const trimmed = candidate.trim();
			if (trimmed.length === 0 || trimmed === lastEditedText || trimmed.length > maxChars) return;
			const now = Date.now();
			if (now - lastEditAt < STREAM_EDIT_THROTTLE_MS) return;
			lastEditAt = now;
			lastEditedText = trimmed;
			if (draftMessageId === undefined) {
				void adapter
					.sendEditableText?.(message.chatId, `${trimmed} ▌`, {
						replyTo: message.messageId,
						contextToken: message.contextToken,
					})
					.then((id) => {
						if (id) draftMessageId = id;
					})
					.catch(() => undefined);
			} else {
				void adapter.editText?.(message.chatId, draftMessageId, `${trimmed} ▌`).catch(() => undefined);
			}
		};

		const unsubscribe = await this.ctx.sessions.subscribeSession(sessionId, (frame) => {
			if (frame.action.type === "chat/delta" && frame.action.kind === "text" && typeof frame.action.delta === "string") {
				streamDeltaAccum += frame.action.delta;
				maybeFlushDraft(streamDeltaAccum);
				return;
			}
			const assistantImages = extractAssistantImageBlocks(frame);
			if (assistantImages !== undefined && assistantImages.images.length > 0) {
				assistantImagesByMessage.set(assistantImages.messageId, assistantImages.images);
			}
			const toolImages = extractToolResultImageBlocks(frame);
			if (toolImages.length > 0) {
				toolResultImages.push(...toolImages);
			}
			const extracted = extractAssistantText(frame);
			if (extracted !== undefined && extracted.trim().length > 0) {
				lastAssistantText = extracted;
				streamDeltaAccum = extracted;
				maybeFlushDraft(extracted);
				return;
			}
			if (frame.action.type === "chat/notice" && frame.action.level === "error" && typeof frame.action.message === "string") {
				noticeError = frame.action.message;
				return;
			}
			if (frame.action.type === "chat/turnFinished") {
				if (frame.action.aborted === true) {
					active.aborted = true;
				}
				finish();
			}
		});

		try {
			// 4. 发送消息；若模型不支持视觉输入，自动把图片落盘为工作区文件降级重试
			try {
				await this.ctx.sessions.sendMessage(
					sessionId,
					promptText,
					images.length > 0 ? { images } : undefined,
				);
			} catch (error) {
				if (images.length > 0 && isModelImageUnsupportedError(error)) {
					const savedImgs = await saveInboundFilesToDisk(imageBlocksToInboundFiles(images), inboxDir);
					const imgList = savedImgs.map((f) => `- ${f.name}: ${f.path}`).join("\n");
					const fallbackPrompt = `${promptText}\n\n${IMAGE_FILE_FALLBACK_PROMPT}\n${imgList}`;
					await this.ctx.sessions.sendMessage(sessionId, fallbackPrompt);
				} else {
					throw error;
				}
			}
			await done;
			if (active.aborted) {
				return;
			}

			// 5. 回发最终文本（优先原地更新流式草稿，超长或未发草稿时走常规分段发送）
			const finalText = lastAssistantText.trim();
			if (finalText.length > 0) {
				if (draftMessageId !== undefined && finalText.length <= maxChars && adapter.editText) {
					await adapter.editText(message.chatId, draftMessageId, finalText).catch(async () => {
						await this.reply(adapter, message, finalText);
					});
				} else {
					await this.reply(adapter, message, finalText);
				}
			} else if (noticeError !== undefined) {
				await this.reply(adapter, message, noticeError);
			}

			// 6. 回发图片与本地产出文件
			if (adapter.sendImage !== undefined) {
				const collectedBlocks: ImageBlock[] = [
					...toolResultImages,
					...Array.from(assistantImagesByMessage.values()).flat(),
				];
				const outboundImages = await resolveOutboundImages(collectedBlocks, lastAssistantText, effectiveCwd);
				for (const img of outboundImages) {
					try {
						await adapter.sendImage(message.chatId, img, {
							replyTo: message.messageId,
							contextToken: message.contextToken,
						});
					} catch (error) {
						this.ctx.log.warn("Failed to send IM image", {
							botId: bot.id,
							fileName: img.fileName,
							error: errorText(error),
						});
					}
				}
			}
			if (adapter.sendFile !== undefined && finalText.length > 0) {
				const outboundFiles = await resolveOutboundFiles(lastAssistantText, effectiveCwd);
				for (const file of outboundFiles) {
					try {
						await adapter.sendFile(message.chatId, file, {
							replyTo: message.messageId,
							contextToken: message.contextToken,
						});
					} catch (error) {
						this.ctx.log.warn("Failed to send IM file", {
							botId: bot.id,
							fileName: file.fileName,
							error: errorText(error),
						});
					}
				}
			}
		} catch (error) {
			await this.reply(adapter, message, `执行出错：${errorText(error)}`);
		} finally {
			if (typingTimer !== undefined) {
				clearInterval(typingTimer);
			}
			if (adapter.sendTyping) {
				void adapter.sendTyping(message.chatId, false, { contextToken: message.contextToken }).catch(() => undefined);
			}
			if (adapter.sendStatusReaction) {
				void adapter.sendStatusReaction(message.chatId, message.messageId, false).catch(() => undefined);
			}
			if (this.activeTurns.get(key) === active) {
				this.activeTurns.delete(key);
			}
			unsubscribe();
			releaseHold();
		}
	}
}

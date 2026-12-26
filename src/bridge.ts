/**
 * IM 消息 ↔ Facet 隐藏会话桥接器。
 *
 * 负责指令处理、会话绑定与失效回退重建、单聊天串行排队、流式输出收集及回合终局回复。
 */
import { getChannelSpec } from "./channels/catalog.ts";
import { extractAssistantText, IM_HELP_TEXT, parseImCommand, splitMessageChunks } from "./commands.ts";
import { chatBindingKey, type ImStateStore } from "./store.ts";
import type {
	BotConfig,
	ChatBinding,
	FacetPluginRuntimeContext,
	ImAdapter,
	InboundMessage,
	SessionSnapshot,
} from "./types.ts";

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

/** 统一调度来自所有 IM 渠道的入站消息并桥接到 Facet 隐藏会话。 */
export class ImBridge {
	private readonly ctx: FacetPluginRuntimeContext;
	private readonly store: ImStateStore;
	private readonly getAdapter: (botId: string) => ImAdapter | undefined;
	private readonly onStateChanged: (() => void) | undefined;
	private readonly chatQueues = new Map<string, Promise<void>>();
	private readonly activeTurns = new Map<string, ActiveTurn>();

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
		const text = message.text.trim();
		if (text.length === 0) {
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

		// `/stop` 绕过串行队列立即中止正在运行的回合
		const cmd = parseImCommand(text);
		if (cmd?.kind === "stop") {
			await this.handleStop(bot, adapter, message, key);
			return;
		}

		const prev = this.chatQueues.get(key) ?? Promise.resolve();
		const next = prev
			.then(async () => {
				if (cmd !== undefined) {
					await this.handleCommand(bot, adapter, message, cmd);
				} else {
					await this.handlePrompt(bot, adapter, message, text, key);
				}
			})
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

	private async handleCommand(
		bot: BotConfig,
		adapter: ImAdapter,
		message: InboundMessage,
		cmd: NonNullable<ReturnType<typeof parseImCommand>>,
	): Promise<void> {
		switch (cmd.kind) {
			case "help":
				await this.reply(adapter, message, IM_HELP_TEXT);
				return;
			case "new": {
				const binding = await this.createAndBindSession(bot, message);
				await this.reply(adapter, message, `已新建会话：${binding.title}`);
				return;
			}
			case "status": {
				const binding = this.store.getBinding(bot.id, message.chatId);
				const modelText = bot.model === undefined ? "默认模型" : `${bot.model.provider}/${bot.model.id}`;
				const lines = [
					`机器人：${bot.name} (${bot.channel})`,
					`模型：${modelText}`,
					`思考档位：${bot.thinkingLevel ?? "默认"}`,
					`工作目录：${bot.cwd ?? "宿主默认"}`,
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
				return;
		}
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
		key: string,
	): Promise<void> {
		const { snapshot } = await this.ensureSession(bot, message);
		const sessionId = snapshot.id;
		const releaseHold = this.ctx.sessions.holdSession(sessionId);
		const active: ActiveTurn = { sessionId, aborted: false };
		this.activeTurns.set(key, active);

		let lastAssistantText = "";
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

		const unsubscribe = await this.ctx.sessions.subscribeSession(sessionId, (frame) => {
			if (frame.action.type === "chat/delta" && frame.action.kind === "text" && typeof frame.action.delta === "string") {
				return;
			}
			const extracted = extractAssistantText(frame);
			if (extracted !== undefined && extracted.trim().length > 0) {
				lastAssistantText = extracted;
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
			await this.ctx.sessions.sendMessage(sessionId, text);
			await done;
			if (active.aborted) {
				return;
			}
			if (lastAssistantText.trim().length > 0) {
				await this.reply(adapter, message, lastAssistantText);
			} else if (noticeError !== undefined) {
				await this.reply(adapter, message, noticeError);
			}
		} catch (error) {
			await this.reply(adapter, message, `执行出错：${errorText(error)}`);
		} finally {
			if (this.activeTurns.get(key) === active) {
				this.activeTurns.delete(key);
			}
			unsubscribe();
			releaseHold();
		}
	}
}

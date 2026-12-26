/**
 * 插件状态持久化（`${dataDir}/state.json`）。
 *
 * 只保存非敏感的机器人配置与聊天↔会话绑定；所有 Bot Token 与 AppSecret 均保存在 `ctx.secrets`。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BotConfig, ChatBinding } from "./types.ts";

/** 状态文件格式。 */
export interface PluginStateFile {
	/** 版本号 */
	version: 1;
	/** 全部已接入机器人 */
	bots: BotConfig[];
	/** 聊天绑定表，键为 `${botId}::${chatId}` */
	bindings: Record<string, ChatBinding>;
}

/** 生成聊天绑定键。 */
export function chatBindingKey(botId: string, chatId: string): string {
	return `${botId}::${chatId}`;
}

/** 读写 `state.json` 的轻量化存储封装。 */
export class ImStateStore {
	private readonly filePath: string;
	private state: PluginStateFile = { version: 1, bots: [], bindings: {} };
	private saveChain: Promise<void> = Promise.resolve();

	constructor(dataDir: string) {
		this.filePath = join(dataDir, "state.json");
	}

	/** 从磁盘读取状态；首次启动或损坏时回退为空状态。 */
	async load(): Promise<void> {
		try {
			const raw = await readFile(this.filePath, "utf8");
			const parsed = JSON.parse(raw) as Partial<PluginStateFile>;
			const bots = Array.isArray(parsed.bots) ? parsed.bots : [];
			const bindings =
				typeof parsed.bindings === "object" && parsed.bindings !== null && !Array.isArray(parsed.bindings)
					? parsed.bindings
					: {};
			this.state = { version: 1, bots, bindings };
		} catch {
			this.state = { version: 1, bots: [], bindings: {} };
		}
	}

	/** 列出全部机器人配置。 */
	listBots(): BotConfig[] {
		return [...this.state.bots];
	}

	/** 按 ID 查找机器人配置。 */
	getBot(botId: string): BotConfig | undefined {
		return this.state.bots.find((bot) => bot.id === botId);
	}

	/** 新增或覆盖机器人配置并异步落盘。 */
	async upsertBot(bot: BotConfig): Promise<void> {
		const index = this.state.bots.findIndex((item) => item.id === bot.id);
		if (index >= 0) {
			this.state.bots[index] = bot;
		} else {
			this.state.bots.push(bot);
		}
		await this.save();
	}

	/** 更新机器人配置字段。 */
	async patchBot(botId: string, patch: Partial<BotConfig>): Promise<BotConfig | undefined> {
		const current = this.getBot(botId);
		if (current === undefined) {
			return undefined;
		}
		const updated: BotConfig = { ...current, ...patch, id: current.id, channel: current.channel };
		await this.upsertBot(updated);
		return updated;
	}

	/** 删除机器人及其全部聊天绑定。 */
	async removeBot(botId: string): Promise<void> {
		this.state.bots = this.state.bots.filter((bot) => bot.id !== botId);
		for (const key of Object.keys(this.state.bindings)) {
			if (this.state.bindings[key]?.botId === botId) {
				delete this.state.bindings[key];
			}
		}
		await this.save();
	}

	/** 获取单个聊天绑定。 */
	getBinding(botId: string, chatId: string): ChatBinding | undefined {
		return this.state.bindings[chatBindingKey(botId, chatId)];
	}

	/** 列出某个机器人名下的全部聊天绑定（按最近活跃倒序）。 */
	listBindings(botId: string): ChatBinding[] {
		return Object.values(this.state.bindings)
			.filter((item) => item.botId === botId)
			.sort((left, right) => right.updatedAt - left.updatedAt);
	}

	/** 写入或更新聊天绑定。 */
	async setBinding(binding: ChatBinding): Promise<void> {
		this.state.bindings[chatBindingKey(binding.botId, binding.chatId)] = binding;
		await this.save();
	}

	/** 串行写盘避免并发覆盖。 */
	private async save(): Promise<void> {
		const snapshot = JSON.stringify(this.state, null, 2);
		const run = async (): Promise<void> => {
			await mkdir(dirname(this.filePath), { recursive: true });
			await writeFile(this.filePath, snapshot, "utf8");
		};
		this.saveChain = this.saveChain.then(run, run);
		await this.saveChain;
	}
}

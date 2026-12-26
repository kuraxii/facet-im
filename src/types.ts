/**
 * `facet-im` 宿主插件的类型契约。
 *
 * 与 Facet `apps/server/src/plugin-host.ts` 的 `FacetPluginRuntimeContext` 对齐；独立仓库不引用 `@facet/*`。
 */

/** 侧栏角标状态。 */
export interface PluginBadge {
	/** 语义色档位 */
	tone?: "accent" | "ok" | "warn" | "err";
	/** 待办或异常数量 */
	count?: number;
}

/** 模型引用。 */
export interface ModelRef {
	/** 模型提供方标识 */
	provider: string;
	/** 模型标识 */
	id: string;
}

/** 主机上报的模型摘要。 */
export interface ModelInfo extends ModelRef {
	/** 展示名称 */
	name?: string;
}

/** 思考档位。 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** 宿主推送的动作帧（只取桥接关心的结构）。 */
export interface SessionActionFrame {
	/** 帧类型 */
	type: "action";
	/** 所属通道 */
	channel: string;
	/** 动作载荷 */
	action: {
		type: string;
		[key: string]: unknown;
	};
}

/** 创建会话结果快照（只取桥接关心的字段）。 */
export interface SessionSnapshot {
	/** 运行时会话 ID */
	id: string;
	/** 持久化会话文件路径或定位符 */
	file?: string;
}

/** 归属会话列表条目摘要。 */
export interface SessionListItem {
	/** 会话摘要 */
	summary: {
		id: string;
		path: string;
		cwd: string;
		name?: string;
		modified: number;
		firstMessage: string;
	};
}

/** 插件私有凭据存储（POSIX 0600，仅后端可读）。 */
export interface PluginSecretStore {
	get(key: string): Promise<string | undefined>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
}

/** 插件后端可调用的受控会话门面。 */
export interface PluginSessionsFacade {
	listSessions(): SessionListItem[];
	listOwnedSessions(scope?: string): SessionListItem[];
	createSession(options?: {
		cwd?: string;
		name?: string;
		agentId?: string;
		model?: ModelRef;
		thinkingLevel?: ThinkingLevel;
		scope?: string;
		hidden?: boolean;
	}): Promise<SessionSnapshot>;
	openSession(
		sessionFile: string,
		options?: { cwd?: string; scope?: string; hidden?: boolean },
	): Promise<SessionSnapshot>;
	sendMessage(
		sessionId: string,
		text: string,
		options?: { streamingBehavior?: "steer" | "followUp" },
	): Promise<void>;
	abortSession(sessionId: string): Promise<void>;
	subscribeSession(
		sessionId: string,
		listener: (frame: SessionActionFrame) => void,
	): Promise<() => void>;
	holdSession(sessionId: string): () => void;
	listModels(): Promise<ModelInfo[]>;
	setModel(sessionId: string, model: ModelRef): Promise<void>;
	setThinkingLevel(sessionId: string, level: ThinkingLevel): Promise<void>;
	deleteOwnedSessions(scope?: string): Promise<number>;
}

/** Facet 宿主注入的插件运行时上下文。 */
export interface FacetPluginRuntimeContext {
	readonly pluginId: string;
	readonly dataDir: string;
	readonly secrets: PluginSecretStore;
	registerRpc(method: string, handler: (params: unknown) => Promise<unknown> | unknown): void;
	setBadge(badge: PluginBadge | undefined): void;
	emitChanged(): void;
	readonly log: {
		info(message: string, details?: Record<string, unknown>): void;
		warn(message: string, details?: Record<string, unknown>): void;
		error(message: string, error?: unknown): void;
	};
	readonly sessions: PluginSessionsFacade;
}

/** 支持的 IM 渠道标识（完整对齐 `dsh-im` 13 平台）。 */
export type BotChannel =
	| "weixin"
	| "feishu"
	| "dingtalk"
	| "wecom"
	| "wecom-app"
	| "qq"
	| "slack"
	| "telegram"
	| "discord"
	| "whatsapp"
	| "matrix"
	| "imessage"
	| "email";

/** 机器人连接状态。 */
export type BotConnectionStatus = "online" | "connecting" | "offline" | "error";

/** 机器人持久化配置（不含任何 Secret / Token）。 */
export interface BotConfig {
	/** 机器人唯一标识 */
	id: string;
	/** 所属渠道 */
	channel: BotChannel;
	/** 展示名 */
	name: string;
	/** 是否启用 */
	enabled: boolean;
	/** 账号脱敏标识（如微信 `ilink_bot_id` 或飞书 `appId`） */
	accountLabel: string;
	/** 微信 iLink 自定义 API 基址（缺省官方地址） */
	baseUrl?: string;
	/** 微信长轮询同步游标 */
	getUpdatesBuf?: string;
	/** 非敏感渠道专有配置（如 `homeserverUrl`、`callbackPort`、`imapHost`、`smtpHost`、`dbPath` 等） */
	channelConfig?: Record<string, string>;
	/** 默认工作目录 */
	cwd?: string;
	/** 默认模型 */
	model?: ModelRef;
	/** 默认思考档位 */
	thinkingLevel?: ThinkingLevel;
	/** 创建时间（epoch ms） */
	createdAt: number;
}

/** 机器人实时运行态（供管理页展示）。 */
export interface BotRuntimeView extends BotConfig {
	/** 当前连接状态 */
	status: BotConnectionStatus;
	/** 最近一次错误信息 */
	error?: string;
	/** 最近健康检查时间戳（epoch ms） */
	lastCheckedAt?: number;
	/** 关联的隐藏会话数量 */
	sessionCount: number;
}

/** 单个聊天与 Facet 隐藏会话的绑定记录。 */
export interface ChatBinding {
	/** 所属机器人 ID */
	botId: string;
	/** 平台侧聊天/用户 ID */
	chatId: string;
	/** 会话展示标题 */
	title: string;
	/** 持久化会话文件路径或定位符 */
	sessionFile: string;
	/** 最近一次运行时会话 ID */
	sessionId?: string;
	/** 微信等渠道回发时必需的上下文令牌 */
	contextToken?: string;
	/** 当前绑定的工作目录 */
	cwd?: string;
	/** 最近活跃时间（epoch ms） */
	updatedAt: number;
}

/** 归一化后的入站消息。 */
export interface InboundMessage {
	/** 所属机器人 ID */
	botId: string;
	/** 渠道标识 */
	channel: BotChannel;
	/** 对话 ID（私聊为用户 ID，群聊为群 ID） */
	chatId: string;
	/** 发送者展示或标识 */
	senderId: string;
	/** 平台消息 ID（用于回复引用与去重） */
	messageId: string;
	/** 纯文本正文 */
	text: string;
	/** 微信 iLink 等平台回传上下文令牌 */
	contextToken?: string;
	/** 接收时间戳（epoch ms） */
	timestamp: number;
}

/** 渠道适配器接口。 */
export interface ImAdapter {
	/** 启动监听或长轮询 */
	start(): Promise<void>;
	/** 优雅停止 */
	stop(): Promise<void>;
	/** 发送纯文本回复（已按平台上限分段） */
	sendText(chatId: string, text: string, options?: { replyTo?: string; contextToken?: string }): Promise<void>;
	/** 检查连接与凭据健康度 */
	checkHealth(): Promise<{ ok: boolean; detail?: string }>;
}

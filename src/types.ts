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

/** 图片内容块（与 Facet 协议 `ImageBlock` 对齐）。 */
export interface ImageBlock {
	/** 内容块类型 */
	type: "image";
	/** base64 编码的图片数据 */
	data: string;
	/** 媒体类型，例如 `image/png` */
	mimeType: string;
	/** 可选文件名 */
	name?: string;
}

/** 待发送给 IM 平台的图片数据。 */
export interface OutboundImage {
	/** 原始图片字节 */
	bytes: Buffer;
	/** 媒体类型，例如 `image/png` */
	mimeType: string;
	/** 文件名 */
	fileName: string;
}

/** 入站普通文件附件（非图片，由桥接层落盘到工作区后交给模型读取）。 */
export interface InboundFile {
	/** 原始文件名 */
	name: string;
	/** 文件原始字节 */
	bytes: Buffer;
	/** 可选 MIME 类型 */
	mimeType?: string;
}

/** 待发送给 IM 平台的普通文件数据。 */
export interface OutboundFile {
	/** 原始文件字节 */
	bytes: Buffer;
	/** 媒体类型，缺省 `application/octet-stream` */
	mimeType: string;
	/** 文件名 */
	fileName: string;
}

/** 宿主会话历史条目最小形状（用于 `/history`）。 */
export interface SessionHistoryEntry {
	id?: string;
	type?: string;
	message?: {
		role?: string;
		content?: unknown;
		timestamp?: number;
	};
}

/** 可注入 `<im_source>` 的来源元数据字段名。 */
export type ContextSourceField = "channel" | "senderId" | "chatId" | "botId" | "sentAt";

/** 机器人级 IM 上下文增强与引导提示词配置。 */
export interface ContextEnhancementConfig {
	/** 是否启用 IM 来源与引导词注入（缺省启用） */
	enabled: boolean;
	/** 允许注入 `<im_source>` 的字段列表 */
	fields?: ContextSourceField[];
	/** 追加到内置 IM 引导词后的自定义提示词 */
	guidance?: string;
}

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
	listSessions(): Promise<SessionListItem[]> | SessionListItem[];
	listOwnedSessions(scope?: string): Promise<SessionListItem[]> | SessionListItem[];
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
		options?: { images?: ImageBlock[]; streamingBehavior?: "steer" | "followUp" },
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
	compactSession?(sessionId: string, customInstructions?: string): Promise<void>;
	getSessionHistory?(sessionId: string, limit?: number): Promise<SessionHistoryEntry[]>;
	deleteOwnedSessions(scope?: string): Promise<number>;
}

/** 向 Facet 内置 MCP 注册的插件工具定义（运行时按能力检测可选调用）。 */
export interface PluginMcpToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	readonly annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
	readonly allowInAutomation?: boolean;
	execute(args: Record<string, unknown>): Promise<unknown> | unknown;
}

/** Facet 宿主注入的插件运行时上下文。 */
export interface FacetPluginRuntimeContext {
	readonly pluginId: string;
	readonly dataDir: string;
	readonly secrets: PluginSecretStore;
	registerRpc(method: string, handler: (params: unknown) => Promise<unknown> | unknown): void;
	registerMcpTool?(tool: PluginMcpToolDefinition): () => void;
	setBadge(badge: PluginBadge | undefined): void;
	emitChanged(): void;
	readonly log: {
		info(message: string, details?: Record<string, unknown>): void;
		warn(message: string, details?: Record<string, unknown>): void;
		error(message: string, error?: unknown): void;
	};
	readonly sessions: PluginSessionsFacade;
}

/** 支持的 13 个 IM 渠道标识。 */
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
	/** 允许向该机器人发消息的发送者白名单（留空表示不限制） */
	allowSenders?: string[];
	/** 微信扫码账号绑定的默认拥有者 ID（存在时默认仅放行该用户，除非另配 `allowSenders`） */
	ownerUserId?: string;
	/** IM 上下文增强与引导提示词配置（缺省启用默认 IM 引导词与基础来源字段） */
	contextEnhancement?: ContextEnhancementConfig;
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
	/** 入站图片附件（已下载并解密为 base64） */
	images?: ImageBlock[];
	/** 入站图片下载或解密失败时的提示信息 */
	imageError?: string;
	/** 入站普通文件附件（非图片） */
	files?: InboundFile[];
	/** 入站文件下载或解密失败时的提示信息 */
	fileError?: string;
	/** 用户引用的历史消息摘要（存在时前置拼入模型上下文） */
	replyQuote?: string;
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
	/** 发送图片回复（支持图片发送的渠道实现） */
	sendImage?(
		chatId: string,
		image: OutboundImage,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<void>;
	/** 发送普通文件回复（支持文件发送的渠道实现） */
	sendFile?(
		chatId: string,
		file: OutboundFile,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<void>;
	/** 发送或取消「对方正在输入…」状态（支持 typing 的渠道实现） */
	sendTyping?(chatId: string, active: boolean, options?: { contextToken?: string }): Promise<void>;
	/** 为入站消息添加/移除处理中表情回应（支持 reaction 的渠道实现） */
	sendStatusReaction?(chatId: string, messageId: string, active: boolean): Promise<void>;
	/** 发送一条可原地编辑的流式草稿消息，返回消息 ID */
	sendEditableText?(
		chatId: string,
		text: string,
		options?: { replyTo?: string; contextToken?: string },
	): Promise<string | undefined>;
	/** 原地编辑已发出的流式消息 */
	editText?(chatId: string, messageId: string, text: string): Promise<void>;
	/** 检查连接与凭据健康度 */
	checkHealth(): Promise<{ ok: boolean; detail?: string }>;
}

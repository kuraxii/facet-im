/**
 * 全渠道元数据目录与凭据键规范。
 *
 * 完整覆盖 `dsh-im` 支持的 13 个 IM 渠道，统一驱动声明式 UI 导航、表单弹窗、字段校验、
 * 凭据存储键名与消息分片长度上限。
 */
import type { BotChannel, BotConfig, PluginSecretStore } from "../types.ts";

/** 声明式弹窗输入字段定义。 */
export interface ChannelFieldSpec {
	/** 字段控件类型 */
	kind: "text" | "password" | "select";
	/** 参数键名 */
	name: string;
	/** 标签文本 */
	label: string;
	/** 占位提示 */
	placeholder?: string;
	/** 初始默认值 */
	defaultValue?: string;
	/** 是否必填 */
	required?: boolean;
	/** 下拉候选项（`kind === "select"` 时使用） */
	options?: Array<{ value: string; label: string }>;
	/** 栅格列宽（1 为整行，2 为半行） */
	columns?: 1 | 2;
}

/** 单个 IM 渠道的元数据描述符。 */
export interface ChannelSpec {
	/** 渠道唯一标识 */
	id: BotChannel;
	/** 渠道中文展示名 */
	label: string;
	/** 宿主线性图标名（对齐 `PluginIcon` 映射表） */
	icon: string;
	/** 新建机器人的默认名称 */
	defaultName: string;
	/** 接入方式：扫码授权或表单填写 */
	authMode: "qr" | "form";
	/** 添加按钮文案 */
	addLabel: string;
	/** 空态提示文案 */
	emptyMessage: string;
	/** 表单弹窗标题（`authMode === "form"` 时使用） */
	modalTitle?: string;
	/** 表单字段列表（`authMode === "form"` 时使用） */
	fields: ChannelFieldSpec[];
	/** 需要写入 `ctx.secrets`（`0600`）的敏感字段名 */
	secretFields: readonly string[];
	/** 需要写入 `BotConfig.channelConfig` 的非敏感配置字段名 */
	configFields: readonly string[];
	/** 作为卡片副标题脱敏展示的账号字段名（来自输入或默认生成） */
	accountField: string;
	/** 单条出站消息最大字符数 */
	maxChunkChars: number;
}

/** 完整 13 个 IM 渠道的有序目录。 */
export const CHANNEL_CATALOG: readonly ChannelSpec[] = [
	{
		id: "weixin",
		label: "微信",
		icon: "message-square",
		defaultName: "微信机器人",
		authMode: "qr",
		addLabel: "扫码接入机器人",
		emptyMessage: "暂未接入微信机器人",
		fields: [],
		secretFields: ["token"],
		configFields: [],
		accountField: "ilinkBotId",
		maxChunkChars: 3500,
	},
	{
		id: "feishu",
		label: "飞书",
		icon: "send",
		defaultName: "飞书机器人",
		authMode: "form",
		addLabel: "添加飞书机器人",
		emptyMessage: "暂未接入飞书机器人",
		modalTitle: "添加飞书机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "飞书机器人", defaultValue: "飞书机器人", required: true },
			{ kind: "text", name: "appId", label: "App ID", placeholder: "cli_xxxxxxxx", required: true, columns: 2 },
			{ kind: "password", name: "appSecret", label: "App Secret", placeholder: "仅写入本机私有凭据", required: true, columns: 2 },
		],
		secretFields: ["appSecret"],
		configFields: [],
		accountField: "appId",
		maxChunkChars: 3500,
	},
	{
		id: "dingtalk",
		label: "钉钉",
		icon: "zap",
		defaultName: "钉钉机器人",
		authMode: "form",
		addLabel: "添加钉钉机器人",
		emptyMessage: "暂未接入钉钉机器人",
		modalTitle: "添加钉钉机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "钉钉机器人", defaultValue: "钉钉机器人", required: true },
			{ kind: "text", name: "clientId", label: "Client ID (AppKey)", placeholder: "dingxxxxxxxx", required: true, columns: 2 },
			{ kind: "password", name: "clientSecret", label: "Client Secret (AppSecret)", placeholder: "仅写入本机私有凭据", required: true, columns: 2 },
		],
		secretFields: ["clientSecret"],
		configFields: [],
		accountField: "clientId",
		maxChunkChars: 3500,
	},
	{
		id: "wecom",
		label: "企业微信",
		icon: "briefcase",
		defaultName: "企业微信机器人",
		authMode: "form",
		addLabel: "添加企微智能机器人",
		emptyMessage: "暂未接入企业微信智能机器人",
		modalTitle: "添加企业微信智能机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "企业微信机器人", defaultValue: "企业微信机器人", required: true },
			{ kind: "text", name: "botId", label: "Bot ID", placeholder: "aibxxxxxxxx", required: true, columns: 2 },
			{ kind: "password", name: "secret", label: "Secret", placeholder: "仅写入本机私有凭据", required: true, columns: 2 },
		],
		secretFields: ["secret"],
		configFields: [],
		accountField: "botId",
		maxChunkChars: 2048,
	},
	{
		id: "wecom-app",
		label: "企业微信应用",
		icon: "shield",
		defaultName: "企微自建应用",
		authMode: "form",
		addLabel: "添加企微自建应用",
		emptyMessage: "暂未接入企业微信自建应用",
		modalTitle: "添加企业微信自建应用",
		fields: [
			{ kind: "text", name: "name", label: "应用名称", placeholder: "企微自建应用", defaultValue: "企微自建应用", required: true },
			{ kind: "text", name: "corpId", label: "Corp ID", placeholder: "wwxxxxxxxx", required: true, columns: 2 },
			{ kind: "text", name: "agentId", label: "Agent ID", placeholder: "1000002", required: true, columns: 2 },
			{ kind: "password", name: "corpSecret", label: "Corp Secret", placeholder: "仅写入本机私有凭据", required: true },
			{ kind: "password", name: "token", label: "回调 Token", placeholder: "用于回调验签", required: true, columns: 2 },
			{ kind: "password", name: "encodingAESKey", label: "EncodingAESKey", placeholder: "43 位密钥", required: true, columns: 2 },
			{ kind: "text", name: "callbackHost", label: "回调监听地址", placeholder: "127.0.0.1", defaultValue: "127.0.0.1", columns: 2 },
			{ kind: "text", name: "callbackPort", label: "回调监听端口", placeholder: "30987", defaultValue: "30987", columns: 2 },
			{ kind: "text", name: "apiBaseUrl", label: "API 地址（可选）", placeholder: "https://qyapi.weixin.qq.com" },
		],
		secretFields: ["corpSecret", "token", "encodingAESKey"],
		configFields: ["corpId", "agentId", "callbackHost", "callbackPort", "apiBaseUrl"],
		accountField: "agentId",
		maxChunkChars: 1800,
	},
	{
		id: "qq",
		label: "QQ",
		icon: "bot",
		defaultName: "QQ 机器人",
		authMode: "form",
		addLabel: "添加 QQ 机器人",
		emptyMessage: "暂未接入 QQ 官方机器人",
		modalTitle: "添加 QQ 官方机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "QQ 机器人", defaultValue: "QQ 机器人", required: true },
			{ kind: "text", name: "appId", label: "AppID", placeholder: "102xxxxxx", required: true, columns: 2 },
			{ kind: "password", name: "appSecret", label: "AppSecret", placeholder: "仅写入本机私有凭据", required: true, columns: 2 },
		],
		secretFields: ["appSecret"],
		configFields: [],
		accountField: "appId",
		maxChunkChars: 3500,
	},
	{
		id: "slack",
		label: "Slack",
		icon: "hash",
		defaultName: "Slack 机器人",
		authMode: "form",
		addLabel: "添加 Slack 机器人",
		emptyMessage: "暂未接入 Slack 机器人",
		modalTitle: "添加 Slack 机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "Slack 机器人", defaultValue: "Slack 机器人", required: true },
			{ kind: "password", name: "botToken", label: "Bot Token (xoxb-)", placeholder: "xoxb-...", required: true },
			{ kind: "password", name: "appToken", label: "App-Level Token (xapp-)", placeholder: "xapp-...", required: true },
		],
		secretFields: ["botToken", "appToken"],
		configFields: [],
		accountField: "name",
		maxChunkChars: 3500,
	},
	{
		id: "telegram",
		label: "Telegram",
		icon: "radio",
		defaultName: "Telegram 机器人",
		authMode: "form",
		addLabel: "添加 Telegram 机器人",
		emptyMessage: "暂未接入 Telegram 机器人",
		modalTitle: "添加 Telegram 机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "Telegram 机器人", defaultValue: "Telegram 机器人", required: true },
			{ kind: "password", name: "botToken", label: "Bot Token", placeholder: "123456:ABC-DEF...", required: true },
			{ kind: "text", name: "apiBaseUrl", label: "API 地址（可选）", placeholder: "https://api.telegram.org" },
		],
		secretFields: ["botToken"],
		configFields: ["apiBaseUrl"],
		accountField: "name",
		maxChunkChars: 4096,
	},
	{
		id: "discord",
		label: "Discord",
		icon: "headphones",
		defaultName: "Discord 机器人",
		authMode: "form",
		addLabel: "添加 Discord 机器人",
		emptyMessage: "暂未接入 Discord 机器人",
		modalTitle: "添加 Discord 机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "Discord 机器人", defaultValue: "Discord 机器人", required: true },
			{ kind: "password", name: "botToken", label: "Bot Token", placeholder: "Discord Developer Portal Token", required: true },
		],
		secretFields: ["botToken"],
		configFields: [],
		accountField: "name",
		maxChunkChars: 2000,
	},
	{
		id: "whatsapp",
		label: "WhatsApp",
		icon: "phone",
		defaultName: "WhatsApp 机器人",
		authMode: "qr",
		addLabel: "扫码接入机器人",
		emptyMessage: "暂未接入 WhatsApp 机器人",
		fields: [],
		secretFields: [],
		configFields: [],
		accountField: "accountJid",
		maxChunkChars: 3500,
	},
	{
		id: "matrix",
		label: "Matrix",
		icon: "globe",
		defaultName: "Matrix 机器人",
		authMode: "form",
		addLabel: "添加 Matrix 机器人",
		emptyMessage: "暂未接入 Matrix 机器人",
		modalTitle: "添加 Matrix 机器人",
		fields: [
			{ kind: "text", name: "name", label: "机器人名称", placeholder: "Matrix 机器人", defaultValue: "Matrix 机器人", required: true },
			{ kind: "text", name: "homeserverUrl", label: "Homeserver URL", placeholder: "https://matrix.org", required: true },
			{ kind: "text", name: "userId", label: "User ID（可选）", placeholder: "@bot:matrix.org", columns: 2 },
			{ kind: "password", name: "accessToken", label: "Access Token", placeholder: "仅写入本机私有凭据", required: true, columns: 2 },
		],
		secretFields: ["accessToken"],
		configFields: ["homeserverUrl", "userId"],
		accountField: "userId",
		maxChunkChars: 3500,
	},
	{
		id: "imessage",
		label: "iMessage",
		icon: "message-circle",
		defaultName: "iMessage 机器人",
		authMode: "form",
		addLabel: "添加 iMessage",
		emptyMessage: "暂未接入 iMessage（仅支持 macOS）",
		modalTitle: "添加 iMessage 监听",
		fields: [
			{ kind: "text", name: "name", label: "名称", placeholder: "iMessage 机器人", defaultValue: "iMessage 机器人", required: true },
			{ kind: "text", name: "dbPath", label: "Messages 数据库路径（可选）", placeholder: "~/Library/Messages/chat.db" },
			{ kind: "text", name: "allowedSenders", label: "允许的发件人（可选，逗号分隔）", placeholder: "+8613800138000,user@icloud.com" },
		],
		secretFields: [],
		configFields: ["dbPath", "allowedSenders"],
		accountField: "name",
		maxChunkChars: 3500,
	},
	{
		id: "email",
		label: "邮箱",
		icon: "mail",
		defaultName: "邮箱机器人",
		authMode: "form",
		addLabel: "添加邮箱机器人",
		emptyMessage: "暂未接入邮箱（IMAP / SMTP）",
		modalTitle: "添加邮箱（IMAP / SMTP）",
		fields: [
			{ kind: "text", name: "name", label: "名称", placeholder: "邮箱机器人", defaultValue: "邮箱机器人", required: true },
			{ kind: "text", name: "address", label: "邮箱地址", placeholder: "bot@example.com", required: true, columns: 2 },
			{ kind: "password", name: "password", label: "密码 / 授权码", placeholder: "仅写入本机私有凭据", required: true, columns: 2 },
			{ kind: "text", name: "imapHost", label: "IMAP 服务器", placeholder: "imap.example.com", required: true, columns: 2 },
			{ kind: "text", name: "imapPort", label: "IMAP 端口", placeholder: "993", defaultValue: "993", columns: 2 },
			{ kind: "text", name: "smtpHost", label: "SMTP 服务器", placeholder: "smtp.example.com", required: true, columns: 2 },
			{ kind: "text", name: "smtpPort", label: "SMTP 端口", placeholder: "465", defaultValue: "465", columns: 2 },
			{ kind: "text", name: "mailbox", label: "监听邮箱文件夹（可选）", placeholder: "INBOX", defaultValue: "INBOX", columns: 2 },
			{ kind: "text", name: "allowSenders", label: "允许的发件人（可选，逗号分隔）", placeholder: "me@example.com", columns: 2 },
		],
		secretFields: ["password"],
		configFields: ["address", "imapHost", "imapPort", "smtpHost", "smtpPort", "mailbox", "allowSenders"],
		accountField: "address",
		maxChunkChars: 12000,
	},
];

const CHANNEL_MAP = new Map<BotChannel, ChannelSpec>(CHANNEL_CATALOG.map((spec) => [spec.id, spec]));

/** 根据渠道 ID 获取元数据。 */
export function getChannelSpec(channel: string): ChannelSpec | undefined {
	return CHANNEL_MAP.get(channel as BotChannel);
}

/** 构造机器人敏感凭据存储键（兼容早期微信与飞书的键名）。 */
export function botSecretKey(channel: BotChannel, botId: string, field: string): string {
	if (channel === "weixin" && field === "token") {
		return `weixin:${botId}:token`;
	}
	if (channel === "feishu" && field === "appSecret") {
		return `feishu:${botId}:secret`;
	}
	return `${channel}:${botId}:${field}`;
}

/** 删除某个机器人名下登记的全部敏感凭据。 */
export async function deleteBotSecrets(secrets: PluginSecretStore, bot: BotConfig): Promise<void> {
	const spec = getChannelSpec(bot.channel);
	if (spec === undefined) {
		return;
	}
	await Promise.all(spec.secretFields.map((field) => secrets.delete(botSecretKey(bot.channel, bot.id, field))));
}

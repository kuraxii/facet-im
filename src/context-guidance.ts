/**
 * IM 上下文增强与引导提示词注入模块。
 *
 * 负责：
 * 1. 向会话首次（或配置变更时）注入 IM 场景引导提示词（`<im_guidance>`），明确告知模型当前
 *    正在通过 IM 渠道回复，以及如何通过 Markdown 本地图片/文件链接触发自动上传回发；
 * 2. 为每条入站消息生成受控的来源元数据块（`<im_source>`）与引用消息块（`<im_reply_to>`），
 *    过滤控制字符并按字段上限截断，防止污染正文或重复占用上下文 Token。
 */
import type { BotChannel, ContextEnhancementConfig, ContextSourceField } from "./types.ts";

/** 允许注入的来源元数据字段全集。 */
export const CONTEXT_SOURCE_FIELDS: readonly ContextSourceField[] = [
	"channel",
	"senderId",
	"chatId",
	"botId",
	"sentAt",
];

/** 默认启用的来源字段（轻量且足够区分渠道与发送者）。 */
export const DEFAULT_CONTEXT_SOURCE_FIELDS: readonly ContextSourceField[] = ["channel", "senderId", "sentAt"];

/** 自定义引导词最大长度。 */
export const CONTEXT_GUIDANCE_MAX_LENGTH = 8_000;

/** 记忆会话引导词快照的上限，防止废弃会话无限增长。 */
const MAX_TRACKED_SESSIONS = 1_024;

/** 过滤不可见控制字符与双向覆盖字符，防止提示词污染。 */
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** 各渠道中文展示名。 */
const CHANNEL_LABELS: Record<BotChannel, string> = {
	weixin: "微信",
	feishu: "飞书",
	dingtalk: "钉钉",
	wecom: "企业微信",
	"wecom-app": "企业微信自建应用",
	qq: "QQ",
	slack: "Slack",
	telegram: "Telegram",
	discord: "Discord",
	whatsapp: "WhatsApp",
	matrix: "Matrix",
	imessage: "iMessage",
	email: "邮箱",
};

function sanitizeValue(value: string, maxLen: number): string {
	return value.replace(CONTROL_CHAR_RE, " ").trim().slice(0, maxLen);
}

/** 构造内置 IM 场景默认引导词：告知模型当前渠道、简洁排版建议及发图/发文件约定。 */
export function buildDefaultImGuidance(channel: BotChannel, supportsMedia: boolean): string {
	const channelName = CHANNEL_LABELS[channel] ?? channel;
	const lines = [
		`当前对话来自 ${channelName} IM 渠道，请保持回复简洁清晰，适配移动端阅读，尽量避免过宽的多列表格与冗余寒暄。`,
		"仅依据 <im_source> 中实际提供的字段理解消息来源，不要猜测或编造未提供的用户信息。",
	];
	if (supportsMedia) {
		lines.push(
			"如需向用户发送本地图片或文件，直接在回复中写出本地绝对路径的 Markdown 语法即可自动上传发送：图片用 ![说明](/绝对路径/xxx.png)，普通文件用 [文件名](/绝对路径/xxx.pdf)。",
		);
	}
	return lines.join("\n");
}

/** 规范化并合并内置引导词与用户自定义引导词。 */
export function resolveEffectiveGuidance(
	channel: BotChannel,
	supportsMedia: boolean,
	config?: ContextEnhancementConfig,
): string {
	if (config?.enabled === false) {
		return "";
	}
	const parts: string[] = [buildDefaultImGuidance(channel, supportsMedia)];
	const custom = typeof config?.guidance === "string" ? config.guidance.trim().slice(0, CONTEXT_GUIDANCE_MAX_LENGTH) : "";
	if (custom.length > 0) {
		parts.push(custom);
	}
	return parts.join("\n");
}

/** 按允许字段列表渲染 `<im_source>` JSON 块。 */
export function renderImSourceBlock(
	input: {
		channel: BotChannel;
		senderId: string;
		chatId: string;
		botId: string;
		timestamp: number;
	},
	config?: ContextEnhancementConfig,
): string | undefined {
	if (config?.enabled === false) {
		return undefined;
	}
	const fields =
		Array.isArray(config?.fields) && config.fields.length > 0
			? config.fields.filter((f): f is ContextSourceField => CONTEXT_SOURCE_FIELDS.includes(f))
			: DEFAULT_CONTEXT_SOURCE_FIELDS;
	if (fields.length === 0) {
		return undefined;
	}
	const payload: Record<string, string> = {};
	for (const field of fields) {
		switch (field) {
			case "channel":
				payload.channel = sanitizeValue(input.channel, 24);
				break;
			case "senderId":
				if (input.senderId.trim()) payload.senderId = sanitizeValue(input.senderId, 256);
				break;
			case "chatId":
				if (input.chatId.trim()) payload.chatId = sanitizeValue(input.chatId, 256);
				break;
			case "botId":
				if (input.botId.trim()) payload.botId = sanitizeValue(input.botId, 128);
				break;
			case "sentAt":
				if (Number.isFinite(input.timestamp) && input.timestamp > 0) {
					payload.sentAt = new Date(input.timestamp).toISOString();
				}
				break;
		}
	}
	if (Object.keys(payload).length === 0) {
		return undefined;
	}
	return `<im_source>${JSON.stringify(payload)}</im_source>`;
}

/** 渲染引用消息块 `<im_reply_to>`。 */
export function renderReplyQuoteBlock(quote: string | undefined): string | undefined {
	const cleaned = typeof quote === "string" ? quote.trim() : "";
	if (!cleaned) return undefined;
	return `<im_reply_to>\n${cleaned.slice(0, 2000)}\n</im_reply_to>`;
}

/**
 * 会话级引导词去重表。
 *
 * 同一会话在同一份引导词下只在首轮注入一次 `<im_guidance>`，避免后续每条消息重复消耗 Token；
 * 若机器人更新了引导词或切换了会话，则自动在下一轮补发新快照。
 */
export class SessionGuidanceTracker {
	private readonly sentBySession = new Map<string, string>();

	/** 判断本轮是否需要注入引导词；需要时记录并返回 `<im_guidance>` 块，否则返回 `undefined`。 */
	consumeIfChanged(sessionId: string, guidance: string): string | undefined {
		const trimmed = guidance.trim();
		if (!sessionId || trimmed.length === 0) {
			return undefined;
		}
		if (this.sentBySession.get(sessionId) === trimmed) {
			return undefined;
		}
		// 删除后重插以维持 LRU 顺序
		this.sentBySession.delete(sessionId);
		this.sentBySession.set(sessionId, trimmed);
		while (this.sentBySession.size > MAX_TRACKED_SESSIONS) {
			const oldest = this.sentBySession.keys().next().value;
			if (oldest !== undefined) this.sentBySession.delete(oldest);
		}
		return `<im_guidance>\n${trimmed}\n</im_guidance>`;
	}

	/** 遗忘指定会话的引导词状态（用于新建/清空会话）。 */
	forget(sessionId: string): void {
		this.sentBySession.delete(sessionId);
	}
}

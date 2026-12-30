/**
 * IM 指令解析、助手回复文本提取与长消息分段纯函数。
 */
import type { SessionActionFrame, ThinkingLevel } from "./types.ts";

/** 解析后的 IM 斜杠指令。 */
export type ImCommand =
	| { kind: "new" }
	| { kind: "clear" }
	| { kind: "stop" }
	| { kind: "steer"; text?: string }
	| { kind: "compact"; instructions?: string }
	| { kind: "history"; count: number }
	| { kind: "sessions" }
	| { kind: "session"; target?: string }
	| { kind: "batch" }
	| { kind: "send" }
	| { kind: "cancel" }
	| { kind: "model"; query?: string }
	| { kind: "thinking"; level?: ThinkingLevel }
	| { kind: "cwd"; path?: string }
	| { kind: "status" }
	| { kind: "help" };

const THINKING_LEVELS: ReadonlySet<string> = new Set([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

/** 解析用户发送的文本是否命中内置斜杠指令。 */
export function parseImCommand(rawText: string): ImCommand | undefined {
	const trimmed = rawText.trim();
	if (!trimmed.startsWith("/")) {
		return undefined;
	}
	const spaceIndex = trimmed.search(/\s/);
	const name = (spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)).toLowerCase();
	const arg = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();

	switch (name) {
		case "/new":
		case "/reset":
			return { kind: "new" };
		case "/clear":
			return { kind: "clear" };
		case "/stop":
			return { kind: "stop" };
		case "/cancel":
			return { kind: "cancel" };
		case "/steer":
			return arg.length > 0 ? { kind: "steer", text: arg } : { kind: "steer" };
		case "/compact":
			return arg.length > 0 ? { kind: "compact", instructions: arg } : { kind: "compact" };
		case "/history": {
			const parsed = Number.parseInt(arg, 10);
			const count = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 10) : 3;
			return { kind: "history", count };
		}
		case "/sessions":
		case "/sessionlist":
			return { kind: "sessions" };
		case "/session":
			return arg.length > 0 ? { kind: "session", target: arg } : { kind: "session" };
		case "/batch":
			return { kind: "batch" };
		case "/send":
			return { kind: "send" };
		case "/model":
		case "/models":
			return arg.length > 0 ? { kind: "model", query: arg } : { kind: "model" };
		case "/thinking":
		case "/reasoning":
			return THINKING_LEVELS.has(arg.toLowerCase())
				? { kind: "thinking", level: arg.toLowerCase() as ThinkingLevel }
				: { kind: "thinking" };
		case "/cwd":
		case "/workspace":
		case "/ws":
			return arg.length > 0 ? { kind: "cwd", path: arg } : { kind: "cwd" };
		case "/status":
			return { kind: "status" };
		case "/help":
			return { kind: "help" };
		default:
			return undefined;
	}
}

/** 帮助文本。 */
export const IM_HELP_TEXT = [
	"可用指令：",
	"/new — 新建隐藏会话并重新绑定当前聊天",
	"/clear — 清空上下文（重新开启空白会话）",
	"/compact [说明] — 压缩当前会话较早上下文",
	"/history [数量] — 查看最近历史消息（默认 3 条，最多 10 条）",
	"/sessions — 列出当前可见会话（支持序号切换）",
	"/session <序号|ID|关键词> — 绑定当前聊天到指定会话",
	"/steer <指令> — 在任务运行中即时纠偏",
	"/batch / /send / /cancel — 批量收集多条消息并一次提交",
	"/stop — 中止当前正在执行的回合",
	"/model [关键词] — 查看或切换模型",
	"/thinking <off|minimal|low|medium|high|xhigh|max> — 切换思考档位",
	"/cwd <路径> — 切换后续新建会话的默认目录",
	"/status — 查看当前机器人与会话状态",
	"/help — 查看本帮助",
].join("\n");

/** 从 Facet `ActionFrame.action.message` 中提取助手纯文本。 */
export function extractAssistantText(frame: SessionActionFrame): string | undefined {
	const action = frame.action;
	if (action.type !== "chat/messageAppended" && action.type !== "chat/messageUpdated") {
		return undefined;
	}
	const message = action.message;
	if (typeof message !== "object" || message === null || Array.isArray(message)) {
		return undefined;
	}
	const role = (message as { role?: unknown }).role;
	if (role !== "assistant") {
		return undefined;
	}
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const item = block as { type?: unknown; text?: unknown };
		if (item.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
		}
	}
	return parts.length > 0 ? parts.join("") : undefined;
}

/** 将超长回复按换行优先切分为若干段，避免触碰平台单条消息长度上限。 */
export function splitMessageChunks(text: string, maxChars = 3000): string[] {
	const normalized = text.trim();
	if (normalized.length === 0) {
		return [];
	}
	if (normalized.length <= maxChars) {
		return [normalized];
	}
	const chunks: string[] = [];
	let rest = normalized;
	while (rest.length > maxChars) {
		const slice = rest.slice(0, maxChars);
		const breakAt = slice.lastIndexOf("\n");
		const cut = breakAt > maxChars * 0.4 ? breakAt : maxChars;
		chunks.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest.length > 0) {
		chunks.push(rest);
	}
	return chunks;
}

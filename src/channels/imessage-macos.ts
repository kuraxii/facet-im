/**
 * macOS iMessage 适配器（轮询 `~/Library/Messages/chat.db` + AppleScript 发送）。
 *
 * 非 macOS 平台在 `start()` 与 `checkHealth()` 时给出明确事实提示。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BotConnectionStatus, ImAdapter, InboundMessage } from "../types.ts";

const execFileAsync = promisify(execFile);

/** 机器人回复前缀，用于在自聊场景识别自身回声并避免死循环。 */
export const IMESSAGE_BOT_REPLY_PREFIX = "🤖 Facet\n";

const NSSTRING_CLASS = Buffer.from("NSString", "utf8");
const INLINE_STRING_TAG = 0x2b; // '+'

/** 从 macOS 26 `attributedBody` typedstream 十六进制数据中提取纯文本。 */
export function decodeAttributedBodyText(hexOrBuffer: string | Buffer | null | undefined): string | undefined {
	if (!hexOrBuffer) return undefined;
	const buffer =
		typeof hexOrBuffer === "string"
			? Buffer.from(hexOrBuffer.replace(/\s+/g, ""), "hex")
			: hexOrBuffer;
	if (buffer.length === 0) return undefined;
	const classPos = buffer.indexOf(NSSTRING_CLASS);
	if (classPos < 0) return undefined;
	const tagPos = buffer.indexOf(INLINE_STRING_TAG, classPos + NSSTRING_CLASS.length);
	if (tagPos < 0 || tagPos + 1 >= buffer.length) return undefined;
	let offset = tagPos + 1;
	const first = buffer[offset] ?? 0;
	let length = 0;
	if (first < 0x80) {
		length = first;
		offset += 1;
	} else if (first === 0x81 && offset + 2 < buffer.length) {
		length = buffer.readUInt16LE(offset + 1);
		offset += 3;
	} else if (first === 0x82 && offset + 4 < buffer.length) {
		length = buffer.readUInt32LE(offset + 1);
		offset += 5;
	} else {
		return undefined;
	}
	if (length <= 0 || offset + length > buffer.length) return undefined;
	const text = buffer.subarray(offset, offset + length).toString("utf8").replaceAll("\uFFFC", "").trim();
	return text || undefined;
}

/** 规范化单行 SQLite 查询结果；忽略自身发出与机器人回声消息。 */
export function normalizeIMessageRow(
	row: {
		rowid?: number;
		guid?: string;
		text?: string | null;
		attributedBodyHex?: string | null;
		sender?: string | null;
		chatGuid?: string | null;
		isFromMe?: number | boolean;
	},
	allowedSenders?: ReadonlySet<string>,
): { rowid: number; guid: string; chatGuid: string; sender: string; text: string } | undefined {
	if (row.isFromMe === 1 || row.isFromMe === true) return undefined;
	const guid = row.guid?.trim() ?? "";
	const chatGuid = row.chatGuid?.trim() ?? "";
	const sender = row.sender?.trim() ?? "";
	const text = (row.text?.trim() || decodeAttributedBodyText(row.attributedBodyHex) || "").trim();
	if (!guid || !chatGuid || !sender || !text) return undefined;
	if (text.startsWith(IMESSAGE_BOT_REPLY_PREFIX)) return undefined;
	if (allowedSenders && allowedSenders.size > 0 && !allowedSenders.has(sender)) return undefined;
	return { rowid: Number(row.rowid ?? 0), guid, chatGuid, sender, text };
}

/** iMessage 适配器初始化选项。 */
export interface IMessageMacosAdapterOptions {
	botId: string;
	dbPath?: string;
	allowedSenders?: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

/** macOS iMessage 轮询适配器。 */
export class IMessageMacosAdapter implements ImAdapter {
	private readonly opts: IMessageMacosAdapterOptions;
	private readonly dbPath: string;
	private readonly allowed: Set<string>;
	private readonly addressByChat = new Map<string, string>();
	private lastRowId = 0;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private stopped = false;

	constructor(options: IMessageMacosAdapterOptions) {
		this.opts = options;
		this.dbPath = options.dbPath?.trim() || `${process.env.HOME ?? ""}/Library/Messages/chat.db`;
		this.allowed = new Set(
			(options.allowedSenders ?? "")
				.split(",")
				.map((s) => s.trim())
				.filter((s) => s.length > 0),
		);
	}

	async start(): Promise<void> {
		if (process.platform !== "darwin") {
			throw new Error("iMessage 仅支持在 macOS 上运行");
		}
		this.stopped = false;
		const { stdout } = await execFileAsync(
			"/usr/bin/sqlite3",
			["-json", this.dbPath, "SELECT COALESCE(MAX(m.ROWID), 0) AS rowid FROM message m JOIN chat_message_join cmj ON cmj.message_id = m.ROWID JOIN chat c ON c.ROWID = cmj.chat_id WHERE c.service_name = 'iMessage';"],
			{ timeout: 15_000 },
		);
		const rows = JSON.parse(stdout.trim() || "[]") as Array<{ rowid?: number }>;
		this.lastRowId = Number(rows[0]?.rowid ?? 0);
		this.opts.onStatus("online");
		this.pollTimer = setInterval(() => {
			void this.pollOnce().catch((error: unknown) => {
				if (!this.stopped) {
					this.opts.onStatus("error", error instanceof Error ? error.message : String(error));
				}
			});
		}, 3000);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.pollTimer !== undefined) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		if (process.platform !== "darwin") {
			throw new Error("iMessage 仅支持在 macOS 上运行");
		}
		const recipient = this.addressByChat.get(chatId) ?? chatId.split(";").at(-1) ?? chatId;
		const reply = text.startsWith(IMESSAGE_BOT_REPLY_PREFIX) ? text : `${IMESSAGE_BOT_REPLY_PREFIX}${text}`;
		const script = `tell application "Messages"
			set serviceList to every service whose service type = iMessage
			if (count of serviceList) is 0 then error "No iMessage service is available"
			set targetService to item 1 of serviceList
			set targetBuddy to buddy ${JSON.stringify(recipient)} of targetService
			send ${JSON.stringify(reply)} to targetBuddy
		end tell`;
		await execFileAsync("/usr/bin/osascript", ["-e", script], { timeout: 15_000 });
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		if (process.platform !== "darwin") {
			return { ok: false, detail: "iMessage 仅支持在 macOS 上运行" };
		}
		try {
			await execFileAsync("/usr/bin/sqlite3", ["-json", this.dbPath, "SELECT 1 AS ok LIMIT 1;"], {
				timeout: 10_000,
			});
			return { ok: true };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private async pollOnce(): Promise<void> {
		if (this.stopped) return;
		const query = `SELECT m.ROWID AS rowid, m.guid AS guid, m.text AS text, hex(m.attributedBody) AS attributedBodyHex, h.id AS sender, c.guid AS chatGuid, m.is_from_me AS isFromMe FROM message m JOIN chat_message_join cmj ON cmj.message_id = m.ROWID JOIN chat c ON c.ROWID = cmj.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE m.ROWID > ${String(this.lastRowId)} AND m.is_from_me = 0 AND ((m.text IS NOT NULL AND m.text != '') OR m.attributedBody IS NOT NULL) AND c.service_name = 'iMessage' ORDER BY m.ROWID ASC LIMIT 50;`;
		const { stdout } = await execFileAsync("/usr/bin/sqlite3", ["-json", this.dbPath, query], {
			timeout: 15_000,
			maxBuffer: 4 * 1024 * 1024,
		});
		const rows = JSON.parse(stdout.trim() || "[]") as Array<Record<string, unknown>>;
		for (const raw of rows) {
			const rowid = Number(raw.rowid ?? 0);
			if (rowid > this.lastRowId) this.lastRowId = rowid;
			const parsed = normalizeIMessageRow(raw as never, this.allowed);
			if (parsed === undefined) continue;
			this.addressByChat.set(parsed.chatGuid, parsed.sender);
			const inbound: InboundMessage = {
				botId: this.opts.botId,
				channel: "imessage",
				chatId: parsed.chatGuid,
				senderId: parsed.sender,
				messageId: parsed.guid,
				text: parsed.text,
				timestamp: Date.now(),
			};
			void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
		}
	}
}

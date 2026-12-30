/**
 * 通用邮箱 IMAP 轮询 + SMTP 同线程回信适配器。
 */
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer, { type Transporter } from "nodemailer";
import { sanitizeFileName } from "../file-utils.ts";
import { bufferToImageBlock } from "../image-utils.ts";
import type { BotConnectionStatus, ImAdapter, ImageBlock, InboundFile, InboundMessage, OutboundFile, OutboundImage } from "../types.ts";

/** 剥离邮件正文中的引用历史，避免反复把整段往来喂给模型。 */
export function stripQuotedEmailHistory(text: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const kept: string[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (/^>/.test(trimmed)) break;
		if (/^On .+ wrote:\s*$/i.test(trimmed)) break;
		if (/^在.+写道[:：]\s*$/.test(trimmed)) break;
		if (/^-{2,}\s*(Original Message|原始邮件)\s*-{2,}$/i.test(trimmed)) break;
		kept.push(line);
	}
	return kept.join("\n").trim();
}

/** 归一化邮件线程键（优先使用 `References` 首 ID 或 `In-Reply-To`，否则取自身 `Message-ID`）。 */
export function resolveEmailThreadKey(input: {
	messageId?: string;
	inReplyTo?: string;
	references?: string | string[];
	from: string;
}): string {
	const refs = Array.isArray(input.references)
		? input.references
		: typeof input.references === "string"
			? input.references.split(/\s+/).filter(Boolean)
			: [];
	const root = refs[0] || input.inReplyTo || input.messageId;
	return root?.trim() || input.from.trim().toLowerCase();
}

interface MailThreadMeta {
	to: string;
	subject: string;
	messageId?: string;
	references: string[];
}

/** 邮箱适配器初始化选项。 */
export interface EmailImapSmtpAdapterOptions {
	botId: string;
	address: string;
	password: string;
	imapHost: string;
	imapPort: number;
	smtpHost: string;
	smtpPort: number;
	mailbox?: string;
	allowSenders?: string;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

/** 通用邮箱（IMAP / SMTP）适配器。 */
export class EmailImapSmtpAdapter implements ImAdapter {
	private readonly opts: EmailImapSmtpAdapterOptions;
	private readonly mailbox: string;
	private readonly allowed: Set<string>;
	private readonly threads = new Map<string, MailThreadMeta>();
	private imap: ImapFlow | undefined;
	private smtp: Transporter | undefined;
	private lastUid = 0;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private stopped = false;

	constructor(options: EmailImapSmtpAdapterOptions) {
		this.opts = options;
		this.mailbox = options.mailbox?.trim() || "INBOX";
		this.allowed = new Set(
			(options.allowSenders ?? "")
				.split(",")
				.map((s) => s.trim().toLowerCase())
				.filter((s) => s.length > 0),
		);
	}

	async start(): Promise<void> {
		this.stopped = false;
		this.smtp = nodemailer.createTransport({
			host: this.opts.smtpHost,
			port: this.opts.smtpPort,
			secure: this.opts.smtpPort === 465,
			auth: { user: this.opts.address, pass: this.opts.password },
		});
		await this.connectImap();
		await this.smtp.verify();
		const status = await this.imap?.status(this.mailbox, { uidNext: true });
		const uidNext = status && typeof status === "object" ? Number(status.uidNext ?? 1) : 1;
		this.lastUid = Number.isFinite(uidNext) && uidNext > 1 ? uidNext - 1 : 0;
		this.opts.onStatus("online");
		this.pollTimer = setInterval(() => {
			void this.pollOnce().catch((error: unknown) => {
				if (!this.stopped) {
					this.opts.onStatus("error", error instanceof Error ? error.message : String(error));
				}
			});
		}, 15_000);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.pollTimer !== undefined) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		const imap = this.imap;
		this.imap = undefined;
		if (imap !== undefined) {
			await imap.logout().catch(() => imap.close());
		}
		this.smtp = undefined;
		this.opts.onStatus("offline");
	}

	async sendText(chatId: string, text: string): Promise<void> {
		if (this.smtp === undefined) {
			throw new Error("SMTP 客户端未初始化");
		}
		const meta = this.threads.get(chatId);
		if (meta === undefined) {
			throw new Error("未找到邮件线程上下文");
		}
		const subject = /^re:/i.test(meta.subject) ? meta.subject : `Re: ${meta.subject}`;
		await this.smtp.sendMail({
			from: this.opts.address,
			to: meta.to,
			subject,
			text,
			...(meta.messageId ? { inReplyTo: meta.messageId } : {}),
			...(meta.references.length > 0 ? { references: meta.references.join(" ") } : {}),
		});
	}

	async sendImage(chatId: string, image: OutboundImage): Promise<void> {
		if (this.smtp === undefined) {
			throw new Error("SMTP 客户端未初始化");
		}
		const meta = this.threads.get(chatId);
		if (meta === undefined) {
			throw new Error("未找到邮件线程上下文");
		}
		const subject = /^re:/i.test(meta.subject) ? meta.subject : `Re: ${meta.subject}`;
		await this.smtp.sendMail({
			from: this.opts.address,
			to: meta.to,
			subject,
			text: `见附件图片：${image.fileName}`,
			attachments: [{ filename: image.fileName, content: image.bytes, contentType: image.mimeType }],
			...(meta.messageId ? { inReplyTo: meta.messageId } : {}),
			...(meta.references.length > 0 ? { references: meta.references.join(" ") } : {}),
		});
	}

	async sendFile(chatId: string, file: OutboundFile): Promise<void> {
		if (this.smtp === undefined) {
			throw new Error("SMTP 客户端未初始化");
		}
		const meta = this.threads.get(chatId);
		if (meta === undefined) {
			throw new Error("未找到邮件线程上下文");
		}
		const subject = /^re:/i.test(meta.subject) ? meta.subject : `Re: ${meta.subject}`;
		await this.smtp.sendMail({
			from: this.opts.address,
			to: meta.to,
			subject,
			text: `见附件文件：${file.fileName}`,
			attachments: [{ filename: file.fileName, content: file.bytes, contentType: file.mimeType }],
			...(meta.messageId ? { inReplyTo: meta.messageId } : {}),
			...(meta.references.length > 0 ? { references: meta.references.join(" ") } : {}),
		});
	}

	async checkHealth(): Promise<{ ok: boolean; detail?: string }> {
		try {
			await this.connectImap();
			await this.smtp?.verify();
			return { ok: true };
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	private async connectImap(): Promise<void> {
		if (this.imap?.usable) return;
		this.imap?.close();
		const client = new ImapFlow({
			host: this.opts.imapHost,
			port: this.opts.imapPort,
			secure: this.opts.imapPort === 993,
			auth: { user: this.opts.address, pass: this.opts.password },
			logger: false,
		});
		client.on("close", () => {
			if (this.imap === client) this.imap = undefined;
		});
		client.on("error", () => client.close());
		await client.connect();
		await client.mailboxOpen(this.mailbox);
		this.imap = client;
	}

	private async pollOnce(): Promise<void> {
		if (this.stopped) return;
		await this.connectImap();
		const client = this.imap;
		if (client === undefined) return;
		const accepted: number[] = [];
		for await (const msg of client.fetch(
			{ uid: `${String(this.lastUid + 1)}:*` },
			{ uid: true, envelope: true },
			{ uid: true },
		)) {
			if (!Number.isFinite(msg.uid) || msg.uid <= this.lastUid) continue;
			const fromAddr = msg.envelope?.from?.[0]?.address?.trim().toLowerCase() ?? "";
			if (!fromAddr || fromAddr === this.opts.address.trim().toLowerCase()) continue;
			if (this.allowed.size > 0 && !this.allowed.has(fromAddr)) continue;
			accepted.push(msg.uid);
			if (accepted.length >= 20) break;
		}
		for (const uid of accepted) {
			if (uid > this.lastUid) this.lastUid = uid;
			const fetched = await client.fetchOne(uid, { source: true }, { uid: true });
			if (!fetched || !fetched.source) continue;
			const parsed = await simpleParser(fetched.source);
			const from = parsed.from?.value?.[0]?.address?.trim() ?? "";
			if (!from) continue;
			const body = stripQuotedEmailHistory(parsed.text ?? "");
			const images: ImageBlock[] = [];
			const files: InboundFile[] = [];
			for (const att of parsed.attachments ?? []) {
				if (!Buffer.isBuffer(att.content)) continue;
				if (att.contentType?.toLowerCase().startsWith("image/")) {
					try {
						images.push(
							bufferToImageBlock(att.content, {
								name: att.filename || "email-image.png",
								fallbackMimeType: att.contentType,
							}),
						);
					} catch {
						// 忽略超限或损坏的图片附件
					}
				} else if (att.content.byteLength > 0) {
					files.push({
						name: sanitizeFileName(att.filename || "email-attachment.bin"),
						bytes: att.content,
						mimeType: att.contentType,
					});
				}
			}
			if (!body && images.length === 0 && files.length === 0) continue;
			const refs = Array.isArray(parsed.references)
				? parsed.references
				: typeof parsed.references === "string"
					? [parsed.references]
					: [];
			const threadKey = resolveEmailThreadKey({
				messageId: parsed.messageId,
				inReplyTo: parsed.inReplyTo,
				references: refs,
				from,
			});
			this.threads.set(threadKey, {
				to: from,
				subject: parsed.subject?.trim() || "(No subject)",
				messageId: parsed.messageId,
				references: [...refs, ...(parsed.messageId ? [parsed.messageId] : [])],
			});
			const inbound: InboundMessage = {
				botId: this.opts.botId,
				channel: "email",
				chatId: threadKey,
				senderId: from,
				messageId: parsed.messageId || String(uid),
				text: body,
				...(images.length > 0 ? { images } : {}),
				...(files.length > 0 ? { files } : {}),
				timestamp: parsed.date?.getTime() ?? Date.now(),
			};
			void Promise.resolve(this.opts.onMessage(inbound)).catch(() => undefined);
		}
	}
}

/**
 * 新接入渠道的协议纯函数单测：WeCom-App、Slack、Telegram、Discord、Matrix、iMessage、Email。
 */
import { describe, expect, it } from "vitest";
import { bufferToImageBlock, detectImageMimeType, extractLocalImagePaths } from "../image-utils.ts";
import { stripDiscordBotMention } from "./discord-gateway.ts";
import { resolveEmailThreadKey, stripQuotedEmailHistory } from "./email-imap-smtp.ts";
import { decodeAttributedBodyText, IMESSAGE_BOT_REPLY_PREFIX, normalizeIMessageRow } from "./imessage-macos.ts";
import { validateMatrixHomeserver } from "./matrix-sync.ts";
import { stripSlackBotMention } from "./slack-socket.ts";
import { normalizeTelegramCommand } from "./telegram-poll.ts";
import {
	parseWecomAppPlainMessage,
	parseWecomAppXmlBody,
	splitUtf8ByBytes,
} from "./wecom-app.ts";

describe("wecom-app protocol helpers", () => {
	it("解析 XML/JSON 回调并按 UTF-8 字节安全切分", () => {
		const xml = `<xml><MsgType><![CDATA[text]]></MsgType><FromUserName><![CDATA[zhangsan]]></FromUserName><Content><![CDATA[你好]]></Content><MsgId>123</MsgId><CreateTime>1700000000</CreateTime></xml>`;
		expect(parseWecomAppXmlBody(xml).Content).toBe("你好");
		expect(parseWecomAppPlainMessage(xml)).toMatchObject({
			msgId: "123",
			chatId: "zhangsan",
			senderId: "zhangsan",
			text: "你好",
		});
		expect(
			parseWecomAppPlainMessage(
				JSON.stringify({ msgtype: "text", from: { userid: "lisi" }, text: { content: "hi" } }),
			),
		).toMatchObject({ chatId: "lisi", text: "hi" });
		const chunks = splitUtf8ByBytes("你好世界", 6);
		expect(chunks).toEqual(["你好", "世界"]);
	});

	it("支持解析企微自建应用图片回调消息（XML 与 JSON）", () => {
		const imgXml = `<xml><MsgType><![CDATA[image]]></MsgType><FromUserName><![CDATA[zhangsan]]></FromUserName><MediaId><![CDATA[MEDIA_123]]></MediaId><PicUrl><![CDATA[https://example.com/a.jpg]]></PicUrl><MsgId>456</MsgId></xml>`;
		expect(parseWecomAppPlainMessage(imgXml)).toMatchObject({
			msgId: "456",
			chatId: "zhangsan",
			text: "",
			imageMediaId: "MEDIA_123",
			imageUrl: "https://example.com/a.jpg",
		});
		expect(
			parseWecomAppPlainMessage(
				JSON.stringify({ msgtype: "image", from: { userid: "lisi" }, image: { media_id: "M_2" } }),
			),
		).toMatchObject({ chatId: "lisi", text: "", imageMediaId: "M_2" });
	});
});

describe("image-utils", () => {
	it("识别常见图片魔数、校验转换并提取本地 Markdown 图片路径", () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
		const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
		expect(detectImageMimeType(png)).toBe("image/png");
		expect(detectImageMimeType(jpg)).toBe("image/jpeg");
		expect(bufferToImageBlock(png, { name: "a.png" })).toEqual({
			type: "image",
			data: png.toString("base64"),
			mimeType: "image/png",
			name: "a.png",
		});
		expect(
			extractLocalImagePaths(
				"![a](/tmp/a.png) ![b](file:///tmp/b.jpg) ![web](https://example.com/c.png) ![rel](./sub/d.webp)",
			),
		).toEqual(["/tmp/a.png", "/tmp/b.jpg", "./sub/d.webp"]);
	});
});

describe("mention and command helpers", () => {
	it("剥离 Slack/Discord 提及与 Telegram 群命令后缀", () => {
		expect(stripSlackBotMention("<@U123> hello", "U123")).toBe("hello");
		expect(stripDiscordBotMention("<@!99999> hi", "99999")).toBe("hi");
		expect(normalizeTelegramCommand("/status@MyBot extra", "mybot")).toBe("/status extra");
	});
});

describe("matrix homeserver validation", () => {
	it("仅接受干净的 http/https 地址", () => {
		expect(validateMatrixHomeserver("https://matrix.org/")).toBe("https://matrix.org");
		expect(validateMatrixHomeserver("ftp://matrix.org")).toBeUndefined();
		expect(validateMatrixHomeserver("https://user:pass@matrix.org")).toBeUndefined();
	});
});

describe("imessage helpers", () => {
	it("解码 attributedBody NSString 并过滤机器人回声", () => {
		const payload = Buffer.from("你好iMessage", "utf8");
		const blob = Buffer.concat([
			Buffer.from("streamtypedNSString", "utf8"),
			Buffer.from([0x2b, payload.length]),
			payload,
		]);
		expect(decodeAttributedBodyText(blob.toString("hex"))).toBe("你好iMessage");
		expect(
			normalizeIMessageRow({
				rowid: 2,
				guid: "g1",
				chatGuid: "iMessage;-;+86138",
				sender: "+86138",
				attributedBodyHex: blob.toString("hex"),
				isFromMe: 0,
			})?.text,
		).toBe("你好iMessage");
		expect(
			normalizeIMessageRow({
				rowid: 3,
				guid: "g2",
				chatGuid: "iMessage;-;+86138",
				sender: "+86138",
				text: `${IMESSAGE_BOT_REPLY_PREFIX}echo`,
				isFromMe: 0,
			}),
		).toBeUndefined();
	});
});

describe("email helpers", () => {
	it("剥离引用历史并归一化线程键", () => {
		const text = "请帮我看下这个报错\n\nOn Mon, Jan 1, 2026 Alice wrote:\n> old text";
		expect(stripQuotedEmailHistory(text)).toBe("请帮我看下这个报错");
		expect(
			resolveEmailThreadKey({
				messageId: "<m2@x>",
				inReplyTo: "<m1@x>",
				references: ["<root@x>", "<m1@x>"],
				from: "alice@example.com",
			}),
		).toBe("<root@x>");
	});
});

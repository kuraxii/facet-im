/**
 * 微信 iLink Bot 协议纯逻辑与扫码/消息解析单测。
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	decryptWeixinMedia,
	downloadWeixinFiles,
	downloadWeixinImages,
	encryptWeixinMedia,
	extractWeixinFileItems,
	extractWeixinImageItems,
	extractWeixinMessageText,
	extractWeixinReplyQuote,
	orderWeixinMessages,
	parseWeixinImageAesKey,
	pollWeixinQrStatus,
	startWeixinQrLogin,
	WeixinIlinkAdapter,
} from "./weixin-ilink.ts";

/** 最小合法 PNG 魔数字节序列（仅用于加解密与 MIME 识别测试）。 */
const SAMPLE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe("weixin-ilink", () => {
	it("startWeixinQrLogin 返回本地 SVG 二维码与轮询 token", async () => {
		const mockFetch = vi.fn(async () =>
			new Response(
				JSON.stringify({
					qrcode: "qr-tok-1",
					qrcode_img_content: "https://ilink.example/login?t=1",
				}),
				{ status: 200 },
			),
		);
		const result = await startWeixinQrLogin("https://ilink.example", mockFetch as typeof fetch);
		expect(result.qrcode).toBe("qr-tok-1");
		expect(result.qrSvg).toContain("<svg");
	});

	it("pollWeixinQrStatus 正确映射 confirmed 状态", async () => {
		const mockFetch = vi.fn(async () =>
			new Response(
				JSON.stringify({
					status: "confirmed",
					bot_token: "tok-secret",
					ilink_bot_id: "bot.im.wechat",
					baseurl: "https://ilink-alt.example/",
				}),
				{ status: 200 },
			),
		);
		const status = await pollWeixinQrStatus("qr-tok-1", "https://ilink.example", mockFetch as typeof fetch);
		expect(status).toEqual({
			status: "confirmed",
			botToken: "tok-secret",
			ilinkBotId: "bot.im.wechat",
			baseUrl: "https://ilink-alt.example",
		});
	});

	it("extractWeixinMessageText 提取 type=1 文本块并忽略其他类型", () => {
		expect(
			extractWeixinMessageText([
				{ type: 2, image_item: {} },
				{ type: 1, text_item: { text: "第一行" } },
				{ type: 1, text_item: { text: "第二行" } },
			]),
		).toBe("第一行\n第二行");
	});

	it("sendText 携带 context_token 调用 sendmessage", async () => {
		let capturedBody = "";
		const mockFetch = vi.fn(async (_url, init) => {
			capturedBody = String(init?.body ?? "");
			return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
		});
		const adapter = new WeixinIlinkAdapter({
			botId: "wx-1",
			botToken: "tok-1",
			onMessage: () => {},
			fetchFn: mockFetch as typeof fetch,
		});
		await adapter.sendText("u1@im.wechat", "收到", { contextToken: "ctx-xyz" });
		const parsed = JSON.parse(capturedBody) as { msg: { to_user_id: string; context_token: string; item_list: Array<{ text_item: { text: string } }> } };
		expect(parsed.msg.to_user_id).toBe("u1@im.wechat");
		expect(parsed.msg.context_token).toBe("ctx-xyz");
		expect(parsed.msg.item_list[0]?.text_item.text).toBe("收到");
	});

	it("parseWeixinImageAesKey 同时兼容 hex 与 base64 两种密钥格式", () => {
		const rawKey = randomBytes(16);
		const hexKey = rawKey.toString("hex");
		expect(parseWeixinImageAesKey({ aeskey: hexKey })).toEqual(rawKey);
		expect(parseWeixinImageAesKey({ media: { aes_key: rawKey.toString("base64") } })).toEqual(rawKey);
		expect(
			parseWeixinImageAesKey({ media: { aes_key: Buffer.from(hexKey, "ascii").toString("base64") } }),
		).toEqual(rawKey);
	});

	it("downloadWeixinImages 下载并 AES-128-ECB 解密入站图片", async () => {
		const aesKey = randomBytes(16);
		const ciphertext = encryptWeixinMedia(SAMPLE_PNG, aesKey);
		const mockFetch = vi.fn(async (url: string | URL) => {
			expect(String(url)).toBe("https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=enc-q");
			return new Response(new Uint8Array(ciphertext), { status: 200 });
		});

		const items = extractWeixinImageItems([
			{
				type: 2,
				image_item: {
					aeskey: aesKey.toString("hex"),
					media: { encrypt_query_param: "enc-q" },
				},
			},
		]);
		const images = await downloadWeixinImages(items, mockFetch as typeof fetch);
		expect(images).toEqual([
			{
				type: "image",
				data: SAMPLE_PNG.toString("base64"),
				mimeType: "image/png",
				name: "weixin-image-1.png",
			},
		]);
	});

	it("sendImage 按 getuploadurl -> CDN 加密上传 -> sendmessage(type=2) 发送图片", async () => {
		let uploadAesHex = "";
		let uploadedCiphertext: Buffer | undefined;
		let sentBody: unknown;

		const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
			const href = String(url);
			if (href.endsWith("/ilink/bot/getuploadurl")) {
				const req = JSON.parse(String(init?.body ?? "{}")) as {
					media_type: number;
					aeskey: string;
					rawsize: number;
					filesize: number;
				};
				expect(req.media_type).toBe(1);
				expect(req.rawsize).toBe(SAMPLE_PNG.byteLength);
				uploadAesHex = req.aeskey;
				return new Response(JSON.stringify({ ret: 0, upload_param: "up-param-1" }), { status: 200 });
			}
			if (href.startsWith("https://novac2c.cdn.weixin.qq.com/c2c/upload?")) {
				uploadedCiphertext = Buffer.from(init?.body as Uint8Array);
				return new Response(null, {
					status: 200,
					headers: { "x-encrypted-param": "dl-param-xyz" },
				});
			}
			if (href.endsWith("/ilink/bot/sendmessage")) {
				sentBody = JSON.parse(String(init?.body ?? "{}"));
				return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
			}
			throw new Error(`unexpected fetch: ${href}`);
		});

		const adapter = new WeixinIlinkAdapter({
			botId: "wx-1",
			botToken: "tok-1",
			onMessage: () => {},
			fetchFn: mockFetch as typeof fetch,
		});
		await adapter.sendImage(
			"u1@im.wechat",
			{ bytes: SAMPLE_PNG, mimeType: "image/png", fileName: "shot.png" },
			{ contextToken: "ctx-img" },
		);

		expect(uploadedCiphertext).toBeDefined();
		expect(decryptWeixinMedia(uploadedCiphertext as Buffer, Buffer.from(uploadAesHex, "hex"))).toEqual(SAMPLE_PNG);
		const msg = (sentBody as {
			msg: {
				to_user_id: string;
				context_token: string;
				item_list: Array<{
					type: number;
					image_item: { media: { encrypt_query_param: string; aes_key: string; encrypt_type: number }; mid_size: number };
				}>;
			};
		}).msg;
		expect(msg.to_user_id).toBe("u1@im.wechat");
		expect(msg.context_token).toBe("ctx-img");
		expect(msg.item_list[0]?.type).toBe(2);
		expect(msg.item_list[0]?.image_item.media.encrypt_query_param).toBe("dl-param-xyz");
		expect(msg.item_list[0]?.image_item.media.encrypt_type).toBe(1);
		expect(Buffer.from(msg.item_list[0]?.image_item.media.aes_key ?? "", "base64").toString("utf8")).toBe(uploadAesHex);
	});

	it("extractWeixinReplyQuote、orderWeixinMessages 与 downloadWeixinFiles 正常工作", async () => {
		expect(
			extractWeixinReplyQuote([
				{ type: 1, text_item: { text: "回复" }, ref_msg: { message_item: { type: 1, text_item: { text: "原话" } } } },
			]),
		).toBe("原话");
		expect(orderWeixinMessages([{ seq: 3 }, { seq: 1 }, { seq: 2 }]).map((m) => m.seq)).toEqual([1, 2, 3]);

		const aesKey = randomBytes(16);
		const plain = Buffer.from("hello-pdf-content");
		const cipher = encryptWeixinMedia(plain, aesKey);
		const mockFetch = vi.fn(async () => new Response(new Uint8Array(cipher), { status: 200 }));
		const items = extractWeixinFileItems([
			{
				type: 4,
				file_item: {
					file_name: "notes.txt",
					aeskey: aesKey.toString("hex"),
					media: { encrypt_query_param: "q-file" },
				},
			},
		]);
		const files = await downloadWeixinFiles(items, mockFetch as typeof fetch);
		expect(files).toEqual([{ name: "notes.txt", bytes: plain }]);
	});
});

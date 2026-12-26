/**
 * 微信 iLink Bot 协议纯逻辑与扫码/消息解析单测。
 */
import { describe, expect, it, vi } from "vitest";
import {
	extractWeixinMessageText,
	pollWeixinQrStatus,
	startWeixinQrLogin,
	WeixinIlinkAdapter,
} from "./weixin-ilink.ts";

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
});

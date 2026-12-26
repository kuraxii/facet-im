/**
 * `facet-im` 13 渠道声明式原生视图构造器单测。
 */
import { describe, expect, it } from "vitest";
import { CHANNEL_CATALOG } from "./channels/catalog.ts";
import type { BotRuntimeView } from "./types.ts";
import { buildImViewDocument } from "./view.ts";

function makeBot(overrides: Partial<BotRuntimeView> = {}): BotRuntimeView {
	return {
		id: "wx-1",
		channel: "weixin",
		name: "微信机器人",
		enabled: true,
		accountLabel: "bot-01",
		createdAt: 1,
		status: "online",
		sessionCount: 1,
		...overrides,
	};
}

describe("buildImViewDocument", () => {
	it("全部 13 个渠道均可渲染出合法导航、顶栏操作与空态", () => {
		for (const spec of CHANNEL_CATALOG) {
			const doc = buildImViewDocument({
				navId: spec.id,
				bots: [],
				expandedSessionBotIds: new Set(),
				listBindings: () => [],
			});
			const nav = doc.nav as Array<{ id: string }>;
			expect(nav).toHaveLength(13);
			expect(doc.activeNavId).toBe(spec.id);
			const blocks = doc.blocks as Array<Record<string, unknown>>;
			expect(blocks[0]?.type).toBe("empty");
			const actions = doc.headerActions as Array<Record<string, unknown>>;
			if (spec.authMode === "form") {
				expect(actions[0]?.openModal).toBeDefined();
			} else {
				expect(actions[0]?.rpc).toBeDefined();
			}
		}
	});

	it("微信与 WhatsApp 扫码中输出 qr 区块与自动轮询，企微自建应用显示回调只读行", () => {
		const wxDoc = buildImViewDocument({
			navId: "weixin",
			bots: [makeBot()],
			activeWeixinQr: { qrcode: "q-123", qrSvg: "<svg></svg>", status: "wait" },
			expandedSessionBotIds: new Set(["wx-1"]),
			listBindings: () => [
				{
					botId: "wx-1",
					chatId: "c-1",
					title: "测试会话",
					sessionFile: "/tmp/c1.jsonl",
					updatedAt: 1,
				},
			],
		});
		expect(wxDoc.pollIntervalMs).toBe(2000);
		expect(wxDoc.pollRpc).toEqual({ method: "weixin.qrPoll", params: { qrcode: "q-123" } });

		const waDoc = buildImViewDocument({
			navId: "whatsapp",
			bots: [],
			activeWhatsAppQr: { qrcode: "wa-1", qrSvg: "<svg></svg>", status: "wait" },
			expandedSessionBotIds: new Set(),
			listBindings: () => [],
		});
		expect(waDoc.pollIntervalMs).toBe(2000);
		expect((waDoc.blocks as Array<Record<string, unknown>>)[0]?.type).toBe("qr");

		const wecomAppDoc = buildImViewDocument({
			navId: "wecom-app",
			bots: [
				makeBot({
					id: "wa-app-1",
					channel: "wecom-app",
					name: "自建应用",
					channelConfig: {
						callbackHost: "127.0.0.1",
						callbackPort: "30987",
						callbackSecret: "sec123",
					},
				}),
			],
			expandedSessionBotIds: new Set(),
			listBindings: () => [],
		});
		const card = (wecomAppDoc.blocks as Array<{ rows: Array<{ kind: string; value?: string }> }>)[0];
		expect(card?.rows.some((r) => r.kind === "readonly" && r.value?.includes("/wecom-app-callback/wa-app-1/sec123"))).toBe(
			true,
		);
	});
});

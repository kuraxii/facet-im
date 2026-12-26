/**
 * `facet-im` 声明式原生视图构造器单测。
 */
import { describe, expect, it } from "vitest";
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
	it("无机器人时返回居中空态，飞书页提供原生弹窗动作", () => {
		const doc = buildImViewDocument({
			navId: "feishu",
			bots: [],
			expandedSessionBotIds: new Set(),
			listBindings: () => [],
		});
		expect(doc.activeNavId).toBe("feishu");
		const blocks = doc.blocks as Array<Record<string, unknown>>;
		expect(blocks).toHaveLength(1);
		expect(blocks[0]?.type).toBe("empty");
		const actions = doc.headerActions as Array<Record<string, unknown>>;
		expect(actions[0]?.openModal).toBeDefined();
	});

	it("微信扫码中输出 qr 区块与自动轮询参数，已展开会话输出 subList", () => {
		const doc = buildImViewDocument({
			navId: "weixin",
			bots: [makeBot()],
			activeQr: { qrcode: "q-123", qrSvg: "<svg></svg>", status: "wait" },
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
		expect(doc.pollIntervalMs).toBe(2000);
		expect(doc.pollRpc).toEqual({ method: "weixin.qrPoll", params: { qrcode: "q-123" } });
		const blocks = doc.blocks as Array<Record<string, unknown>>;
		expect(blocks[0]?.type).toBe("qr");
		expect(blocks[1]?.type).toBe("card");
		expect(blocks[1]?.subList).toBeDefined();
	});
});

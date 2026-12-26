/**
 * 13 渠道元数据目录与凭据键规范单测。
 */
import { describe, expect, it } from "vitest";
import { botSecretKey, CHANNEL_CATALOG, getChannelSpec } from "./catalog.ts";

const EXPECTED_CHANNELS = [
	"weixin",
	"feishu",
	"dingtalk",
	"wecom",
	"wecom-app",
	"qq",
	"slack",
	"telegram",
	"discord",
	"whatsapp",
	"matrix",
	"imessage",
	"email",
];

describe("CHANNEL_CATALOG", () => {
	it("完整包含 dsh-im 全部 13 个渠道且 ID 唯一", () => {
		const ids = CHANNEL_CATALOG.map((item) => item.id);
		expect(ids).toEqual(EXPECTED_CHANNELS);
		expect(new Set(ids).size).toBe(13);
		for (const spec of CHANNEL_CATALOG) {
			expect(spec.maxChunkChars).toBeGreaterThan(0);
			expect(getChannelSpec(spec.id)?.label).toBe(spec.label);
		}
	});

	it("凭据键兼容旧微信与飞书格式，其余渠道按统一规则隔离", () => {
		expect(botSecretKey("weixin", "wx-1", "token")).toBe("weixin:wx-1:token");
		expect(botSecretKey("feishu", "fs-1", "appSecret")).toBe("feishu:fs-1:secret");
		expect(botSecretKey("dingtalk", "dt-1", "clientSecret")).toBe("dingtalk:dt-1:clientSecret");
		expect(botSecretKey("wecom-app", "wa-1", "encodingAESKey")).toBe("wecom-app:wa-1:encodingAESKey");
	});
});

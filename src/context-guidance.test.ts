/**
 * IM 上下文增强与引导提示词模块单测。
 */
import { describe, expect, it } from "vitest";
import {
	buildDefaultImGuidance,
	renderImSourceBlock,
	renderReplyQuoteBlock,
	resolveEffectiveGuidance,
	SessionGuidanceTracker,
} from "./context-guidance.ts";

describe("context-guidance", () => {
	it("默认引导词包含渠道说明与图片/文件 Markdown 回发约定", () => {
		const guidance = buildDefaultImGuidance("weixin", true);
		expect(guidance).toContain("微信");
		expect(guidance).toContain("![说明](/绝对路径/xxx.png)");
		expect(guidance).toContain("[文件名](/绝对路径/xxx.pdf)");
	});

	it("支持追加自定义引导词或在 disabled 时关闭注入", () => {
		const merged = resolveEffectiveGuidance("feishu", true, {
			enabled: true,
			guidance: "回复不要超过三行。",
		});
		expect(merged).toContain("飞书");
		expect(merged).toContain("回复不要超过三行。");
		expect(resolveEffectiveGuidance("feishu", true, { enabled: false })).toBe("");
	});

	it("渲染受控的 <im_source> 与 <im_reply_to> 并清洗控制字符", () => {
		const source = renderImSourceBlock({
			channel: "weixin",
			senderId: "u1\u0007\u202e",
			chatId: "u1",
			botId: "wx-1",
			timestamp: Date.UTC(2026, 0, 1, 0, 0, 0),
		});
		expect(source).toContain("<im_source>");
		expect(source).toContain('"channel":"weixin"');
		expect(source).toContain('"senderId":"u1"');
		expect(source).toContain('"sentAt":"2026-01-01T00:00:00.000Z"');
		expect(renderReplyQuoteBlock("  原消息  ")).toBe("<im_reply_to>\n原消息\n</im_reply_to>");
	});

	it("SessionGuidanceTracker 同一会话相同引导词只注入一次，变更后重新注入", () => {
		const tracker = new SessionGuidanceTracker();
		expect(tracker.consumeIfChanged("s1", "规则A")).toBe("<im_guidance>\n规则A\n</im_guidance>");
		expect(tracker.consumeIfChanged("s1", "规则A")).toBeUndefined();
		expect(tracker.consumeIfChanged("s1", "规则B")).toBe("<im_guidance>\n规则B\n</im_guidance>");
		tracker.forget("s1");
		expect(tracker.consumeIfChanged("s1", "规则B")).toBe("<im_guidance>\n规则B\n</im_guidance>");
	});
});

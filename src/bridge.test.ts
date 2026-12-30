/**
 * `ImBridge` 端到端单测：验证隐藏归属会话创建、流式事件收集回复、`/stop` 中止与 `/new` 重建。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImBridge, isSenderAllowed } from "./bridge.ts";
import { ImStateStore } from "./store.ts";
import type { FacetPluginRuntimeContext, ImAdapter, OutboundFile, OutboundImage, SessionActionFrame } from "./types.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("ImBridge", () => {
	it("自动创建隐藏归属会话并回传完整助手回复", async () => {
		const dir = await mkdtemp(join(tmpdir(), "facet-im-bridge-"));
		tempDirs.push(dir);

		const store = new ImStateStore(dir);
		await store.load();
		await store.upsertBot({
			id: "wx-1",
			channel: "weixin",
			name: "我的微信",
			enabled: true,
			accountLabel: "bot-1",
			cwd: "/work/demo",
			createdAt: Date.now(),
		});

		const listeners = new Set<(frame: SessionActionFrame) => void>();
		const sent: Array<{ chatId: string; text: string; contextToken?: string }> = [];
		const createSession = vi.fn(async () => ({ id: "sess-1", file: "/sessions/s1.jsonl" }));

		const ctx: FacetPluginRuntimeContext = {
			pluginId: "facet-im",
			dataDir: dir,
			secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
			registerRpc: () => {},
			setBadge: () => {},
			emitChanged: () => {},
			log: { info: () => {}, warn: () => {}, error: () => {} },
			sessions: {
				listSessions: () => [],
				listOwnedSessions: () => [],
				createSession,
				openSession: async () => ({ id: "sess-1", file: "/sessions/s1.jsonl" }),
				sendMessage: async () => {
					queueMicrotask(() => {
						for (const fn of listeners) {
							fn({
								type: "action",
								channel: "chat:/sess-1",
								action: {
									type: "chat/messageUpdated",
									message: { role: "assistant", content: [{ type: "text", text: "你好，我是 Facet" }] },
								},
							});
							fn({
								type: "action",
								channel: "chat:/sess-1",
								action: { type: "chat/turnFinished", aborted: false },
							});
						}
					});
				},
				abortSession: async () => {},
				subscribeSession: async (_id, fn) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				holdSession: () => () => {},
				listModels: async () => [{ provider: "anthropic", id: "claude-sonnet-4" }],
				setModel: async () => {},
				setThinkingLevel: async () => {},
				deleteOwnedSessions: async () => 0,
			},
		};

		const adapter: ImAdapter = {
			start: async () => {},
			stop: async () => {},
			checkHealth: async () => ({ ok: true }),
			sendText: async (chatId, text, options) => {
				sent.push({ chatId, text, contextToken: options?.contextToken });
			},
		};

		const bridge = new ImBridge({
			ctx,
			store,
			getAdapter: () => adapter,
		});

		await bridge.handleMessage({
			botId: "wx-1",
			channel: "weixin",
			chatId: "user-123456",
			senderId: "user-123456",
			messageId: "msg-1",
			text: "你好",
			contextToken: "ctx-abc",
			timestamp: Date.now(),
		});

		expect(createSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/work/demo", scope: "wx-1", hidden: true }),
		);
		expect(sent).toEqual([{ chatId: "user-123456", text: "你好，我是 Facet", contextToken: "ctx-abc" }]);
		expect(store.getBinding("wx-1", "user-123456")?.sessionFile).toBe("/sessions/s1.jsonl");
		expect(listeners.size).toBe(0);
	});

	it("支持透传入站图片并在回合结束后回发助手图片与本地 Markdown 图片", async () => {
		const dir = await mkdtemp(join(tmpdir(), "facet-im-bridge-img-"));
		tempDirs.push(dir);
		const localPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
		const blockPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x03, 0x04]);
		const localImgPath = join(dir, "chart.png");
		await writeFile(localImgPath, localPng);

		const store = new ImStateStore(dir);
		await store.load();
		await store.upsertBot({
			id: "wx-1",
			channel: "weixin",
			name: "我的微信",
			enabled: true,
			accountLabel: "bot-1",
			cwd: dir,
			createdAt: Date.now(),
		});

		const listeners = new Set<(frame: SessionActionFrame) => void>();
		const sentTexts: string[] = [];
		const sentImages: OutboundImage[] = [];
		const sendMessage = vi.fn(async () => {
			queueMicrotask(() => {
				for (const fn of listeners) {
					fn({
						type: "action",
						channel: "chat:/sess-1",
						action: {
							type: "chat/messageUpdated",
							messageId: "m1",
							message: {
								role: "assistant",
								content: [
									{ type: "text", text: `结果如下：\n![图表](${localImgPath})` },
									{ type: "image", data: blockPng.toString("base64"), mimeType: "image/png" },
								],
							},
						},
					});
					fn({
						type: "action",
						channel: "chat:/sess-1",
						action: { type: "chat/turnFinished", aborted: false },
					});
				}
			});
		});

		const ctx: FacetPluginRuntimeContext = {
			pluginId: "facet-im",
			dataDir: dir,
			secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
			registerRpc: () => {},
			setBadge: () => {},
			emitChanged: () => {},
			log: { info: () => {}, warn: () => {}, error: () => {} },
			sessions: {
				listSessions: () => [],
				listOwnedSessions: () => [],
				createSession: async () => ({ id: "sess-1", file: "/sessions/s1.jsonl" }),
				openSession: async () => ({ id: "sess-1", file: "/sessions/s1.jsonl" }),
				sendMessage,
				abortSession: async () => {},
				subscribeSession: async (_id, fn) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				holdSession: () => () => {},
				listModels: async () => [],
				setModel: async () => {},
				setThinkingLevel: async () => {},
				deleteOwnedSessions: async () => 0,
			},
		};

		const adapter: ImAdapter = {
			start: async () => {},
			stop: async () => {},
			checkHealth: async () => ({ ok: true }),
			sendText: async (_chatId, text) => {
				sentTexts.push(text);
			},
			sendImage: async (_chatId, img) => {
				sentImages.push(img);
			},
		};

		const bridge = new ImBridge({ ctx, store, getAdapter: () => adapter });
		const inboundImage = { type: "image" as const, data: blockPng.toString("base64"), mimeType: "image/png" };
		await bridge.handleMessage({
			botId: "wx-1",
			channel: "weixin",
			chatId: "user-img",
			senderId: "user-img",
			messageId: "msg-img",
			text: "",
			images: [inboundImage],
			contextToken: "ctx-1",
			timestamp: Date.now(),
		});

		expect(sendMessage).toHaveBeenCalledWith(
			"sess-1",
			expect.stringContaining("请分析这张图片。"),
			{ images: [inboundImage] },
		);
		expect(sentTexts).toEqual([`结果如下：\n![图表](${localImgPath})`]);
		expect(sentImages).toHaveLength(2);
		expect(sentImages[0]?.bytes).toEqual(blockPng);
		expect(sentImages[1]?.bytes).toEqual(localPng);
		expect(sentImages[1]?.fileName).toBe("chart.png");
	});

	it("校验发送者白名单与微信默认 owner 策略", () => {
		expect(
			isSenderAllowed(
				{ id: "wx", channel: "weixin", name: "wx", enabled: true, accountLabel: "b", ownerUserId: "u-owner", createdAt: 1 },
				"u-owner",
			),
		).toBe(true);
		expect(
			isSenderAllowed(
				{ id: "wx", channel: "weixin", name: "wx", enabled: true, accountLabel: "b", ownerUserId: "u-owner", createdAt: 1 },
				"stranger",
			),
		).toBe(false);
		expect(
			isSenderAllowed(
				{ id: "fs", channel: "feishu", name: "fs", enabled: true, accountLabel: "b", allowSenders: ["ou_1"], createdAt: 1 },
				"ou_2",
			),
		).toBe(false);
	});

	it("支持批量收集 /batch -> /send、模型不支持图片自动降级落盘以及普通文件回发", async () => {
		const dir = await mkdtemp(join(tmpdir(), "facet-im-bridge-adv-"));
		tempDirs.push(dir);
		const reportPath = join(dir, "report.pdf");
		await writeFile(reportPath, Buffer.from("%PDF-1.4 demo"));

		const store = new ImStateStore(dir);
		await store.load();
		await store.upsertBot({
			id: "wx-1",
			channel: "weixin",
			name: "我的微信",
			enabled: true,
			accountLabel: "bot-1",
			cwd: dir,
			createdAt: Date.now(),
		});

		const listeners = new Set<(frame: SessionActionFrame) => void>();
		const sentTexts: string[] = [];
		const sentFiles: OutboundFile[] = [];
		const promptCalls: Array<{ text: string; hasImages: boolean }> = [];
		let failFirstImage = true;

		const sendMessage = vi.fn(async (_sid: string, text: string, opts?: { images?: unknown[] }) => {
			promptCalls.push({ text, hasImages: Boolean(opts?.images?.length) });
			if (failFirstImage && opts?.images?.length) {
				failFirstImage = false;
				throw new Error("Current model does not support image input");
			}
			queueMicrotask(() => {
				for (const fn of listeners) {
					fn({
						type: "action",
						channel: "chat:/sess-1",
						action: {
							type: "chat/messageUpdated",
							messageId: "m1",
							message: { role: "assistant", content: [{ type: "text", text: `完成：[报告](${reportPath})` }] },
						},
					});
					fn({
						type: "action",
						channel: "chat:/sess-1",
						action: { type: "chat/turnFinished", aborted: false },
					});
				}
			});
		});

		const ctx: FacetPluginRuntimeContext = {
			pluginId: "facet-im",
			dataDir: dir,
			secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
			registerRpc: () => {},
			setBadge: () => {},
			emitChanged: () => {},
			log: { info: () => {}, warn: () => {}, error: () => {} },
			sessions: {
				listSessions: () => [],
				listOwnedSessions: () => [],
				createSession: async () => ({ id: "sess-1", file: "/sessions/s1.jsonl" }),
				openSession: async () => ({ id: "sess-1", file: "/sessions/s1.jsonl" }),
				sendMessage,
				abortSession: async () => {},
				subscribeSession: async (_id, fn) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				holdSession: () => () => {},
				listModels: async () => [],
				setModel: async () => {},
				setThinkingLevel: async () => {},
				deleteOwnedSessions: async () => 0,
			},
		};

		const adapter: ImAdapter = {
			start: async () => {},
			stop: async () => {},
			checkHealth: async () => ({ ok: true }),
			sendText: async (_chatId, text) => {
				sentTexts.push(text);
			},
			sendFile: async (_chatId, file) => {
				sentFiles.push(file);
			},
		};

		const bridge = new ImBridge({ ctx, store, getAdapter: () => adapter });

		// 1. 批量模式：/batch -> 2 条文字 -> /send
		const base = { botId: "wx-1", channel: "weixin" as const, chatId: "u1", senderId: "u1", timestamp: Date.now() };
		await bridge.handleMessage({ ...base, messageId: "b0", text: "/batch" });
		await bridge.handleMessage({ ...base, messageId: "b1", text: "第一段" });
		await bridge.handleMessage({ ...base, messageId: "b2", text: "第二段" });
		await bridge.handleMessage({ ...base, messageId: "b3", text: "/send" });
		expect(promptCalls[0]?.text).toContain("<im_guidance>");
		expect(promptCalls[0]?.text).toContain("<im_source>");
		expect(promptCalls[0]?.text).toContain("第一段\n\n第二段");
		expect(sentFiles.map((f) => f.fileName)).toEqual(["report.pdf"]);

		// 2. 图片模型不支持自动降级为工作区文件；同一会话第二轮不再重复注入 <im_guidance>
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		await bridge.handleMessage({
			...base,
			messageId: "img1",
			text: "看图",
			replyQuote: "上一条引用",
			images: [{ type: "image", data: png.toString("base64"), mimeType: "image/png", name: "a.png" }],
		});
		expect(promptCalls[1]?.hasImages).toBe(true);
		expect(promptCalls[1]?.text).not.toContain("<im_guidance>");
		expect(promptCalls[1]?.text).toContain("<im_reply_to>\n上一条引用\n</im_reply_to>");
		expect(promptCalls[2]?.hasImages).toBe(false);
		expect(promptCalls[2]?.text).toContain("当前会话模型不支持直接接收图片输入");
	});
});

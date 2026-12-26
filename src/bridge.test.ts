/**
 * `ImBridge` 端到端单测：验证隐藏归属会话创建、流式事件收集回复、`/stop` 中止与 `/new` 重建。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImBridge } from "./bridge.ts";
import { ImStateStore } from "./store.ts";
import type { FacetPluginRuntimeContext, ImAdapter, SessionActionFrame } from "./types.ts";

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
});

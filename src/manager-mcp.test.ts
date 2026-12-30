import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImManager } from "./manager.ts";
import type { FacetPluginRuntimeContext, PluginMcpToolDefinition } from "./types.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeContext(withMcp: boolean): {
	ctx: FacetPluginRuntimeContext;
	mcpTools: Map<string, PluginMcpToolDefinition>;
} {
	const dataDir = mkdtempSync(join(tmpdir(), "facet-im-mcp-"));
	tempDirs.push(dataDir);
	const mcpTools = new Map<string, PluginMcpToolDefinition>();
	const ctx: FacetPluginRuntimeContext = {
		pluginId: "facet-im",
		dataDir,
		secrets: {
			get: async () => undefined,
			set: async () => {},
			delete: async () => {},
		},
		registerRpc: () => {},
		...(withMcp
			? {
					registerMcpTool: (tool: PluginMcpToolDefinition) => {
						mcpTools.set(tool.name, tool);
						return () => {
							mcpTools.delete(tool.name);
						};
					},
				}
			: {}),
		setBadge: () => {},
		emitChanged: () => {},
		log: { info: () => {}, warn: () => {}, error: () => {} },
		sessions: {
			listSessions: () => [],
			listOwnedSessions: () => [],
			createSession: async () => ({ id: "s1" }),
			openSession: async () => ({ id: "s1" }),
			sendMessage: async () => {},
			abortSession: async () => {},
			subscribeSession: async () => () => {},
			holdSession: () => () => {},
			listModels: async () => [],
			setModel: async () => {},
			setThinkingLevel: async () => {},
			deleteOwnedSessions: async () => 0,
		},
	};
	return { ctx, mcpTools };
}

describe("ImPluginManager MCP bridge", () => {
	it("registers list_channels and send_message as automation-safe MCP tools", async () => {
		const { ctx, mcpTools } = makeContext(true);
		const manager = new ImManager(ctx);
		await manager.start();

		const listTool = mcpTools.get("list_channels");
		const sendTool = mcpTools.get("send_message");
		expect(listTool?.allowInAutomation).toBe(true);
		expect(listTool?.annotations?.readOnlyHint).toBe(true);
		expect(sendTool?.allowInAutomation).toBe(true);
		expect(sendTool?.annotations?.destructiveHint).toBe(false);

		const listed = (await listTool?.execute({})) as { channels: unknown[] };
		expect(listed.channels).toEqual([]);

		await expect(sendTool?.execute({ text: "hello" })).rejects.toThrow("当前没有运行中的 IM 渠道");
		await manager.stop();
	});

	it("starts cleanly on older hosts without registerMcpTool", async () => {
		const { ctx } = makeContext(false);
		const spy = vi.spyOn(ctx, "setBadge");
		const manager = new ImManager(ctx);
		await manager.start();
		expect(spy).toHaveBeenCalled();
		await manager.stop();
	});
});

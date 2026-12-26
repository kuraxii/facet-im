/**
 * 指令解析、助手消息提取与长文本分段单测。
 */
import { describe, expect, it } from "vitest";
import { extractAssistantText, parseImCommand, splitMessageChunks } from "./commands.ts";

describe("parseImCommand", () => {
	it("识别全部内置斜杠指令并忽略普通文本", () => {
		expect(parseImCommand("/new")).toEqual({ kind: "new" });
		expect(parseImCommand("/stop")).toEqual({ kind: "stop" });
		expect(parseImCommand("/model claude")).toEqual({ kind: "model", query: "claude" });
		expect(parseImCommand("/thinking high")).toEqual({ kind: "thinking", level: "high" });
		expect(parseImCommand("/cwd /work/repo")).toEqual({ kind: "cwd", path: "/work/repo" });
		expect(parseImCommand("/status")).toEqual({ kind: "status" });
		expect(parseImCommand("/help")).toEqual({ kind: "help" });
		expect(parseImCommand("帮我查一下代码")).toBeUndefined();
		expect(parseImCommand("/unknown")).toBeUndefined();
	});
});

describe("extractAssistantText", () => {
	it("仅提取 assistant 角色的 text 内容块", () => {
		expect(
			extractAssistantText({
				type: "action",
				channel: "chat:/s1",
				action: {
					type: "chat/messageUpdated",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", text: "ignore me" },
							{ type: "text", text: "你好" },
							{ type: "text", text: "世界" },
						],
					},
				},
			}),
		).toBe("你好世界");

		expect(
			extractAssistantText({
				type: "action",
				channel: "chat:/s1",
				action: {
					type: "chat/messageAppended",
					message: { role: "user", content: "hi" },
				},
			}),
		).toBeUndefined();
	});
});

describe("splitMessageChunks", () => {
	it("优先按换行边界切分长文本", () => {
		const text = `${"a".repeat(20)}\n${"b".repeat(20)}\n${"c".repeat(10)}`;
		const chunks = splitMessageChunks(text, 25);
		expect(chunks).toEqual(["a".repeat(20), "b".repeat(20), "c".repeat(10)]);
	});
});

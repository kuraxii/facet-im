/**
 * `facet-im` 插件后端入口。
 *
 * 导出 Facet `PluginHost` 约定的 `activate(ctx)` 与 `deactivate()` 生命周期钩子。
 */
import { ImManager } from "./manager.ts";
import type { FacetPluginRuntimeContext } from "./types.ts";

let manager: ImManager | undefined;

/** 激活插件并拉起全部已启用的 IM 机器人。 */
export async function activate(ctx: FacetPluginRuntimeContext): Promise<void> {
	manager = new ImManager(ctx);
	await manager.start();
	ctx.log.info("facet-im activated");
}

/** 停用插件并优雅关闭所有长连接与轮询。 */
export async function deactivate(): Promise<void> {
	if (manager !== undefined) {
		await manager.stop();
		manager = undefined;
	}
}

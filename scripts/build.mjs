/**
 * 构建脚本：将 `src/server.ts` 打包为自包含 ESM `dist/server.mjs`。
 *
 * `facet-im` 采用 Facet 声明式原生页面模式（`mode: "declarative"`），无需再打包或拷贝 `ui/`。
 */
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import * as esbuild from "esbuild";

const root = resolve(import.meta.dirname, "..");
const distDir = join(root, "dist");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

await esbuild.build({
	entryPoints: [join(root, "src", "server.ts")],
	outfile: join(distDir, "server.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	// 注入 require / __filename / __dirname 兼容 CJS 依赖（如 @larksuiteoapi/node-sdk）
	banner: {
		js: [
			'import { createRequire as __facetCreateRequire } from "node:module";',
			'import { dirname as __facetDirname } from "node:path";',
			'import { fileURLToPath as __facetFileURLToPath } from "node:url";',
			"const require = __facetCreateRequire(import.meta.url);",
			"const __filename = __facetFileURLToPath(import.meta.url);",
			"const __dirname = __facetDirname(__filename);",
		].join(" "),
	},
	logLevel: "info",
});

console.log("[facet-im] built dist/server.mjs");

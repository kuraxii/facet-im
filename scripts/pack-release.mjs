/**
 * Release 产物打包脚本：先执行构建，再用纯 Node POSIX ustar + gzip 生成
 * `release/facet-im-v<version>.tar.gz`（含 `facet-plugin.json`、`README.md` 与 `dist/`）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const TAR_BLOCK_SIZE = 512;
const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "facet-plugin.json"), "utf8"));
const version = String(manifest.version);
const archiveRoot = `facet-im-v${version}`;
const releaseDir = join(root, "release");
const outFile = join(releaseDir, `${archiveRoot}.tar.gz`);

// 1. 先打最新 dist/server.mjs 与 dist/wasm/
execFileSync(process.execPath, [join(root, "scripts", "build.mjs")], { cwd: root, stdio: "inherit" });

function collectFiles(dir, relPrefix, list) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		const rel = `${relPrefix}/${entry.name}`;
		if (entry.isDirectory()) {
			collectFiles(full, rel, list);
		} else if (entry.isFile()) {
			list.push({ archivePath: `${archiveRoot}/${rel}`, diskPath: full });
		}
	}
}

const files = [
	{ archivePath: `${archiveRoot}/facet-plugin.json`, diskPath: join(root, "facet-plugin.json") },
];
if (existsSync(join(root, "README.md"))) {
	files.push({ archivePath: `${archiveRoot}/README.md`, diskPath: join(root, "README.md") });
}
collectFiles(join(root, "dist"), "dist", files);

function writeOctal(buf, offset, length, value) {
	buf.write(Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0").slice(-(length - 1)), offset, length - 1, "ascii");
	buf[offset + length - 1] = 0;
}

function buildHeader(archivePath, size) {
	const header = Buffer.alloc(TAR_BLOCK_SIZE);
	const pathBytes = Buffer.from(archivePath, "utf8");
	if (pathBytes.length <= 100) {
		pathBytes.copy(header, 0);
	} else {
		const slash = archivePath.lastIndexOf("/");
		const prefix = archivePath.slice(0, slash);
		const name = archivePath.slice(slash + 1);
		Buffer.from(name, "utf8").copy(header, 0, 0, 100);
		Buffer.from(prefix, "utf8").copy(header, 345, 0, 155);
	}
	writeOctal(header, 100, 8, 0o644);
	writeOctal(header, 108, 8, 0);
	writeOctal(header, 116, 8, 0);
	writeOctal(header, 124, 12, size);
	writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
	header.fill(0x20, 148, 156);
	header.write("0", 156, 1, "ascii");
	header.write("ustar\0", 257, 6, "ascii");
	header.write("00", 263, 2, "ascii");
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) sum += header[i] ?? 0;
	header.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

const chunks = [];
for (const file of files) {
	const data = readFileSync(file.diskPath);
	chunks.push(buildHeader(file.archivePath, data.length));
	chunks.push(data);
	const pad = (TAR_BLOCK_SIZE - (data.length % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
	if (pad > 0) chunks.push(Buffer.alloc(pad));
}
chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2));

rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(releaseDir, { recursive: true });
writeFileSync(outFile, gzipSync(Buffer.concat(chunks)));
console.log(`[facet-im] packed ${outFile} (${String(files.length)} files)`);

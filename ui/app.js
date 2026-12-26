const bridge = window.facetPlugin;
const contentEl = document.getElementById("content");

let activeChannel = "weixin";
let bots = [];
let models = [];
let sessionsByBot = new Map();
let qrState = null; // { qrcode, qrSvg, status }
let qrTimer = null;
let showFeishuForm = false;

const THINKING_LEVELS = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

function escapeHtml(text) {
	return String(text ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function clearQrPoll() {
	if (qrTimer !== null) {
		clearInterval(qrTimer);
		qrTimer = null;
	}
}

async function loadAll() {
	try {
		const [state, modelList] = await Promise.all([
			bridge.call("getState"),
			bridge.listModels().catch(() => []),
		]);
		bots = state?.bots ?? [];
		models = Array.isArray(modelList) ? modelList : [];
		updateNavCounts();
		render();
	} catch (error) {
		bridge.toast(error instanceof Error ? error.message : String(error), "err");
	}
}

function updateNavCounts() {
	const wxCount = bots.filter((b) => b.channel === "weixin").length;
	const fsCount = bots.filter((b) => b.channel === "feishu").length;
	document.getElementById("count-weixin").textContent = String(wxCount);
	document.getElementById("count-feishu").textContent = String(fsCount);
	for (const btn of document.querySelectorAll(".im-nav-item")) {
		btn.classList.toggle("is-active", btn.dataset.channel === activeChannel);
	}
}

function statusDotClass(bot) {
	if (!bot.enabled) return "im-dot";
	if (bot.status === "online") return "im-dot is-online";
	if (bot.status === "connecting") return "im-dot is-connecting";
	if (bot.status === "error") return "im-dot is-error";
	return "im-dot";
}

function renderBotCard(bot) {
	const modelValue = bot.model ? `${bot.model.provider}::${bot.model.id}` : "";
	const modelOptions = [
		`<option value="">跟随主机默认</option>`,
		...models.map((m) => {
			const val = `${m.provider}::${m.id}`;
			const label = `${m.provider} / ${m.name || m.id}`;
			return `<option value="${escapeHtml(val)}" ${val === modelValue ? "selected" : ""}>${escapeHtml(label)}</option>`;
		}),
	].join("");

	const thinkingOptions = THINKING_LEVELS.map((lvl) => {
		const label = lvl === "" ? "跟随默认" : lvl;
		const selected = (bot.thinkingLevel ?? "") === lvl ? "selected" : "";
		return `<option value="${lvl}" ${selected}>${label}</option>`;
	}).join("");

	const bindings = sessionsByBot.get(bot.id);
	const sessionsHtml = Array.isArray(bindings)
		? bindings.length === 0
			? `<div class="im-mono">暂无隐藏会话</div>`
			: bindings
					.map(
						(item) => `
						<div class="im-session-item">
							<span class="im-mono">${escapeHtml(item.title)}</span>
							<button class="im-btn im-btn-ghost" data-open-session="${escapeHtml(item.sessionFile)}" type="button">打开会话</button>
						</div>`,
					)
					.join("")
		: "";

	return `
		<section class="im-card" data-bot-id="${escapeHtml(bot.id)}">
			<div class="im-card-head">
				<div class="im-card-id">
					<span class="${statusDotClass(bot)}"></span>
					<div>
						<div class="im-bot-title">${escapeHtml(bot.name)}</div>
						<div class="im-mono">${escapeHtml(bot.accountLabel)}</div>
					</div>
				</div>
				<button class="im-switch ${bot.enabled ? "is-on" : ""}" data-action="toggle" type="button" aria-label="启用或停用"></button>
			</div>

			${bot.error ? `<div class="im-error-box">${escapeHtml(bot.error)}</div>` : ""}

			<div class="im-rows">
				<div class="im-row">
					<span class="im-row-label">名称</span>
					<div class="im-row-value">
						<input class="im-input im-input-sm" data-field="name" value="${escapeHtml(bot.name)}" />
					</div>
				</div>
				<div class="im-row">
					<span class="im-row-label">默认工作目录</span>
					<div class="im-row-value">
						<span class="im-mono">${escapeHtml(bot.cwd || "宿主默认")}</span>
						<button class="im-btn" data-action="pick-cwd" type="button">选择目录</button>
					</div>
				</div>
				<div class="im-row">
					<span class="im-row-label">默认模型</span>
					<div class="im-row-value">
						<select class="im-select" data-field="model">${modelOptions}</select>
					</div>
				</div>
				<div class="im-row">
					<span class="im-row-label">思考档位</span>
					<div class="im-row-value">
						<select class="im-select" data-field="thinking">${thinkingOptions}</select>
					</div>
				</div>
			</div>

			<div class="im-actions">
				<button class="im-btn im-btn-ghost" data-action="sessions" type="button">会话 (${bot.sessionCount})</button>
				<button class="im-btn" data-action="check" type="button">检查连接</button>
				<button class="im-btn im-btn-ghost im-btn-danger" data-action="remove" type="button">移除接入</button>
			</div>

			${bindings ? `<div class="im-sessions">${sessionsHtml}</div>` : ""}
		</section>
	`;
}

function renderWeixinSection() {
	const list = bots.filter((b) => b.channel === "weixin");
	const qrHtml = qrState
		? `
			<div class="im-qr-panel">
				<div class="im-qr-box">${qrState.qrSvg}</div>
				<div class="im-mono">${qrState.status === "scaned" ? "已在手机扫码，请点击确认" : qrState.status === "expired" ? "二维码已过期，请重试" : "请用手机微信扫描二维码授权"}</div>
				<button class="im-btn im-btn-ghost" id="btn-qr-cancel" type="button">取消</button>
			</div>`
		: "";

	return `
		<div class="im-toolbar">
			<h1 class="im-toolbar-title">微信</h1>
			<button class="im-btn im-btn-primary" id="btn-wx-qr" type="button">扫码接入机器人</button>
		</div>
		${qrHtml}
		${list.length === 0 ? `<div class="im-empty">暂未接入微信机器人</div>` : list.map(renderBotCard).join("")}
	`;
}

function renderFeishuSection() {
	const list = bots.filter((b) => b.channel === "feishu");
	const formHtml = showFeishuForm
		? `
			<form class="im-card im-form" id="form-feishu">
				<div class="im-field">
					<span class="im-field-label">机器人名称</span>
					<input class="im-input" name="name" placeholder="飞书机器人" value="飞书机器人" />
				</div>
				<div class="im-form-grid">
					<div class="im-field">
						<span class="im-field-label">App ID</span>
						<input class="im-input" name="appId" placeholder="cli_xxxxxxxx" required />
					</div>
					<div class="im-field">
						<span class="im-field-label">App Secret</span>
						<input class="im-input" name="appSecret" type="password" placeholder="仅写入本机私有凭据" required />
					</div>
				</div>
				<div class="im-actions">
					<button class="im-btn im-btn-ghost" id="btn-fs-cancel" type="button">取消</button>
					<button class="im-btn im-btn-primary" type="submit">保存并连接</button>
				</div>
			</form>`
		: "";

	return `
		<div class="im-toolbar">
			<h1 class="im-toolbar-title">飞书</h1>
			<button class="im-btn im-btn-primary" id="btn-fs-add" type="button">添加飞书机器人</button>
		</div>
		${formHtml}
		${list.length === 0 ? `<div class="im-empty">暂未接入飞书机器人</div>` : list.map(renderBotCard).join("")}
	`;
}

function render() {
	contentEl.innerHTML = activeChannel === "weixin" ? renderWeixinSection() : renderFeishuSection();
	bindEvents();
}

function bindEvents() {
	document.getElementById("btn-wx-qr")?.addEventListener("click", startWeixinQr);
	document.getElementById("btn-qr-cancel")?.addEventListener("click", () => {
		clearQrPoll();
		qrState = null;
		render();
	});

	document.getElementById("btn-fs-add")?.addEventListener("click", () => {
		showFeishuForm = true;
		render();
	});
	document.getElementById("btn-fs-cancel")?.addEventListener("click", () => {
		showFeishuForm = false;
		render();
	});
	document.getElementById("form-feishu")?.addEventListener("submit", async (event) => {
		event.preventDefault();
		const form = new FormData(event.currentTarget);
		try {
			const res = await bridge.call("feishu.addBot", {
				name: String(form.get("name") ?? "").trim(),
				appId: String(form.get("appId") ?? "").trim(),
				appSecret: String(form.get("appSecret") ?? "").trim(),
			});
			bots = res.bots ?? bots;
			showFeishuForm = false;
			updateNavCounts();
			render();
			bridge.toast("飞书机器人已添加", "ok");
		} catch (error) {
			bridge.toast(error instanceof Error ? error.message : String(error), "err");
		}
	});

	for (const card of contentEl.querySelectorAll("[data-bot-id]")) {
		const botId = card.dataset.botId;
		const bot = bots.find((b) => b.id === botId);
		if (!bot) continue;

		card.querySelector('[data-action="toggle"]')?.addEventListener("click", async () => {
			try {
				const res = await bridge.call("bot.toggle", { botId, enabled: !bot.enabled });
				bots = res.bots ?? bots;
				render();
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		card.querySelector('[data-field="name"]')?.addEventListener("change", async (event) => {
			const name = event.currentTarget.value.trim();
			if (!name) return;
			try {
				const res = await bridge.call("bot.update", { botId, name });
				bots = res.bots ?? bots;
				render();
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		card.querySelector('[data-action="pick-cwd"]')?.addEventListener("click", async () => {
			const dir = await bridge.pickDirectory();
			if (!dir) return;
			try {
				const res = await bridge.call("bot.update", { botId, cwd: dir });
				bots = res.bots ?? bots;
				render();
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		card.querySelector('[data-field="model"]')?.addEventListener("change", async (event) => {
			const raw = event.currentTarget.value;
			const model = raw ? { provider: raw.split("::")[0], id: raw.split("::").slice(1).join("::") } : null;
			try {
				const res = await bridge.call("bot.update", { botId, model });
				bots = res.bots ?? bots;
				render();
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		card.querySelector('[data-field="thinking"]')?.addEventListener("change", async (event) => {
			const thinkingLevel = event.currentTarget.value || null;
			try {
				const res = await bridge.call("bot.update", { botId, thinkingLevel });
				bots = res.bots ?? bots;
				render();
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		card.querySelector('[data-action="check"]')?.addEventListener("click", async () => {
			try {
				const res = await bridge.call("bot.check", { botId });
				bots = res.bots ?? bots;
				render();
				bridge.toast(res.ok ? "连接正常" : res.detail || "连接异常", res.ok ? "ok" : "err");
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		card.querySelector('[data-action="sessions"]')?.addEventListener("click", async () => {
			if (sessionsByBot.has(botId)) {
				sessionsByBot.delete(botId);
				render();
				return;
			}
			try {
				const res = await bridge.call("bot.sessions", { botId });
				sessionsByBot.set(botId, res.sessions ?? []);
				render();
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		card.querySelector('[data-action="remove"]')?.addEventListener("click", async () => {
			const confirmed = await bridge.confirm({
				title: `移除 ${bot.name}`,
				description: "将停止机器人、删除本地凭据并清理其名下的隐藏会话。",
				confirmLabel: "移除",
				tone: "danger",
			});
			if (!confirmed) return;
			try {
				const res = await bridge.call("bot.remove", { botId });
				bots = res.bots ?? bots;
				sessionsByBot.delete(botId);
				updateNavCounts();
				render();
			} catch (error) {
				bridge.toast(error instanceof Error ? error.message : String(error), "err");
			}
		});

		for (const openBtn of card.querySelectorAll("[data-open-session]")) {
			openBtn.addEventListener("click", () => {
				const file = openBtn.dataset.openSession;
				if (file) void bridge.openSession(file);
			});
		}
	}
}

async function startWeixinQr() {
	clearQrPoll();
	try {
		const started = await bridge.call("weixin.qrStart", {});
		qrState = { qrcode: started.qrcode, qrSvg: started.qrSvg, status: "wait" };
		render();
		qrTimer = setInterval(async () => {
			if (!qrState) {
				clearQrPoll();
				return;
			}
			try {
				const res = await bridge.call("weixin.qrPoll", { qrcode: qrState.qrcode });
				if (res.status === "confirmed") {
					clearQrPoll();
					qrState = null;
					bridge.toast("微信机器人已上线", "ok");
					await loadAll();
					return;
				}
				if (res.status === "expired") {
					clearQrPoll();
					qrState.status = "expired";
					render();
					return;
				}
				if (res.status === "scaned" && qrState.status !== "scaned") {
					qrState.status = "scaned";
					render();
				}
			} catch {
				// 偶发轮询波动不打断界面
			}
		}, 2000);
	} catch (error) {
		bridge.toast(error instanceof Error ? error.message : String(error), "err");
	}
}

for (const btn of document.querySelectorAll(".im-nav-item")) {
	btn.addEventListener("click", () => {
		activeChannel = btn.dataset.channel;
		updateNavCounts();
		render();
	});
}

bridge.onEvent((event) => {
	if (event === "plugins/changed") {
		void loadAll();
	}
});

void loadAll();

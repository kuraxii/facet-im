/**
 * `facet-im` 声明式原生页面视图构造器（完整 13 渠道）。
 *
 * 输出符合 Facet `PluginViewDocument` 契约的纯 JSON 结构，由宿主原生组件直接渲染；
 * 本模块不依赖 Node I/O 或 DOM，便于直接单元测试。
 */
import { CHANNEL_CATALOG, type ChannelSpec, getChannelSpec } from "./channels/catalog.ts";
import { wecomAppCallbackPath } from "./channels/wecom-app.ts";
import type { BotChannel, BotRuntimeView, ChatBinding } from "./types.ts";

/** 当前进行中的扫码会话状态（微信 / WhatsApp 共用）。 */
export interface ActiveQrViewState {
	/** 轮询或临时会话标识 */
	qrcode: string;
	/** 已生成的二维码 SVG 文本（WhatsApp 等待首个 QR 时可能为空串） */
	qrSvg: string;
	/** 扫码状态 */
	status: "wait" | "scaned" | "expired";
}

/** 构造 IM 控制台视图文档的输入。 */
export interface BuildImViewInput {
	/** 当前选中的渠道导航 ID */
	navId?: string;
	/** 全部机器人运行态列表 */
	bots: readonly BotRuntimeView[];
	/** 正在进行的微信扫码会话 */
	activeWeixinQr?: ActiveQrViewState;
	/** 正在进行的 WhatsApp 扫码会话 */
	activeWhatsAppQr?: ActiveQrViewState;
	/** 已展开会话子列表的机器人 ID 集合 */
	expandedSessionBotIds: ReadonlySet<string>;
	/** 按机器人读取隐藏会话绑定记录 */
	listBindings: (botId: string) => readonly ChatBinding[];
}

function statusToneOf(bot: BotRuntimeView): "ok" | "run" | "err" | "off" | "muted" {
	if (!bot.enabled) return "off";
	if (bot.status === "online") return "ok";
	if (bot.status === "connecting") return "run";
	if (bot.status === "error") return "err";
	return "muted";
}

function buildBotCard(
	bot: BotRuntimeView,
	isExpanded: boolean,
	bindings: readonly ChatBinding[],
): Record<string, unknown> {
	const rows: Record<string, unknown>[] = [
		{
			id: `${bot.id}-name`,
			kind: "text",
			label: "名称",
			value: bot.name,
			valueField: "name",
			rpc: { method: "bot.update", params: { botId: bot.id } },
		},
		{
			id: `${bot.id}-cwd`,
			kind: "directory",
			label: "默认工作目录",
			value: bot.cwd ?? "",
			placeholder: "宿主默认",
			buttonLabel: "选择目录",
			valueField: "cwd",
			rpc: { method: "bot.update", params: { botId: bot.id } },
		},
		{
			id: `${bot.id}-model`,
			kind: "model",
			label: "默认模型",
			value: bot.model ?? null,
			defaultLabel: "跟随默认模型",
			valueField: "model",
			rpc: { method: "bot.update", params: { botId: bot.id } },
		},
		{
			id: `${bot.id}-thinking`,
			kind: "thinking",
			label: "思考档位",
			value: bot.thinkingLevel ?? null,
			defaultLabel: "跟随默认",
			valueField: "thinkingLevel",
			rpc: { method: "bot.update", params: { botId: bot.id } },
		},
	];

	if (bot.channel === "wecom-app" && bot.channelConfig?.callbackSecret) {
		const host = bot.channelConfig.callbackHost || "127.0.0.1";
		const port = bot.channelConfig.callbackPort || "30987";
		rows.push({
			id: `${bot.id}-callback`,
			kind: "readonly",
			label: "回调地址",
			value: `http://${host}:${port}${wecomAppCallbackPath(bot.id, bot.channelConfig.callbackSecret)}`,
			mono: true,
		});
	}

	return {
		type: "card",
		id: `bot-${bot.id}`,
		header: {
			title: bot.name,
			subtitle: bot.accountLabel,
			statusTone: statusToneOf(bot),
			toggle: {
				checked: bot.enabled,
				valueField: "enabled",
				rpc: { method: "bot.toggle", params: { botId: bot.id } },
			},
		},
		...(bot.error ? { error: bot.error } : {}),
		rows,
		footer: {
			leading: [
				{
					id: `${bot.id}-sessions`,
					label: `会话 (${bot.sessionCount})`,
					variant: "ghost",
					size: "sm",
					rpc: { method: "ui.toggleSessions", params: { botId: bot.id } },
				},
			],
			trailing: [
				{
					id: `${bot.id}-check`,
					label: "检查连接",
					variant: "secondary",
					size: "sm",
					rpc: { method: "bot.check", params: { botId: bot.id } },
				},
				{
					id: `${bot.id}-remove`,
					label: "移除接入",
					variant: "danger",
					size: "sm",
					confirm: {
						title: `移除 ${bot.name}`,
						description: "将停止机器人、删除本地凭据并清理其名下的隐藏会话。",
						confirmLabel: "移除",
						tone: "danger",
					},
					rpc: { method: "bot.remove", params: { botId: bot.id } },
				},
			],
		},
		...(isExpanded
			? {
					subList: {
						emptyText: "暂无隐藏会话",
						items: bindings.map((item) => ({
							id: `${bot.id}-${item.chatId}`,
							title: item.title,
							mono: true,
							actions: [
								{
									id: `open-${item.chatId}`,
									label: "打开会话",
									variant: "ghost",
									size: "sm",
									openSessionFile: item.sessionFile,
								},
							],
						})),
					},
				}
			: {}),
	};
}

function buildAddAction(spec: ChannelSpec): Record<string, unknown> {
	if (spec.id === "weixin") {
		return {
			id: "weixin-qr-start",
			label: spec.addLabel,
			variant: "primary",
			size: "md",
			icon: "qr-code",
			rpc: { method: "weixin.qrStart" },
		};
	}
	if (spec.id === "whatsapp") {
		return {
			id: "whatsapp-qr-start",
			label: spec.addLabel,
			variant: "primary",
			size: "md",
			icon: "qr-code",
			rpc: { method: "whatsapp.qrStart" },
		};
	}
	return {
		id: `${spec.id}-add`,
		label: spec.addLabel,
		variant: "primary",
		size: "md",
		icon: "plus",
		openModal: {
			title: spec.modalTitle ?? spec.addLabel,
			fields: spec.fields,
			submitLabel: "保存并连接",
			rpc: { method: "channel.addBot", params: { channel: spec.id } },
		},
	};
}

/** 根据当前运行态生成供 Facet 宿主原生渲染的 `PluginViewDocument` JSON。 */
export function buildImViewDocument(input: BuildImViewInput): Record<string, unknown> {
	const spec = getChannelSpec(input.navId ?? "weixin") ?? CHANNEL_CATALOG[0]!;
	const activeChannel: BotChannel = spec.id;
	const channelBots = input.bots.filter((bot) => bot.channel === activeChannel);
	const blocks: Record<string, unknown>[] = [];

	const activeQr =
		activeChannel === "weixin"
			? input.activeWeixinQr
			: activeChannel === "whatsapp"
				? input.activeWhatsAppQr
				: undefined;

	const showQr = activeQr !== undefined;
	if (showQr && activeQr !== undefined) {
		const isWhatsapp = activeChannel === "whatsapp";
		const hint =
			activeQr.status === "scaned"
				? "已在手机扫码，请点击确认"
				: activeQr.status === "expired"
					? "二维码已过期，请重试"
					: activeQr.qrSvg.length === 0
						? "正在生成二维码，请稍候…"
						: isWhatsapp
							? "请用手机 WhatsApp「已关联设备」扫描二维码"
							: "请用手机微信扫描二维码授权";
		blocks.push({
			type: "qr",
			id: `${activeChannel}-qr`,
			qrSvg: activeQr.qrSvg || `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>`,
			hint,
			actions: [
				{
					id: `${activeChannel}-qr-cancel`,
					label: "取消",
					variant: "ghost",
					size: "sm",
					rpc: { method: isWhatsapp ? "whatsapp.qrCancel" : "weixin.qrCancel" },
				},
			],
		});
	}

	if (channelBots.length === 0) {
		if (!showQr) {
			blocks.push({
				type: "empty",
				id: `${activeChannel}-empty`,
				icon: spec.icon,
				message: spec.emptyMessage,
				action: buildAddAction(spec),
			});
		}
	} else {
		for (const bot of channelBots) {
			const expanded = input.expandedSessionBotIds.has(bot.id);
			blocks.push(buildBotCard(bot, expanded, expanded ? input.listBindings(bot.id) : []));
		}
	}

	const pollMeta =
		activeChannel === "weixin" && activeQr && activeQr.status !== "expired"
			? {
					pollIntervalMs: 2000,
					pollRpc: { method: "weixin.qrPoll", params: { qrcode: activeQr.qrcode } },
				}
			: activeChannel === "whatsapp" && activeQr && activeQr.status !== "expired"
				? { pollIntervalMs: 2000 }
				: {};

	return {
		title: "IM 机器人",
		subtitle: "v0.2.0",
		nav: CHANNEL_CATALOG.map((item) => ({
			id: item.id,
			label: item.label,
			icon: item.icon,
			count: input.bots.filter((bot) => bot.channel === item.id).length,
		})),
		activeNavId: activeChannel,
		headerActions: [buildAddAction(spec)],
		blocks,
		...pollMeta,
	};
}

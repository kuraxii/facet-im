/**
 * `facet-im` 声明式原生页面视图构造器。
 *
 * 输出符合 Facet `PluginViewDocument` 契约的纯 JSON 结构，由宿主原生组件直接渲染；
 * 本模块不依赖 Node I/O 或 DOM，便于直接单元测试。
 */
import type { BotChannel, BotRuntimeView, ChatBinding } from "./types.ts";

/** 当前进行中的微信扫码会话状态。 */
export interface ActiveQrViewState {
	/** 服务端返回的二维码轮询令牌 */
	qrcode: string;
	/** 已生成的二维码 SVG 文本 */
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
	activeQr?: ActiveQrViewState;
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
		rows: [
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
		],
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

function buildFeishuAddAction(): Record<string, unknown> {
	return {
		id: "feishu-add",
		label: "添加飞书机器人",
		variant: "primary",
		size: "md",
		icon: "plus",
		openModal: {
			title: "添加飞书机器人",
			fields: [
				{
					kind: "text",
					name: "name",
					label: "机器人名称",
					placeholder: "飞书机器人",
					defaultValue: "飞书机器人",
					required: true,
				},
				{
					kind: "text",
					name: "appId",
					label: "App ID",
					placeholder: "cli_xxxxxxxx",
					required: true,
					columns: 2,
				},
				{
					kind: "password",
					name: "appSecret",
					label: "App Secret",
					placeholder: "仅写入本机私有凭据",
					required: true,
					columns: 2,
				},
			],
			submitLabel: "保存并连接",
			rpc: { method: "feishu.addBot" },
		},
	};
}

function buildWeixinAddAction(): Record<string, unknown> {
	return {
		id: "weixin-qr-start",
		label: "扫码接入机器人",
		variant: "primary",
		size: "md",
		icon: "qr-code",
		rpc: { method: "weixin.qrStart" },
	};
}

/** 根据当前运行态生成供 Facet 宿主原生渲染的 `PluginViewDocument` JSON。 */
export function buildImViewDocument(input: BuildImViewInput): Record<string, unknown> {
	const activeChannel: BotChannel = input.navId === "feishu" ? "feishu" : "weixin";
	const wxCount = input.bots.filter((bot) => bot.channel === "weixin").length;
	const fsCount = input.bots.filter((bot) => bot.channel === "feishu").length;
	const channelBots = input.bots.filter((bot) => bot.channel === activeChannel);
	const blocks: Record<string, unknown>[] = [];

	const showQr = activeChannel === "weixin" && input.activeQr !== undefined;
	if (showQr && input.activeQr !== undefined) {
		const hint =
			input.activeQr.status === "scaned"
				? "已在手机扫码，请点击确认"
				: input.activeQr.status === "expired"
					? "二维码已过期，请重试"
					: "请用手机微信扫描二维码授权";
		blocks.push({
			type: "qr",
			id: "weixin-qr",
			qrSvg: input.activeQr.qrSvg,
			hint,
			actions: [
				{
					id: "weixin-qr-cancel",
					label: "取消",
					variant: "ghost",
					size: "sm",
					rpc: { method: "weixin.qrCancel" },
				},
			],
		});
	}

	if (channelBots.length === 0) {
		if (!showQr) {
			blocks.push({
				type: "empty",
				id: `${activeChannel}-empty`,
				icon: activeChannel === "weixin" ? "message-square" : "send",
				message: activeChannel === "weixin" ? "暂未接入微信机器人" : "暂未接入飞书机器人",
				action: activeChannel === "weixin" ? buildWeixinAddAction() : buildFeishuAddAction(),
			});
		}
	} else {
		for (const bot of channelBots) {
			const expanded = input.expandedSessionBotIds.has(bot.id);
			blocks.push(buildBotCard(bot, expanded, expanded ? input.listBindings(bot.id) : []));
		}
	}

	return {
		title: "IM 机器人",
		subtitle: "v0.1.0",
		nav: [
			{ id: "weixin", label: "微信", icon: "message-square", count: wxCount },
			{ id: "feishu", label: "飞书", icon: "send", count: fsCount },
		],
		activeNavId: activeChannel,
		headerActions: [activeChannel === "weixin" ? buildWeixinAddAction() : buildFeishuAddAction()],
		blocks,
		...(showQr && input.activeQr !== undefined && input.activeQr.status !== "expired"
			? {
					pollIntervalMs: 2000,
					pollRpc: { method: "weixin.qrPoll", params: { qrcode: input.activeQr.qrcode } },
				}
			: {}),
	};
}

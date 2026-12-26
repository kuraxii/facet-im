/**
 * 全渠道适配器工厂：统一读取 `ctx.secrets` 与 `bot.channelConfig` 并实例化对应 `ImAdapter`。
 */
import type { BotConfig, BotConnectionStatus, FacetPluginRuntimeContext, ImAdapter, InboundMessage } from "../types.ts";
import { botSecretKey } from "./catalog.ts";
import { DingtalkStreamAdapter } from "./dingtalk-stream.ts";
import { DiscordGatewayAdapter } from "./discord-gateway.ts";
import { EmailImapSmtpAdapter } from "./email-imap-smtp.ts";
import { FeishuWsAdapter } from "./feishu-ws.ts";
import { IMessageMacosAdapter } from "./imessage-macos.ts";
import { MatrixSyncAdapter } from "./matrix-sync.ts";
import { QqBotAdapter } from "./qq-bot.ts";
import { SlackSocketAdapter } from "./slack-socket.ts";
import { TelegramPollAdapter } from "./telegram-poll.ts";
import { WecomAppAdapter } from "./wecom-app.ts";
import { WecomWsAdapter } from "./wecom-ws.ts";
import { WeixinIlinkAdapter } from "./weixin-ilink.ts";
import { WhatsAppBaileysAdapter } from "./whatsapp-baileys.ts";

/** 创建适配器的公共上下文。 */
export interface CreateAdapterContext {
	ctx: FacetPluginRuntimeContext;
	bot: BotConfig;
	onBufUpdate: (buf: string) => void;
	onStatus: (status: BotConnectionStatus, error?: string) => void;
	onMessage: (message: InboundMessage) => Promise<void> | void;
}

async function requireSecret(
	ctx: FacetPluginRuntimeContext,
	bot: BotConfig,
	field: string,
	label: string,
): Promise<string> {
	const value = await ctx.secrets.get(botSecretKey(bot.channel, bot.id, field));
	if (!value) {
		throw new Error(`缺少 ${label} 凭据，请移除后重新添加`);
	}
	return value;
}

/** 按 `bot.channel` 创建对应的 `ImAdapter` 实例。 */
export async function createAdapterForBot(input: CreateAdapterContext): Promise<ImAdapter> {
	const { ctx, bot, onBufUpdate, onStatus, onMessage } = input;
	const cfg = bot.channelConfig ?? {};

	switch (bot.channel) {
		case "weixin": {
			const token = await requireSecret(ctx, bot, "token", "微信 bot_token");
			return new WeixinIlinkAdapter({
				botId: bot.id,
				botToken: token,
				baseUrl: bot.baseUrl,
				initialBuf: bot.getUpdatesBuf,
				onBufUpdate,
				onStatus,
				onMessage,
			});
		}
		case "feishu": {
			const appSecret = await requireSecret(ctx, bot, "appSecret", "飞书 App Secret");
			return new FeishuWsAdapter({
				botId: bot.id,
				appId: bot.accountLabel,
				appSecret,
				onStatus,
				onMessage,
			});
		}
		case "dingtalk": {
			const clientSecret = await requireSecret(ctx, bot, "clientSecret", "钉钉 Client Secret");
			return new DingtalkStreamAdapter({
				botId: bot.id,
				clientId: bot.accountLabel,
				clientSecret,
				onStatus,
				onMessage,
			});
		}
		case "wecom": {
			const secret = await requireSecret(ctx, bot, "secret", "企业微信 Secret");
			return new WecomWsAdapter({
				botId: bot.id,
				wecomBotId: bot.accountLabel,
				secret,
				onStatus,
				onMessage,
			});
		}
		case "wecom-app": {
			const [corpSecret, token, encodingAESKey] = await Promise.all([
				requireSecret(ctx, bot, "corpSecret", "企微 Corp Secret"),
				requireSecret(ctx, bot, "token", "企微回调 Token"),
				requireSecret(ctx, bot, "encodingAESKey", "企微 EncodingAESKey"),
			]);
			return new WecomAppAdapter({
				botId: bot.id,
				corpId: cfg.corpId ?? "",
				corpSecret,
				agentId: cfg.agentId ?? bot.accountLabel,
				token,
				encodingAESKey,
				callbackHost: cfg.callbackHost,
				callbackPort: cfg.callbackPort ? Number(cfg.callbackPort) : 30987,
				callbackSecret: cfg.callbackSecret ?? "",
				apiBaseUrl: cfg.apiBaseUrl,
				onStatus,
				onMessage,
			});
		}
		case "qq": {
			const appSecret = await requireSecret(ctx, bot, "appSecret", "QQ AppSecret");
			return new QqBotAdapter({
				botId: bot.id,
				appId: bot.accountLabel,
				appSecret,
				onStatus,
				onMessage,
			});
		}
		case "slack": {
			const [botToken, appToken] = await Promise.all([
				requireSecret(ctx, bot, "botToken", "Slack Bot Token"),
				requireSecret(ctx, bot, "appToken", "Slack App Token"),
			]);
			return new SlackSocketAdapter({ botId: bot.id, botToken, appToken, onStatus, onMessage });
		}
		case "telegram": {
			const botToken = await requireSecret(ctx, bot, "botToken", "Telegram Bot Token");
			return new TelegramPollAdapter({
				botId: bot.id,
				botToken,
				apiBaseUrl: cfg.apiBaseUrl,
				onStatus,
				onMessage,
			});
		}
		case "discord": {
			const botToken = await requireSecret(ctx, bot, "botToken", "Discord Bot Token");
			return new DiscordGatewayAdapter({ botId: bot.id, botToken, onStatus, onMessage });
		}
		case "whatsapp":
			return new WhatsAppBaileysAdapter({
				botId: bot.id,
				dataDir: ctx.dataDir,
				onStatus,
				onMessage,
			});
		case "matrix": {
			const accessToken = await requireSecret(ctx, bot, "accessToken", "Matrix Access Token");
			return new MatrixSyncAdapter({
				botId: bot.id,
				homeserverUrl: cfg.homeserverUrl ?? "",
				accessToken,
				userId: cfg.userId,
				onStatus,
				onMessage,
			});
		}
		case "imessage":
			return new IMessageMacosAdapter({
				botId: bot.id,
				dbPath: cfg.dbPath,
				allowedSenders: cfg.allowedSenders,
				onStatus,
				onMessage,
			});
		case "email": {
			const password = await requireSecret(ctx, bot, "password", "邮箱密码 / 授权码");
			return new EmailImapSmtpAdapter({
				botId: bot.id,
				address: cfg.address ?? bot.accountLabel,
				password,
				imapHost: cfg.imapHost ?? "",
				imapPort: Number(cfg.imapPort) || 993,
				smtpHost: cfg.smtpHost ?? "",
				smtpPort: Number(cfg.smtpPort) || 465,
				mailbox: cfg.mailbox,
				allowSenders: cfg.allowSenders,
				onStatus,
				onMessage,
			});
		}
	}
}

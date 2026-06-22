import { sql } from "@kysely/kysely";
import { Composer, InlineKeyboard } from "grammy";
import type { Context } from "../bot.ts";

const CALLBACK_PREFIX = "versus";
const WINNER_ICON_CUSTOM_EMOJI_ID = "5294459099776294215";

type ParsedCommand = {
	command: string;
	args: string;
};

type ParsedVersusArgs = {
	name: string;
	options: string[];
};

type VersusOption = {
	option_index: number;
	label: string;
	score: number;
};

type VersusDetails = {
	id: string;
	name: string;
	options: VersusOption[];
};

type ScoreCallbackData = {
	action: "arm" | "increment" | "decrement";
	ownerId: number;
	versusId: string;
	optionIndex: number;
};

type CallbackData =
	| {
			action: "show";
			ownerId: number;
			versusId: string;
	  }
	| ScoreCallbackData;

type InlineKeyboardButtonWithIcon = {
	text: string;
	callback_data: string;
	icon_custom_emoji_id?: string;
};

type InlineKeyboardMarkupWithIcons = {
	inline_keyboard: InlineKeyboardButtonWithIcon[][];
};

export const versusComposer = new Composer<Context>();

versusComposer.on("message:text", async (ctx, next) => {
	const chatId = ctx.chat?.id;
	if (chatId === undefined) {
		return next();
	}

	const parsedCommand = parseCommand(ctx.message.text);
	if (!parsedCommand || parsedCommand.command !== "versus") {
		return next();
	}

	if (!parsedCommand.args.trim()) {
		await showVersusList(ctx, chatId, ctx.from.id);
		return;
	}

	await createVersus(ctx, chatId, ctx.from.id, parsedCommand.args);
});

versusComposer.on("callback_query:data", async (ctx, next) => {
	const data = parseCallbackData(ctx.callbackQuery.data);
	if (!data) {
		return next();
	}

	if (ctx.from.id !== data.ownerId) {
		await ctx.answerCallbackQuery(ctx.t("versus-not-your-menu"));
		return;
	}

	const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
	if (chatId === undefined) {
		await ctx.answerCallbackQuery(ctx.t("versus-unknown"));
		return;
	}

	if (data.action === "show") {
		await editVersusDetails(ctx, chatId, data.ownerId, data.versusId);
		await ctx.answerCallbackQuery();
		return;
	}

	if (data.action === "arm") {
		await editVersusDetails(
			ctx,
			chatId,
			data.ownerId,
			data.versusId,
			data.optionIndex,
		);
		await ctx.answerCallbackQuery(ctx.t("versus-click-again"));
		return;
	}

	await updateScore(ctx, chatId, data, data.action === "increment" ? 1 : -1);
});

function parseCommand(text: string): ParsedCommand | null {
	if (!text.startsWith("/")) {
		return null;
	}

	const [rawCommand = "", ...args] = text.trim().slice(1).split(/\s+/);
	const [command] = rawCommand.split("@");
	if (!command) {
		return null;
	}

	return {
		command,
		args: args.join(" "),
	};
}

function parseVersusArgs(args: string): ParsedVersusArgs | null {
	const parts = args.trim().split(/\s+/);
	if (parts.length < 2) {
		return null;
	}

	const options = parts
		.at(-1)
		?.split(",")
		.map((option) => option.trim())
		.filter(Boolean);
	const name = parts.slice(0, -1).join(" ");

	if (!name || !options || options.length < 2) {
		return null;
	}

	return { name, options };
}

async function createVersus(
	ctx: Context,
	chatId: number,
	ownerId: number,
	args: string,
) {
	const parsedArgs = parseVersusArgs(args);
	if (!parsedArgs) {
		await ctx.reply(ctx.t("versus-usage"));
		return;
	}

	const id = createVersusId();
	const now = Date.now();
	await ctx.database.transaction().execute(async (transaction) => {
		await transaction
			.insertInto("versuses")
			.values({
				chat_id: chatId,
				id,
				name: parsedArgs.name,
				updated_at: now,
			})
			.executeTakeFirstOrThrow();

		await transaction
			.insertInto("versus_options")
			.values(
				parsedArgs.options.map((option, index) => ({
					chat_id: chatId,
					versus_id: id,
					option_index: index,
					label: option,
					score: 0,
				})),
			)
			.execute();
	});

	await showVersusList(ctx, chatId, ownerId);
}

function createVersusId() {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 10);
}

async function showVersusList(ctx: Context, chatId: number, ownerId: number) {
	const versuses = await ctx.database
		.selectFrom("versuses")
		.select(["id", "name"])
		.where("chat_id", "=", chatId)
		.orderBy("updated_at", "desc")
		.execute();

	if (versuses.length === 0) {
		await ctx.reply(ctx.t("versus-empty"));
		return;
	}

	const keyboard = new InlineKeyboard();
	for (const versus of versuses) {
		const scores = await getScores(ctx, chatId, versus.id);
		keyboard
			.text(
				ctx.t("versus-list-button", {
					name: versus.name,
					scores: formatScores(scores),
				}),
				createCallbackData({
					action: "show",
					ownerId,
					versusId: versus.id,
				}),
			)
			.row();
	}

	await ctx.reply(ctx.t("versus-title"), {
		parse_mode: "HTML",
		reply_markup: keyboard,
	});
}

async function editVersusDetails(
	ctx: Context,
	chatId: number,
	ownerId: number,
	versusId: string,
	armedOptionIndex?: number,
) {
	const details = await getVersusDetails(ctx, chatId, versusId);
	if (!details) {
		await ctx.answerCallbackQuery(ctx.t("versus-unknown"));
		return;
	}

	await ctx.editMessageText(formatVersusDetails(ctx, details), {
		parse_mode: "HTML",
		reply_markup: createOptionsKeyboard(
			ctx,
			ownerId,
			details,
			armedOptionIndex,
		),
	});
}

async function updateScore(
	ctx: Context,
	chatId: number,
	data: ScoreCallbackData,
	delta: 1 | -1,
) {
	const now = Date.now();
	const result = await ctx.database
		.transaction()
		.execute(async (transaction) => {
			const updateResult = await transaction
				.updateTable("versus_options")
				.set({ score: sql<number>`score + ${delta}` })
				.where("chat_id", "=", chatId)
				.where("versus_id", "=", data.versusId)
				.where("option_index", "=", data.optionIndex)
				.executeTakeFirst();

			if (Number(updateResult.numUpdatedRows) === 0) {
				return updateResult;
			}

			await transaction
				.updateTable("versuses")
				.set({ updated_at: now })
				.where("chat_id", "=", chatId)
				.where("id", "=", data.versusId)
				.execute();

			return updateResult;
		});

	if (Number(result.numUpdatedRows) === 0) {
		await ctx.answerCallbackQuery(ctx.t("versus-option-unknown"));
		return;
	}

	const details = await getVersusDetails(ctx, chatId, data.versusId);
	if (!details) {
		await ctx.answerCallbackQuery(ctx.t("versus-unknown"));
		return;
	}

	await ctx.editMessageText(formatVersusDetails(ctx, details), {
		parse_mode: "HTML",
		reply_markup: createOptionsKeyboard(
			ctx,
			data.ownerId,
			details,
			data.optionIndex,
			delta === 1 ? "decrement" : "increment",
		),
	});
	await ctx.answerCallbackQuery(
		delta === 1
			? ctx.t("versus-click-again-decrease")
			: ctx.t("versus-click-again"),
	);
}

async function getScores(ctx: Context, chatId: number, versusId: string) {
	const options = await ctx.database
		.selectFrom("versus_options")
		.select("score")
		.where("chat_id", "=", chatId)
		.where("versus_id", "=", versusId)
		.orderBy("option_index")
		.execute();

	return options.map((option) => option.score);
}

async function getVersusDetails(
	ctx: Context,
	chatId: number,
	versusId: string,
): Promise<VersusDetails | null> {
	const versus = await ctx.database
		.selectFrom("versuses")
		.select(["id", "name"])
		.where("chat_id", "=", chatId)
		.where("id", "=", versusId)
		.executeTakeFirst();

	if (!versus) {
		return null;
	}

	const options = await ctx.database
		.selectFrom("versus_options")
		.select(["option_index", "label", "score"])
		.where("chat_id", "=", chatId)
		.where("versus_id", "=", versusId)
		.orderBy("option_index")
		.execute();

	return {
		...versus,
		options,
	};
}

function formatVersusDetails(ctx: Context, details: VersusDetails) {
	return [
		ctx.t("versus-details-title", { name: escapeHtml(details.name) }),
		ctx.t("versus-score-line", {
			entries: formatScoreEntries(ctx, details.options),
		}),
	].join("\n\n");
}

function formatScoreEntries(ctx: Context, options: VersusOption[]) {
	return options
		.map((option) =>
			ctx.t("versus-score-entry", { name: escapeHtml(option.label) }),
		)
		.join(` ${ctx.t("versus-score-separator")} `);
}

function createOptionsKeyboard(
	ctx: Context,
	ownerId: number,
	details: VersusDetails,
	armedOptionIndex?: number,
	armedAction: "increment" | "decrement" = "increment",
): InlineKeyboardMarkupWithIcons {
	const winnerIndex = getUniqueWinnerIndex(details.options);
	const inlineKeyboard: InlineKeyboardButtonWithIcon[][] = [];
	for (const option of getOptionsByScore(details.options)) {
		const button: InlineKeyboardButtonWithIcon = {
			text: ctx.t("versus-option-button", {
				name: option.label,
				score: option.score,
			}),
			callback_data: createCallbackData({
				action: option.option_index === armedOptionIndex ? armedAction : "arm",
				ownerId,
				versusId: details.id,
				optionIndex: option.option_index,
			}),
		};

		if (option.option_index === winnerIndex) {
			button.icon_custom_emoji_id = WINNER_ICON_CUSTOM_EMOJI_ID;
		}

		inlineKeyboard.push([button]);
	}

	return { inline_keyboard: inlineKeyboard };
}

function getOptionsByScore(options: VersusOption[]) {
	return [...options].sort((left, right) => {
		const scoreDifference = right.score - left.score;
		if (scoreDifference !== 0) {
			return scoreDifference;
		}

		return left.option_index - right.option_index;
	});
}

function formatScores(scores: number[]) {
	return scores.join(":");
}

function createCallbackData(data: CallbackData) {
	if (data.action === "show") {
		return [CALLBACK_PREFIX, data.action, data.ownerId, data.versusId].join(
			":",
		);
	}

	return [
		CALLBACK_PREFIX,
		data.action,
		data.ownerId,
		data.versusId,
		data.optionIndex,
	].join(":");
}

function parseCallbackData(data: string): CallbackData | null {
	const [prefix, action, ownerId, versusId, optionIndex] = data.split(":");
	if (prefix !== CALLBACK_PREFIX || !ownerId || !versusId) {
		return null;
	}

	const parsedOwnerId = Number(ownerId);
	if (!Number.isInteger(parsedOwnerId)) {
		return null;
	}

	if (action === "show") {
		return {
			action,
			ownerId: parsedOwnerId,
			versusId,
		};
	}

	const parsedOptionIndex = Number(optionIndex);
	if (
		(action !== "arm" && action !== "increment" && action !== "decrement") ||
		!Number.isInteger(parsedOptionIndex)
	) {
		return null;
	}

	return {
		action,
		ownerId: parsedOwnerId,
		versusId,
		optionIndex: parsedOptionIndex,
	};
}

function getUniqueWinnerIndex(options: VersusOption[]) {
	const highScore = Math.max(...options.map((option) => option.score));
	if (highScore <= 0) {
		return null;
	}

	const winners = options.filter((option) => option.score === highScore);
	if (winners.length !== 1) {
		return null;
	}

	return winners[0].option_index;
}

function escapeHtml(value: string) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

import { sql } from "@kysely/kysely";
import { Composer, InlineKeyboard } from "grammy";
import type { Context } from "../bot.ts";

const CALLBACK_PREFIX = "versus";
const WINNER_ICON_CUSTOM_EMOJI_ID = "5294459099776294215";
const LIST_WINNER_ICON_CUSTOM_EMOJI_ID = "5294339051145403287";
const NON_WINNER_ICON_CUSTOM_EMOJI_ID = "5458388458047281459";
const INCREMENT_ICON_CUSTOM_EMOJI_ID = "5321366563079595431";
const DECREMENT_ICON_CUSTOM_EMOJI_ID = "5321288244350951776";
const BACK_ICON_CUSTOM_EMOJI_ID = "5292115486446723323";
const RENAME_ICON_CUSTOM_EMOJI_ID = "5294484560342424687";
const DELETE_ICON_CUSTOM_EMOJI_ID = "5307659638810877853";
const SUCCESS_ICON_CUSTOM_EMOJI_ID = "5308041633202182757";
const ICON_ONLY_BUTTON_TEXT = "\u200B";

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
	action: "increment" | "decrement";
	ownerId: number;
	versusId: string;
	optionIndex: number;
};

type CallbackData =
	| {
			action: "show" | "noop" | "back";
			ownerId: number;
			versusId: string;
	  }
	| ScoreCallbackData;

type InlineKeyboardButtonWithIcon = {
	text: string;
	callback_data: string;
	icon_custom_emoji_id?: string;
	style?: "primary";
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
	if (!parsedCommand) {
		return next();
	}

	if (await handleOptionsCommand(ctx, chatId, parsedCommand)) {
		return;
	}

	if (parsedCommand.command !== "versus") {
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

	if (data.action === "noop") {
		await ctx.answerCallbackQuery();
		return;
	}

	if (data.action === "back") {
		await editVersusList(ctx, chatId, data.ownerId);
		await ctx.answerCallbackQuery();
		return;
	}

	if ("optionIndex" in data) {
		await updateScore(ctx, chatId, data, data.action === "increment" ? 1 : -1);
		return;
	}
});

function parseCommand(text: string): ParsedCommand | null {
	if (!text.startsWith("/")) {
		return null;
	}

	const match = text.trimEnd().match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
	if (!match) {
		return null;
	}

	const [, rawCommand = "", args = ""] = match;
	const [command] = rawCommand.split("@");
	if (!command) {
		return null;
	}

	return {
		command,
		args,
	};
}

function parseVersusArgs(args: string): ParsedVersusArgs | null {
	const lines = args
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);

	if (lines.length < 2) {
		return null;
	}

	const [name = "", ...optionLines] = lines;
	const options = parseOptions(optionLines.join("\n"));

	if (!name || options.length < 2) {
		return null;
	}

	return { name, options };
}

function parseOptions(options: string) {
	return options
		.split(",")
		.map((option) => option.trim())
		.filter(Boolean);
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
	const list = await createVersusList(ctx, chatId, ownerId);
	if (!list) {
		await ctx.reply(ctx.t("versus-empty"));
		return;
	}

	await ctx.replyWithRichMessage(list.message, {
		reply_markup: list.keyboard,
	});
}

async function editVersusList(ctx: Context, chatId: number, ownerId: number) {
	const list = await createVersusList(ctx, chatId, ownerId);
	if (!list) {
		await ctx.editMessageText(ctx.t("versus-empty"));
		return;
	}

	await ctx.editMessageText(list.message, {
		reply_markup: list.keyboard,
	});
}

async function createVersusList(ctx: Context, chatId: number, ownerId: number) {
	const versuses = await ctx.database
		.selectFrom("versuses")
		.select(["id", "name"])
		.where("chat_id", "=", chatId)
		.orderBy("updated_at", "desc")
		.execute();

	if (versuses.length === 0) {
		return null;
	}

	const options = await ctx.database
		.selectFrom("versus_options")
		.select(["versus_id", "option_index", "label", "score"])
		.where("chat_id", "=", chatId)
		.orderBy("option_index")
		.execute();
	const optionsByVersusId = new Map<string, VersusOption[]>();
	for (const option of options) {
		const versusOptions = optionsByVersusId.get(option.versus_id) ?? [];
		versusOptions.push(option);
		optionsByVersusId.set(option.versus_id, versusOptions);
	}

	const keyboard = new InlineKeyboard();
	for (const versus of versuses) {
		const scores =
			optionsByVersusId.get(versus.id)?.map((option) => option.score) ?? [];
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

	return {
		message: createVersusStandingsMessage(optionsByVersusId),
		keyboard,
	};
}

async function editVersusDetails(
	ctx: Context,
	chatId: number,
	ownerId: number,
	versusId: string,
) {
	const details = await getVersusDetails(ctx, chatId, versusId);
	if (!details) {
		await ctx.answerCallbackQuery(ctx.t("versus-unknown"));
		return;
	}

	await ctx.editMessageText(formatVersusDetails(ctx, details), {
		parse_mode: "HTML",
		reply_markup: createOptionsKeyboard(ctx, ownerId, details),
	});
}

async function handleOptionsCommand(
	ctx: Context,
	chatId: number,
	command: ParsedCommand,
) {
	const renameCommand = parseEditCommand(command);
	if (renameCommand) {
		const newName = renameCommand.name.trim();
		if (!newName) {
			await ctx.reply(ctx.t("versus-rename-usage"));
			return true;
		}

		const oldName = await getVersusName(ctx, chatId, renameCommand.versusId);
		if (!oldName) {
			await ctx.reply(ctx.t("versus-not-found"));
			return true;
		}

		const result = await renameVersus(
			ctx,
			chatId,
			renameCommand.versusId,
			newName,
		);
		if (Number(result.numUpdatedRows) === 0) {
			await ctx.reply(ctx.t("versus-not-found"));
			return true;
		}

		await ctx.reply(formatRenameSuccess(oldName, newName), {
			parse_mode: "HTML",
		});
		return true;
	}

	const deleteVersusId = parseRemoveCommand(command);
	if (!deleteVersusId) {
		return false;
	}

	const result = await deleteVersus(ctx, chatId, deleteVersusId);
	if (Number(result.numDeletedRows) === 0) {
		await ctx.reply(ctx.t("versus-not-found"));
		return true;
	}

	await ctx.reply(ctx.t("versus-deleted"));
	return true;
}

async function renameVersus(
	ctx: Context,
	chatId: number,
	versusId: string,
	name: string,
) {
	return await ctx.database
		.updateTable("versuses")
		.set({
			name,
			updated_at: Date.now(),
		})
		.where("chat_id", "=", chatId)
		.where("id", "=", versusId)
		.executeTakeFirst();
}

async function getVersusName(ctx: Context, chatId: number, versusId: string) {
	const versus = await ctx.database
		.selectFrom("versuses")
		.select("name")
		.where("chat_id", "=", chatId)
		.where("id", "=", versusId)
		.executeTakeFirst();

	return versus?.name ?? null;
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
		reply_markup: createOptionsKeyboard(ctx, data.ownerId, details),
	});
	await ctx.answerCallbackQuery();
}

async function deleteVersus(ctx: Context, chatId: number, versusId: string) {
	return await ctx.database.transaction().execute(async (transaction) => {
		await transaction
			.deleteFrom("versus_options")
			.where("chat_id", "=", chatId)
			.where("versus_id", "=", versusId)
			.execute();

		return await transaction
			.deleteFrom("versuses")
			.where("chat_id", "=", chatId)
			.where("id", "=", versusId)
			.executeTakeFirst();
	});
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
		formatVersusOptions(details.id),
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
): InlineKeyboardMarkupWithIcons {
	const winnerIndex = getUniqueWinnerIndex(details.options);
	const inlineKeyboard: InlineKeyboardButtonWithIcon[][] = [];
	for (const option of getOptionsByScore(details.options)) {
		const winnerButton: InlineKeyboardButtonWithIcon = {
			text: ICON_ONLY_BUTTON_TEXT,
			callback_data: createCallbackData({
				action: "noop",
				ownerId,
				versusId: details.id,
			}),
			icon_custom_emoji_id:
				option.option_index === winnerIndex
					? WINNER_ICON_CUSTOM_EMOJI_ID
					: NON_WINNER_ICON_CUSTOM_EMOJI_ID,
		};
		const optionButton: InlineKeyboardButtonWithIcon = {
			text: ctx.t("versus-option-name-button", {
				name: option.label,
			}),
			callback_data: createCallbackData({
				action: "noop",
				ownerId,
				versusId: details.id,
			}),
			style: "primary",
		};
		const scoreButton: InlineKeyboardButtonWithIcon = {
			text: ctx.t("versus-option-score-button", {
				score: option.score,
			}),
			callback_data: createCallbackData({
				action: "noop",
				ownerId,
				versusId: details.id,
			}),
			style: "primary",
		};

		inlineKeyboard.push([
			winnerButton,
			optionButton,
			scoreButton,
			{
				text: ICON_ONLY_BUTTON_TEXT,
				callback_data: createCallbackData({
					action: "increment",
					ownerId,
					versusId: details.id,
					optionIndex: option.option_index,
				}),
				icon_custom_emoji_id: INCREMENT_ICON_CUSTOM_EMOJI_ID,
			},
			{
				text: ICON_ONLY_BUTTON_TEXT,
				callback_data: createCallbackData({
					action: "decrement",
					ownerId,
					versusId: details.id,
					optionIndex: option.option_index,
				}),
				icon_custom_emoji_id: DECREMENT_ICON_CUSTOM_EMOJI_ID,
			},
		]);
	}

	inlineKeyboard.push([
		{
			text: "List",
			callback_data: createCallbackData({
				action: "back",
				ownerId,
				versusId: details.id,
			}),
			icon_custom_emoji_id: BACK_ICON_CUSTOM_EMOJI_ID,
		},
	]);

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

function createVersusStandingsMessage(
	optionsByVersusId: Map<string, VersusOption[]>,
) {
	const matrix = createVersusMatrix(optionsByVersusId);
	return {
		markdown: formatVersusMatrixTable(matrix),
	};
}

function createVersusMatrix(optionsByVersusId: Map<string, VersusOption[]>) {
	const playerNames = new Set<string>();
	const winsByPlayer = new Map<string, Map<string, number>>();
	for (const options of optionsByVersusId.values()) {
		for (const option of options) {
			playerNames.add(option.label);
		}

		const winnerIndex = getUniqueWinnerIndex(options);
		if (winnerIndex === null) {
			continue;
		}

		const winner = options.find(
			(option) => option.option_index === winnerIndex,
		);
		if (!winner) {
			continue;
		}

		const winsAgainst =
			winsByPlayer.get(winner.label) ?? new Map<string, number>();
		for (const option of options) {
			if (option.option_index === winner.option_index) {
				continue;
			}

			winsAgainst.set(option.label, (winsAgainst.get(option.label) ?? 0) + 1);
		}
		winsByPlayer.set(winner.label, winsAgainst);
	}

	const players = [...playerNames].map((name) => ({
		name,
		total: [...(winsByPlayer.get(name)?.values() ?? [])].reduce(
			(total, score) => total + score,
			0,
		),
	}));
	players.sort((left, right) => {
		const scoreDifference = right.total - left.total;
		if (scoreDifference !== 0) {
			return scoreDifference;
		}

		return left.name.localeCompare(right.name);
	});

	return {
		players,
		winsByPlayer,
	};
}

function formatVersusMatrixTable(
	matrix: ReturnType<typeof createVersusMatrix>,
) {
	const highScore = matrix.players.at(0)?.total ?? 0;
	const highScorePlayers = matrix.players.filter(
		(player) => player.total === highScore,
	);
	const winnerName =
		highScore > 0 && highScorePlayers.length === 1
			? highScorePlayers[0].name
			: null;
	const rows = [
		["Player", ...matrix.players.map((player) => player.name), "Total"],
		...matrix.players.map((rowPlayer) => [
			formatPlayerName(rowPlayer.name, winnerName),
			...matrix.players.map((columnPlayer) => {
				if (rowPlayer.name === columnPlayer.name) {
					return "-";
				}

				return String(
					matrix.winsByPlayer.get(rowPlayer.name)?.get(columnPlayer.name) ?? 0,
				);
			}),
			String(rowPlayer.total),
		]),
	];

	return [
		formatMarkdownTableRow(rows[0]),
		formatMarkdownTableSeparator(rows[0].length),
		...rows.slice(1).map(formatMarkdownTableRow),
	].join("\n");
}

function formatPlayerName(name: string, winnerName: string | null) {
	const isWinner = name === winnerName;
	const icon = isWinner
		? LIST_WINNER_ICON_CUSTOM_EMOJI_ID
		: NON_WINNER_ICON_CUSTOM_EMOJI_ID;

	return `${formatRichCustomEmoji(icon, isWinner ? "👑" : "➖")} ${escapeMarkdownTableCell(name)}`;
}

function formatMarkdownTableRow(cells: string[]) {
	return `| ${cells.map(escapeMarkdownTablePipes).join(" | ")} |`;
}

function formatMarkdownTableSeparator(cellCount: number) {
	return `| ${Array.from({ length: cellCount }, () => "---").join(" | ")} |`;
}

function escapeMarkdownTableCell(value: string) {
	return value.replaceAll("\\", "\\\\").replaceAll("\n", " ");
}

function escapeMarkdownTablePipes(value: string) {
	return value.replaceAll("|", "\\|");
}

function formatScores(scores: number[]) {
	return scores.join(":");
}

function formatVersusOptions(versusId: string) {
	return [
		`${formatCustomEmoji(RENAME_ICON_CUSTOM_EMOJI_ID, "✏️")} Rename <code>/e${versusId}</code> NAME`,
		`${formatCustomEmoji(DELETE_ICON_CUSTOM_EMOJI_ID, "🗑️")} Delete <code>/rm${versusId}</code>`,
	].join("\n");
}

function formatRenameSuccess(oldName: string, newName: string) {
	return `${formatCustomEmoji(SUCCESS_ICON_CUSTOM_EMOJI_ID, "✔️")} Renamed "${escapeHtml(oldName)}" to "${escapeHtml(newName)}"`;
}

function formatCustomEmoji(emojiId: string, fallback: string) {
	return `<tg-emoji emoji-id="${emojiId}">${fallback}</tg-emoji>`;
}

function formatRichCustomEmoji(emojiId: string, fallback: string) {
	return `<img src="tg://emoji?id=${emojiId}" alt="${fallback}"/>`;
}

function parseEditCommand(command: ParsedCommand) {
	if (!command.command.startsWith("e") || command.command.length === 1) {
		return null;
	}

	return {
		versusId: command.command.slice(1),
		name: command.args,
	};
}

function parseRemoveCommand(command: ParsedCommand) {
	if (!command.command.startsWith("rm") || command.command.length === 2) {
		return null;
	}

	return command.command.slice(2);
}

function createCallbackData(data: CallbackData) {
	if (!("optionIndex" in data)) {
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

	if (action === "show" || action === "noop" || action === "back") {
		return {
			action,
			ownerId: parsedOwnerId,
			versusId,
		};
	}

	const parsedOptionIndex = Number(optionIndex);
	if (
		(action !== "increment" && action !== "decrement") ||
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

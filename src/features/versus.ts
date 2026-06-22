import { sql } from "@kysely/kysely";
import { Composer } from "grammy";
import type { Context } from "../bot.ts";

const VERSUS_ID_PATTERN = /^[a-z0-9_]{1,10}$/;
const SCORE_COMMAND_PATTERN = /^v([a-z0-9_]{1,10})_(\d+)(?:_(d))?$/;

type ParsedCommand = {
	command: string;
	args: string;
};

type ParsedVersusArgs = {
	name: string;
	id: string;
	options: string[];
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

	if (parsedCommand.command === "versus") {
		await handleVersus(ctx, chatId, parsedCommand.args);
		return;
	}

	if (parsedCommand.command.startsWith("versus_")) {
		await showVersus(
			ctx,
			chatId,
			parsedCommand.command.slice("versus_".length),
		);
		return;
	}

	const scoreCommand = SCORE_COMMAND_PATTERN.exec(parsedCommand.command);
	if (scoreCommand) {
		await updateScore(ctx, {
			chatId,
			versusId: scoreCommand[1],
			optionIndex: Number(scoreCommand[2]),
			decrease: scoreCommand[3] === "d",
			amount: parseAmount(parsedCommand.args),
		});
		return;
	}

	return next();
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

async function handleVersus(ctx: Context, chatId: number, args: string) {
	if (!args.trim()) {
		await listVersuses(ctx, chatId);
		return;
	}

	const parsedArgs = parseVersusArgs(args);
	if (!parsedArgs) {
		await ctx.reply(ctx.t("versus-usage"));
		return;
	}

	const { name, id, options } = parsedArgs;
	if (!VERSUS_ID_PATTERN.test(id)) {
		await ctx.reply(ctx.t("versus-invalid-id", { id }));
		return;
	}

	try {
		await ctx.database.transaction().execute(async (transaction) => {
			await transaction
				.insertInto("versuses")
				.values({
					chat_id: chatId,
					id,
					name,
				})
				.executeTakeFirstOrThrow();

			await transaction
				.insertInto("versus_options")
				.values(
					options.map((option, index) => ({
						chat_id: chatId,
						versus_id: id,
						option_index: index,
						label: option,
						score: 0,
					})),
				)
				.execute();
		});
	} catch {
		await ctx.reply(ctx.t("versus-already-exists", { id }));
		return;
	}

	await showVersus(ctx, chatId, id);
}

function parseVersusArgs(args: string): ParsedVersusArgs | null {
	const match = /^(?<name>.+)\s+(?<id>\S+)\s+(?<options>.+,.+)$/.exec(
		args.trim(),
	);
	if (!match?.groups) {
		return null;
	}

	const options = match.groups.options
		.split(",")
		.map((option) => option.trim())
		.filter(Boolean);

	if (options.length === 0) {
		return null;
	}

	return {
		name: match.groups.name,
		id: match.groups.id,
		options,
	};
}

async function listVersuses(ctx: Context, chatId: number) {
	const versuses = await ctx.database
		.selectFrom("versuses")
		.select(["id", "name"])
		.where("chat_id", "=", chatId)
		.orderBy("name")
		.execute();

	if (versuses.length === 0) {
		await ctx.reply(ctx.t("versus-empty"));
		return;
	}

	await ctx.reply(
		versuses
			.map((versus) =>
				ctx.t("versus-list-item", { name: versus.name, id: versus.id }),
			)
			.join("\n"),
	);
}

async function showVersus(ctx: Context, chatId: number, id: string) {
	if (!VERSUS_ID_PATTERN.test(id)) {
		await ctx.reply(ctx.t("versus-unknown"));
		return;
	}

	const options = await ctx.database
		.selectFrom("versus_options")
		.select(["option_index", "label", "score"])
		.where("chat_id", "=", chatId)
		.where("versus_id", "=", id)
		.orderBy("option_index")
		.execute();

	if (options.length === 0) {
		await ctx.reply(ctx.t("versus-unknown"));
		return;
	}

	await ctx.reply(
		options
			.map((option) =>
				ctx.t("versus-option-item", {
					label: option.label,
					score: option.score,
					id,
					index: option.option_index,
				}),
			)
			.join("\n"),
	);
}

function parseAmount(args: string) {
	const amount = Number(args.trim() || "1");
	if (!Number.isInteger(amount) || amount < 1) {
		return null;
	}

	return amount;
}

async function updateScore(
	ctx: Context,
	input: {
		chatId: number;
		versusId: string;
		optionIndex: number;
		decrease: boolean;
		amount: number | null;
	},
) {
	if (input.amount === null) {
		await ctx.reply(ctx.t("versus-invalid-amount"));
		return;
	}

	const delta = input.decrease ? -input.amount : input.amount;
	const result = await ctx.database
		.updateTable("versus_options")
		.set({ score: sql<number>`score + ${delta}` })
		.where("chat_id", "=", input.chatId)
		.where("versus_id", "=", input.versusId)
		.where("option_index", "=", input.optionIndex)
		.executeTakeFirst();

	if (Number(result.numUpdatedRows) === 0) {
		await ctx.reply(ctx.t("versus-option-unknown"));
		return;
	}

	await showVersus(ctx, input.chatId, input.versusId);
}

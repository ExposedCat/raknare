import { Database as SQLiteDatabase } from "@db/sqlite";
import { type ColumnType, Kysely, sql } from "@kysely/kysely";
import { DenoSqlite3Dialect } from "@marshift/kysely-deno-sqlite3";

type ReadonlyColumn<T> = ColumnType<T, T, never>;

export type DatabaseSchema = {
	chats: {
		id: ReadonlyColumn<number>;
	};
	versuses: {
		chat_id: number;
		id: string;
		name: string;
		updated_at: number;
	};
	versus_options: {
		chat_id: number;
		versus_id: string;
		option_index: number;
		label: string;
		score: number;
	};
};

export type Database = Kysely<DatabaseSchema>;

async function migrate(database: Database) {
	await sql`PRAGMA foreign_keys = ON`.execute(database);
	await sql`PRAGMA journal_mode = WAL`.execute(database);

	await database.schema
		.createTable("chats")
		.ifNotExists()
		.addColumn("id", "integer", (column) => column.primaryKey())
		.execute();

	await database.schema
		.createTable("versuses")
		.ifNotExists()
		.addColumn("chat_id", "integer", (column) => column.notNull())
		.addColumn("id", "text", (column) => column.notNull())
		.addColumn("name", "text", (column) => column.notNull())
		.addColumn("updated_at", "integer", (column) =>
			column.notNull().defaultTo(0),
		)
		.addPrimaryKeyConstraint("versuses_pk", ["chat_id", "id"])
		.addForeignKeyConstraint("versuses_chat_id_fk", ["chat_id"], "chats", [
			"id",
		])
		.execute();

	try {
		await database.schema
			.alterTable("versuses")
			.addColumn("updated_at", "integer", (column) =>
				column.notNull().defaultTo(0),
			)
			.execute();
	} catch {
		// Existing databases may already have this column.
	}

	await database.schema
		.createTable("versus_options")
		.ifNotExists()
		.addColumn("chat_id", "integer", (column) => column.notNull())
		.addColumn("versus_id", "text", (column) => column.notNull())
		.addColumn("option_index", "integer", (column) => column.notNull())
		.addColumn("label", "text", (column) => column.notNull())
		.addColumn("score", "integer", (column) => column.notNull().defaultTo(0))
		.addPrimaryKeyConstraint("versus_options_pk", [
			"chat_id",
			"versus_id",
			"option_index",
		])
		.addForeignKeyConstraint(
			"versus_options_versus_fk",
			["chat_id", "versus_id"],
			"versuses",
			["chat_id", "id"],
		)
		.execute();
}

export function initDatabase() {
	const connect = async (): Promise<Database> => {
		const database = new Kysely<DatabaseSchema>({
			dialect: new DenoSqlite3Dialect({
				database: new SQLiteDatabase(
					Deno.env.get("SQLITE_PATH") ?? "telegram-bot.sqlite",
					{ int64: true },
				),
			}),
		});

		await migrate(database);
		return database;
	};

	return connect;
}

import { MongoClient, type Db, type Document } from "mongodb";
import mysql, { type ResultSetHeader, type RowDataPacket } from "mysql2/promise";
import { Client } from "pg";
import { createClient } from "redis";
import { randomUUID } from "node:crypto";
import type {
  ColumnInfo,
  ConnectionConfig,
  IndexInfo,
  Provider,
  RedisKeyType,
  TableAnalysis,
  TableRef,
} from "./shared.ts";

const sampleLimit = 20;

function quotePostgres(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function quoteMysql(identifier: string): string {
  return `\`${identifier.replaceAll("`", "``")}\``;
}

export function parseMysqlEnumValues(columnType: string): string[] | undefined {
  const declaration = /^enum\s*\(/i.exec(columnType);
  if (!declaration) return undefined;

  const values: string[] = [];
  let position = declaration[0].length;
  const finish = (): string[] | undefined => {
    position++;
    return columnType.slice(position).trim() ? undefined : values;
  };
  while (position < columnType.length) {
    while (/\s/.test(columnType[position] ?? "")) position++;
    if (columnType[position] === ")") return values.length ? finish() : undefined;
    if (columnType[position] !== "'") return undefined;

    position++;
    let value = "";
    let closed = false;
    while (position < columnType.length) {
      const character = columnType[position];
      if (character === "\\") {
        const escaped = columnType[position + 1];
        if (escaped === undefined) return undefined;
        value += ({
          "0": "\0",
          b: "\b",
          n: "\n",
          r: "\r",
          t: "\t",
          Z: "\x1a",
        } as Record<string, string>)[escaped] ?? escaped;
        position += 2;
      } else if (character === "'") {
        if (columnType[position + 1] === "'") {
          value += "'";
          position += 2;
        } else {
          position++;
          closed = true;
          break;
        }
      } else {
        value += character;
        position++;
      }
    }
    if (!closed) return undefined;
    values.push(value);

    while (/\s/.test(columnType[position] ?? "")) position++;
    if (columnType[position] === ",") {
      position++;
      continue;
    }
    if (columnType[position] === ")") return finish();
    return undefined;
  }
  return undefined;
}

function parseMongoDatabase(connection: ConnectionConfig): string {
  if (connection.database?.trim()) return connection.database.trim();
  const database = new URL(connection.uri).pathname.replace(/^\/+/, "").split("/")[0];
  if (!database) {
    throw new Error("Enter a MongoDB database name or include it in the connection URI.");
  }
  return decodeURIComponent(database);
}

function redisKeyPrefix(connection: ConnectionConfig): string {
  const prefix = connection.keyPrefix?.trim();
  if (!prefix) throw new Error("Enter a Redis key prefix.");
  if (prefix.length > 256) throw new Error("The Redis key prefix is too long.");
  return prefix;
}

function validateConnection(connection: ConnectionConfig): void {
  if (!connection.uri.trim()) throw new Error("Enter a database connection URI.");
  if (!["postgres", "mysql", "mongodb", "redis"].includes(connection.provider)) {
    throw new Error("Choose PostgreSQL, MySQL, MongoDB, or Redis.");
  }
  if (connection.provider === "redis") redisKeyPrefix(connection);
}

async function openPostgres(connection: ConnectionConfig): Promise<Client> {
  const client = new Client({
    connectionString: connection.uri,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
    statement_timeout: 15_000,
  });
  await client.connect();
  return client;
}

async function openMysql(connection: ConnectionConfig) {
  return mysql.createConnection(connection.uri);
}

async function openMongo(connection: ConnectionConfig): Promise<{ client: MongoClient; db: Db }> {
  const database = parseMongoDatabase(connection);
  const client = new MongoClient(connection.uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  try {
    return { client, db: client.db(database) };
  } catch (error) {
    await client.close();
    throw error;
  }
}

async function openRedis(connection: ConnectionConfig) {
  const client = createClient({
    url: connection.uri,
    socket: { connectTimeout: 10_000 },
  });
  client.on("error", (error) => console.error("Redis client error:", error.message));
  try {
    await client.connect();
    return client;
  } catch (error) {
    client.destroy();
    throw error;
  }
}

export async function listTables(connection: ConnectionConfig): Promise<TableRef[]> {
  validateConnection(connection);

  if (connection.provider === "postgres") {
    const client = await openPostgres(connection);
    try {
      const result = await client.query<{ table_schema: string; table_name: string }>(
        `SELECT table_schema, table_name
         FROM information_schema.tables
         WHERE table_type = 'BASE TABLE'
           AND table_schema NOT IN ('pg_catalog', 'information_schema')
         ORDER BY table_schema, table_name`,
      );
      return result.rows.map((row) => ({ name: row.table_name, schema: row.table_schema }));
    } finally {
      await client.end();
    }
  }

  if (connection.provider === "mysql") {
    const db = await openMysql(connection);
    try {
      const [rows] = await db.query<
        Array<RowDataPacket & { TABLE_SCHEMA: string; TABLE_NAME: string }>
      >(
        `SELECT TABLE_SCHEMA, TABLE_NAME
         FROM information_schema.tables
         WHERE TABLE_TYPE = 'BASE TABLE'
           AND TABLE_SCHEMA = COALESCE(DATABASE(), ?)
         ORDER BY TABLE_NAME`,
        [connection.database || null],
      );
      return rows.map((row) => ({ name: row.TABLE_NAME, schema: row.TABLE_SCHEMA }));
    } finally {
      await db.end();
    }
  }

  if (connection.provider === "redis") {
    const client = await openRedis(connection);
    try {
      return [{ name: redisKeyPrefix(connection) }];
    } finally {
      await client.close();
    }
  }

  const { client, db } = await openMongo(connection);
  try {
    const collections = await db
      .listCollections({}, { nameOnly: true })
      .toArray();
    return collections
      .filter((collection) => collection.type !== "view")
      .map((collection) => ({ name: collection.name }));
  } finally {
    await client.close();
  }
}

function sameTable(left: TableRef, right: TableRef): boolean {
  return left.name === right.name && left.schema === right.schema;
}

async function analyzePostgres(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<TableAnalysis> {
  const client = await openPostgres(connection);
  try {
    const schema = table.schema ?? "public";
    const columnResult = await client.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
      is_identity: string;
      udt_schema: string;
      udt_name: string;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default, is_identity,
              udt_schema, udt_name
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema, table.name],
    );
    const enumResult = await client.query<{
      column_name: string;
      enum_values: string[];
    }>(
      `SELECT column_info.column_name,
              array_agg(enum_info.enumlabel ORDER BY enum_info.enumsortorder) AS enum_values
       FROM information_schema.columns column_info
       JOIN pg_type pg_type_info
         ON pg_type_info.typname = column_info.udt_name
       JOIN pg_namespace pg_type_schema
         ON pg_type_schema.oid = pg_type_info.typnamespace
        AND pg_type_schema.nspname = column_info.udt_schema
       JOIN pg_enum enum_info ON enum_info.enumtypid = pg_type_info.oid
       WHERE column_info.table_schema = $1 AND column_info.table_name = $2
       GROUP BY column_info.column_name`,
      [schema, table.name],
    );
    const enumValuesByColumn = new Map(
      enumResult.rows.map((row) => [row.column_name, row.enum_values]),
    );
    const primaryResult = await client.query<{ column_name: string }>(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
        AND tc.table_name = kcu.table_name
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema = $1 AND tc.table_name = $2`,
      [schema, table.name],
    );
    const primaryColumns = new Set(primaryResult.rows.map((row) => row.column_name));
    const columns: ColumnInfo[] = columnResult.rows.map((column) => ({
      name: column.column_name,
      dataType: column.data_type,
      enumValues: enumValuesByColumn.get(column.column_name),
      nullable: column.is_nullable === "YES",
      generated: column.is_identity === "YES" || column.column_default !== null,
      primary: primaryColumns.has(column.column_name),
    }));
    if (!columns.length) throw new Error("The selected table was not found or has no columns.");

    const indexResult = await client.query<{
      index_name: string;
      columns: string[];
      is_unique: boolean;
      is_primary: boolean;
    }>(
      `SELECT index_class.relname AS index_name,
              COALESCE(
                array_agg(attribute.attname ORDER BY index_column.ordinality)
                  FILTER (WHERE attribute.attname IS NOT NULL),
                ARRAY[]::name[]
              ) AS columns,
              index_info.indisunique AS is_unique,
              index_info.indisprimary AS is_primary
       FROM pg_index index_info
       JOIN pg_class table_class ON table_class.oid = index_info.indrelid
       JOIN pg_class index_class ON index_class.oid = index_info.indexrelid
       JOIN pg_namespace table_schema ON table_schema.oid = table_class.relnamespace
       LEFT JOIN LATERAL unnest(index_info.indkey) WITH ORDINALITY
         AS index_column(attnum, ordinality) ON true
       LEFT JOIN pg_attribute attribute
         ON attribute.attrelid = table_class.oid
        AND attribute.attnum = index_column.attnum
       WHERE table_schema.nspname = $1 AND table_class.relname = $2
       GROUP BY index_class.relname, index_info.indisunique, index_info.indisprimary
       ORDER BY index_class.relname`,
      [schema, table.name],
    );
    const indexes: IndexInfo[] = indexResult.rows.map((index) => ({
      name: index.index_name,
      columns: index.columns,
      unique: index.is_unique,
      primary: index.is_primary,
    }));

    const rows = await client.query(
      `SELECT * FROM ${quotePostgres(schema)}.${quotePostgres(table.name)} LIMIT ${sampleLimit}`,
    );
    const markerName = columns.find((column) => column.name === "isMutit")?.name
      ?? columns.find((column) => column.name.toLowerCase() === "ismutit")?.name;
    const hasMutitData = markerName
      ? (await client.query<{ found: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM ${quotePostgres(schema)}.${quotePostgres(table.name)}
             WHERE ${quotePostgres(markerName)} IS TRUE
           ) AS found`,
        )).rows[0].found
      : false;
    return {
      table,
      columns,
      indexes,
      samples: rows.rows as Record<string, unknown>[],
      hasMutitData,
    };
  } finally {
    await client.end();
  }
}

async function analyzeMysql(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<TableAnalysis> {
  const db = await openMysql(connection);
  try {
    const [columnRows] = await db.query<
      Array<
        RowDataPacket & {
          COLUMN_NAME: string;
          DATA_TYPE: string;
          COLUMN_TYPE: string;
          IS_NULLABLE: string;
          COLUMN_DEFAULT: unknown;
          EXTRA: string;
          COLUMN_KEY: string;
        }
      >
    >(
      `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_KEY
       FROM information_schema.columns
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [table.schema ?? connection.database ?? null, table.name],
    );
    const columns: ColumnInfo[] = columnRows.map((column) => {
      const enumValues = parseMysqlEnumValues(column.COLUMN_TYPE);
      if (/^enum\b/i.test(column.COLUMN_TYPE) && !enumValues) {
        throw new Error(`Could not read enum choices for column "${column.COLUMN_NAME}".`);
      }
      return {
        name: column.COLUMN_NAME,
        dataType: column.DATA_TYPE,
        enumValues,
        nullable: column.IS_NULLABLE === "YES",
        generated:
          column.EXTRA.toLowerCase().includes("auto_increment") ||
          column.COLUMN_DEFAULT !== null,
        primary: column.COLUMN_KEY === "PRI",
      };
    });
    if (!columns.length) throw new Error("The selected table was not found or has no columns.");

    const [indexRows] = await db.query<
      Array<
        RowDataPacket & {
          INDEX_NAME: string;
          COLUMN_NAME: string | null;
          NON_UNIQUE: number;
        }
      >
    >(
      `SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE
       FROM information_schema.statistics
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
       ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [table.schema ?? connection.database ?? null, table.name],
    );
    const indexMap = new Map<string, IndexInfo>();
    for (const row of indexRows) {
      let index = indexMap.get(row.INDEX_NAME);
      if (!index) {
        index = {
          name: row.INDEX_NAME,
          columns: [],
          unique: Number(row.NON_UNIQUE) === 0,
          primary: row.INDEX_NAME === "PRIMARY",
        };
        indexMap.set(row.INDEX_NAME, index);
      }
      if (row.COLUMN_NAME) index.columns.push(row.COLUMN_NAME);
    }
    const indexes = [...indexMap.values()];

    const qualifiedTable = table.schema
      ? `${quoteMysql(table.schema)}.${quoteMysql(table.name)}`
      : quoteMysql(table.name);
    const [samples] = await db.query(`SELECT * FROM ${qualifiedTable} LIMIT ${sampleLimit}`);
    const markerName = columns.find((column) => column.name.toLowerCase() === "ismutit")?.name;
    let hasMutitData = false;
    if (markerName) {
      const [markerRows] = await db.query<Array<RowDataPacket & { found: number }>>(
        `SELECT EXISTS (
           SELECT 1 FROM ${qualifiedTable} WHERE ${quoteMysql(markerName)} IS TRUE
         ) AS found`,
      );
      hasMutitData = Boolean(markerRows[0]?.found);
    }
    return {
      table,
      columns,
      indexes,
      samples: samples as Record<string, unknown>[],
      hasMutitData,
    };
  } finally {
    await db.end();
  }
}

function inferMongoType(value: unknown): string {
  if (value === null || value === undefined) return "unknown";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "object") return "object";
  return "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function findDependentMongoView(
  views: Array<{ name: string; options?: Record<string, unknown> }>,
  targetCollection: string,
): string | undefined {
  const dependencies = new Map<string, Set<string>>();
  const collectPipelineSources = (value: unknown, sources: Set<string>): void => {
    if (Array.isArray(value)) {
      for (const item of value) collectPipelineSources(item, sources);
      return;
    }
    if (!isPlainRecord(value)) return;

    for (const [key, nested] of Object.entries(value)) {
      if (key === "from") {
        if (typeof nested === "string") sources.add(nested);
        else if (isPlainRecord(nested) && typeof nested.coll === "string") {
          sources.add(nested.coll);
        }
      } else if (key === "$unionWith") {
        if (typeof nested === "string") sources.add(nested);
        else if (isPlainRecord(nested) && typeof nested.coll === "string") {
          sources.add(nested.coll);
        }
      }
      collectPipelineSources(nested, sources);
    }
  };

  for (const view of views) {
    const sources = new Set<string>();
    const viewOn = view.options?.viewOn;
    if (typeof viewOn === "string") sources.add(viewOn);
    else if (isPlainRecord(viewOn) && typeof viewOn.coll === "string") {
      sources.add(viewOn.coll);
    }
    collectPipelineSources(view.options?.pipeline, sources);
    dependencies.set(view.name, sources);
  }

  const dependsOnTarget = (name: string, visited: Set<string>): boolean => {
    if (name === targetCollection) return true;
    if (visited.has(name)) return false;
    visited.add(name);
    return [...(dependencies.get(name) ?? [])].some((source) => dependsOnTarget(source, visited));
  };

  return views.find((view) => dependsOnTarget(view.name, new Set()))?.name;
}

function transformMongoValidatorSchemas(
  validator: unknown,
  transformSchema: (schema: Record<string, unknown>) => Record<string, unknown>,
): unknown {
  const compositionKeys = ["allOf", "anyOf", "oneOf", "if", "then", "else"];
  const visitSchema = (value: unknown): unknown => {
    if (!isPlainRecord(value)) return value;
    const result = { ...transformSchema(value) };
    for (const key of compositionKeys) {
      const nested = result[key];
      if (Array.isArray(nested)) {
        result[key] = nested.map(visitSchema);
      } else if (isPlainRecord(nested)) {
        result[key] = visitSchema(nested);
      }
    }
    return result;
  };
  const visitValidator = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visitValidator);
    if (!isPlainRecord(value)) return value;

    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      result[key] = key === "$jsonSchema"
        ? visitSchema(nested)
        : visitValidator(nested);
    }
    return result;
  };
  return visitValidator(validator);
}

export function extendMongoValidatorForMutit(
  validator: unknown,
): { validator: unknown; changed: boolean } {
  let changed = false;
  const extendedValidator = transformMongoValidatorSchemas(validator, (schema) => {
    if (schema.additionalProperties !== false) return schema;
    const properties = isPlainRecord(schema.properties) ? { ...schema.properties } : {};
    if (Object.hasOwn(properties, "isMutit")) return schema;
    properties.isMutit = { bsonType: "bool" };
    changed = true;
    return { ...schema, properties };
  });
  return { validator: extendedValidator, changed };
}

export function removeMutitFromMongoValidator(
  validator: unknown,
): { validator: unknown; changed: boolean } {
  let changed = false;
  const cleanedValidator = transformMongoValidatorSchemas(validator, (schema) => {
    let result = schema;
    if (isPlainRecord(schema.properties) && Object.hasOwn(schema.properties, "isMutit")) {
      const properties = { ...schema.properties };
      delete properties.isMutit;
      result = { ...result, properties };
      changed = true;
    }
    if (Array.isArray(schema.required) && schema.required.includes("isMutit")) {
      result = {
        ...result,
        required: schema.required.filter((name) => name !== "isMutit"),
      };
      changed = true;
    }
    return result;
  });
  return { validator: cleanedValidator, changed };
}

function mongoValidatorColumns(validator: unknown): ColumnInfo[] {
  if (!isRecord(validator) || !isRecord(validator.$jsonSchema)) return [];
  const jsonSchema = validator.$jsonSchema;
  if (!isRecord(jsonSchema.properties)) return [];

  const required = new Set(
    Array.isArray(jsonSchema.required)
      ? jsonSchema.required.filter((name): name is string => typeof name === "string")
      : [],
  );
  const columns: ColumnInfo[] = Object.entries(jsonSchema.properties).map(([name, definition]) => {
    const rawType = isRecord(definition)
      ? definition.bsonType ?? definition.type
      : undefined;
    const types = Array.isArray(rawType) ? rawType : [rawType];
    const type = types.find((value) => typeof value === "string" && value !== "null");
    const dataType = typeof type === "string"
      ? ({
          int: "integer",
          long: "integer",
          double: "number",
          decimal: "numeric",
          number: "numeric",
          bool: "boolean",
          objectId: "objectId",
        } as Record<string, string>)[type] ?? type
      : "unknown";
    return {
      name,
      dataType,
      enumValues:
        isRecord(definition) && Array.isArray(definition.enum)
          ? definition.enum
          : undefined,
      nullable: !required.has(name),
      generated: name === "_id",
      primary: name === "_id",
    };
  });

  if (!columns.some((column) => column.name !== "_id")) return [];
  if (!columns.some((column) => column.name === "_id")) {
    columns.push({
      name: "_id",
      dataType: "objectId",
      nullable: false,
      generated: true,
      primary: true,
    });
  }
  return columns;
}

async function analyzeMongo(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<TableAnalysis> {
  const { client, db } = await openMongo(connection);
  try {
    const collectionInfo = await db
      .listCollections({ name: table.name }, { nameOnly: false })
      .next();
    if (!collectionInfo) throw new Error("The selected collection is no longer available.");
    const documents = await db
      .collection<Document>(table.name)
      .find({})
      .limit(sampleLimit)
      .toArray();
    const samples = documents.map(
      (document) => JSON.parse(JSON.stringify(document)) as Record<string, unknown>,
    );
    const fieldNames = [...new Set(samples.flatMap((sample) => Object.keys(sample)))];
    let columns: ColumnInfo[] = fieldNames.map((name) => {
      const values = documents
        .map((document) => document[name])
        .filter((value) => value != null);
      return {
        name,
        dataType: values.length ? inferMongoType(values[0]) : "unknown",
        nullable: true,
        generated: name === "_id",
        primary: name === "_id",
      };
    });
    const validatorColumns = mongoValidatorColumns(collectionInfo.options?.validator);
    if (!columns.length) {
      columns = validatorColumns;
    } else {
      const enumValuesByColumn = new Map(
        validatorColumns
          .filter((column) => column.enumValues !== undefined)
          .map((column) => [column.name, column.enumValues]),
      );
      columns = columns.map((column) =>
        enumValuesByColumn.has(column.name)
          ? { ...column, enumValues: enumValuesByColumn.get(column.name) }
          : column,
      );
    }
    const indexDescriptions = await db.collection(table.name).listIndexes().toArray();
    const indexes: IndexInfo[] = indexDescriptions.map((index) => ({
      name: index.name,
      columns: Object.keys(index.key),
      unique: index.unique === true,
      primary: index.name === "_id_",
    }));
    const hasMutitData = (await db.collection(table.name).findOne(
      { isMutit: true },
      { projection: { _id: 1 } },
    )) !== null;
    return { table, columns, indexes, samples, hasMutitData };
  } finally {
    await client.close();
  }
}

function escapeRedisGlob(value: string): string {
  return [...value].map((character) => (
    "*?[]\\".includes(character) ? `\\${character}` : character
  )).join("");
}

function isRedisKeyType(value: string): value is RedisKeyType {
  return ["hash", "string", "list", "set", "zset", "stream"].includes(value);
}

async function readRedisSample(
  client: Awaited<ReturnType<typeof openRedis>>,
  key: string,
  type: RedisKeyType,
): Promise<Record<string, unknown> | undefined> {
  if (type === "hash") {
    const values = await client.hGetAll(key);
    return Object.keys(values).length ? values : undefined;
  }
  if (type === "string") {
    const value = await client.get(key);
    return value === null ? undefined : { value };
  }
  if (type === "list") {
    const values = await client.sendCommand(["LRANGE", key, "0", String(sampleLimit - 1)]);
    return Array.isArray(values) && values.length ? { values } : undefined;
  }
  if (type === "set") {
    const values = await client.sendCommand(["SRANDMEMBER", key, String(sampleLimit)]);
    return Array.isArray(values) && values.length ? { values } : undefined;
  }
  if (type === "zset") {
    const values = await client.sendCommand([
      "ZREVRANGE",
      key,
      "0",
      String(sampleLimit - 1),
      "WITHSCORES",
    ]);
    if (!Array.isArray(values) || !values.length) return undefined;
    const entries = [];
    for (let index = 0; index + 1 < values.length; index += 2) {
      const score = Number(values[index + 1]);
      if (typeof values[index] === "string" && Number.isFinite(score)) {
        entries.push({ member: values[index], score });
      }
    }
    return entries.length ? { entries } : undefined;
  }

  const values = await client.sendCommand([
    "XREVRANGE",
    key,
    "+",
    "-",
    "COUNT",
    String(sampleLimit),
  ]);
  if (!Array.isArray(values) || !values.length) return undefined;
  const entries = values.flatMap((entry) => {
    if (!Array.isArray(entry) || !Array.isArray(entry[1])) return [];
    const fields = entry[1];
    const record: Record<string, string> = {};
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const field = fields[index];
      const value = fields[index + 1];
      if (typeof field === "string" && typeof value === "string") record[field] = value;
    }
    return Object.keys(record).length ? [record] : [];
  });
  return entries.length ? { entries } : undefined;
}

function inferRedisType(values: string[]): string {
  if (values.every((value) => /^[-+]?\d+$/.test(value))) return "integer";
  if (values.every((value) => value !== "" && Number.isFinite(Number(value)))) return "number";
  if (values.every((value) => /^(true|false)$/i.test(value))) return "boolean";
  if (
    values.every((value) =>
      /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) && Number.isFinite(Date.parse(value)),
    )
  ) {
    return "date";
  }
  return "string";
}

async function analyzeRedis(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<TableAnalysis> {
  const prefix = redisKeyPrefix(connection);
  if (table.name !== prefix) throw new Error("The selected Redis key prefix has changed.");

  const client = await openRedis(connection);
  try {
    const sampledKeys: Array<{ type: RedisKeyType; sample: Record<string, unknown> }> = [];
    const seenKeys = new Set<string>();
    let pagesScanned = 0;
    for await (const keys of client.scanIterator({
      MATCH: `${escapeRedisGlob(prefix)}*`,
      COUNT: 100,
    })) {
      pagesScanned++;
      for (const key of keys) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const keyType = await client.type(key);
        if (!isRedisKeyType(keyType)) continue;
        const sample = await readRedisSample(client, key, keyType);
        if (sample) sampledKeys.push({ type: keyType, sample });
        if (sampledKeys.length >= sampleLimit) break;
      }
      if (sampledKeys.length >= sampleLimit || pagesScanned >= 100) break;
    }
    const typeCounts = new Map<RedisKeyType, number>();
    for (const { type } of sampledKeys) typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
    const typePriority: RedisKeyType[] = ["hash", "string", "list", "set", "zset", "stream"];
    const redisType = [...typeCounts.entries()]
      .sort((left, right) =>
        right[1] - left[1] || typePriority.indexOf(left[0]) - typePriority.indexOf(right[0]),
      )[0]?.[0];
    const samples = redisType
      ? sampledKeys.filter((item) => item.type === redisType).map((item) => item.sample)
      : [];
    let hasMutitData = false;
    for await (const keys of client.scanIterator({
      MATCH: `${escapeRedisGlob(prefix)}mutit:*`,
      COUNT: 100,
    })) {
      if (keys.length) {
        hasMutitData = true;
        break;
      }
    }
    let columns: ColumnInfo[];
    if (!redisType || !samples.length) {
      columns = [];
    } else if (redisType === "hash") {
      const fieldNames = [...new Set(samples.flatMap((sample) => Object.keys(sample)))].sort();
      columns = fieldNames.map((name) => {
        const values = samples.flatMap((sample) => (
          typeof sample[name] === "string" ? [sample[name] as string] : []
        ));
        return {
          name,
          dataType: inferRedisType(values),
          nullable: values.length < samples.length,
          generated: false,
          primary: false,
        };
      });
    } else {
      const columnName = redisType === "string" ? "value" : redisType === "stream" || redisType === "zset"
        ? "entries"
        : "values";
      columns = [{
        name: columnName,
        dataType: redisType === "string" ? "string" : "array",
        nullable: false,
        generated: false,
        primary: false,
      }];
    }
    return { table, columns, indexes: [], samples, hasMutitData, redisType };
  } finally {
    await client.close();
  }
}

export async function analyzeTable(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<TableAnalysis> {
  validateConnection(connection);
  const tables = await listTables(connection);
  if (!tables.some((available) => sameTable(available, table))) {
    throw new Error("The selected table is not available in this database.");
  }

  if (connection.provider === "postgres") return analyzePostgres(connection, table);
  if (connection.provider === "mysql") return analyzeMysql(connection, table);
  if (connection.provider === "redis") return analyzeRedis(connection, table);
  return analyzeMongo(connection, table);
}

function normalizeRows(
  rows: Record<string, unknown>[],
  columns: ColumnInfo[],
): Record<string, unknown>[] {
  const insertable = columns.filter((column) => !column.generated);
  return rows.map((row, index) => {
    const normalized: Record<string, unknown> = {};
    for (const column of insertable) {
      if (Object.hasOwn(row, column.name)) {
        normalized[column.name] = row[column.name];
      } else if (!column.nullable) {
        throw new Error(`Generated row ${index + 1} is missing required column "${column.name}".`);
      }
    }
    return normalized;
  });
}

function addMutitColumn(columns: ColumnInfo[], name = "isMutit"): ColumnInfo[] {
  const marker = columns.find((column) => column.name === name);
  if (marker) {
    return columns.map((column) => (
      column === marker ? { ...column, generated: false } : column
    ));
  }
  return [
    ...columns,
    {
      name,
      dataType: "boolean",
      nullable: false,
      generated: false,
      primary: false,
    },
  ];
}

export async function prepareMutitInsert(
  connection: ConnectionConfig,
  table: TableRef,
  columns: ColumnInfo[],
): Promise<ColumnInfo[]> {
  if (connection.provider === "postgres") {
    const client = await openPostgres(connection);
    try {
      if (!columns.some((column) => column.name === "isMutit")) {
        const qualified = `${quotePostgres(table.schema ?? "public")}.${quotePostgres(table.name)}`;
        await client.query(
          `ALTER TABLE ${qualified}
           ADD COLUMN IF NOT EXISTS ${quotePostgres("isMutit")} BOOLEAN NOT NULL DEFAULT FALSE`,
        );
      }
    } finally {
      await client.end();
    }
    return addMutitColumn(columns);
  }

  if (connection.provider === "mysql") {
    const db = await openMysql(connection);
    const marker = columns.find((column) => column.name.toLowerCase() === "ismutit");
    const qualified = table.schema
      ? `${quoteMysql(table.schema)}.${quoteMysql(table.name)}`
      : quoteMysql(table.name);
    try {
      if (!marker) {
        try {
          await db.query(
            `ALTER TABLE ${qualified}
             ADD COLUMN ${quoteMysql("isMutit")} BOOLEAN NOT NULL DEFAULT FALSE`,
          );
        } catch (error) {
          if (
            typeof error !== "object" ||
            error === null ||
            !("code" in error) ||
            error.code !== "ER_DUP_FIELDNAME"
          ) {
            throw error;
          }
        }
      }
    } finally {
      await db.end();
    }
    return addMutitColumn(columns, marker?.name ?? "isMutit");
  }

  if (connection.provider === "mongodb") {
    const { client, db } = await openMongo(connection);
    try {
      const collectionInfo = await db
        .listCollections({ name: table.name }, { nameOnly: false })
        .next();
      if (!collectionInfo) throw new Error("The selected collection is no longer available.");
      const extension = extendMongoValidatorForMutit(collectionInfo.options?.validator);
      if (extension.changed) {
        await db.command({
          collMod: table.name,
          validator: extension.validator,
        });
      }
    } finally {
      await client.close();
    }
  }

  return columns;
}

export interface MutitRevertResult {
  deletedCount: number;
  metadataRemoved: boolean;
}

async function revertPostgresMutit(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<MutitRevertResult> {
  const client = await openPostgres(connection);
  const schemaName = table.schema ?? "public";
  const qualified = `${quotePostgres(schemaName)}.${quotePostgres(table.name)}`;
  try {
    await client.query("BEGIN");
    try {
      const marker = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND LOWER(column_name) = LOWER($3)
         ORDER BY (column_name = $3) DESC
         LIMIT 1`,
        [schemaName, table.name, "isMutit"],
      );
      const markerColumn = marker.rows[0]?.column_name;
      if (!markerColumn) {
        await client.query("COMMIT");
        return { deletedCount: 0, metadataRemoved: false };
      }
      const markerName = quotePostgres(markerColumn);

      const dependentView = await client.query<{ view_schema: string; view_name: string }>(
        `SELECT view_schema, view_name
         FROM information_schema.view_table_usage
         WHERE table_schema = $1 AND table_name = $2
         LIMIT 1`,
        [schemaName, table.name],
      );
      if (dependentView.rowCount) {
        const view = dependentView.rows[0];
        throw new Error(
          `Cannot revert Mutit data because view "${view.view_schema}.${view.view_name}" depends on this table. No data was changed.`,
        );
      }

      const deleted = await client.query(
        `DELETE FROM ${qualified} WHERE ${markerName} IS TRUE`,
      );
      await client.query(`ALTER TABLE ${qualified} DROP COLUMN ${markerName}`);
      await client.query("COMMIT");
      return { deletedCount: deleted.rowCount ?? 0, metadataRemoved: true };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
}

async function revertMysqlMutit(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<MutitRevertResult> {
  const db = await openMysql(connection);
  const qualified = table.schema
    ? `${quoteMysql(table.schema)}.${quoteMysql(table.name)}`
    : quoteMysql(table.name);
  try {
    const [columns] = await db.query<
      Array<RowDataPacket & { COLUMN_NAME: string }>
    >(
      `SELECT COLUMN_NAME
       FROM information_schema.columns
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE())
         AND TABLE_NAME = ?
         AND LOWER(COLUMN_NAME) = LOWER(?)
       LIMIT 1`,
      [table.schema ?? connection.database ?? null, table.name, "isMutit"],
    );
    const markerName = columns[0]?.COLUMN_NAME;
    if (!markerName) return { deletedCount: 0, metadataRemoved: false };

    const [dependentViews] = await db.query<
      Array<RowDataPacket & { VIEW_SCHEMA: string; VIEW_NAME: string }>
    >(
      `SELECT VIEW_SCHEMA, VIEW_NAME
       FROM information_schema.view_table_usage
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE())
         AND TABLE_NAME = ?
       LIMIT 1`,
      [table.schema ?? connection.database ?? null, table.name],
    );
    if (dependentViews.length) {
      const view = dependentViews[0];
      throw new Error(
        `Cannot revert Mutit data because view "${view.VIEW_SCHEMA}.${view.VIEW_NAME}" depends on this table. No data was changed.`,
      );
    }

    await db.beginTransaction();
    let deletedCount: number;
    try {
      const [deleted] = await db.query<ResultSetHeader>(
        `DELETE FROM ${qualified} WHERE ${quoteMysql(markerName)} IS TRUE`,
      );
      deletedCount = deleted.affectedRows;
      await db.commit();
    } catch (error) {
      await db.rollback();
      throw error;
    }

    try {
      await db.query(`ALTER TABLE ${qualified} DROP COLUMN ${quoteMysql(markerName)}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown schema error.";
      throw new Error(
        `Deleted ${deletedCount} marked rows, but could not remove the "${markerName}" column: ${detail}`,
      );
    }
    return { deletedCount, metadataRemoved: true };
  } finally {
    await db.end();
  }
}

async function revertMongoMutit(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<MutitRevertResult> {
  const { client, db } = await openMongo(connection);
  try {
    const collectionInfo = await db
      .listCollections({ name: table.name }, { nameOnly: false })
      .next();
    if (!collectionInfo) throw new Error("The selected collection is no longer available.");
    const views = await db.listCollections({ type: "view" }, { nameOnly: false }).toArray();
    const dependentView = findDependentMongoView(views, table.name);
    if (dependentView) {
      throw new Error(
        `Cannot revert Mutit data because view "${dependentView}" depends on this collection. No data was changed.`,
      );
    }

    const collection = db.collection(table.name);
    const extension = removeMutitFromMongoValidator(collectionInfo.options?.validator);
    if (extension.changed) {
      await db.command({
        collMod: table.name,
        validator: extension.validator,
      });
    }
    const deleted = await collection.deleteMany({ isMutit: true });
    const cleared = await collection.updateMany(
      { isMutit: { $exists: true } },
      { $unset: { isMutit: "" } },
    );
    return {
      deletedCount: deleted.deletedCount,
      metadataRemoved: deleted.deletedCount > 0 || cleared.modifiedCount > 0 || extension.changed,
    };
  } finally {
    await client.close();
  }
}

async function revertRedisMutit(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<MutitRevertResult> {
  const prefix = redisKeyPrefix(connection);
  if (table.name !== prefix) throw new Error("The selected Redis key prefix has changed.");

  const client = await openRedis(connection);
  let deletedCount = 0;
  let batch: string[] = [];
  try {
    const pattern = `${escapeRedisGlob(prefix)}mutit:*`;
    for await (const keys of client.scanIterator({ MATCH: pattern, COUNT: 100 })) {
      for (const key of keys) {
        batch.push(key);
        if (batch.length >= 500) {
          const command = ["DEL", ...batch] as const;
          const deleted = await client.sendCommand(command);
          if (typeof deleted !== "number") {
            throw new Error("Redis DEL returned an unexpected result.");
          }
          deletedCount += deleted;
          batch = [];
        }
      }
    }
    if (batch.length) {
      const command = ["DEL", ...batch] as const;
      const deleted = await client.sendCommand(command);
      if (typeof deleted !== "number") throw new Error("Redis DEL returned an unexpected result.");
      deletedCount += deleted;
    }
    return { deletedCount, metadataRemoved: deletedCount > 0 };
  } finally {
    await client.close();
  }
}

export async function revertMutitRecords(
  connection: ConnectionConfig,
  table: TableRef,
): Promise<MutitRevertResult> {
  validateConnection(connection);
  if (connection.provider === "postgres") return revertPostgresMutit(connection, table);
  if (connection.provider === "mysql") return revertMysqlMutit(connection, table);
  if (connection.provider === "mongodb") return revertMongoMutit(connection, table);
  return revertRedisMutit(connection, table);
}

async function insertPostgres(
  connection: ConnectionConfig,
  table: TableRef,
  columns: ColumnInfo[],
  rows: Record<string, unknown>[],
): Promise<void> {
  const client = await openPostgres(connection);
  const schema = quotePostgres(table.schema ?? "public");
  const name = quotePostgres(table.name);
  const insertable = columns.filter((column) => !column.generated);
  const qualified = `${schema}.${name}`;
  try {
    await client.query("BEGIN");
    const batchSize = Math.max(1, Math.floor(50_000 / Math.max(1, insertable.length)));
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      const batch = rows.slice(offset, offset + batchSize);
      if (!insertable.length) {
        for (const _row of batch) await client.query(`INSERT INTO ${qualified} DEFAULT VALUES`);
        continue;
      }
      const values: unknown[] = [];
      const tuples = batch.map((row) => {
        const tuple = insertable.map((column) => {
          values.push(row[column.name] ?? null);
          return `$${values.length}`;
        });
        return `(${tuple.join(", ")})`;
      });
      await client.query(
        `INSERT INTO ${qualified} (${insertable.map((column) => quotePostgres(column.name)).join(", ")})
         VALUES ${tuples.join(", ")}`,
        values,
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function insertMysql(
  connection: ConnectionConfig,
  table: TableRef,
  columns: ColumnInfo[],
  rows: Record<string, unknown>[],
): Promise<void> {
  const db = await openMysql(connection);
  const qualified = table.schema
    ? `${quoteMysql(table.schema)}.${quoteMysql(table.name)}`
    : quoteMysql(table.name);
  const insertable = columns.filter((column) => !column.generated);
  let transactionStarted = false;
  try {
    await db.beginTransaction();
    transactionStarted = true;
    const batchSize = Math.max(1, Math.floor(50_000 / Math.max(1, insertable.length)));
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      const batch = rows.slice(offset, offset + batchSize);
      if (!insertable.length) {
        for (const _row of batch) await db.query(`INSERT INTO ${qualified} () VALUES ()`);
        continue;
      }
      const values = batch.flatMap((row) => insertable.map((column) => row[column.name] ?? null));
      const tuple = `(${insertable.map(() => "?").join(", ")})`;
      await db.query(
        `INSERT INTO ${qualified} (${insertable.map((column) => quoteMysql(column.name)).join(", ")})
         VALUES ${batch.map(() => tuple).join(", ")}`,
        values,
      );
    }
    await db.commit();
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) await db.rollback();
    throw error;
  } finally {
    await db.end();
  }
}

async function insertMongo(
  connection: ConnectionConfig,
  table: TableRef,
  rows: Record<string, unknown>[],
): Promise<void> {
  const { client, db } = await openMongo(connection);
  try {
    await db.collection(table.name).insertMany(rows);
  } finally {
    await client.close();
  }
}

function serializeRedisValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("A generated value cannot be serialized for Redis.");
  return serialized;
}

function requiredRedisArray(
  row: Record<string, unknown>,
  column: string,
  redisType: RedisKeyType,
): unknown[] {
  const value = row[column];
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`Redis ${redisType} rows require a non-empty "${column}" array.`);
  }
  return value;
}

export function buildRedisCommands(
  key: string,
  row: Record<string, unknown>,
  redisType: RedisKeyType,
): string[][] {
  if (redisType === "hash") {
    const values = Object.entries(row).flatMap(([field, value]) => [
      field,
      serializeRedisValue(value),
    ]);
    if (!values.length) throw new Error("Redis hash rows must contain at least one field.");
    return [["HSET", key, ...values]];
  }
  if (redisType === "string") return [["SET", key, serializeRedisValue(row.value)]];
  if (redisType === "list" || redisType === "set") {
    const values = requiredRedisArray(row, "values", redisType).map(serializeRedisValue);
    return [[redisType === "list" ? "RPUSH" : "SADD", key, ...values]];
  }
  if (redisType === "zset") {
    const entries = requiredRedisArray(row, "entries", redisType);
    const values = entries.flatMap((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.member !== "string" ||
        typeof entry.score !== "number" ||
        !Number.isFinite(entry.score)
      ) {
        throw new Error("Redis sorted-set entries require string members and finite numeric scores.");
      }
      return [String(entry.score), entry.member];
    });
    return [["ZADD", key, ...values]];
  }

  const entries = requiredRedisArray(row, "entries", redisType);
  return entries.map((entry) => {
    if (!isRecord(entry)) {
      throw new Error("Redis stream entries must be objects with at least one field.");
    }
    const fields = Object.entries(entry).flatMap(([field, value]) => [
      field,
      serializeRedisValue(value),
    ]);
    if (!fields.length) {
      throw new Error("Redis stream entries must be objects with at least one field.");
    }
    return ["XADD", key, "*", ...fields];
  });
}

async function insertRedis(
  connection: ConnectionConfig,
  table: TableRef,
  rows: Record<string, unknown>[],
  redisType: RedisKeyType,
): Promise<void> {
  const prefix = redisKeyPrefix(connection);
  if (table.name !== prefix) throw new Error("The selected Redis key prefix has changed.");

  const client = await openRedis(connection);
  try {
    const transaction = client.multi();
    for (const row of rows) {
      const key = `${prefix}mutit:${randomUUID()}`;
      for (const command of buildRedisCommands(key, row, redisType)) {
        transaction.addCommand(command);
      }
    }
    await transaction.exec();
  } finally {
    await client.close();
  }
}

export async function insertRowsBatch(
  connection: ConnectionConfig,
  table: TableRef,
  columns: ColumnInfo[],
  rows: Record<string, unknown>[],
  redisType?: RedisKeyType,
): Promise<number> {
  if (!rows.length) throw new Error("There are no generated rows to insert.");
  if (rows.length > 10_000) throw new Error("An insert batch is limited to 10,000 rows.");
  const markerColumnName = connection.provider === "mysql"
    ? columns.find((column) => column.name.toLowerCase() === "ismutit")?.name ?? "isMutit"
    : "isMutit";
  const markedRows = connection.provider === "postgres" || connection.provider === "mysql"
    ? rows.map((row) => ({ ...row, [markerColumnName]: true }))
    : rows;
  const normalized = normalizeRows(markedRows, columns);

  if (connection.provider === "postgres") {
    await insertPostgres(connection, table, columns, normalized);
  } else if (connection.provider === "mysql") {
    await insertMysql(connection, table, columns, normalized);
  } else if (connection.provider === "redis") {
    if (!redisType) throw new Error("The generated Redis key type is missing.");
    await insertRedis(connection, table, normalized, redisType);
  } else {
    await insertMongo(
      connection,
      table,
      normalized.map((row) => ({ ...row, isMutit: true })),
    );
  }
  return normalized.length;
}

export function isProvider(value: unknown): value is Provider {
  return value === "postgres" || value === "mysql" || value === "mongodb" || value === "redis";
}

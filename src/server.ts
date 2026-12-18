import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  analyzeTable,
  insertRowsBatch,
  isProvider,
  listTables,
  prepareMutitInsert,
  revertMutitRecords,
} from "./database.ts";
import {
  createGenerationPlan,
  generateRowsBatch,
  type GenerationPlan,
  type LlmConfig,
} from "./generator.ts";
import type { ConnectionConfig, TableRef } from "./shared.ts";

class RequestError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RequestError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function parseConnection(value: unknown): ConnectionConfig {
  const input = objectValue(value, "Connection");
  if (!isProvider(input.provider)) {
    throw new RequestError("Choose PostgreSQL, MySQL, MongoDB, or Redis.");
  }
  if (typeof input.uri !== "string" || !input.uri.trim()) {
    throw new RequestError("Enter a database connection URI.");
  }
  if (input.uri.length > 4_000) throw new RequestError("The connection URI is too long.");
  if (input.database !== undefined && typeof input.database !== "string") {
    throw new RequestError("Database name must be a string.");
  }
  if (input.keyPrefix !== undefined && typeof input.keyPrefix !== "string") {
    throw new RequestError("Redis key prefix must be a string.");
  }
  if (typeof input.keyPrefix === "string" && input.keyPrefix.length > 256) {
    throw new RequestError("The Redis key prefix is too long.");
  }
  if (input.provider === "redis" && !input.keyPrefix?.trim()) {
    throw new RequestError("Enter a Redis key prefix.");
  }
  return {
    provider: input.provider,
    uri: input.uri.trim(),
    ...(typeof input.database === "string" && input.database.trim()
      ? { database: input.database.trim() }
      : {}),
    ...(typeof input.keyPrefix === "string" && input.keyPrefix.trim()
      ? { keyPrefix: input.keyPrefix.trim() }
      : {}),
  };
}

function parseTable(value: unknown): TableRef {
  const input = objectValue(value, "Table");
  if (typeof input.name !== "string" || !input.name.trim()) {
    throw new RequestError("Choose a table, collection, or Redis key prefix.");
  }
  if (input.schema !== undefined && typeof input.schema !== "string") {
    throw new RequestError("Table schema must be a string.");
  }
  return {
    name: input.name,
    ...(typeof input.schema === "string" ? { schema: input.schema } : {}),
  };
}

function asyncRoute(
  handler: (request: Request, response: Response) => Promise<void>,
) {
  return (request: Request, response: Response, next: NextFunction) => {
    void handler(request, response).catch(next);
  };
}

interface StoredGeneration extends GenerationPlan {
  id: string;
  createdAt: number;
  status: "ready" | "running" | "completed" | "failed";
}

interface InsertJob {
  id: string;
  generationId: string;
  total: number;
  inserted: number;
  status: "running" | "completed" | "failed";
  error?: string;
  updatedAt: number;
}

const maxRows = 1_000_000;
const insertBatchSize = 5_000;
const stateTtlMs = 60 * 60 * 1_000;
const maxPendingGenerations = 100;
const llmModel = process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
const generations = new Map<string, StoredGeneration>();
const insertJobs = new Map<string, InsertJob>();
let validatingInsertJobs = 0;
let revertInProgress = false;

function getLlmConfig(apiKey: unknown): LlmConfig {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new RequestError("Enter a Gemini API key to enable generation.");
  }
  if (apiKey.trim().length > 1_000) throw new RequestError("The Gemini API key is too long.");
  return {
    apiKey: apiKey.trim(),
    model: llmModel,
  };
}

function cleanupExpiredState(): void {
  const cutoff = Date.now() - stateTtlMs;
  for (const [id, generation] of generations) {
    if (generation.status !== "running" && generation.createdAt < cutoff) {
      generations.delete(id);
    }
  }
  for (const [id, job] of insertJobs) {
    if (job.status !== "running" && job.updatedAt < cutoff) insertJobs.delete(id);
  }
}

function sameTable(left: TableRef, right: TableRef): boolean {
  return left.name === right.name && left.schema === right.schema;
}

function sameColumns(left: GenerationPlan["analysis"]["columns"], right: GenerationPlan["analysis"]["columns"]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameIndexes(
  left: GenerationPlan["analysis"]["indexes"],
  right: GenerationPlan["analysis"]["indexes"],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function runInsertJob(
  job: InsertJob,
  generation: StoredGeneration,
  connection: ConnectionConfig,
): Promise<void> {
  try {
    const columns = await prepareMutitInsert(
      connection,
      generation.analysis.table,
      generation.analysis.columns,
    );
    for (let offset = 0; offset < generation.count; offset += insertBatchSize) {
      const count = Math.min(insertBatchSize, generation.count - offset);
      const rows = generateRowsBatch(generation, offset, count);
      job.inserted += await insertRowsBatch(
        connection,
        generation.analysis.table,
        columns,
        rows,
        generation.analysis.redisType,
      );
      job.updatedAt = Date.now();
    }
    job.status = "completed";
    job.updatedAt = Date.now();
    generation.status = "completed";
    generations.delete(generation.id);
  } catch (error) {
    job.status = "failed";
    job.error = error instanceof Error ? error.message : "The insert job failed.";
    job.updatedAt = Date.now();
    generation.status = "failed";
    generations.delete(generation.id);
  }
}

const app = express();
const allowedOrigin = process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173";

app.disable("x-powered-by");
app.use(cors({ origin: allowedOrigin, methods: ["GET", "POST"] }));
app.use(express.json({ limit: "15mb" }));

app.get("/api/health", (_request, response) => {
  response.json({ status: "ok" });
});

app.post(
  "/api/connect",
  asyncRoute(async (request, response) => {
    const connection = parseConnection(request.body?.connection);
    const tables = await listTables(connection);
    response.json({ tables });
  }),
);

app.post(
  "/api/analyze",
  asyncRoute(async (request, response) => {
    const connection = parseConnection(request.body?.connection);
    const table = parseTable(request.body?.table);
    const analysis = await analyzeTable(connection, table);
    response.json(analysis);
  }),
);

app.post(
  "/api/revert",
  asyncRoute(async (request, response) => {
    if (request.body?.confirmed !== true) {
      throw new RequestError("Confirm the Mutit rollback before continuing.");
    }
    if (revertInProgress) {
      throw new RequestError("A Mutit rollback is already running. Try again shortly.", 409);
    }
    const runningJobs = [...insertJobs.values()].some((job) => job.status === "running");
    if (runningJobs || validatingInsertJobs > 0) {
      throw new RequestError("Wait for active insert jobs to finish before reverting Mutit data.", 409);
    }

    const connection = parseConnection(request.body?.connection);
    const table = parseTable(request.body?.table);
    revertInProgress = true;
    try {
      const tables = await listTables(connection);
      if (!tables.some((available) => sameTable(available, table))) {
        throw new RequestError("The selected target is no longer available.", 409);
      }
      response.json(await revertMutitRecords(connection, table));
    } finally {
      revertInProgress = false;
    }
  }),
);

app.post(
  "/api/generate",
  asyncRoute(async (request, response) => {
    if (revertInProgress) {
      throw new RequestError("A Mutit rollback is running. Try generating again when it finishes.", 409);
    }
    const connection = parseConnection(request.body?.connection);
    const table = parseTable(request.body?.table);
    const prompt = request.body?.prompt;
    const count = request.body?.count;
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new RequestError("Describe the mock data you want to generate.");
    }
    if (prompt.length > 4_000) throw new RequestError("The prompt must be 4,000 characters or fewer.");
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > maxRows) {
      throw new RequestError(`Choose a row count between 1 and ${maxRows.toLocaleString()}.`);
    }
    const llm = getLlmConfig(request.body?.geminiApiKey);
    cleanupExpiredState();
    if (generations.size >= maxPendingGenerations) {
      throw new RequestError("Too many pending previews. Wait for old previews to expire or finish an insert.", 429);
    }
    const analysis = await analyzeTable(connection, table);
    const result = await createGenerationPlan(
      analysis,
      count,
      prompt.trim(),
      llm,
      connection.provider,
    );
    const generationId = randomUUID();
    const generation: StoredGeneration = {
      ...result.plan,
      id: generationId,
      createdAt: Date.now(),
      status: "ready",
    };
    generations.set(generationId, generation);
    response.json({
      generationId,
      count,
      rows: result.previewRows,
      retrievedCount: generation.retrievedCount,
      generator: "gemini",
      analysis: generation.analysis,
    });
  }),
);

app.post(
  "/api/insert",
  asyncRoute(async (request, response) => {
    if (revertInProgress) {
      throw new RequestError("A Mutit rollback is running. Try inserting again when it finishes.", 409);
    }
    const connection = parseConnection(request.body?.connection);
    const table = parseTable(request.body?.table);
    const generationId = request.body?.generationId;
    if (typeof generationId !== "string" || !generationId) {
      throw new RequestError("Generate a preview before starting an insert.");
    }
    cleanupExpiredState();
    const generation = generations.get(generationId);
    if (!generation) {
      throw new RequestError("This generation expired. Generate a new preview before inserting.", 404);
    }
    if (generation.status !== "ready") {
      throw new RequestError("This generation has already been used or is currently inserting.", 409);
    }
    if (!sameTable(generation.analysis.table, table)) {
      throw new RequestError("The selected table does not match the generated preview.", 409);
    }
    const runningJobs = [...insertJobs.values()].filter((job) => job.status === "running").length;
    if (runningJobs + validatingInsertJobs >= 2) {
      throw new RequestError("Two insert jobs are already running. Try again shortly.", 429);
    }

    validatingInsertJobs++;
    generation.status = "running";
    try {
      if (connection.provider === "redis" || generation.schemaInferred) {
        const availableTables = await listTables(connection);
        if (!availableTables.some((available) => sameTable(available, table))) {
          throw new RequestError("The selected target changed after preview. Analyze it and generate again.", 409);
        }
      } else {
        const currentAnalysis = await analyzeTable(connection, table);
        if (
          !sameColumns(generation.analysis.columns, currentAnalysis.columns) ||
          !sameIndexes(generation.analysis.indexes, currentAnalysis.indexes)
        ) {
          throw new RequestError("The table schema changed after preview. Analyze the table and generate again.", 409);
        }
      }
    } catch (error) {
      validatingInsertJobs--;
      generation.status = "ready";
      throw error;
    }

    validatingInsertJobs--;
    const job: InsertJob = {
      id: randomUUID(),
      generationId,
      total: generation.count,
      inserted: 0,
      status: "running",
      updatedAt: Date.now(),
    };
    insertJobs.set(job.id, job);
    void runInsertJob(job, generation, connection);
    response.status(202).json({ jobId: job.id });
  }),
);

app.get(
  "/api/insert/:jobId",
  (request, response, next) => {
    try {
      cleanupExpiredState();
      const job = insertJobs.get(request.params.jobId);
      if (!job) throw new RequestError("The insert job was not found or has expired.", 404);
      response.json({
        status: job.status,
        inserted: job.inserted,
        total: job.total,
        ...(job.error ? { error: job.error } : {}),
      });
    } catch (error) {
      next(error);
    }
  },
);

if (process.env.NODE_ENV === "production") {
  const publicDir = fileURLToPath(new URL("./public/", import.meta.url));
  app.use(express.static(publicDir));
  app.get("*", (_request, response) => {
    response.sendFile(fileURLToPath(new URL("./public/index.html", import.meta.url)));
  });
}

app.use(
  (error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    const errorStatus =
      typeof error === "object" && error !== null && "status" in error
        ? error.status
        : undefined;
    const status =
      error instanceof RequestError
        ? error.status
        : typeof errorStatus === "number" && errorStatus >= 400 && errorStatus < 600
          ? errorStatus
          : 500;
    const message = error instanceof Error ? error.message : "The request could not be completed.";
    response.status(status).json({ error: message });
  },
);

const port = Number(process.env.PORT ?? 3001);
app.listen(port, "127.0.0.1", () => {
  console.log(`mutit API listening at http://127.0.0.1:${port}`);
});

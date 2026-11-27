import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { fileURLToPath } from "node:url";
import { analyzeTable, insertRows, isProvider, listTables } from "./database.ts";
import { generateRows } from "./generator.ts";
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
    throw new RequestError("Choose PostgreSQL, MySQL, or MongoDB.");
  }
  if (typeof input.uri !== "string" || !input.uri.trim()) {
    throw new RequestError("Enter a database connection URI.");
  }
  if (input.uri.length > 4_000) throw new RequestError("The connection URI is too long.");
  if (input.database !== undefined && typeof input.database !== "string") {
    throw new RequestError("Database name must be a string.");
  }
  return {
    provider: input.provider,
    uri: input.uri.trim(),
    ...(typeof input.database === "string" && input.database.trim()
      ? { database: input.database.trim() }
      : {}),
  };
}

function parseTable(value: unknown): TableRef {
  const input = objectValue(value, "Table");
  if (typeof input.name !== "string" || !input.name.trim()) {
    throw new RequestError("Choose a table or collection.");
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
  "/api/generate",
  asyncRoute(async (request, response) => {
    const connection = parseConnection(request.body?.connection);
    const table = parseTable(request.body?.table);
    const prompt = request.body?.prompt;
    const count = request.body?.count;
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new RequestError("Describe the mock data you want to generate.");
    }
    if (prompt.length > 4_000) throw new RequestError("The prompt must be 4,000 characters or fewer.");
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 10_000) {
      throw new RequestError("Choose a row count between 1 and 10,000.");
    }
    const analysis = await analyzeTable(connection, table);
    const result = await generateRows(analysis, count, prompt.trim());
    response.json(result);
  }),
);

app.post(
  "/api/insert",
  asyncRoute(async (request, response) => {
    const connection = parseConnection(request.body?.connection);
    const table = parseTable(request.body?.table);
    if (!Array.isArray(request.body?.rows)) throw new RequestError("Rows must be an array.");
    const rows = request.body.rows.map((row: unknown, index: number) => {
      try {
        return objectValue(row, `Row ${index + 1}`) as Record<string, unknown>;
      } catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError(`Row ${index + 1} must be an object.`);
      }
    });
    const inserted = await insertRows(connection, table, rows);
    response.json({ inserted });
  }),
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

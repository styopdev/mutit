
# mutit

Prompt-driven mock data generation for PostgreSQL, MySQL, MongoDB, and Redis.

<img width="374" alt="image" src="https://github.com/user-attachments/assets/236dbe82-25da-4440-a17e-5fc802195af4" />

Connect to a database, select a table or collection, or enter a Redis key prefix, and describe the data you need. mutit inspects the schema and a small sample of existing records, generates mock rows, and lets you preview them before explicitly inserting them.

Table analysis reports index names, indexed columns, and unique/primary status for PostgreSQL, MySQL, and MongoDB. Requests of 100,000 rows or more show an index-maintenance warning when indexes are present. Indexes are never disabled or modified; unique indexes can still reject generated duplicates.

## Run locally

Requirements: Node.js 22.18 or newer.

The client build targets Chrome 87+, Edge 88+, Firefox 78+, and Safari 14.1+. Internet Explorer is not supported.
<img width="600"  alt="mutit2Capture" src="https://github.com/user-attachments/assets/f90378ef-c67f-4415-8983-039b62205782" />

<img width="600" alt="mutitCapture" src="https://github.com/user-attachments/assets/df987feb-0f35-4741-9ae8-578918f0ad57" />
```sh
npm install
npm run dev
```

Open the Vite URL shown in the terminal (by default `http://127.0.0.1:5173`). Paste a database connection URI, connect, select a table or collection (or enter a Redis key prefix), analyze it, and enter a prompt. For example:

> Generate 1,000 realistic users with English names and unique email addresses.

## Gemini AI generation

mutit calls Google's Gemini `generateContent` API from the Node server. Create an API key in [Google AI Studio](https://aistudio.google.com/api-keys), then enter it in the Gemini API key field before generating data. The default model is `gemini-3.8-flash`:

```dotenv
GEMINI_MODEL=gemini-3.8-flash
```

The Node server loads `.env` automatically during `npm run dev` and `npm start`.

- `GEMINI_MODEL` defaults to `gemini-3.8-flash`; set it to another Gemini model available to your API key if needed.

Enter the Gemini API key in the UI for each generation session. The key is held in browser memory, sent to the local API for generation, and forwarded to Google in the `x-goog-api-key` header; mutit does not save it or store it in `.env`. Gemini requests use JSON response mode with up to 4096 output tokens and expect a JSON object containing a `rows` array. The model generates at most 20 seed rows in one request. The prompt, table schema, and up to 8 sample rows retrieved by keyword overlap (not vector embeddings) are sent to Gemini. Local expansion draws text and category values from those seeds, while typed rules generate values such as numbers, dates, and booleans. This avoids fixed name/brand catalogs and does not call the model once per output row, but large jobs can repeat seed categories. A generation request returns only a 10-row preview; the full dataset is generated in server-side batches after you confirm insertion.

The Gemini API has a limited free tier, subject to model availability and rate limits. Check Google's current [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing); on the free tier, Google may use submitted content to improve its products.

Explicit enum choices are included in the generation context and enforced for PostgreSQL enum types, MySQL `ENUM` columns, and MongoDB `$jsonSchema` enum validators. AI values outside those choices are replaced with allowed values. MongoDB collections without enum validators and Redis targets do not expose enum constraints to mutit.

## Large inserts

The UI and API accept up to 1,000,000 rows. After confirmation, mutit generates and sends rows in 5,000-row batches, keeping the full dataset out of the browser and reporting insert progress. PostgreSQL and MySQL batches are committed individually, and Redis batches use `MULTI/EXEC`; if a later batch fails, earlier batches remain inserted. The current implementation opens and closes a database connection for each batch, so network latency can add noticeable overhead.

Inserted records are marked for later cleanup: PostgreSQL and MySQL tables get an `isMutit` boolean column if needed (existing rows default to `false`), MongoDB documents get `isMutit: true` (strict JSON Schema validators are extended to allow it), and Redis-generated keys carry an internal marker in their names. These markers are added during insertion and are not shown in the preview or app interface.

After analyzing a target, **Revert all Mutit data** permanently deletes marked rows, documents, or Redis keys from that target and removes any `isMutit` column, document field, or validator property found there. It requires a separate confirmation and does not affect other tables or collections. Views are not selectable targets; rollback also refuses to proceed when a view depends on the selected SQL table or MongoDB collection.

Rollback can require multiple database operations and is not atomic on every provider. In particular, MySQL commits row deletion before dropping the marker column; if a later step fails, the error reports the partial result and the rollback can be retried.

This is a supported batch size in the application, not a guarantee that every million-row job will succeed. Actual performance and success depend on the database, row size, indexes, constraints, available resources, and server limits:

- PostgreSQL supports multi-row `INSERT`, and mutit caps query parameters at 50,000 (below PostgreSQL's documented 65,535 limit). PostgreSQL recommends `COPY` for faster large data loads; mutit does not use `COPY` yet.
- MySQL supports multi-value `INSERT`, but each generated statement must fit the server and client `max_allowed_packet` limits. MySQL 8.4 documents a 64 MB default for the server; a fixed 5,000-row batch can exceed the limit when values are large.
- MongoDB's Node.js driver batches `insertMany()` writes; the app sends 5,000 documents per call, below MongoDB's documented 100,000-document write-batch limit. Ordered inserts can partially succeed before an error, and the displayed count may not include documents inserted in the failing batch.
- Redis supports native strings, hashes, lists, sets, sorted sets, and streams. Analysis samples up to 20 supported keys under the prefix and selects the most common sampled type; new keys use that type. If none are found, the prompt and AI choose a type and data shape. Hash scalar values are stored as strings (nested values as JSON); list and set members, sorted-set members, and stream fields are likewise serialized to strings. Each analysis scans at most 100 `SCAN` pages. Unsupported Redis module types are skipped, and Redis Cluster is not supported yet.
- Redis `MULTI/EXEC` executes each 5,000-row batch as a transaction, but a failed command or lost connection can leave the outcome of that batch uncertain; verify Redis before retrying.

Benchmark with the target database and table before relying on million-row jobs. The project has not yet been tested with a live million-row database insert.

## Safety and current scope

- Database credentials are held only in the browser's in-memory form state and sent to the local API for each request; mutit does not save them.
- The Gemini API key is entered in the browser, held in memory, sent to the local API, and forwarded to Google; mutit does not save it. The prompt, schema (including index metadata), and selected sample rows are sent to Gemini; do not use this with sensitive production data.
- Connections are read for table/key-prefix discovery and analysis. Inserts happen only after preview and a separate confirmation.
- The API binds to `127.0.0.1` by default. Keep it local and use database credentials with only the permissions you need.
- Preview plans and insert-job state are kept in server memory for up to one hour. Restarting the server loses pending previews and job progress; it does not undo batches already inserted.
- PostgreSQL and MySQL schemas come from database metadata, even when tables contain no rows. MongoDB uses up to 20 existing documents or a collection's `$jsonSchema` validator; when neither provides fields, MongoDB and Redis use the prompt and generated seed rows to infer a schema. MongoDB assigns `_id` on insert when that fallback is used.
- This is an early MVP: a hosted model generates up to 20 seed rows and schema-aware rules expand them. Review generated data before inserting, especially for tables with unique or custom constraints.

References: [PostgreSQL bulk-load guidance](https://www.postgresql.org/docs/current/populate.html), [PostgreSQL limits](https://www.postgresql.org/docs/current/limits.html), [MySQL insert optimization](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/insert-optimization.html), [MySQL packet limits](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/packet-too-large.html), [MongoDB `insertMany()`](https://www.mongodb.com/docs/manual/reference/method/db.collection.insertmany/), [Redis `SCAN`](https://redis.io/docs/latest/commands/scan/), [Redis hashes](https://redis.io/docs/latest/develop/data-types/hashes/).

## Build and run

```sh
npm run build
npm start
```

The production server serves the built web app and API on `http://127.0.0.1:3001`. Set `PORT` to change the port and `WEB_ORIGIN` if the UI is served from a different origin.

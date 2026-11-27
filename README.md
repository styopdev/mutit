# mutit

Prompt-driven mock data generation for PostgreSQL, MySQL, and MongoDB.

<img width="374" alt="image" src="https://github.com/user-attachments/assets/236dbe82-25da-4440-a17e-5fc802195af4" />

Connect to a database, select a table or collection, and describe the data you need. mutit inspects the schema and a small sample of existing records, generates mock rows, and lets you preview them before explicitly inserting them.

## Run locally

Requirements: Node.js 22.18 or newer.

```sh
npm install
npm run dev
```

Open the Vite URL shown in the terminal (by default `http://127.0.0.1:5173`). Paste a database connection URI, connect, select a table, analyze it, and enter a prompt. For example:

> Generate 1,000 realistic users with English names and unique email addresses.

Generation works locally without an AI service. To use an OpenAI-compatible chat completions endpoint for up to 20 context-aware seed rows, configure these environment variables before starting the app:

```text
OPENAI_API_KEY=your-key
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini
```

The model receives the prompt, selected table's schema, and up to 8 sample rows retrieved from the table. Retrieval currently ranks sampled records by keyword overlap (not vector embeddings). The remaining rows are expanded locally so large row counts do not require a large model response. Do not enable a hosted model if the sample data is not appropriate to send to that provider.

## Safety and current scope

- Database credentials are held only in the browser's in-memory form state and sent to the local API for each request; mutit does not save them.
- Connections are read for table discovery and analysis. Inserts happen only after preview and a separate confirmation.
- The API binds to `127.0.0.1` by default. Keep it local and use database credentials with only the permissions you need.
- PostgreSQL and MySQL schemas come from database metadata. MongoDB fields and types are inferred from up to 20 existing documents, so an empty collection cannot yet be analyzed.
- This is an early MVP: local generation uses schema-aware rules and sample values, not a trained model. Review generated data before inserting, especially for tables with unique or custom constraints.

## Build and run

```sh
npm run build
npm start
```

The production server serves the built web app and API on `http://127.0.0.1:3001`. Set `PORT` to change the port and `WEB_ORIGIN` if the UI is served from a different origin.

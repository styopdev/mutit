
# mutit

Prompt-driven mock data generation for PostgreSQL, MySQL, MongoDB, and Redis.

<img width="374" alt="mutit" src="https://github.com/user-attachments/assets/236dbe82-25da-4440-a17e-5fc802195af4" />

Connect to a database, select a table or collection, or enter a Redis key prefix, and describe the data you need. mutit inspects the schema and sample records, generates mock rows, and lets you preview them before inserting.

## Run locally

<img width="500" alt="9aab4d02-f006-45da-a4d6-6df94085b44f" src="https://github.com/user-attachments/assets/7197e2c8-8a9a-4877-903f-70ff0ec2e5ce" />

Requirements: Node.js 22.18 or newer.

```sh
npm install
npm run dev
```

Open `http://127.0.0.1:5173`. Connect with a database URI, select a target, analyze it, and enter a prompt such as:

> Generate 1,000 realistic users with English names and unique email addresses.

## Gemini generation

Create an API key in [Google AI Studio](https://aistudio.google.com/api-keys) and enter it in the UI. It is kept in browser memory, sent to the local API, and forwarded to Google; it is not saved in `.env` or by mutit.

The default model is `gemini-3.8-flash`. Set `GEMINI_MODEL` in `.env` to use another available Gemini model:

```dotenv
GEMINI_MODEL=gemini-3.8-flash
```

Gemini generates up to 20 seed rows from the prompt, schema, and up to 8 sample rows. Local rules expand those seeds to larger datasets. Enum values are enforced where PostgreSQL, MySQL, and MongoDB provide them. Preview requests return 10 rows; confirmed inserts are generated server-side in batches.

Google's API may have availability limits or a free tier with data-use terms. Review [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing) and avoid submitting sensitive data.

## Large inserts

The application accepts up to 1,000,000 rows and inserts in 5,000-row batches. PostgreSQL and MySQL commit batches individually; Redis batches use `MULTI/EXEC`. Earlier batches may remain inserted if a later batch fails.

Inserted data is marked for cleanup:

- PostgreSQL/MySQL: `isMutit` boolean column
- MongoDB: `isMutit: true`
- Redis: internal marker in generated keys

**Revert all Mutit data** removes marked data from the analyzed target after separate confirmation. Rollback is not atomic across every database operation.

Large-job success depends on row size, indexes, constraints, resources, and database limits. PostgreSQL, MySQL, and MongoDB indexes can add maintenance cost, and unique constraints may reject duplicates. Benchmark your target before relying on million-row jobs.

## Safety

- Database credentials remain in browser memory and are sent only to the local API.
- The API is bound to `127.0.0.1` by default. Use least-privilege database credentials.
- Inserts require preview and separate confirmation.
- Preview and job state stay in server memory for up to one hour and are lost on restart.
- MongoDB and Redis infer fallback schemas from prompts and seed rows.
- Review generated data before insertion, especially for unique or custom constraints.

## Build and run

```sh
npm run build
npm start
```

The production server serves the app and API on `http://127.0.0.1:3001`. Set `PORT` or `WEB_ORIGIN` to change these settings.

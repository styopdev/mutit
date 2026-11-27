import { useMemo, useState } from "react";
import type {
  ConnectionConfig,
  Provider,
  TableAnalysis,
  TableRef,
} from "../shared.ts";

interface GeneratedResult {
  rows: Record<string, unknown>[];
  retrievedCount: number;
  generator: "local" | "ai";
}

type BusyAction = "connect" | "analyze" | "generate" | "insert" | null;

const providerDetails: Record<Provider, { label: string; placeholder: string }> = {
  postgres: {
    label: "PostgreSQL",
    placeholder: "postgresql://user:password@localhost:5432/my_database",
  },
  mysql: {
    label: "MySQL",
    placeholder: "mysql://user:password@localhost:3306/my_database",
  },
  mongodb: {
    label: "MongoDB",
    placeholder: "mongodb://user:password@localhost:27017",
  },
};

async function post<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(result.error ?? `Request failed (${response.status}).`);
  return result;
}

function tableLabel(table: TableRef): string {
  return table.schema ? `${table.schema}.${table.name}` : table.name;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function Icon({
  name,
  size = 18,
}: {
  name: "database" | "sparkles" | "arrow" | "check" | "lock" | "refresh" | "layers";
  size?: number;
}) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  const paths = {
    database: (
      <>
        <ellipse cx="12" cy="5" rx="8" ry="3" />
        <path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
        <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
      </>
    ),
    sparkles: (
      <>
        <path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z" />
        <path d="m19 14 .9 2.1L22 17l-2.1.9L19 20l-.9-2.1L16 17l2.1-.9L19 14Z" />
      </>
    ),
    arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
    check: <path d="m5 12 4 4L19 6" />,
    lock: (
      <>
        <rect x="4" y="10" width="16" height="11" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3" />
      </>
    ),
    refresh: (
      <>
        <path d="M20 7v5h-5" />
        <path d="M4 17v-5h5" />
        <path d="M5.6 9a7 7 0 0 1 11.6-2L20 12M4 12l2.8 5a7 7 0 0 0 11.6-2" />
      </>
    ),
    layers: (
      <>
        <path d="m12 3 9 5-9 5-9-5 9-5Z" />
        <path d="m3 12 9 5 9-5M3 16l9 5 9-5" />
      </>
    ),
  };
  return <svg {...common}>{paths[name]}</svg>;
}

export default function App() {
  const [provider, setProvider] = useState<Provider>("postgres");
  const [uri, setUri] = useState("");
  const [database, setDatabase] = useState("");
  const [tables, setTables] = useState<TableRef[]>([]);
  const [selectedIndex, setSelectedIndex] = useState("");
  const [analysis, setAnalysis] = useState<TableAnalysis | null>(null);
  const [prompt, setPrompt] = useState("Generate 1,000 realistic users with English names.");
  const [count, setCount] = useState("1000");
  const [generated, setGenerated] = useState<GeneratedResult | null>(null);
  const [confirmInsert, setConfirmInsert] = useState(false);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const selectedTable = selectedIndex === "" ? null : tables[Number(selectedIndex)] ?? null;
  const connection = useMemo<ConnectionConfig>(
    () => ({
      provider,
      uri,
      ...(database.trim() ? { database: database.trim() } : {}),
    }),
    [provider, uri, database],
  );
  const previewColumns = analysis?.columns.filter((column) => !column.generated).slice(0, 5) ?? [];
  const previewRows = generated?.rows.slice(0, 10) ?? [];

  function clearResults() {
    setAnalysis(null);
    setGenerated(null);
    setConfirmInsert(false);
    setNotice("");
  }

  function changeProvider(value: Provider) {
    setProvider(value);
    setTables([]);
    setSelectedIndex("");
    clearResults();
    setError("");
  }

  async function connect() {
    setBusy("connect");
    setError("");
    setNotice("");
    clearResults();
    try {
      const result = await post<{ tables: TableRef[] }>("/api/connect", { connection });
      setTables(result.tables);
      setSelectedIndex(result.tables.length ? "0" : "");
      if (!result.tables.length) setNotice("Connected successfully, but no tables were found.");
    } catch (caught) {
      setTables([]);
      setSelectedIndex("");
      setError(caught instanceof Error ? caught.message : "Could not connect to the database.");
    } finally {
      setBusy(null);
    }
  }

  async function analyze() {
    if (!selectedTable) return;
    setBusy("analyze");
    setError("");
    setNotice("");
    setGenerated(null);
    setConfirmInsert(false);
    try {
      const result = await post<TableAnalysis>("/api/analyze", {
        connection,
        table: selectedTable,
      });
      setAnalysis(result);
    } catch (caught) {
      setAnalysis(null);
      setError(caught instanceof Error ? caught.message : "Could not analyze the table.");
    } finally {
      setBusy(null);
    }
  }

  async function generate() {
    if (!selectedTable) return;
    setBusy("generate");
    setError("");
    setNotice("");
    setConfirmInsert(false);
    try {
      const result = await post<GeneratedResult>("/api/generate", {
        connection,
        table: selectedTable,
        prompt,
        count: Number(count),
      });
      setGenerated(result);
    } catch (caught) {
      setGenerated(null);
      setError(caught instanceof Error ? caught.message : "Could not generate mock data.");
    } finally {
      setBusy(null);
    }
  }

  async function insert() {
    if (!selectedTable || !generated) return;
    setBusy("insert");
    setError("");
    setNotice("");
    try {
      const result = await post<{ inserted: number }>("/api/insert", {
        connection,
        table: selectedTable,
        rows: generated.rows,
      });
      setNotice(`${result.inserted.toLocaleString()} rows inserted into ${tableLabel(selectedTable)}.`);
      setConfirmInsert(false);
      setGenerated(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not insert the generated rows.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="mutit home">
          <span className="brand-mark">m</span>
          <span>mutit<span className="brand-dot">.</span></span>
        </a>
        <div className="topbar-right">
          <span className="local-badge"><span className="status-dot" /> Local workspace</span>
          <a className="github-link" href="https://github.com/styopdev/mutit" target="_blank" rel="noreferrer">Open source</a>
        </div>
      </header>

      <main className="main-content">
        <section className="hero">
          <div className="eyebrow"><span className="eyebrow-line" /> YOUR DATABASE, WITH A LITTLE MAKE-BELIEVE</div>
          <h1>Good data for the<br /><em>what ifs.</em></h1>
          <p>Give mutit a table and a prompt. Get believable, schema-aware mock data back — ready when you are.</p>
        </section>

        <div className="workspace">
          <aside className="connection-card">
            <div className="section-heading">
              <span className="step-number">01</span>
              <div>
                <h2>Connect a database</h2>
                <p>Credentials stay in this session.</p>
              </div>
            </div>

            <div className="provider-options" role="group" aria-label="Database provider">
              {(Object.keys(providerDetails) as Provider[]).map((item) => (
                <button
                  type="button"
                  className={`provider-option ${provider === item ? "selected" : ""}`}
                  key={item}
                  onClick={() => changeProvider(item)}
                  aria-pressed={provider === item}
                >
                  {providerDetails[item].label}
                </button>
              ))}
            </div>

            <label className="field-label" htmlFor="connection-uri">Connection URI</label>
            <input
              id="connection-uri"
              className="text-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={providerDetails[provider].placeholder}
              value={uri}
              onChange={(event) => {
                setUri(event.target.value);
                setTables([]);
                setSelectedIndex("");
                clearResults();
              }}
            />
            {provider === "mongodb" && (
              <>
                <label className="field-label optional-label" htmlFor="database-name">Database name <span>optional if in URI</span></label>
                <input
                  id="database-name"
                  className="text-input"
                  type="text"
                  placeholder="my_database"
                  value={database}
                  onChange={(event) => {
                    setDatabase(event.target.value);
                    setTables([]);
                    clearResults();
                  }}
                />
              </>
            )}
            <button type="button" className="button button-dark connect-button" onClick={connect} disabled={busy !== null || !uri.trim()}>
              {busy === "connect" ? <span className="spinner" /> : <Icon name="database" size={16} />}
              {busy === "connect" ? "Connecting..." : tables.length ? "Reconnect" : "Connect database"}
              {busy !== "connect" && <Icon name="arrow" size={15} />}
            </button>

            {tables.length > 0 && (
              <div className="table-picker">
                <label className="field-label" htmlFor="table-select">Choose a table</label>
                <select
                  id="table-select"
                  className="text-input"
                  value={selectedIndex}
                  onChange={(event) => {
                    setSelectedIndex(event.target.value);
                    clearResults();
                  }}
                >
                  {tables.map((table, index) => (
                    <option key={`${table.schema ?? ""}.${table.name}`} value={index}>{tableLabel(table)}</option>
                  ))}
                </select>
                <button type="button" className="button button-outline analyze-button" onClick={analyze} disabled={busy !== null || !selectedTable}>
                  {busy === "analyze" ? <span className="spinner spinner-dark" /> : <Icon name="layers" size={16} />}
                  {busy === "analyze" ? "Analyzing..." : "Analyze table"}
                </button>
              </div>
            )}

            <div className="privacy-note">
              <Icon name="lock" size={15} />
              <span>Connection details are held in memory and sent only to this local app. They are never saved.</span>
            </div>
          </aside>

          <section className="work-panel">
            <div className="section-heading">
              <span className="step-number">02</span>
              <div>
                <h2>Tell us what to make</h2>
                <p>Describe the data you need in plain English.</p>
              </div>
            </div>

            {analysis ? (
              <div className="analysis-strip">
                <div className="analysis-icon"><Icon name="layers" size={17} /></div>
                <div className="analysis-copy">
                  <strong>{tableLabel(analysis.table)}</strong>
                  <span>{analysis.columns.length} columns <i>·</i> {analysis.samples.length} sample rows examined</span>
                </div>
                <span className="ready-chip"><Icon name="check" size={13} /> Ready</span>
              </div>
            ) : (
              <div className="empty-analysis">
                <Icon name="database" size={20} />
                <span>Connect and analyze a table to get started.</span>
              </div>
            )}

            <label className="field-label prompt-label" htmlFor="prompt">Your prompt</label>
            <div className={`prompt-wrap ${!analysis ? "disabled" : ""}`}>
              <textarea
                id="prompt"
                value={prompt}
                maxLength={4000}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="e.g. 1,000 friendly English-speaking users with realistic names and unique email addresses"
                disabled={!analysis || busy !== null}
                rows={4}
              />
              <div className="prompt-footer">
                <span><Icon name="sparkles" size={14} /> Specific prompts make better mock data</span>
                <span>{prompt.length}/4,000</span>
              </div>
            </div>

            <div className="generation-controls">
              <div className="count-field">
                <label className="field-label" htmlFor="row-count">Number of rows</label>
                <div className="count-input-wrap">
                  <input
                    id="row-count"
                    type="number"
                    min="1"
                    max="10000"
                    value={count}
                    onChange={(event) => setCount(event.target.value)}
                    disabled={!analysis || busy !== null}
                  />
                  <span>rows</span>
                </div>
              </div>
              <button type="button" className="button button-accent generate-button" onClick={generate} disabled={!analysis || busy !== null || !prompt.trim()}>
                {busy === "generate" ? <span className="spinner" /> : <Icon name="sparkles" size={17} />}
                {busy === "generate" ? "Making your data..." : "Generate mock data"}
                {busy !== "generate" && <Icon name="arrow" size={16} />}
              </button>
            </div>

            <div className="rag-note">
              <span className="rag-mark">R</span>
              <span><strong>Context-aware by design.</strong> mutit uses your schema and relevant sample rows to guide generation. Set <code>OPENAI_API_KEY</code> to use an OpenAI-compatible model; without it, generation runs locally.</span>
            </div>

            {error && <div className="message message-error" role="alert">{error}</div>}
            {notice && <div className="message message-success" role="status">{notice}</div>}

            {analysis && (
              <div className="schema-footer">
                <span>TABLE STRUCTURE</span>
                <div className="column-chips">
                  {analysis.columns.slice(0, 8).map((column) => (
                    <span className="column-chip" key={column.name}>{column.name}<i>{column.dataType}</i></span>
                  ))}
                  {analysis.columns.length > 8 && <span className="column-more">+{analysis.columns.length - 8} more</span>}
                </div>
              </div>
            )}

            {generated && (
              <section className="preview-card" aria-live="polite">
                <div className="preview-heading">
                  <div>
                    <span className="preview-kicker">MOCK DATA PREVIEW</span>
                    <h3>{generated.rows.length.toLocaleString()} rows, ready to go</h3>
                  </div>
                  <span className="preview-mode">{generated.generator === "ai" ? "AI seeds · local expansion" : "Local generation"}</span>
                </div>
                {generated.retrievedCount > 0 && (
                  <p className="retrieval-caption">Generation used {generated.retrievedCount} relevant sample rows as context.</p>
                )}
                <div className="preview-table-wrap">
                  <table className="preview-table">
                    <thead>
                      <tr>{previewColumns.map((column) => <th key={column.name}>{column.name}</th>)}</tr>
                    </thead>
                    <tbody>
                      {previewRows.map((row, index) => (
                        <tr key={index}>
                          {previewColumns.map((column) => <td key={column.name}>{formatValue(row[column.name])}</td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="insert-actions">
                  {confirmInsert ? (
                    <>
                      <span className="confirm-copy">Insert {generated.rows.length.toLocaleString()} rows into <strong>{selectedTable ? tableLabel(selectedTable) : "this table"}</strong>?</span>
                      <button type="button" className="button button-outline cancel-button" onClick={() => setConfirmInsert(false)} disabled={busy !== null}>Cancel</button>
                      <button type="button" className="button button-accent insert-button" onClick={insert} disabled={busy !== null}>
                        {busy === "insert" ? <span className="spinner" /> : <Icon name="check" size={16} />}
                        {busy === "insert" ? "Inserting..." : "Confirm insert"}
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="insert-hint">Only the first 10 rows are shown.</span>
                      <button type="button" className="button button-dark insert-button" onClick={() => setConfirmInsert(true)} disabled={busy !== null}>
                        Insert into database <Icon name="arrow" size={15} />
                      </button>
                    </>
                  )}
                </div>
              </section>
            )}
          </section>
        </div>

        <footer className="page-footer">
          <span>mutit <span className="footer-dot">●</span> mock data without the guesswork</span>
          <span>PostgreSQL <i>·</i> MySQL <i>·</i> MongoDB</span>
        </footer>
      </main>
    </div>
  );
}

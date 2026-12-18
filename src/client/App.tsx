import { useEffect, useMemo, useState } from "react";
import type {
  ConnectionConfig,
  Provider,
  TableAnalysis,
  TableRef,
} from "../shared.ts";

interface GeneratedResult {
  generationId: string;
  count: number;
  rows: Record<string, unknown>[];
  retrievedCount: number;
  generator: "gemini";
  analysis: TableAnalysis;
}

interface InsertProgress {
  status: "running" | "completed" | "failed" | "unknown";
  inserted: number;
  total: number;
  error?: string;
}

interface RevertResult {
  deletedCount: number;
  metadataRemoved: boolean;
}

type BusyAction = "connect" | "analyze" | "generate" | "insert" | "revert" | null;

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
  redis: {
    label: "Redis",
    placeholder: "redis://default:password@localhost:6379/0",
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

async function get<T>(path: string): Promise<T> {
  const response = await fetch(path);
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
  const [keyPrefix, setKeyPrefix] = useState("");
  const [tables, setTables] = useState<TableRef[]>([]);
  const [selectedIndex, setSelectedIndex] = useState("");
  const [analysis, setAnalysis] = useState<TableAnalysis | null>(null);
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [prompt, setPrompt] = useState("Generate 1,000 realistic users with English names.");
  const [count, setCount] = useState("1000");
  const [generated, setGenerated] = useState<GeneratedResult | null>(null);
  const [confirmInsert, setConfirmInsert] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [insertProgress, setInsertProgress] = useState<InsertProgress | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [toast, setToast] = useState("");

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(""), 5000);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const selectedTable = selectedIndex === "" ? null : tables[Number(selectedIndex)] ?? null;
  const connection = useMemo<ConnectionConfig>(
    () => ({
      provider,
      uri,
      ...(database.trim() ? { database: database.trim() } : {}),
      ...(provider === "redis" && keyPrefix.trim() ? { keyPrefix: keyPrefix.trim() } : {}),
    }),
    [provider, uri, database, keyPrefix],
  );
  const previewColumns = analysis?.columns.filter((column) => !column.generated).slice(0, 5) ?? [];
  const previewRows = generated?.rows.slice(0, 10) ?? [];
  const rowCount = Number(count);
  const validRowCount = Number.isInteger(rowCount) && rowCount >= 1 && rowCount <= 1_000_000;

  function clearResults() {
    setAnalysis(null);
    clearGenerated();
    setConfirmRevert(false);
    setNotice("");
    setToast("");
  }

  function clearGenerated() {
    setGenerated(null);
    setConfirmInsert(false);
    setInsertProgress(null);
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
    setConfirmRevert(false);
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

  async function revertMutit() {
    if (!selectedTable) return;
    setBusy("revert");
    setError("");
    setNotice("");
    setToast("");
    try {
      const result = await post<RevertResult>("/api/revert", {
        connection,
        table: selectedTable,
        confirmed: true,
      });
      setAnalysis(null);
      clearGenerated();
      setConfirmRevert(false);
      const recordType = provider === "redis" ? "keys" : "records";
      const markerMessage = result.metadataRemoved
        ? "Mutit marker metadata was removed."
        : "No Mutit marker metadata was present.";
      setToast(
        result.deletedCount === 0
          ? `No data found in ${tableLabel(selectedTable)}. ${markerMessage}`
          : `Unmutit complete: removed ${result.deletedCount.toLocaleString()} marked ${recordType} from ${tableLabel(selectedTable)}. ${markerMessage}`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not revert Mutit data.");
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
    setInsertProgress(null);
    try {
      const result = await post<GeneratedResult>("/api/generate", {
        connection,
        table: selectedTable,
        prompt,
        count: Number(count),
        geminiApiKey,
      });
      setAnalysis(result.analysis);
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
    let jobStarted = false;
    try {
      const { jobId } = await post<{ jobId: string }>("/api/insert", {
        connection,
        table: selectedTable,
        generationId: generated.generationId,
      });
      jobStarted = true;
      setConfirmInsert(false);
      setInsertProgress({
        status: "running",
        inserted: 0,
        total: generated.count,
      });
      while (true) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        const progress = await get<InsertProgress>(`/api/insert/${encodeURIComponent(jobId)}`);
        setInsertProgress(progress);
        if (progress.inserted > 0) {
          setAnalysis((current) => current ? { ...current, hasMutitData: true } : current);
        }
        if (progress.status === "completed") {
          setNotice(`${progress.inserted.toLocaleString()} rows inserted into ${tableLabel(selectedTable)}.`);
          setGenerated(null);
          break;
        }
        if (progress.status === "failed") {
          throw new Error(
            `Insert stopped after ${progress.inserted.toLocaleString()} of ${progress.total.toLocaleString()} rows. ${progress.error ?? ""}`,
          );
        }
      }
    } catch (caught) {
      if (jobStarted) {
        setInsertProgress((progress) =>
          progress?.status === "running" ? { ...progress, status: "unknown" } : progress,
        );
      }
      setError(caught instanceof Error ? caught.message : "Could not insert the generated rows.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="app-shell">
      {toast && <div className="success-toast" role="status" aria-live="polite">{toast}</div>}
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
          <p>Give mutit a table or Redis key prefix and a prompt. Get believable, schema-aware mock data back — ready when you are.</p>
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
                  disabled={busy !== null}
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
              disabled={busy !== null}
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
                  disabled={busy !== null}
                  onChange={(event) => {
                    setDatabase(event.target.value);
                    setTables([]);
                    clearResults();
                  }}
                />
              </>
            )}
            {provider === "redis" && (
              <>
                <label className="field-label optional-label" htmlFor="redis-prefix">Redis key prefix</label>
                <input
                  id="redis-prefix"
                  className="text-input"
                  type="text"
                  autoComplete="off"
                  placeholder="users:"
                  value={keyPrefix}
                  disabled={busy !== null}
                  onChange={(event) => {
                    setKeyPrefix(event.target.value);
                    setTables([]);
                    setSelectedIndex("");
                    clearResults();
                  }}
                />
                <p className="prefix-hint">
                  mutit samples supported keys and follows the most common sampled type. If none are found, the prompt and AI choose a type.
                </p>
              </>
            )}
            <button
              type="button"
              className="button button-dark connect-button"
              onClick={connect}
              disabled={busy !== null || !uri.trim() || (provider === "redis" && !keyPrefix.trim())}
            >
              {busy === "connect" ? <span className="spinner" /> : <Icon name="database" size={16} />}
              {busy === "connect" ? "Connecting..." : tables.length ? "Reconnect" : "Connect database"}
              {busy !== "connect" && <Icon name="arrow" size={15} />}
            </button>

            {tables.length > 0 && (
              <div className="table-picker">
                <label className="field-label" htmlFor="table-select">
                  {provider === "redis" ? "Redis key prefix" : "Choose a table"}
                </label>
                <select
                  id="table-select"
                  className="text-input"
                  value={selectedIndex}
                  disabled={busy !== null}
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
                  {busy === "analyze" ? "Analyzing..." : provider === "redis" ? "Analyze hashes" : "Analyze table"}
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
                  <span>
                    {analysis.redisType ? `Redis ${analysis.redisType} · ` : ""}
                    {analysis.columns.length} columns <i>·</i> {analysis.samples.length} sample rows examined
                  </span>
                </div>
                <span className="ready-chip"><Icon name="check" size={13} /> Ready</span>
              </div>
            ) : (
              <div className="empty-analysis">
                <Icon name="database" size={20} />
                <span>Connect and analyze a table, collection, or Redis key prefix to get started.</span>
              </div>
            )}
            {analysis && analysis.hasMutitData && (
              <div className="revert-actions">
                {confirmRevert ? (
                  <>
                    <span className="confirm-copy">
                      This permanently deletes marked records from <strong>{tableLabel(analysis.table)}</strong>,
                      removes any <code>isMutit</code> column or field, and deletes Mutit-tagged Redis keys.
                      Existing <code>isMutit</code> metadata is removed too.
                    </span>
                    <button
                      type="button"
                      className="button button-outline cancel-button"
                      onClick={() => setConfirmRevert(false)}
                      disabled={busy !== null}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="button button-danger insert-button"
                      onClick={revertMutit}
                      disabled={busy !== null || insertProgress?.status === "running"}
                    >
                      {busy === "revert" ? <span className="spinner" /> : null}
                      {busy === "revert" ? "Reverting..." : "Confirm revert"}
                    </button>
                  </>
                ) : (
                  <>
                    <span className="insert-hint">
                      Mutit-marked data was found. Revert will permanently remove it and any marker metadata.
                    </span>
                    <button
                      type="button"
                      className="button button-danger insert-button"
                      onClick={() => setConfirmRevert(true)}
                      disabled={busy !== null || insertProgress?.status === "running"}
                    >
                      Revert all Mutit data
                    </button>
                  </>
                )}
              </div>
            )}
            {analysis && analysis.columns.length === 0 && (
              <div className="empty-schema-note" role="status">
                No fields or sample rows were found. mutit will infer fields from your prompt and generated seed rows.
              </div>
            )}

            <label className="field-label api-key-label" htmlFor="gemini-api-key">Gemini API key</label>
            <input
              id="gemini-api-key"
              className="text-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste your Gemini API key"
              value={geminiApiKey}
              disabled={busy !== null}
              onChange={(event) => {
                setGeminiApiKey(event.target.value);
                clearGenerated();
              }}
            />

            <label className="field-label prompt-label" htmlFor="prompt">Your prompt</label>
            <div className={`prompt-wrap ${!analysis ? "disabled" : ""}`}>
              <textarea
                id="prompt"
                value={prompt}
                maxLength={4000}
                onChange={(event) => {
                  setPrompt(event.target.value);
                  clearGenerated();
                }}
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
                <label className="field-label" htmlFor="row-count">
                  Number of rows <span className="count-limit">up to 1,000,000</span>
                </label>
                <div className="count-input-wrap">
                  <input
                    id="row-count"
                    type="number"
                    min="1"
                    max="1000000"
                    value={count}
                    onChange={(event) => {
                      setCount(event.target.value);
                      clearGenerated();
                    }}
                    disabled={!analysis || busy !== null}
                  />
                  <span>rows</span>
                </div>
              </div>
              <button type="button" className="button button-accent generate-button" onClick={generate} disabled={!analysis || busy !== null || !geminiApiKey.trim() || !prompt.trim() || !validRowCount}>
                {busy === "generate" ? <span className="spinner" /> : <Icon name="sparkles" size={17} />}
                {busy === "generate" ? "Making your data..." : "Generate mock data"}
                {busy !== "generate" && <Icon name="arrow" size={16} />}
              </button>
            </div>

            <div className="rag-note">
              <span className="rag-mark">G</span>
              <span><strong>Gemini API.</strong> Your prompt, schema, and up to 8 relevant sample rows are sent to Google. The API key is held in browser memory, sent to this local app, then forwarded to Google. Avoid using sensitive production data.</span>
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
                <div className="index-report">
                  <div className="index-report-heading">
                    <span>INDEXES</span>
                    <strong>
                      {analysis.indexes.length} detected
                      {analysis.indexes.some((index) => index.unique) &&
                        ` · ${analysis.indexes.filter((index) => index.unique).length} unique`}
                    </strong>
                  </div>
                  {analysis.indexes.length ? (
                    <div className="index-chips">
                      {analysis.indexes.slice(0, 6).map((index) => (
                        <span className="index-chip" key={index.name}>
                          {index.name}
                          <i>
                            {index.columns.length ? index.columns.join(", ") : "expression"}
                            {" · "}
                            {index.primary ? "primary" : index.unique ? "unique" : "non-unique"}
                          </i>
                        </span>
                      ))}
                      {analysis.indexes.length > 6 && (
                        <span className="column-more">+{analysis.indexes.length - 6} more</span>
                      )}
                    </div>
                  ) : (
                    <span className="index-empty">No indexes reported for this table.</span>
                  )}
                </div>
              </div>
            )}

            {generated && (
              <section className="preview-card" aria-live="polite">
                <div className="preview-heading">
                  <div>
                    <span className="preview-kicker">MOCK DATA PREVIEW</span>
                    <h3>{generated.count.toLocaleString()} rows, ready to go</h3>
                  </div>
                  <span className="preview-mode">Gemini AI seeds · local expansion</span>
                </div>
                {generated.retrievedCount > 0 && (
                  <p className="retrieval-caption">Generation used {generated.retrievedCount} relevant sample rows as context.</p>
                )}
                {generated.count >= 100_000 && analysis && analysis.indexes.length > 0 && (
                  <div className="index-warning" role="note">
                    <strong>Large insert: index maintenance</strong>
                    <span>
                      The database will update {analysis.indexes.length} indexes for every row.
                      {analysis.indexes.some((index) => index.unique) &&
                        " Unique indexes may reject duplicate generated values."}{" "}
                      Mutit leaves all indexes enabled.
                    </span>
                  </div>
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
                  {insertProgress?.status === "running" ? (
                    <div className="insert-progress">
                      <div className="insert-progress-copy">
                        Inserting {insertProgress.inserted.toLocaleString()} of {insertProgress.total.toLocaleString()} rows
                      </div>
                      <progress value={insertProgress.inserted} max={insertProgress.total} aria-label="Rows inserted" />
                    </div>
                  ) : insertProgress?.status === "unknown" ? (
                    <span className="insert-hint">
                      Progress connection lost. The job may still be running; verify the database before retrying.
                    </span>
                  ) : insertProgress?.status === "failed" ? (
                    <>
                      <span className="insert-hint">
                        Some batches may already be committed. Check the database before retrying.
                      </span>
                    </>
                  ) : confirmInsert ? (
                    <>
                      <span className="confirm-copy">Insert {generated.count.toLocaleString()} rows into <strong>{selectedTable ? tableLabel(selectedTable) : "this table"}</strong> in batches?</span>
                      <button type="button" className="button button-outline cancel-button" onClick={() => setConfirmInsert(false)} disabled={busy !== null}>Cancel</button>
                      <button type="button" className="button button-accent insert-button" onClick={insert} disabled={busy !== null}>
                        {busy === "insert" ? <span className="spinner" /> : <Icon name="check" size={16} />}
                        {busy === "insert" ? "Inserting..." : "Confirm insert"}
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="insert-hint">Showing 10 preview rows. Inserts run in batches with progress.</span>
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
          <span>PostgreSQL <i>·</i> MySQL <i>·</i> MongoDB <i>·</i> Redis</span>
        </footer>
      </main>
    </div>
  );
}

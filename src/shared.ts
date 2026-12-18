export type Provider = "postgres" | "mysql" | "mongodb" | "redis";

export interface ConnectionConfig {
  provider: Provider;
  uri: string;
  database?: string;
  keyPrefix?: string;
}

export interface TableRef {
  name: string;
  schema?: string;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  enumValues?: unknown[];
  nullable: boolean;
  generated: boolean;
  primary: boolean;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
}

export type RedisKeyType = "hash" | "string" | "list" | "set" | "zset" | "stream";

export interface TableAnalysis {
  table: TableRef;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  samples: Record<string, unknown>[];
  hasMutitData: boolean;
  redisType?: RedisKeyType;
}

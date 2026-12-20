import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@shared/schema";

const { Pool } = pg;

type Db = NodePgDatabase<typeof schema>;

let _pool: pg.Pool | undefined;
let _db: Db | undefined;

export function dbConfigured(): boolean {
  return Boolean((process.env.DATABASE_URL || "").trim());
}

// Connect lazily so the process can boot and pass health checks even when
// DATABASE_URL is not configured; DB-backed routes fail fast with a clear
// error instead of hanging (pool + query timeouts below).
export function getPool(): pg.Pool {
  if (!_pool) {
    if (!dbConfigured()) {
      throw new Error("DATABASE_URL must be set. Did you forget to provision a database?");
    }
    _pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      query_timeout: 10000,
      statement_timeout: 10000,
    });
    _pool.on("error", (err) => {
      console.error("[DB] Pool error:", err.message);
    });
  }
  return _pool;
}

function getDb(): Db {
  if (!_db) {
    _db = drizzle(getPool(), { schema });
  }
  return _db;
}

export const db = new Proxy({} as Db, {
  get: (_t, prop) => {
    const target = getDb();
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

export interface DbPing {
  configured: boolean;
  ok: boolean;
  error?: string;
}

export async function pingDb(): Promise<DbPing> {
  if (!dbConfigured()) return { configured: false, ok: false, error: "DATABASE_URL not set" };
  try {
    await getPool().query("select 1 as ok");
    return { configured: true, ok: true };
  } catch (err) {
    return { configured: true, ok: false, error: (err as Error).message };
  }
}

// Idempotent boot migration: production must not depend on a manual
// drizzle-kit run that never happened. Creates every table the server
// queries; safe to run on every boot and on all duplicate services.
const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS "harvested_items" (
  "id" serial PRIMARY KEY NOT NULL,
  "title" text NOT NULL,
  "content" text,
  "source_url" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "harvested_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "yield_reports" (
  "id" serial PRIMARY KEY NOT NULL,
  "base_debt" numeric(20, 2) NOT NULL,
  "daily_penalty" numeric(20, 2) NOT NULL,
  "days_passed" integer NOT NULL,
  "total_penalties" numeric(20, 2) NOT NULL,
  "unpaid_tribute" numeric(20, 2) NOT NULL,
  "grand_total" numeric(20, 2) NOT NULL,
  "proofs_status" text NOT NULL,
  "report_header" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "protocol_tokens" (
  "id" serial PRIMARY KEY NOT NULL,
  "raw_b64" text NOT NULL,
  "decoded_fragment" text,
  "valid_jwt" boolean DEFAULT false,
  "source_type" varchar(50),
  "timestamp" timestamp DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "payment_code_derivations" (
  "id" serial PRIMARY KEY NOT NULL,
  "payment_code" text NOT NULL,
  "derived_address" varchar(66) NOT NULL,
  "derivation_index" integer NOT NULL,
  "timestamp" timestamp DEFAULT now(),
  CONSTRAINT "payment_code_derivations_payment_code_unique" UNIQUE("payment_code")
);
CREATE TABLE IF NOT EXISTS "payment_codes" (
  "id" serial PRIMARY KEY NOT NULL,
  "code_string" text NOT NULL,
  "wallet_type" varchar(50) DEFAULT 'BlueWallet',
  "derived_sample_address" varchar(66),
  "created_timestamp" timestamp DEFAULT now(),
  "notes" text,
  CONSTRAINT "payment_codes_code_string_unique" UNIQUE("code_string")
);
CREATE TABLE IF NOT EXISTS "conversations" (
  "id" serial PRIMARY KEY NOT NULL,
  "title" text NOT NULL,
  "created_at" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE TABLE IF NOT EXISTS "messages" (
  "id" serial PRIMARY KEY NOT NULL,
  "conversation_id" integer NOT NULL,
  "role" text NOT NULL,
  "content" text NOT NULL,
  "created_at" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL
);
`;

export async function runMigrations(): Promise<DbPing> {
  const ping = await pingDb();
  if (!ping.ok) return ping;
  try {
    await getPool().query(MIGRATION_SQL);
    console.log("[DB] Migrations applied (idempotent CREATE TABLE IF NOT EXISTS).");
    return { configured: true, ok: true };
  } catch (err) {
    console.error("[DB] Migration failed:", (err as Error).message);
    return { configured: true, ok: false, error: (err as Error).message };
  }
}

// Cross-service single-flight: with duplicate Koyeb services running the
// same image, only the holder of this advisory lock writes a harvest
// report. Returns a release function, or null if another service holds it.
const HARVEST_LOCK_KEY = 849868703;

export async function tryHarvestLock(): Promise<(() => Promise<void>) | null> {
  const client = await getPool().connect();
  try {
    const res = await client.query("select pg_try_advisory_lock($1) as locked", [HARVEST_LOCK_KEY]);
    if (!res.rows[0]?.locked) {
      client.release();
      return null;
    }
    return async () => {
      try {
        await client.query("select pg_advisory_unlock($1)", [HARVEST_LOCK_KEY]);
      } finally {
        client.release();
      }
    };
  } catch (err) {
    client.release();
    throw err;
  }
}

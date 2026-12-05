// Persistence for the control plane: mandates, payment requests, revocations and the
// append-only, hash-chained audit log. SQLite via Node's built-in node:sqlite (no native deps).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sha256hex, canonical } from "../shared/crypto.ts";
import type { Mandate, PaymentRequest } from "../shared/types.ts";

mkdirSync(join(process.cwd(), "data"), { recursive: true });
const db = new DatabaseSync(process.env.CONTROL_DB ?? join(process.cwd(), "data", "control.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS mandates (id TEXT PRIMARY KEY, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, quote_id TEXT UNIQUE, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS flagged_products (merchant TEXT NOT NULL, product_id TEXT NOT NULL, rules TEXT NOT NULL, first_seen TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (merchant, product_id));
  CREATE TABLE IF NOT EXISTS revocations (jti TEXT PRIMARY KEY, ts TEXT NOT NULL, reason TEXT);
  CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL,
    summary TEXT NOT NULL, data TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
`);

export const mandates = {
  put(m: Mandate) {
    db.prepare("INSERT OR REPLACE INTO mandates (id, json) VALUES (?, ?)").run(m.mandate_id, JSON.stringify(m));
  },
  get(id: string): Mandate | undefined {
    const r = db.prepare("SELECT json FROM mandates WHERE id = ?").get(id) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  },
  all(): Mandate[] {
    return (db.prepare("SELECT json FROM mandates ORDER BY rowid DESC").all() as { json: string }[]).map((r) => JSON.parse(r.json));
  },
};

export const payments = {
  put(p: PaymentRequest) {
    db.prepare("INSERT OR REPLACE INTO payments (id, quote_id, json) VALUES (?, ?, ?)").run(p.id, p.quote_id, JSON.stringify(p));
  },
  get(id: string): PaymentRequest | undefined {
    const r = db.prepare("SELECT json FROM payments WHERE id = ?").get(id) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  },
  byQuote(quoteId: string): PaymentRequest | undefined {
    const r = db.prepare("SELECT json FROM payments WHERE quote_id = ?").get(quoteId) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  },
  byOrder(orderId: string): PaymentRequest | undefined {
    return payments.all().find((p) => p.order_id === orderId);
  },
  all(): PaymentRequest[] {
    return (db.prepare("SELECT json FROM payments ORDER BY rowid DESC").all() as { json: string }[]).map((r) => JSON.parse(r.json));
  },
};

export const revocations = {
  revoke(jti: string, reason: string) {
    db.prepare("INSERT OR IGNORE INTO revocations (jti, ts, reason) VALUES (?, ?, ?)").run(jti, new Date().toISOString(), reason);
  },
  has(jti: string): boolean {
    return !!db.prepare("SELECT 1 FROM revocations WHERE jti = ?").get(jti);
  },
  all(): string[] {
    return (db.prepare("SELECT jti FROM revocations").all() as { jti: string }[]).map((r) => r.jti);
  },
};

/** Products whose merchant-provided text contained injection attempts (seen by the firewall). */
export const flagged = {
  add(merchant: string, productId: string, rules: string[]) {
    db.prepare(`INSERT INTO flagged_products (merchant, product_id, rules, first_seen) VALUES (?, ?, ?, ?)
      ON CONFLICT(merchant, product_id) DO UPDATE SET hits = hits + 1, rules = excluded.rules`).run(merchant, productId, rules.join(","), new Date().toISOString());
  },
  set(merchant: string): Set<string> {
    return new Set((db.prepare("SELECT product_id FROM flagged_products WHERE merchant = ?").all(merchant) as { product_id: string }[]).map((r) => r.product_id));
  },
  all(): { merchant: string; product_id: string; rules: string; first_seen: string; hits: number }[] {
    return db.prepare("SELECT * FROM flagged_products ORDER BY first_seen DESC").all() as any[];
  },
};

export type AuditEvent = { seq: number; ts: string; type: string; actor: string; summary: string; data: unknown; prev_hash: string; hash: string };
const GENESIS = "0".repeat(64);
const listeners = new Set<(e: AuditEvent) => void>();

export const audit = {
  append(type: string, actor: string, summary: string, data: unknown = {}): AuditEvent {
    const last = db.prepare("SELECT hash FROM audit ORDER BY seq DESC LIMIT 1").get() as { hash: string } | undefined;
    const prev_hash = last?.hash ?? GENESIS;
    const ts = new Date().toISOString();
    const dataJson = canonical(data ?? {});
    const hash = sha256hex(`${prev_hash}|${ts}|${type}|${actor}|${summary}|${dataJson}`);
    const r = db
      .prepare("INSERT INTO audit (ts, type, actor, summary, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(ts, type, actor, summary, dataJson, prev_hash, hash);
    const e = { seq: Number(r.lastInsertRowid), ts, type, actor, summary, data, prev_hash, hash };
    for (const l of listeners) l(e);
    const tag = /block|deny|denied|fail|revok|quarantine/.test(type) ? "✗" : /pending|ask_human/.test(type) ? "?" : "•";
    console.log(`[audit #${e.seq}] ${tag} ${type} (${actor}) ${summary}`);
    return e;
  },
  recent(limit = 200): AuditEvent[] {
    return (db.prepare("SELECT * FROM audit ORDER BY seq DESC LIMIT ?").all(limit) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
  },
  forRef(ref: string): AuditEvent[] {
    return (db.prepare("SELECT * FROM audit WHERE data LIKE ? ORDER BY seq ASC").all(`%${ref}%`) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
  },
  /** Recomputes the whole chain; any edited row breaks every hash after it. */
  verifyChain(): { ok: boolean; length: number; broken_at?: number } {
    const rows = db.prepare("SELECT * FROM audit ORDER BY seq ASC").all() as any[];
    let prev = GENESIS;
    for (const r of rows) {
      const h = sha256hex(`${prev}|${r.ts}|${r.type}|${r.actor}|${r.summary}|${r.data}`);
      if (r.prev_hash !== prev || r.hash !== h) return { ok: false, length: rows.length, broken_at: r.seq };
      prev = r.hash;
    }
    return { ok: true, length: rows.length };
  },
  onEvent(l: (e: AuditEvent) => void) {
    listeners.add(l);
  },
};

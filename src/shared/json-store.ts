import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";

/** Small JSON-row SQLite store. CREATE TABLE IF NOT EXISTS is safe for existing DB files. */
export function openJsonStore(filename: string, table: string, key: string) {
  if (!/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(key)) throw new Error("invalid SQLite identifier");
  mkdirSync(dirname(filename), {recursive:true});
  const db=new DatabaseSync(filename);
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${key} TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  const put=db.prepare(`INSERT INTO ${table}(${key},json,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(${key}) DO UPDATE SET json=excluded.json,updated_at=CURRENT_TIMESTAMP`);
  const all=db.prepare(`SELECT json FROM ${table}`);
  return {
    put<T extends Record<string,unknown>>(id:string,value:T){put.run(id,JSON.stringify(value));},
    all<T>():T[]{return (all.all() as {json:string}[]).map(r=>JSON.parse(r.json) as T);},
    close(){db.close();},
  };
}

export const serviceDbPath=(name:string)=>process.env[`${name.toUpperCase().replace(/-/g,"_")}_DB`] ?? join(process.cwd(),"data",`${name}.db`);

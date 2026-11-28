/**
 * تخزين خادمي الهوية والمحادثة (AuthStorage: get/put/delete/list ببادئة) فوق SQLite الكائن الدائم، بلا تغيير في منطقهما
 * (server/auth وserver/chat كما هما):
 *  - جدول srv_kv بمفتاحٍ نصّي بلا rowid، فكل كتابةٍ صفٌّ واحد بلا فهرسٍ ثانٍ يُحسب من الحصة.
 *  - القيمة JSON (قيم الخادمين نصوصٌ وأرقام وقوائم وكائنات بلا undefined ولا كتل) · والقراءة نسخةٌ جديدة كما في MemoryAuthStorage.
 *  - الترتيب بالمفتاح كما في MemoryAuthStorage (ترتيب JavaScript) لا بترتيب SQLite، فلا يختلف أي list بين الذاكرة والكائن.
 *
 * و«كل طلبٍ معاملةٌ ذرية واحدة» (دراسة البنية §٤): BufferedKv يجمع كتابات الطلب كلها ويقرأ من خلالها، ثم commit يكتبها في
 * transactionSync واحدة · وخطأٌ في منتصف الطلب لا يكتب شيئاً · وما يردّه المنطق رفضاً (ok:false) يُكتب كما هو، فعدّ المحاولات
 * والحدود يبقى (هو ما يفعله المنطق في الذاكرة).
 */
import type { AuthStorage } from '../auth/storage';
import type { Store } from './sqlDb';

export const KV_TABLE = 'srv_kv';
export const KV_DDL = `CREATE TABLE IF NOT EXISTS ${KV_TABLE} (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID`;

const parse = <T>(s: string): T => JSON.parse(s) as T;

/** مباشرةً على الجدول (كل put كتابةٌ فورية) · للقراءة وللكتابة داخل معاملةٍ يفتحها المنادي */
export class SqlKv implements AuthStorage {
  constructor(private readonly s: Store) {}

  getSync<T>(key: string): T | undefined {
    const r = this.s.sql.exec<{ v: string }>(`SELECT v FROM ${KV_TABLE} WHERE k = ?`, key).toArray()[0];
    return r ? parse<T>(r.v) : undefined;
  }
  putSync(key: string, value: unknown): void {
    if (value === undefined) throw new Error('kv: undefined value for ' + key);
    this.s.sql.exec(`INSERT INTO ${KV_TABLE} (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, key, JSON.stringify(value)).toArray();
  }
  deleteSync(key: string): boolean {
    const cur = this.s.sql.exec(`DELETE FROM ${KV_TABLE} WHERE k = ?`, key);
    cur.toArray();
    return cur.rowsWritten > 0;
  }
  listSync<T>(prefix: string): Map<string, T> {
    const rows = prefix
      ? this.s.sql.exec<{ k: string; v: string }>(`SELECT k, v FROM ${KV_TABLE} WHERE k >= ? AND k < ?`, prefix, prefix + '\u{10FFFF}').toArray()
      : this.s.sql.exec<{ k: string; v: string }>(`SELECT k, v FROM ${KV_TABLE}`).toArray();
    const out = new Map<string, T>();
    for (const r of rows.filter((x) => x.k.startsWith(prefix)).sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))) out.set(r.k, parse<T>(r.v));
    return out;
  }

  async get<T>(key: string): Promise<T | undefined> { return this.getSync<T>(key); }
  async put<T>(key: string, value: T): Promise<void> { this.putSync(key, value); }
  async delete(key: string): Promise<boolean> { return this.deleteSync(key); }
  async list<T>(prefix: string): Promise<Map<string, T>> { return this.listSync<T>(prefix); }
}

const DELETED = Symbol('deleted');

/** كتابات الطلب في الذاكرة حتى commit · القراءة من خلالها (ما كُتب في الطلب نفسه يُقرأ كما كُتب) */
export class BufferedKv implements AuthStorage {
  private pending = new Map<string, string | typeof DELETED>();
  constructor(private readonly base: SqlKv, private readonly s: Store) {}

  /** عدد ما ينتظر الكتابة */
  get size(): number { return this.pending.size; }

  async get<T>(key: string): Promise<T | undefined> {
    const p = this.pending.get(key);
    if (p === DELETED) return undefined;
    if (p !== undefined) return parse<T>(p);
    return this.base.getSync<T>(key);
  }
  async put<T>(key: string, value: T): Promise<void> {
    if (value === undefined) throw new Error('kv: undefined value for ' + key);
    this.pending.set(key, JSON.stringify(value));
  }
  async delete(key: string): Promise<boolean> {
    const existed = (await this.get(key)) !== undefined;
    this.pending.set(key, DELETED);
    return existed;
  }
  async list<T>(prefix: string): Promise<Map<string, T>> {
    const merged = new Map<string, string>();
    for (const [k, v] of this.base.listSync<unknown>(prefix)) merged.set(k, JSON.stringify(v));
    for (const [k, v] of this.pending) {
      if (!k.startsWith(prefix)) continue;
      if (v === DELETED) merged.delete(k); else merged.set(k, v);
    }
    const out = new Map<string, T>();
    for (const k of [...merged.keys()].sort()) out.set(k, parse<T>(merged.get(k)!));
    return out;
  }

  /** الكتابات كلها في معاملةٍ واحدة (أو داخل المعاملة الجارية إن نودي منها) · ثم تُفرَّغ */
  commit(extra?: () => void): void {
    const writes = [...this.pending];
    this.pending.clear();
    this.s.transactionSync(() => {
      for (const [k, v] of writes) {
        if (v === DELETED) this.base.deleteSync(k);
        else this.s.sql.exec(`INSERT INTO ${KV_TABLE} (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, v).toArray();
      }
      extra?.();
    });
  }
  /** لا يُكتب شيء */
  rollback(): void { this.pending.clear(); }
}

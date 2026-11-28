/**
 * واجهة القاعدة نفسها (src/db/adapter.ts · DB) فوق SQLite الكائن الدائم · فيعمل كود المجال على الخادم كما هو على الجوال:
 *  - المعاملة transactionSync (المتداخلة نقاط حفظٍ يسمّيها المحرّك بعمقها) لا BEGIN/SAVEPOINT الصريحتان (ممنوعتان في exec).
 *  - لا PRAGMA إعدادات الفتح (journal_mode وsynchronous ممنوعة هناك، والمحرّك يدير ملفه بنفسه) · والمفاتيح الأجنبية مفعّلة فيه أصلاً.
 *  - الكتل (BLOB) تُعطى ArrayBuffer وتُرَدّ Uint8Array كما في محوّل الجوال.
 *  - حدّ المعاملات مئة في العبارة (workerd) · يُرمى قبل النداء بنصٍّ صريح فيُعرف في الخلاصة.
 *
 * والعدّاد (countingStore): كل عبارةٍ تمرّ به تُحسب صفوفها المكتوبة والمقروءة (cursor.rowsWritten/rowsRead)، من المجال ومن تخزين
 * الهوية والمحادثة معاً · وهو ما يُحسب من حصة الخطة المجانية اليومية (١٠٠ ألف صف مكتوب) بفهارسها · فالشرط ٣ يقيس الحقيقة.
 */
import type { DB, SqlParams, SqlValue } from '../../src/db/adapter';
import type { DurableObjectStorage, SqlCursor, SqlStorageValue } from './cf';

/** حدّ المعاملات في العبارة الواحدة على الكائن (SQLITE_LIMIT_VARIABLE_NUMBER = 100 في workerd) */
export const DO_MAX_BINDINGS = 100;

export interface Counters { rowsWritten: number; rowsRead: number; statements: number }
export type Store = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

export interface CountingStore extends Store {
  readonly counters: Counters;
  /** عدّادٌ جديد · يردّ ما قبله */
  resetCounters(): Counters;
}

/** يلفّ تخزين الكائن فيُحسب كل ما يمرّ به · والصفوف تُقرأ كلها عند exec (ثم تُعطى كما هي) فالعدّاد مكتملٌ بعده */
export function countingStore(storage: Store): CountingStore {
  let counters: Counters = { rowsWritten: 0, rowsRead: 0, statements: 0 };
  const sql = {
    exec<T = Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      if (bindings.length > DO_MAX_BINDINGS) throw new Error(`too many SQL variables: ${bindings.length} > ${DO_MAX_BINDINGS}`);
      const cur = storage.sql.exec<T>(query, ...bindings);
      const rows = cur.toArray();
      const rowsWritten = cur.rowsWritten;
      const rowsRead = cur.rowsRead;
      counters.rowsWritten += rowsWritten;
      counters.rowsRead += rowsRead;
      counters.statements++;
      return { toArray: () => rows, rowsWritten, rowsRead };
    },
    get databaseSize() { return storage.sql.databaseSize; },
  };
  return {
    sql,
    transactionSync: <T>(fn: () => T): T => storage.transactionSync(fn),
    get counters() { return counters; },
    resetCounters() { const c = counters; counters = { rowsWritten: 0, rowsRead: 0, statements: 0 }; return c; },
  };
}

const toParam = (v: SqlValue): unknown => (v instanceof Uint8Array ? v.slice().buffer : v);
const fromValue = (v: SqlStorageValue): SqlValue => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);

export function sqlDb(store: Store): DB {
  function exec<T>(sql: string, params: SqlParams = []): T[] {
    const rows = store.sql.exec<Record<string, SqlStorageValue>>(sql, ...params.map(toParam)).toArray();
    return rows.map((r) => {
      const o: Record<string, SqlValue> = {};
      for (const k of Object.keys(r)) o[k] = fromValue(r[k]);
      return o as T;
    });
  }
  return {
    exec: (sql: string) => { exec(sql); },
    run: (sql: string, params?: SqlParams) => { exec(sql, params); },
    get: <T>(sql: string, params?: SqlParams) => exec<T>(sql, params)[0],
    all: <T>(sql: string, params?: SqlParams) => exec<T>(sql, params),
    transaction: <T>(fn: () => T): T => store.transactionSync(fn),
    close: () => undefined,
  };
}

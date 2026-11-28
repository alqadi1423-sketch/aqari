/**
 * فحوص التوافق على محرّك الكائن الدائم نفسه (تجربة ق١ · الشرطان ١ و٢ · الناقد §١-٢): كل فحصٍ يُجرَّب في معاملةٍ تُلغى بعده فلا
 * يُبقي أثراً، ويُسجَّل ما ردّه المحرّك كما هو (قُبل أو رُفض بنصّه) · فالتقرير قياسٌ لا توقّع.
 */
import type { DurableObjectStorage } from './cf';
import type { Store } from './sqlDb';
import { errText } from './schemaBuild';

class Rollback extends Error { constructor(readonly value: unknown) { super('rollback'); } }

/** fn داخل معاملةٍ تُلغى دائماً · يردّ ما ردّه fn أو خطأه */
export function tryRolledBack<T>(store: Store, fn: () => T): { ok: true; value: T } | { ok: false; error: string } {
  try {
    store.transactionSync(() => { throw new Rollback(fn()); });
  } catch (e) {
    if (e instanceof Rollback) return { ok: true, value: e.value as T };
    return { ok: false, error: errText(e) };
  }
  return { ok: false, error: 'unreachable' };
}

const marks = (n: number) => Array.from({ length: n }, () => '?').join(',');

export interface ProbeResult { name: string; ok: boolean; value?: unknown; error?: string }

/** ما يمنعه المحرّك أو يقبله مما يمسّ مخطط التطبيق وكوده */
export function probeDo(store: Store): ProbeResult[] {
  const one = (name: string, f: () => unknown): ProbeResult => {
    const r = tryRolledBack(store, f);
    return r.ok ? { name, ok: true, value: r.value } : { name, ok: false, error: r.error };
  };
  const q = (sql: string, ...b: unknown[]) => () => store.sql.exec(sql, ...b).toArray();
  return [
    one('create_temp_table', q('CREATE TEMP TABLE srv_probe_tmp (a)')),
    one('pragma_user_version', q('PRAGMA user_version')),
    one('pragma_integrity_check', q('PRAGMA integrity_check')),
    one('pragma_quick_check', q('PRAGMA quick_check')),
    one('pragma_foreign_key_check', q('PRAGMA foreign_key_check')),
    one('pragma_journal_mode', q('PRAGMA journal_mode')),
    one('pragma_foreign_keys_value', q('PRAGMA foreign_keys')),
    one('analyze_sqlite_master', q('ANALYZE sqlite_master')),
    one('bindings_100', () => store.sql.exec(`SELECT ${marks(100)}`, ...Array.from({ length: 100 }, (_, i) => i)).toArray().length),
    one('bindings_101', () => store.sql.exec(`SELECT ${marks(101)}`, ...Array.from({ length: 101 }, (_, i) => i)).toArray().length),
    one('begin_statement', q('BEGIN')),
    one('savepoint_statement', q('SAVEPOINT srv_probe')),
    one('compound_select_6', q('SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6')),
    one('json_each_strftime', q(`SELECT strftime('%Y', '2026-01-01') AS y, (SELECT COUNT(*) FROM json_each('[1,2,3]')) AS n`)),
    one('create_trigger', () => { store.sql.exec('CREATE TABLE srv_probe_t (a)').toArray(); store.sql.exec('CREATE TRIGGER srv_probe_tr AFTER INSERT ON srv_probe_t BEGIN SELECT 1; END').toArray(); return true; }),
  ];
}

const fkValue = (store: Pick<Store, 'sql'>): number => Number(Object.values(store.sql.exec<Record<string, number>>('PRAGMA foreign_keys').toArray()[0] ?? {})[0] ?? NaN);

/**
 * حال PRAGMA foreign_keys بتسلسلٍ خارج أي معاملة صريحة ثم داخلها (الناقد §٧: «هل يسري خارج معاملة صريحة في الكائن؟ يحتاج تجربة») ·
 * ويُعاد إلى ON في آخره ويُقرأ بعده، فيُعرف إن بقي الكائن بلا فحصٍ للمفاتيح الأجنبية
 */
export function fkPragmaSequence(storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  const step = (name: string, f: () => void) => { try { f(); out[name] = fkValue(storage); } catch (e) { out[name] = 'error: ' + errText(e); } };
  step('initial', () => undefined);
  step('after_off', () => storage.sql.exec('PRAGMA foreign_keys = OFF').toArray());
  step('after_on', () => storage.sql.exec('PRAGMA foreign_keys = ON').toArray());
  try {
    storage.transactionSync(() => {
      storage.sql.exec('PRAGMA foreign_keys = OFF').toArray();
      out.inside_txn_after_off = fkValue(storage);
    });
  } catch (e) { out.inside_txn_after_off = 'error: ' + errText(e); }
  step('after_txn', () => undefined);
  step('final_on', () => storage.sql.exec('PRAGMA foreign_keys = ON').toArray());
  return out;
}

/** أبناء الجدول بـON DELETE CASCADE (كل جدولٍ يشير إليه مفتاحٌ أجنبي يحذف بحذفه) */
function cascadeChildren(store: Store, parent: string): string[] {
  const tables = store.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'`).toArray().map((r) => r.name);
  return tables.filter((t) => store.sql.exec<{ table: string; on_delete: string }>(`PRAGMA foreign_key_list("${t}")`).toArray()
    .some((f) => f.table === parent && String(f.on_delete).toUpperCase() === 'CASCADE'));
}
const count = (store: Store, t: string) => Number(store.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}"`).toArray()[0].n);

export interface RebuildResult {
  table: string; mode: 'fk_off' | 'defer';
  foreignKeysInside: number | null;
  /** بعد إرجاعه ON في آخر الطلب · 0 = بقي الكائن بلا فحص */
  foreignKeysAfter: number | null;
  /** محفّزات جداولٍ أخرى تذكر الجدول فتُسقط إعادة التسمية: تُحذف قبلها وتُعاد بعدها (كما تفعل هجرة إعادة بناءٍ صحيحة) */
  droppedTriggers: string[];
  children: Array<{ table: string; before: number; after: number | null }>;
  fkViolations: number | null;
  error: string | null;
  /** PRESERVED: الأبناء كما هم بلا مخالفة · EXPLICIT_FAIL: فشلٌ صريح (خطأ، أو مخالفاتٌ تُسقطها عند الالتزام) · SILENT_LOSS: نقص الأبناء بلا خطأ */
  verdict: 'PRESERVED' | 'EXPLICIT_FAIL' | 'SILENT_LOSS';
}

/**
 * الشرط ٢ · هجرة «إعادة بناء» لجدولٍ له أبناء بـON DELETE CASCADE (contracts وjournal_entries) على المحرّك نفسه، بطريقتين:
 *  - fk_off: كما يفعل الجوال (PRAGMA foreign_keys = OFF قبل المعاملة · وفي الكائن معاملةٌ ضمنية قد تُبطله).
 *  - defer: PRAGMA defer_foreign_keys = ON داخل المعاملة (البديل الذي اقترحه الناقد).
 * الخطوات: جدولٌ جديد بتعريفه نفسه، ونسخ الصفوف، وحذف القديم، وإعادة التسمية، ثم فهارسه ومحفّزاته · ويُعدّ الأبناء قبلها وبعدها
 * داخل المعاملة، ثم تُلغى المعاملة كلها فلا يتغيّر شيء.
 */
export function rebuildProbe(storage: Pick<DurableObjectStorage, 'sql'>, store: Store, table: string, mode: 'fk_off' | 'defer'): RebuildResult {
  const base: RebuildResult = { table, mode, foreignKeysInside: null, foreignKeysAfter: null, droppedTriggers: [], children: [], fkViolations: null, error: null, verdict: 'EXPLICIT_FAIL' };
  if (!['contracts', 'journal_entries'].includes(table)) return { ...base, error: 'table not allowed' };
  const def = store.sql.exec<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, table).toArray()[0]?.sql;
  if (!def) return { ...base, error: 'no such table' };
  const extras = store.sql.exec<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL`, table).toArray().map((r) => r.sql);
  const mentions = new RegExp('\\b' + table + '\\b');
  const others = store.sql.exec<{ name: string; sql: string }>(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name != ? AND sql IS NOT NULL`, table).toArray()
    .filter((t) => mentions.test(t.sql));
  const kids = cascadeChildren(store, table);
  const before = kids.map((t) => ({ table: t, before: count(store, t), after: null as number | null }));
  if (mode === 'fk_off') storage.sql.exec('PRAGMA foreign_keys = OFF').toArray();
  let out: RebuildResult;
  try {
    const r = tryRolledBack(store, () => {
      if (mode === 'defer') store.sql.exec('PRAGMA defer_foreign_keys = ON').toArray();
      const fkInside = fkValue(store);
      const tmp = table + '__srv_rebuild';
      for (const t of others) store.sql.exec(`DROP TRIGGER "${t.name}"`).toArray();
      store.sql.exec(def.replace(new RegExp('^CREATE TABLE\\s+"?' + table + '"?', 'i'), `CREATE TABLE "${tmp}"`)).toArray();
      store.sql.exec(`INSERT INTO "${tmp}" SELECT * FROM "${table}"`).toArray();
      store.sql.exec(`DROP TABLE "${table}"`).toArray();
      store.sql.exec(`ALTER TABLE "${tmp}" RENAME TO "${table}"`).toArray();
      for (const x of extras) store.sql.exec(x).toArray();
      for (const t of others) store.sql.exec(t.sql).toArray();
      const after = before.map((c) => ({ ...c, after: count(store, c.table) }));
      const violations = store.sql.exec('PRAGMA foreign_key_check').toArray().length;
      return { fkInside, after, violations };
    });
    const droppedTriggers = others.map((t) => t.name);
    if (!r.ok) {
      out = { ...base, droppedTriggers, children: before, error: r.error, verdict: 'EXPLICIT_FAIL' };
    } else {
      const lost = r.value.after.some((c) => (c.after ?? 0) < c.before);
      out = {
        ...base, droppedTriggers, foreignKeysInside: Number.isFinite(r.value.fkInside) ? r.value.fkInside : null, children: r.value.after, fkViolations: r.value.violations,
        verdict: lost ? 'SILENT_LOSS' : r.value.violations > 0 ? 'EXPLICIT_FAIL' : 'PRESERVED',
      };
    }
  } finally {
    if (mode === 'fk_off') storage.sql.exec('PRAGMA foreign_keys = ON').toArray();
  }
  const after = fkValue(store);
  return { ...out, foreignKeysAfter: Number.isFinite(after) ? after : null };
}

/**
 * بناء مخطط التطبيق على الكائن الدائم من هجرات src/db/schema.ts نفسها (تجربة ق١ · الشرطان ١ و٢ · الناقد §١-٢ و§٦):
 *
 *  - **لا PRAGMA user_version** (ممنوع في workerd): الإصدار في جدول الخادم srv_meta.
 *  - **لا integrity_check** (ممنوع): الفحص بعد البناء quick_check وforeign_key_check، وكلاهما في القائمة المسموحة.
 *  - **الجداول المؤقتة** (CREATE TEMP TABLE ممنوع · الهجرة ٤٨ وحدها اليوم): تُكتب جدولاً عادياً بالاسم نفسه داخل معاملة الهجرة،
 *    والهجرة نفسها تحذفه في آخرها · وكل إعادة كتابةٍ تُسجَّل في التقرير، وما بقي ممنوعاً بعدها يوقف البناء برسالةٍ صريحة.
 *  - **الهجرات كلها مع الزرع في معاملةٍ واحدة** كما على الجوال (migrate): إمّا المخطط كله بإصداره أو لا شيء.
 *  - **إحصاءات المخطِّط** (ANALYZE وsqlite_stat1 · plannerStats.ts): تُجرَّب ويُسجَّل ما ردّه المحرّك، ولا يمنع فشلها البناء.
 *  - **حدّ المئة معامل**: محوّل القاعدة يرفض قبل النداء (sqlDb.ts)، والبناء لا يستعمل معاملات · والمواضع في المجال تقرير لا إصلاح
 *    هنا (src/db/inList.ts يقطّع بخمسمئة).
 *
 * و«replayAsIs» يعيد الهجرات كما هي بلا إعادة كتابة، كلٌّ في معاملته، ويقف عند أول ما يرفضه المحرّك: ليُثبت في التجربة ما توقّعه
 * الناقد (الهجرة ٤٨) لا ليُبنى به.
 */
import type { DB } from '../../src/db/adapter';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/db/schema';
import { seed } from '../../src/db/seed';
import { applyPlannerStats } from '../../src/db/plannerStats';
import { sha256Hex } from '../../src/domain/ids';
import { isAppObject } from './golden';

export { SCHEMA_VERSION };

/** القائمة المسموحة من PRAGMA في workerd (src/workerd/util/sqlite.c++ كما نقلها الناقد) · table_info استثناءً */
export const DO_ALLOWED_PRAGMAS = ['foreign_keys', 'defer_foreign_keys', 'foreign_key_check', 'foreign_key_list', 'index_info', 'index_list', 'quick_check', 'optimize', 'table_info'] as const;

export const SRV_META_DDL = `CREATE TABLE IF NOT EXISTS srv_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID`;

export type Finding = { kind: 'temp_table' | 'pragma' | 'txn_control' | 'attach' | 'vacuum' | 'reserved_name'; detail: string };

/** نصٌّ بلا تعليقاتٍ ولا سلاسل حرفية (فلا يُحسب «BEGIN» في نصٍّ مقتبس) */
function codeOnly(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[^]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (m) => (m.startsWith("'") || m.startsWith('"') ? "''" : ' '));
}

/** ما يمنعه محرّك الكائن في نصّ SQL · فحصٌ نصّي بالأنماط المعروفة، لا محلّلٌ كامل */
export function scanSql(sql: string): Finding[] {
  const s = codeOnly(sql);
  const out: Finding[] = [];
  for (const m of s.matchAll(/\bCREATE\s+(TEMP|TEMPORARY)\s+(TABLE|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/gi)) out.push({ kind: 'temp_table', detail: m[3] });
  for (const m of s.matchAll(/\bPRAGMA\s+([A-Za-z_]+)/gi)) {
    if (!(DO_ALLOWED_PRAGMAS as readonly string[]).includes(m[1].toLowerCase())) out.push({ kind: 'pragma', detail: m[1].toLowerCase() });
  }
  for (const m of s.matchAll(/(?:^|;)\s*(BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?\s*(?:;|$)|COMMIT\b|END\s+TRANSACTION\b|ROLLBACK\b|SAVEPOINT\b|RELEASE\b)/gi)) {
    out.push({ kind: 'txn_control', detail: m[1].trim().split(/[\s;]+/)[0].toUpperCase() });
  }
  if (/\b(ATTACH|DETACH)\s+(DATABASE\s+)?/i.test(s)) out.push({ kind: 'attach', detail: 'ATTACH/DETACH' });
  if (/(?:^|;)\s*VACUUM\b/i.test(s)) out.push({ kind: 'vacuum', detail: 'VACUUM' });
  for (const m of s.matchAll(/\bCREATE\s+(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(_cf_[A-Za-z0-9_]*)/gi)) out.push({ kind: 'reserved_name', detail: m[1] });
  return out;
}

/** إعادة كتابة ما يُصلح بلا تغيير المعنى: الجدول المؤقت جدولٌ عادي في المعاملة نفسها (والهجرة تحذفه) */
export function rewriteForDo(sql: string): { sql: string; rewrites: string[] } {
  const rewrites: string[] = [];
  const out = sql.replace(/\bCREATE\s+(TEMP|TEMPORARY)\s+TABLE\s+([A-Za-z0-9_]+)/gi, (_m, _t, name: string) => {
    rewrites.push('temp_table→table ' + name);
    return 'CREATE TABLE ' + name;
  });
  return { sql: out, rewrites };
}

/** كل هجرة: ما فيها مما يُمنع، وما يُعاد كتابته · للتقرير (يُحسب على Node وعلى الكائن بالنص نفسه) */
export function migrationReport(): Array<{ v: number; bytes: number; findings: Finding[]; rewrites: string[]; remaining: Finding[] }> {
  const enc = new TextEncoder();
  return MIGRATIONS.map((m, i) => {
    const { sql, rewrites } = rewriteForDo(m);
    return { v: i + 1, bytes: enc.encode(m).length, findings: scanSql(m), rewrites, remaining: scanSql(sql) };
  }).filter((r) => r.findings.length || r.rewrites.length || r.bytes > 50_000);
}

export const schemaVersionOf = (db: DB): number => {
  try {
    return Number(db.get<{ v: string }>(`SELECT v FROM srv_meta WHERE k = 'schema_version'`)?.v ?? 0);
  } catch { return 0; }
};

export interface BuildReport {
  from: number; to: number; rewrites: string[]; seeded: boolean;
  quickCheck: string; fkViolations: number; plannerStats: string;
  objects: Record<string, number>; schemaHash: string;
}

/** مشغّل هجرات الخادم: من الإصدار المحفوظ في srv_meta إلى SCHEMA_VERSION، مع الزرع، في معاملةٍ واحدة · ثم الفحوص */
export function buildSchema(db: DB, migrations: readonly string[] = MIGRATIONS, now: () => string = () => new Date().toISOString()): BuildReport {
  db.exec(SRV_META_DDL);
  const from = schemaVersionOf(db);
  const to = migrations.length;
  if (from > to) throw new Error(`server schema ${from} is newer than this build (${to})`);
  const rewrites: string[] = [];
  let seeded = false;
  if (from < to) {
    db.transaction(() => {
      for (let v = from; v < to; v++) {
        const r = rewriteForDo(migrations[v]);
        const left = scanSql(r.sql);
        if (left.length) throw new Error(`migration ${v + 1} uses what the Durable Object forbids: ${left.map((f) => f.kind + ':' + f.detail).join(', ')}`);
        rewrites.push(...r.rewrites.map((x) => `m${v + 1} ${x}`));
        db.exec(r.sql);
      }
      if (from === 0) { seed(db, now); seeded = true; }
      db.run(`INSERT INTO srv_meta (k, v) VALUES ('schema_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, [String(to)]);
    });
  }
  const qc = db.all<Record<string, string>>(`PRAGMA quick_check`).map((r) => Object.values(r)[0]).join(';');
  const fk = db.all(`PRAGMA foreign_key_check`).length;
  // كما يسجّله migrate على الجوال بعد الهجرات (للتشخيص · المراجعة الخارجية ٧ · النتيجة ٤٣)
  if (from < to) db.transaction(() => db.run(`INSERT OR REPLACE INTO meta (key, value) VALUES ('fk_violations_after_migrate', ?)`, [String(fk)]));
  let plannerStats = 'ok';
  try { applyPlannerStats(db); } catch (e) { plannerStats = 'refused: ' + errText(e); }
  const s = schemaShape(db);
  return { from, to, rewrites, seeded, quickCheck: qc, fkViolations: fk, plannerStats, objects: s.objects, schemaHash: s.hash };
}

/** الهجرات كما هي بلا إعادة كتابة، كلٌّ في معاملته، حتى أول رفض (قاعدةٌ فارغة للتجربة وحدها) */
export function replayAsIs(db: DB, migrations: readonly string[] = MIGRATIONS): { applied: number; failedAt: number | null; error: string | null } {
  for (let v = 0; v < migrations.length; v++) {
    try {
      db.transaction(() => db.exec(migrations[v]));
    } catch (e) {
      return { applied: v, failedAt: v + 1, error: errText(e) };
    }
  }
  return { applied: migrations.length, failedAt: null, error: null };
}

/** شكل المخطط: كل جدولٍ وفهرسٍ ومحفّزٍ وعرضٍ للتطبيق بنصّه · بلا جداول SQLite والمحرّك والخادم (isAppObject) */
export function schemaShape(db: DB): { objects: Record<string, number>; hash: string } {
  const rows = db.all<{ type: string; name: string; tbl_name: string; sql: string | null }>(`SELECT type, name, tbl_name, sql FROM sqlite_master`)
    .filter((r) => isAppObject(r.name) && isAppObject(r.tbl_name));
  const objects: Record<string, number> = {};
  for (const r of rows) objects[r.type] = (objects[r.type] ?? 0) + 1;
  const lines = rows.map((r) => [r.type, r.name, r.tbl_name, (r.sql ?? '').replace(/\s+/g, ' ').trim()].join('\u0001')).sort();
  return { objects, hash: sha256Hex(lines.join('\n')) };
}

export const errText = (e: unknown): string => {
  const m = (e as { message?: unknown } | null)?.message;
  return String(typeof m === 'string' ? m : e).slice(0, 300);
};

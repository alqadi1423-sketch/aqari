/**
 * بديل تخزين الكائن الدائم على node:sqlite للاختبار بلا Cloudflare (تجربة ق١) · يحاكي ما يمسّ كودنا من واجهته وحدوده، لا المحرّك نفسه:
 *  - sql.exec بعبارةٍ أو أكثر (المعاملات على الأخيرة)، وصفوفٌ تُقرأ مرة، وrowsWritten بعدّاد SQLite للصفوف المكتوبة (total_changes ·
 *    بلا صفوف الفهارس التي يحسبها Cloudflare، فالرقم الحقيقي من التجربة على الكائن لا من هنا) · والكتل ArrayBuffer.
 *  - ما يمنعه المحرّك مما نعرفه (الجداول المؤقتة وPRAGMA خارج القائمة وBEGIN/SAVEPOINT وATTACH) ومئة معامل · بنصّ «not authorized».
 *  - transactionSync متداخلة بنقاط حفظ · والمفاتيح الأجنبية مفعّلة كما في الكائن.
 *  - بلا استرجاعٍ زمني (getCurrentBookmark غائبة)، فما يحتاجه يبقى «لم يُقس» محلياً.
 * والفرق الذي لا يُحاكى: المعاملة الضمنية للطلب في الكائن (تجعل PRAGMA foreign_keys = OFF بلا أثر) · يقيسه الشرط ٢ على الكائن نفسه.
 */
import { DatabaseSync } from 'node:sqlite';
import { scanSql } from '../../server/worker/schemaBuild';
import type { DurableObjectNamespace, DurableObjectState, DurableObjectStorage, Env, SqlCursor } from '../../server/worker/cf';
import { OrgObject } from '../../server/worker/index';

const codeOnly = (sql: string) => sql.replace(/--[^\n]*|\/\*[^]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, "''");
/** أكثر من عبارة؟ (الفاصلة المنقوطة خارج النصوص قبل آخر النص) · نص المحفّز بـBEGIN…END يُعدّ «أكثر» فيُنفَّذ بـexec، ولا صفوف له */
const isMulti = (sql: string) => /;\s*\S/.test(codeOnly(sql).trim().replace(/;\s*$/, ''));

export function standInStorage(path = ':memory:'): DurableObjectStorage & { raw: DatabaseSync } {
  let raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = ON');
  let depth = 0;
  const changes = () => Number((raw.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
  const sql = {
    exec<T>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const bad = scanSql(query).filter((f) => f.kind !== 'reserved_name');
      if (bad.length) throw new Error(`not authorized: SQLITE_AUTH (${bad[0].kind} ${bad[0].detail})`);
      if (bindings.length > 100) throw new Error('too many SQL variables: SQLITE_ERROR');
      const before = changes();
      let rows: T[] = [];
      if (isMulti(query)) {
        if (bindings.length) throw new Error('stand-in: bindings with multiple statements');
        raw.exec(query);
      } else {
        const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
        rows = (raw.prepare(query).all(...params) as Array<Record<string, unknown>>).map((r) => {
          const o: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(r)) o[k] = v instanceof Uint8Array ? v.slice().buffer : v;
          return o as T;
        });
      }
      const rowsWritten = changes() - before;
      return { toArray: () => rows, rowsWritten, rowsRead: rows.length };
    },
    get databaseSize() {
      const pc = raw.prepare('PRAGMA page_count').get() as { page_count: number };
      const ps = raw.prepare('PRAGMA page_size').get() as { page_size: number };
      return pc.page_count * ps.page_size;
    },
  };
  return {
    get raw() { return raw; },
    sql,
    transactionSync<T>(fn: () => T): T {
      const name = 'sp_' + depth;
      raw.exec(depth === 0 ? 'BEGIN' : `SAVEPOINT ${name}`);
      depth++;
      try {
        const out = fn();
        depth--;
        raw.exec(depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
        return out;
      } catch (e) {
        depth--;
        if (depth === 0) raw.exec('ROLLBACK');
        else { raw.exec(`ROLLBACK TO ${name}`); raw.exec(`RELEASE ${name}`); }
        throw e;
      }
    },
    async deleteAll() {
      raw.close();
      raw = new DatabaseSync(path);
      raw.exec('PRAGMA foreign_keys = ON');
    },
  };
}

/** كائنات المنشآت في الذاكرة بأسمائها، كـenv.ORG في العامل · لاختبار العامل كاملاً (index.ts) بلا Cloudflare */
export function standInNamespace(env: () => Env): DurableObjectNamespace & { objects: Map<string, OrgObject> } {
  const objects = new Map<string, OrgObject>();
  return {
    objects,
    idFromName: (name: string) => ({ toString: () => name }),
    get(id) {
      const name = id.toString();
      return {
        fetch: async (input: Request | string, init?: RequestInit) => {
          let o = objects.get(name);
          if (!o) {
            const ctx: DurableObjectState = { storage: standInStorage(), blockConcurrencyWhile: (f) => f() };
            o = new OrgObject(ctx, env());
            objects.set(name, o);
          }
          return o.fetch(typeof input === 'string' ? new Request(input, init) : input);
        },
      };
    },
  };
}

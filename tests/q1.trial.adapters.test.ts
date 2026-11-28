/**
 * ق١ · محوّلات الكائن الدائم على بديل node:sqlite (server/worker/kv.ts وsqlDb.ts وschemaBuild.ts) · بلا Cloudflare:
 *  - تخزين الهوية والمحادثة على جدول SQL يطابق MemoryAuthStorage في كل عملية (فالمنطق في server/auth وserver/chat يعمل كما هو).
 *  - الطلب الواحد معاملةٌ واحدة: كتاباته تُجمع ثم تُكتب معاً، وخطؤه لا يُبقي شيئاً.
 *  - محوّل القاعدة: الكتل والمعاملات المتداخلة وحدّ المئة معامل.
 *  - ما يمنعه المحرّك في الهجرات (الجداول المؤقتة في ٤٨ و٦٢ و٦٤ و٦٦) وإعادة كتابته، وما يبقى تقريراً (user_version في migrate،
 *    والقطع بخمسمئة في inList) · أسماءٌ وأرقامٌ مصطنعة كلها.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { standInStorage } from './helpers/doSqlStandIn';
import { countingStore, sqlDb, DO_MAX_BINDINGS } from '../server/worker/sqlDb';
import { SqlKv, BufferedKv, KV_DDL } from '../server/worker/kv';
import { scanSql, rewriteForDo, migrationReport, replayAsIs, buildSchema } from '../server/worker/schemaBuild';
import { MemoryAuthStorage } from '../server/auth/storage';
import { createAuthServer } from '../server/auth';
import { createChatServer } from '../server/chat';
import { IN_CHUNK, allIn } from '@/db/inList';
import { MIGRATIONS } from '@/db/schema';

function kvPair() {
  const store = countingStore(standInStorage());
  store.sql.exec(KV_DDL);
  return { store, kv: new SqlKv(store), mem: new MemoryAuthStorage() };
}

describe('تخزين الهوية والمحادثة على SQL', () => {
  test('كل عمليةٍ تطابق MemoryAuthStorage (قيمٌ وترتيبٌ وبادئات ونسخٌ مستقلة) · تسلسلٌ مصطنع بمفاتيح الخادمين', async () => {
    const { kv, mem } = kvPair();
    // مولّدٌ حتمي (لا Math.random) فيتكرر الاختبار نفسه
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const keys = ['org', 'acct:u1', 'acct:u2', 'dev:dev_a', 'dev:dev_b', 'rt:ab', 'c:t:g_1', 'c:m:g_1:m1', 'c:m:g_1:m2', 'c:m:g_10:m1', 'note:000000000001', 'c:d:u1', 'rl:code:ip|x'];
    const prefixes = ['', 'acct:', 'dev:', 'c:m:g_1:', 'c:m:', 'c:', 'note:', 'zz'];
    for (let i = 0; i < 400; i++) {
      const k = keys[rnd(keys.length)];
      const op = rnd(4);
      if (op === 0) {
        const v = { n: i, list: [i, 'نص'], nested: { at: i * 1000, flag: i % 2 === 0, none: null } };
        await kv.put(k, v); await mem.put(k, v);
      } else if (op === 1) {
        expect(await kv.delete(k)).toBe(await mem.delete(k));
      } else if (op === 2) {
        expect(await kv.get(k)).toEqual(await mem.get(k));
      } else {
        const p = prefixes[rnd(prefixes.length)];
        expect([...(await kv.list(p))]).toEqual([...(await mem.list(p))]);
      }
    }
    const got = await kv.get<{ list: unknown[] }>('org');
    if (got) { got.list.push('تعديل'); expect(await kv.get('org')).toEqual(await mem.get('org')); }
  });

  test('الطلب الواحد معاملةٌ واحدة: يقرأ ما كتبه قبل الالتزام، ولا يرى غيره منه شيئاً، والتراجع لا يُبقي أثراً', async () => {
    const { store, kv } = kvPair();
    await kv.put('a', 1);
    const tx = new BufferedKv(kv, store);
    await tx.put('b', 2);
    expect(await tx.delete('a')).toBe(true);
    expect([await tx.get('a'), await tx.get('b')]).toEqual([undefined, 2]);
    expect([...(await tx.list(''))]).toEqual([['b', 2]]);
    expect([await kv.get('a'), await kv.get('b')]).toEqual([1, undefined]);
    tx.rollback();
    expect([await kv.get('a'), await kv.get('b')]).toEqual([1, undefined]);
    const tx2 = new BufferedKv(kv, store);
    await tx2.put('b', 3);
    await tx2.put('c', 4);
    // خطأٌ داخل معاملة الالتزام يُلغي كتاباتها كلها
    expect(() => tx2.commit(() => { throw new Error('مصطنع'); })).toThrow('مصطنع');
    expect([await kv.get('b'), await kv.get('c')]).toEqual([undefined, undefined]);
    const tx3 = new BufferedKv(kv, store);
    await tx3.put('b', 5);
    store.resetCounters();
    tx3.commit();
    expect(await kv.get('b')).toBe(5);
    // صفٌّ واحد للكتابة (WITHOUT ROWID: لا فهرس ثانٍ يُحسب من الحصة)
    expect(store.counters.rowsWritten).toBe(1);
  });

  test('خادما الهوية والمحادثة كما هما فوق SQL: تأسيسٌ ودعوةٌ وجلسةٌ ورسالةٌ تُقرأ', async () => {
    const { store, kv } = kvPair();
    const clock = () => 1_795_000_000_000;
    const auth = createAuthServer({ storage: kv, clock, signingKey: new Uint8Array(32).fill(9), setupCode: 'SETUP-MASNOO-ADAPTER-2026' });
    const dk = (c: string) => c.repeat(43);
    const own = await auth.bootstrapOwner({ setupCode: 'SETUP-MASNOO-ADAPTER-2026', uid: 'own-masnoo', name: 'مالك', deviceKey: dk('o'), source: 's1' });
    if (!own.ok) throw new Error('owner');
    const inv = await auth.createInvite(own.tokens.accessToken, { uid: 'mem-masnoo', name: 'عضو مصطنع', phone: '0500000009', role: 'staff' });
    if (!inv.ok) throw new Error('invite');
    const m = await auth.redeemInvite({ code: inv.code, deviceKey: dk('m'), source: 's2' });
    if (!m.ok) throw new Error('redeem');
    const chat = createChatServer({
      org: 'own-masnoo', storage: kv, clock, auth,
      directory: { member: async (u) => (u === 'mem-masnoo' ? { uid: u, name: 'عضو مصطنع', email: 'm@example.test', perm: {}, all: false, props: [] } : null), members: async () => [] },
    });
    const d = 'd_' + ['mem-masnoo', 'own-masnoo'].sort().join('_');
    expect((await chat.dispatch('putDirectory', m.tokens.accessToken, { name: 'عضو مصطنع', sup: [] })).ok).toBe(true);
    expect((await chat.dispatch('createThread', m.tokens.accessToken, { id: d, k: 'direct', p: ['mem-masnoo', 'own-masnoo'].sort(), name: '' })).ok).toBe(true);
    expect((await chat.dispatch('sendMessage', m.tokens.accessToken, { chat: d, msg: { id: 'm1', name: 'عضو مصطنع', body: 'مرحبا', link: null } })).ok).toBe(true);
    expect((await chat.dispatch('putDirectory', own.tokens.accessToken, { name: 'مالك', sup: [] })).ok).toBe(true);
    const got = await chat.dispatch('messagesSince', own.tokens.accessToken, { chat: d, cursor: null }) as unknown as { items: Array<{ body: string }> };
    expect(got.items.map((x) => x.body)).toEqual(['مرحبا']);
    // الأسرار بصماتٌ لا نصوص في الجدول نفسه
    const all = store.sql.exec<{ k: string; v: string }>('SELECT k, v FROM srv_kv').toArray().map((r) => r.k + r.v).join('\n');
    expect(all.includes(inv.code)).toBe(false);
    expect(all.includes(m.tokens.refreshToken)).toBe(false);
  });
});

describe('محوّل القاعدة', () => {
  test('الكتل ترجع Uint8Array · والمتداخلة نقاط حفظ · وحدّ المئة معامل يُرفض قبل النداء', () => {
    const store = countingStore(standInStorage());
    const db = sqlDb(store);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, b BLOB, s TEXT)');
    db.run('INSERT INTO t (b, s) VALUES (?, ?)', [new Uint8Array([1, 2, 3]), 'نص']);
    const r = db.get<{ b: Uint8Array; s: string }>('SELECT b, s FROM t')!;
    expect([r.b instanceof Uint8Array, [...r.b], r.s]).toEqual([true, [1, 2, 3], 'نص']);
    expect(() => db.transaction(() => {
      db.run('INSERT INTO t (s) VALUES (?)', ['خارجي']);
      try { db.transaction(() => { db.run('INSERT INTO t (s) VALUES (?)', ['داخلي']); throw new Error('داخلي'); }); } catch { /* المتداخلة وحدها تُلغى */ }
      throw new Error('خارجي');
    })).toThrow('خارجي');
    expect(db.all('SELECT s FROM t').length).toBe(1);
    db.transaction(() => {
      db.run('INSERT INTO t (s) VALUES (?)', ['خارجي']);
      try { db.transaction(() => { db.run('INSERT INTO t (s) VALUES (?)', ['داخلي']); throw new Error('داخلي'); }); } catch { /* المتداخلة وحدها تُلغى */ }
    });
    expect(db.all<{ s: string }>('SELECT s FROM t ORDER BY id').map((x) => x.s)).toEqual(['نص', 'خارجي']);
    const marks = (n: number) => Array.from({ length: n }, () => '?').join(',');
    expect(db.all(`SELECT 1 WHERE 1 IN (${marks(DO_MAX_BINDINGS)})`, Array.from({ length: DO_MAX_BINDINGS }, (_, i) => i)).length).toBe(1);
    expect(() => db.all(`SELECT 1 WHERE 1 IN (${marks(DO_MAX_BINDINGS + 1)})`, Array.from({ length: DO_MAX_BINDINGS + 1 }, (_, i) => i))).toThrow(/too many SQL variables/);
  });

  test('تقرير: قوائم IN في المجال تُقطَّع بـIN_CHUNK · وما فوق مئة لا يعمل على الكائن (يُصلح في ق٢ بقطعٍ للخادم)', () => {
    const db = sqlDb(countingStore(standInStorage()));
    db.exec('CREATE TABLE x (id INTEGER PRIMARY KEY)');
    const ids = Array.from({ length: IN_CHUNK }, (_, i) => i + 1);
    const run = () => allIn(db, 'SELECT id FROM x WHERE id IN (:list)', ids);
    if (IN_CHUNK > DO_MAX_BINDINGS) expect(run).toThrow(/too many SQL variables/);
    else expect(run()).toEqual([]);
  });
});

describe('الهجرات على محرّك الكائن', () => {
  test('ما يمنعه المحرّك في الهجرات: الجداول المؤقتة في ٤٨ و٦٢ و٦٤ و٦٦ وحدها · وإعادة الكتابة لا تُبقي ممنوعاً', () => {
    const rep = migrationReport();
    const withFindings = rep.filter((r) => r.findings.length);
    expect(withFindings.map((r) => [r.v, r.findings.map((f) => f.kind + ':' + f.detail)])).toEqual([
      [48, ['temp_table:_m48_cap', 'temp_table:_m48_oe']], [62, ['temp_table:_m62_cap']], [64, ['temp_table:_m64_cap']], [66, ['temp_table:_m66_cap']],
    ]);
    expect(rep.every((r) => r.remaining.length === 0)).toBe(true);
    // أكبر هجرة تحت حدّ العبارة (١٠٠ ك.ب)
    expect(Math.max(...MIGRATIONS.map((m) => new TextEncoder().encode(m).length))).toBeLessThan(100_000);
  });

  test('الفاحص: يعرف الممنوع ولا يخلط نصّ المحفّز (BEGIN…END) ولا ما في النصوص المقتبسة', () => {
    expect(scanSql(`CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 'BEGIN; COMMIT'; END;`)).toEqual([]);
    expect(scanSql('BEGIN; INSERT INTO a VALUES (1); COMMIT;').map((f) => f.detail)).toEqual(['BEGIN', 'COMMIT']);
    expect(scanSql('PRAGMA user_version = 3; PRAGMA foreign_keys = OFF; PRAGMA integrity_check').map((f) => f.detail)).toEqual(['user_version', 'integrity_check']);
    expect(scanSql('SAVEPOINT x; RELEASE x; ATTACH DATABASE f AS g; VACUUM').map((f) => f.kind)).toEqual(['txn_control', 'txn_control', 'attach', 'vacuum']);
    expect(scanSql('CREATE TABLE _cf_x (a)').map((f) => f.kind)).toEqual(['reserved_name']);
    expect(rewriteForDo('CREATE TEMP TABLE a AS SELECT 1; CREATE TEMPORARY TABLE b (x);')).toEqual({
      sql: 'CREATE TABLE a AS SELECT 1; CREATE TABLE b (x);', rewrites: ['temp_table→table a', 'temp_table→table b'],
    });
  });

  test('الهجرات كما هي تقف عند ٤٨ · ومشغّل الخادم يبنيها كلها · وmigrate الجوال يستعمل user_version الممنوع (فلا يُنادى على الخادم)', () => {
    const plain = sqlDb(countingStore(standInStorage()));
    expect(replayAsIs(plain)).toMatchObject({ applied: 47, failedAt: 48 });
    const db = sqlDb(countingStore(standInStorage()));
    expect(buildSchema(db)).toMatchObject({ to: MIGRATIONS.length, quickCheck: 'ok', fkViolations: 0 });
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'migrations.ts'), 'utf8');
    expect(scanSql(src).map((f) => f.detail)).toContain('user_version');
    const wdir = path.join(__dirname, '..', 'server', 'worker');
    // probes.ts يجرّب الممنوع عمداً داخل tryRolledBack ليسجّل رفضه (فحص التجربة)، فيُستثنى · وما سواه لا يناديه
    const worker = fs.readdirSync(wdir).filter((f) => f.endsWith('.ts') && f !== 'probes.ts').map((f) => fs.readFileSync(path.join(wdir, f), 'utf8')).join('\n');
    expect(fs.readFileSync(path.join(wdir, 'probes.ts'), 'utf8')).toMatch(/tryRolledBack\(store, f\)/);
    expect(worker).not.toMatch(/\bmigrate\(/);
    expect(worker).not.toMatch(/integrity_check'?\)/);
  });
});

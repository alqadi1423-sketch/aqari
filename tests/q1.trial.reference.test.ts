/**
 * ق١ · مرجع التجربة من كود الجوال (tests/helpers/trialReference.ts) · وتطابقه مع ما يبنيه ويحسبه محوّل الكائن الدائم على بديل
 * node:sqlite: المخطط المبني بمشغّل هجرات الخادم شكلُه شكلُ الجوال، والمجموعة الذهبية تعطي البصمة نفسها (الشرطان ١ و١٠ محلياً) ·
 * وفي سير العمل يكتب المرجع في TRIAL_REFERENCE_OUT فتقارن به التجربة ما على Cloudflare · بياناتٌ مصطنعة كلها.
 */
import * as fs from 'node:fs';
import { trialReference } from './helpers/trialReference';
import { standInStorage } from './helpers/doSqlStandIn';
import { countingStore, sqlDb } from '../server/worker/sqlDb';
import { buildSchema } from '../server/worker/schemaBuild';
import { runGolden, domainDigest, digestDiff } from '../server/worker/golden';
import { memDb } from './helpers/testDb';

const ref = trialReference();

test('المرجع: المجموعة الذهبية حتمية (تشغيلان على الجوال بالبصمة نفسها) وفيها نصوص البيان', () => {
  const again = memDb();
  runGolden(again);
  expect(digestDiff(domainDigest(again), ref.golden)).toEqual([]);
  expect(ref.golden.entries.length).toBe(4);
  expect(ref.golden.entries.map((e) => e.memo).join(' | ')).toMatch(/تحصيل إيجار · مستأجر ذهبي مصطنع 1 \(عقد EJ-2026-001\) · فبراير · بعد الاستحقاق 200\.00/);
  expect(ref.golden.tables.contract_installments.rows).toBe(16);
});

test('الكائن على بديل node:sqlite: المخطط بمشغّل الخادم شكلُه شكلُ الجوال، والمجموعة الذهبية بالبصمة نفسها حتى نص البيان', () => {
  const store = countingStore(standInStorage());
  const db = sqlDb(store);
  const rep = buildSchema(db);
  expect(rep).toMatchObject({ from: 0, to: ref.schemaVersion, seeded: true, quickCheck: 'ok', fkViolations: 0 });
  expect(rep.schemaHash).toBe(ref.schemaHash);
  expect(rep.rewrites).toEqual(['m48 temp_table→table _m48_cap', 'm48 temp_table→table _m48_oe', 'm62 temp_table→table _m62_cap', 'm64 temp_table→table _m64_cap', 'm66 temp_table→table _m66_cap']);
  store.resetCounters();
  store.transactionSync(() => runGolden(db));
  // البديل يعدّ صفوف الجداول وحدها (total_changes) · والكائن يعدّ معها صفوف الفهارس، فرقمه الحقيقي من التجربة
  expect(store.counters.rowsWritten).toBeGreaterThan(50);
  expect(digestDiff(domainDigest(db), ref.golden)).toEqual([]);
  // مرةً ثانية لا يُعاد البناء
  expect(buildSchema(db)).toMatchObject({ from: ref.schemaVersion, to: ref.schemaVersion, rewrites: [], seeded: false });
});

test('وقت المعالجة المحلي لأثقل الطلبات مقيسٌ (للشرط ٩ مرجعاً لا حكماً)', () => {
  expect(ref.localCpuMs.confirm12).toBeGreaterThan(0);
  expect(ref.localCpuMs.goldenScenario).toBeGreaterThan(0);
  // يكتبه سير العمل للتجربة (server-trial.yml) · ولا يُكتب في غيره
  if (process.env.TRIAL_REFERENCE_OUT) fs.writeFileSync(process.env.TRIAL_REFERENCE_OUT, JSON.stringify(ref, null, 2) + '\n');
  // eslint-disable-next-line no-console
  console.log('trial reference: schema ' + ref.schemaHash.slice(0, 12) + ' · golden ' + ref.golden.hash.slice(0, 12) + ' · cpu ' + JSON.stringify(ref.localCpuMs));
});

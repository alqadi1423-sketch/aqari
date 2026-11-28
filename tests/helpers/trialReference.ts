/**
 * مرجع تجربة ق١ من كود الجوال نفسه على node:sqlite (migrate ثم seed كما في التطبيق): شكل المخطط، وبصمة المجموعة الذهبية، وتقرير
 * الهجرات، ووقت المعالجة المحلي لأثقل الطلبات · تقارن به التجربة ما يبنيه الكائن الدائم ويحسبه (الشروط ١ و٩ و١٠).
 */
import { memDb } from './testDb';
import { SCHEMA_VERSION } from '@/db/schema';
import { schemaShape, migrationReport } from '../../server/worker/schemaBuild';
import { runGolden, domainDigest, seedGoldenFixtures, goldenContract, addGoldenUnits } from '../../server/worker/golden';
import { confirmContract } from '@/domain/contracts/service';

const cpuMs = (f: () => void, n: number): number => {
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = process.cpuUsage();
    f();
    const d = process.cpuUsage(t);
    xs.push((d.user + d.system) / 1000);
  }
  return Math.round([...xs].sort((a, b) => a - b)[Math.floor(n / 2)] * 100) / 100;
};

export function trialReference() {
  const phone = memDb();
  const shape = schemaShape(phone);
  const g = memDb();
  runGolden(g);
  const golden = domainDigest(g);
  // أثقل الطلبات محلياً (V8 كما في Workers، لا قياس Cloudflare): توثيق عقدٍ باثني عشر قسطاً، والسيناريو الذهبي كله
  const c = memDb();
  seedGoldenFixtures(c);
  const units = addGoldenUnits(c, 1, 9);
  let i = 0;
  const confirm12 = cpuMs(() => { confirmContract(c, goldenContract(units[i], 100 + i)); i++; }, 9);
  const fresh = [memDb(), memDb(), memDb()];
  let j = 0;
  const goldenAll = cpuMs(() => { runGolden(fresh[j++]); }, 3);
  return {
    schemaVersion: SCHEMA_VERSION, schemaHash: shape.hash, schemaObjects: shape.objects,
    golden, migrationReport: migrationReport(), localCpuMs: { confirm12, goldenScenario: goldenAll, note: 'node V8 process.cpuUsage, not Workers' },
    node: process.version, tz: process.env.TZ ?? null,
  };
}
export type TrialReference = ReturnType<typeof trialReference>;

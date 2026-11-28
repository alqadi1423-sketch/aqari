/**
 * ق١ · العامل كاملاً (server/worker/index.ts) بلا Cloudflare: البوابة والتوجيه وكائن المنشأة على بديل node:sqlite، ثم فحوص التجربة
 * نفسها (scripts/trial/run.js) عليه · فيُثبت هنا منطق الفحوص وأحكامها، ويبقى ما يخصّ المحرّك (حصة الفهارس، والمعاملة الضمنية،
 * والاسترجاع الزمني، ووقت المعالجة) للتجربة على Cloudflare · أسرارٌ وأسماءٌ وأرقامٌ مصطنعة كلها.
 */
import worker from '../server/worker/index';
import type { Env } from '../server/worker/cf';
import { standInNamespace } from './helpers/doSqlStandIn';
import { trialReference } from './helpers/trialReference';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const trial = require('../scripts/trial/run.js') as {
  runTrial(o: Record<string, unknown>): Promise<{ conditions: Array<{ id: string; status: string; reason: string; detail: unknown }>; measurements: Record<string, unknown> }>;
  summarize(r: unknown, m?: Record<string, unknown>): string;
  quotaModel(rows: Record<string, number>): { peakDay: number; month: number; peakShare: number };
  cpuVerdict(t: Record<string, number[]>, o: { remote: boolean }): { status: string; reason: string };
  parseArgs(a: string[]): Record<string, string | boolean>;
};

const TRIAL_KEY = 'k'.repeat(16) + 'TRIALKEYMASNOO00' + 'x'.repeat(8); // secret-scan:allow مفتاح اختبارٍ مصطنع
const SETUP = 'SETUP-MASNOO-TRIAL-2026-AAAA';
const SIGNING = '5a'.repeat(32);

function makeEnv(over: Partial<Env> = {}): Env {
  const env = { TRIAL_KEY, AUTH_SIGNING_KEY: SIGNING, SETUP_CODE: SETUP, MODE: 'trial', ...over } as Env;
  env.ORG = standInNamespace(() => env);
  return env;
}
const fetchVia = (env: Env) => async (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env);

describe('البوابة والتوجيه', () => {
  test('بلا سرّ البوابة في الإعداد: ٥٠٣ لكل منشأة · وبمفتاحٍ خاطئ: ٤٠١ ولا يُنشأ كائن · وبه: يصل', async () => {
    const off = makeEnv({ TRIAL_KEY: undefined });
    expect((await fetchVia(off)('https://w.test/v1/org/o1/trial/ping', { method: 'POST', body: '{}' })).status).toBe(503);
    const env = makeEnv();
    const ns = env.ORG as ReturnType<typeof standInNamespace>;
    const bad = await fetchVia(env)('https://w.test/v1/org/o1/trial/ping', { method: 'POST', headers: { 'x-trial-key': TRIAL_KEY.slice(0, -1) + 'y' }, body: '{}' });
    expect(bad.status).toBe(401);
    expect(ns.objects.size).toBe(0);
    const good = await fetchVia(env)('https://w.test/v1/org/o1/trial/ping', { method: 'POST', headers: { 'x-trial-key': TRIAL_KEY }, body: '{}' });
    expect([good.status, (await good.json() as { ok: boolean }).ok]).toEqual([200, true]);
    expect((await fetchVia(env)('https://w.test/v1/org/bad%20name/trial/ping', { method: 'POST', headers: { 'x-trial-key': TRIAL_KEY }, body: '{}' })).status).toBe(400);
    expect((await fetchVia(env)('https://w.test/', {})).status).toBe(200);
  });

  test('نقاط التجربة في وضعها وحده · وجسمٌ فوق ٢٥٦ ك.ب ٤١٣', async () => {
    const env = makeEnv({ MODE: 'prod' });
    const r = await fetchVia(env)('https://w.test/v1/org/o2/trial/ping', { method: 'POST', headers: { 'x-trial-key': TRIAL_KEY }, body: '{}' });
    expect(r.status).toBe(404);
    const big = await fetchVia(makeEnv())('https://w.test/v1/org/o2/trial/ping', { method: 'POST', headers: { 'x-trial-key': TRIAL_KEY }, body: JSON.stringify({ x: 'a'.repeat(300 * 1024) }) });
    expect(big.status).toBe(413);
  });

  test('بلا مفتاح التوقيع أو رمز التأسيس: الهوية ٥٠٣ لا خادمٌ بمفتاحٍ فارغ', async () => {
    const env = makeEnv({ AUTH_SIGNING_KEY: 'abcd' });
    const r = await fetchVia(env)('https://w.test/v1/org/o3/auth/bootstrapOwner', { method: 'POST', headers: { 'x-trial-key': TRIAL_KEY }, body: '{}' });
    expect(r.status).toBe(503);
  });
});

describe('فحوص التجربة على البديل المحلي', () => {
  const ref = trialReference();
  let out: Awaited<ReturnType<typeof trial.runTrial>>;
  const logs: string[] = [];
  beforeAll(async () => {
    out = await trial.runTrial({ url: 'https://w.test', key: TRIAL_KEY, setupCode: SETUP, fetch: fetchVia(makeEnv()), reference: ref, remote: false, prefix: 'local', log: (l: string) => logs.push(l) });
  });
  const status = (id: string) => out.conditions.find((c) => c.id === id);

  test('كل شرطٍ من ١ إلى ١٣ له حكمٌ بسببه · وما يحتاج Cloudflare أو الجوال NOT-YET لا PASS', () => {
    expect(out.conditions.map((c) => c.id)).toEqual(['1', '2', '3', '4', '5a', '5b', '6', '7', '8', '9', '10', '11', '12', '13']);
    for (const c of out.conditions) expect([c.id, ['PASS', 'FAIL', 'NOT-YET'].includes(c.status), c.reason.length > 0]).toEqual([c.id, true, true]);
    for (const id of ['4', '5b', '7', '13']) expect([id, status(id)!.status]).toEqual([id, 'NOT-YET']);
    // البديل بلا استرجاعٍ زمني، والوقت المحلي ليس وقت Workers
    expect(status('8')!.status).toBe('NOT-YET');
    expect(status('9')!.status).toBe('NOT-YET');
  });

  test('ما يُثبت منطقه هنا: المخطط والصفوف ورفض القيد التفاؤلي والهوية والتطابق والدخول والمحادثة', () => {
    for (const id of ['1', '3', '5a', '6', '10', '11', '12']) {
      const c = status(id)!;
      expect([id, c.status, c.status === 'PASS' ? '' : JSON.stringify(c.detail)]).toEqual([id, 'PASS', '']);
    }
    const one = status('1')!.detail as { replayAsIs: { failedAt: number; error: string } };
    // الهجرات كما هي تقف عند ٤٨ (الجدول المؤقت) كما قال الناقد
    expect(one.replayAsIs.failedAt).toBe(48);
    expect(one.replayAsIs.error).toMatch(/not authorized/);
  });

  test('الشرط ٢ محكومٌ بكل طريقة (fk_off وdefer) لكل جدول، بلا ادّعاء: البديل ليس محرّك الكائن', () => {
    const v = (status('2')!.detail as { variants: Array<{ table: string; mode: string; verdict: string }> }).variants;
    expect(v.map((x) => x.table + '/' + x.mode)).toEqual(['contracts/fk_off', 'contracts/defer', 'journal_entries/fk_off', 'journal_entries/defer']);
    for (const x of v) expect(['PRESERVED', 'EXPLICIT_FAIL', 'SILENT_LOSS']).toContain(x.verdict);
    // على node:sqlite: إطفاء الفحص خارج المعاملة يسري، فلا يضيع ابن · وdefer لا يوقف CASCADE عند DROP فيضيع (يُقاس على الكائن)
    expect(v[0].verdict).toBe('PRESERVED');
    expect(v[1].verdict).toBe('SILENT_LOSS');
    expect(status('2')!.status).toBe('FAIL');
  });

  test('الخلاصة: سطرٌ لكل شرط، ولا سرّ ولا رمز فيها ولا في النتائج', () => {
    const md = trial.summarize(out, { commit: 'c'.repeat(40) });
    expect(md).toMatch(/^# تجربة ق١/);
    expect(md).toMatch(/\| 10 \| result parity/);
    const all = md + JSON.stringify(out) + logs.join('\n');
    for (const secret of [TRIAL_KEY, SETUP, SIGNING]) expect(all.includes(secret)).toBe(false);
    expect(all).not.toMatch(/v1\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/); // رمز دخول
    expect(all).not.toMatch(/refreshToken|emergencyCode/);
  });
});

describe('أدوات الفحوص', () => {
  test('نموذج الحصة: يوم الذروة والشهر بالصفوف المقيسة لكل عملية', () => {
    const q = trial.quotaModel({ collect: 50, confirm12: 300, message: 6, refresh: 8 });
    // ٦٠×٥٠ + ٥×٣٠٠ + ٢٠٠×٦ + (٥×٢٤)×٨
    expect(q.peakDay).toBe(3000 + 1500 + 1200 + 960);
    expect(q.month).toBe(3000 + 1500 + 30 * (50 * 6 + 120 * 8));
    expect(q.peakShare).toBeCloseTo(0.0666, 3);
  });
  test('حكم المعالجة: بعيداً لا PASS إلا بحدٍّ أعلى تحت ثلث الحدّ، ومحلياً NOT-YET دائماً', () => {
    const fast = { ping: [20, 21, 22], refresh: [21, 22, 23] };
    expect(trial.cpuVerdict(fast, { remote: true }).status).toBe('PASS');
    expect(trial.cpuVerdict({ ping: [20, 21, 22], confirm12: [40, 41, 45] }, { remote: true }).status).toBe('NOT-YET');
    expect(trial.cpuVerdict(fast, { remote: false }).status).toBe('NOT-YET');
  });
  test('قراءة المعطيات', () => {
    expect(trial.parseArgs(['--url', 'https://x', '--local', '--out', 'd'])).toEqual({ url: 'https://x', local: true, out: 'd' });
  });
});

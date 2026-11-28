/**
 * ق١ · سير عمل التجربة (.github/workflows/server-trial.yml) وإعداد العامل (server/wrangler.toml):
 *  - يتخطّى برسالةٍ واضحة بلا سرّي Cloudflare (يُشغَّل سكربت الخطوة نفسه هنا) · ولا يظهر سرٌّ في نصّ أمر.
 *  - الإجراءات ببصمة التزامها، وwrangler بإصدارٍ تامّ، والصلاحيات أقلّها (الكتابة في عمل النشر وحده).
 *  - النشر في ci-results تحت السباق كما في tests.yml (tests/ci.publishRace.test.ts).
 *  - العامل على workers.dev وحده: لا مسارات ولا نطاق، ولا R2 ولا KV، وقاعدة SQLite بـnew_sqlite_classes، وتاريخ توافقٍ مثبّت.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { parse } from 'yaml';

const ROOT = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const WF = '.github/workflows/server-trial.yml';

type Step = { name?: string; run?: string; uses?: string; if?: string; env?: Record<string, string>; id?: string; with?: Record<string, unknown> };
type Job = { steps: Step[]; permissions?: Record<string, string>; needs?: string; if?: string; outputs?: Record<string, string> };
const wf = parse(read(WF)) as { on: Record<string, unknown>; permissions: Record<string, string>; env: Record<string, string>; jobs: Record<string, Job> };
const allSteps = Object.values(wf.jobs).flatMap((j) => j.steps);

const stepScript = (name: string) => {
  const src = read(WF);
  const i = src.indexOf(`- name: ${name}`);
  const body = src.slice(src.indexOf('run: |', i) + 'run: |'.length).split('\n');
  const out: string[] = [];
  for (const l of body.slice(1)) { if (l.trim() && !l.startsWith('          ')) break; out.push(l.slice(10)); }
  return out.join('\n');
};
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test',
  '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' }).trim();

describe('سير العمل', () => {
  test('يدوي، ومع الدفع الذي يمسّ server/ أو الفحوص أو سير العمل نفسه · وتشغيلٌ بعد تشغيل بلا إلغاء نشرٍ في منتصفه', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['push', 'workflow_dispatch']);
    const push = wf.on.push as { paths: string[]; 'branches-ignore': string[] };
    expect(push.paths).toEqual(['server/**', 'scripts/trial/**', '.github/workflows/server-trial.yml']);
    expect(push['branches-ignore']).toEqual(expect.arrayContaining(['ci-results', 'apk']));
    expect((parse(read(WF)) as { concurrency: { 'cancel-in-progress': boolean } }).concurrency['cancel-in-progress']).toBe(false);
  });

  test('الإجراءات ببصمة التزامها · وwrangler بإصدارٍ تامّ واحد عبر npx --yes · ولا تثبيت له في المستودع', () => {
    for (const s of allSteps.filter((x) => x.uses)) expect([s.uses, /@[0-9a-f]{40}$/.test(s.uses!.split(' ')[0])]).toEqual([s.uses, true]);
    expect(wf.env.WRANGLER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    const runs = allSteps.map((s) => s.run ?? '').join('\n');
    const calls = runs.match(/wrangler@[^\s"]+/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) expect(c).toBe('wrangler@${WRANGLER_VERSION}');
    expect(runs).toMatch(/npx --yes "wrangler@\$\{WRANGLER_VERSION\}" deploy --secrets-file/);
    const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    expect({ ...pkg.dependencies, ...pkg.devDependencies }.wrangler).toBeUndefined();
  });

  test('الصلاحيات أقلّها: قراءةٌ في الأعلى وفي التجربة، والكتابة في عمل النشر وحده بلا سرّ ولا تثبيت', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.jobs.trial.permissions).toEqual({ contents: 'read' });
    expect(wf.jobs.publish.permissions).toEqual({ contents: 'write' });
    const pub = JSON.stringify(wf.jobs.publish);
    expect(pub).not.toMatch(/\$\{\{\s*secrets\.|npm ci|npx /);
    // السرّان في env الخطوات وحده، لا في نصّ أمر (فلا يُطبع بأمرٍ خاطئ)
    for (const s of allSteps) expect([s.name, /\$\{\{\s*secrets\./.test(s.run ?? '')]).toEqual([s.name, false]);
    const used = new Set(allSteps.flatMap((s) => Object.values(s.env ?? {})).flatMap((v) => String(v).match(/secrets\.[A-Z_]+/g) ?? []));
    expect([...used].sort()).toEqual(['secrets.CLOUDFLARE_ACCOUNT_ID', 'secrets.CLOUDFLARE_API_TOKEN']);
    // لا checkout بصلاحية دفعٍ محفوظة في عمل التجربة
    const co = wf.jobs.trial.steps.find((s) => s.uses?.startsWith('actions/checkout'))!;
    expect(co.with?.['persist-credentials']).toBe(false);
  });

  test('بلا السرّين: الخطوة الأولى تكتب present=false ورسالةً واضحة، وكل ما بعدها مشروطٌ بها · والنشر لا يجري', () => {
    const script = stepScript('هل وُضع سرّا Cloudflare؟');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-trial-skip-'));
    const out = path.join(dir, 'out');
    const sum = path.join(dir, 'sum');
    for (const [tok, acc, want] of [['', '', 'false'], ['x', '', 'false'], ['', 'y', 'false'], ['x', 'y', 'true']]) {
      fs.writeFileSync(out, '');
      const r = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { ...process.env, CF_TOKEN: tok, CF_ACCOUNT: acc, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum } });
      expect([tok, acc, r.status, fs.readFileSync(out, 'utf8').trim()]).toEqual([tok, acc, 0, 'present=' + want]);
      if (want === 'false') expect(r.stdout).toMatch(/::notice title=تجربة الخادم متخطّاة::.*CLOUDFLARE_API_TOKEN/);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    for (const s of wf.jobs.trial.steps.slice(1)) expect([s.name ?? s.uses, String(s.if ?? '')]).toEqual([s.name ?? s.uses, expect.stringContaining("steps.secrets.outputs.present == 'true'")]);
    expect(wf.jobs.publish.if).toMatch(/needs\.trial\.outputs\.ran == 'true'/);
  });

  test('أسرار العامل لكل تشغيل: عشوائية مقنّعة، وتُغلق البوابة وتُحذف ملفاتها بعده دائماً · ورابط العامل لا يُطبع', () => {
    const gen = stepScript('أسرار التشغيل');
    expect(gen).toMatch(/::add-mask::/);
    expect(gen).toMatch(/randomBytes\(32\)/);
    const close = wf.jobs.trial.steps.find((s) => s.name === 'إغلاق البوابة وحذف أسرار التشغيل')!;
    expect(close.if).toMatch(/^always\(\)/);
    expect(stepScript('إغلاق البوابة وحذف أسرار التشغيل')).toMatch(/"TRIAL_KEY": null/);
    expect(wf.jobs.trial.steps.find((s) => s.name === 'حذف ملفات الأسرار')!.if).toMatch(/^always\(\)/);
    const deploy = stepScript('النشر على workers.dev');
    expect(deploy).toMatch(/::add-mask::\$url/);
    expect(deploy).toMatch(/sed -E 's#https:\/\/\[A-Za-z0-9\.-\]\+\\\.workers\\\.dev#<workers\.dev>#g'/);
  });

  test('النشر في ci-results: دفعةٌ سبقته وغيّرت trial/latest.md لا تُسقطه', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-trial-race-'));
    const remote = path.join(dir, 'remote.git');
    git(dir, 'init', '-q', '--bare', remote);
    const seed = path.join(dir, 'seed');
    git(dir, 'clone', '-q', remote, seed);
    git(seed, 'checkout', '-q', '-b', 'ci-results');
    fs.mkdirSync(path.join(seed, 'trial'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'trial/latest.md'), 'old\n');
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'seed'); git(seed, 'push', '-q', 'origin', 'ci-results');
    const ci = path.join(dir, 'ci');
    git(dir, 'clone', '-q', '-b', 'ci-results', remote, ci);
    fs.writeFileSync(path.join(seed, 'trial/latest.md'), 'other run\n');
    git(seed, 'commit', '-q', '-am', 'other'); git(seed, 'push', '-q', 'origin', 'ci-results');
    const src = path.join(dir, 'artifact');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'summary.md'), 'success true\n');
    fs.writeFileSync(path.join(src, 'trial-results.json'), '{}\n');
    const script = stepScript('نشر خلاصة التجربة في فرع ci-results').split('/tmp/trial').join(src);
    expect(script).toMatch(/git reset -q --hard origin\/ci-results/);
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: ci, encoding: 'utf8', env: { ...process.env, GITHUB_SHA: 'b'.repeat(40) } });
    expect([r.status, r.stderr]).toEqual([0, '']);
    git(seed, 'pull', '-q', 'origin', 'ci-results');
    expect(fs.readFileSync(path.join(seed, 'trial/latest.md'), 'utf8')).toBe('success true\n');
    expect(fs.readFileSync(path.join(seed, 'trial/runs', 'b'.repeat(40) + '.md'), 'utf8')).toBe('success true\n');
    expect(fs.existsSync(path.join(seed, 'trial/latest.json'))).toBe(true);
    expect(git(seed, 'log', '--format=%s', '-3').split('\n')[1]).toBe('other');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('إعداد العامل', () => {
  const toml = read('server/wrangler.toml');
  const code = toml.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  test('workers.dev وحده بتاريخ توافقٍ مثبّت · ولا مسارات ولا نطاق ولا R2 ولا KV ولا معرّف حساب · وSQLite للكائن', () => {
    expect(code).toMatch(/^compatibility_date = "\d{4}-\d\d-\d\d"$/m);
    expect(code).toMatch(/^workers_dev = true$/m);
    expect(code).not.toMatch(/\broutes?\b|custom_domain|zone_|r2_buckets|kv_namespaces|account_id|d1_databases/);
    expect(code).toMatch(/new_sqlite_classes = \["OrgObject"\]/);
    expect(code).not.toMatch(/new_classes/);
    expect(code).toMatch(/class_name = "OrgObject"/);
    expect(fs.existsSync(path.join(ROOT, 'server', code.match(/^main = "([^"]+)"$/m)![1]))).toBe(true);
    // لا سرّ في الإعداد: الأسرار من wrangler secret وحده
    expect(code).not.toMatch(/TRIAL_KEY|AUTH_SIGNING_KEY|SETUP_CODE/);
  });
  test('تاريخ التوافق لا يتجاوز يوم wrangler المثبّت (يُرفض النشر بتاريخٍ لا يعرفه workerd)', () => {
    const date = code.match(/^compatibility_date = "([^"]+)"$/m)![1];
    expect(date <= '2026-11-12').toBe(true);
    expect(wf.env.WRANGLER_VERSION).toBe('4.161.0');
  });
});

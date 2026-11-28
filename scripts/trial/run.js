#!/usr/bin/env node
/**
 * فحوص تجربة ق١ على عامل Cloudflare المنشور (F الاستقلال عن قوقل §٦ الشروط ١–١٣ · الناقد §٦) · ببياناتٍ مصطنعة وحدها.
 *
 * كل شرطٍ يُكتب PASS أو FAIL أو NOT-YET بسببه، ولا يُكتب PASS إلا بقياسٍ تحقق · وما لا يُقاس من هنا (الجوال، والمحاكي، وحرق حصة
 * اليوم، وWebSocket) NOT-YET بسببه.
 *
 * الاستعمال (سير العمل server-trial.yml):
 *   TRIAL_KEY=… TRIAL_SETUP_CODE=… node scripts/trial/run.js --url https://<العامل>.workers.dev --reference ref.json --out <مجلد>
 * والمرجع (ref.json) من كود الجوال نفسه على node:sqlite: tests/q1.trial.reference.test.ts بـTRIAL_REFERENCE_OUT.
 * ولا يُطبع سرٌّ ولا رمزٌ ولا رمز دعوة: الخلاصة أرقامٌ وحالات.
 *
 * ويُستورد في الاختبار المحلي (runTrial بـfetch بديل على بديل node:sqlite) فيُفحص المنطق نفسه بلا Cloudflare.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** الحصة اليومية للصفوف المكتوبة في الخطة المجانية (Durable Objects SQLite) */
const DAILY_ROWS_WRITTEN = 100_000;
/** حدّ المعالجة للطلب في Workers المجاني، والهامش المطلوب (الشرط ٩) */
const CPU_LIMIT_MS = 10;
const CPU_MARGIN = 3;

/**
 * نموذج «شهرٍ مصطنع» بحجم منشأة المالك [افتراضٌ معلن، لا بياناتٌ حقيقية]: ستون عقداً شهرياً تُحصَّل كلها في يومٍ واحد (الأسوأ)،
 * وخمسة عقودٍ جديدة باثني عشر قسطاً، ومئتا رسالة محادثة، وخمسة أجهزة تجدّد جلستها كل ساعة · والشهر ثلاثون يوماً بخمسين رسالة
 * وستين تجديداً يومياً.
 */
const MONTH_MODEL = { contracts: 60, newContracts: 5, peakMessages: 200, devices: 5, refreshPerDevicePerDay: 24, dailyMessages: 50, days: 30 };

const STATUS = { PASS: 'PASS', FAIL: 'FAIL', NOT_YET: 'NOT-YET' };

const median = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : NaN;
};
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const b64url = (b) => Buffer.from(b).toString('base64url');
const deviceKey = () => b64url(crypto.randomBytes(32));

/** نموذج الحصة (الشرط ٣): الصفوف المكتوبة لكل عملية مقيسةً، في يوم الذروة وفي الشهر */
function quotaModel(rows, model = MONTH_MODEL) {
  const refreshes = model.devices * model.refreshPerDevicePerDay;
  const peakDay = model.contracts * rows.collect + model.newContracts * rows.confirm12 + model.peakMessages * rows.message + refreshes * rows.refresh;
  const month = model.contracts * rows.collect + model.newContracts * rows.confirm12 + model.days * (model.dailyMessages * rows.message + refreshes * rows.refresh);
  return { model, perOp: rows, peakDay, month, peakShare: peakDay / DAILY_ROWS_WRITTEN, quota: DAILY_ROWS_WRITTEN };
}

/** الشرط ٩: أبطأ عملية بفرق وسيطها عن وسيط طلبٍ فارغ إلى الكائن نفسه (حدٌّ أعلى لزمن الخادم: يشمل الانتظار، لا المعالجة وحدها) */
function cpuVerdict(timings, { remote }) {
  const base = median(timings.ping);
  const ops = Object.entries(timings).filter(([k]) => k !== 'ping').map(([op, xs]) => ({ op, medianMs: round(median(xs)), overPingMs: round(Math.max(0, median(xs) - base)), n: xs.length }));
  const worst = ops.reduce((a, b) => (b.overPingMs > (a?.overPingMs ?? -1) ? b : a), null);
  const budget = CPU_LIMIT_MS / CPU_MARGIN;
  const detail = { pingMedianMs: round(base), ops, worst, budgetMs: round(budget) };
  if (!remote) return { status: STATUS.NOT_YET, reason: 'local run (not Cloudflare): timings are not the CPU of a deployed Worker', detail };
  if (worst && worst.overPingMs <= budget) return { status: STATUS.PASS, reason: `worst ${worst.op} ≤ ${round(budget)} ms over ping (upper bound incl. wall time) · 3x margin under ${CPU_LIMIT_MS} ms`, detail };
  return { status: STATUS.NOT_YET, reason: `worst ${worst?.op} is ${worst?.overPingMs} ms over ping (upper bound incl. network/wall time, not CPU): exact cpuTime must be read in the Cloudflare dashboard (Workers Logs)`, detail };
}

/** فرق بصمتين للمجال (كـdigestDiff في server/worker/golden.ts) */
function digestDiff(a, b) {
  const out = [];
  if (!a || !b) return ['missing digest'];
  for (const t of new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])) {
    const x = a.tables[t], y = b.tables[t];
    if (!x || !y) out.push(`${t}: missing on ${x ? 'server' : 'reference'}`);
    else if (x.rows !== y.rows) out.push(`${t}: rows ${x.rows} vs ${y.rows}`);
    else if (x.hash !== y.hash) out.push(`${t}: values differ`);
  }
  const n = Math.max(a.entries.length, b.entries.length);
  for (let i = 0; i < n; i++) if (JSON.stringify(a.entries[i]) !== JSON.stringify(b.entries[i])) out.push(`entry ${(a.entries[i] || b.entries[i]).no}: ${JSON.stringify(a.entries[i] && a.entries[i].memo)} vs ${JSON.stringify(b.entries[i] && b.entries[i].memo)}`);
  return out;
}

/** فحوصٌ مسمّاة داخل شرط: كلٌّ متوقَّعٌ ومقيس · الشرط PASS إن صحّت كلها */
function checker() {
  const steps = [];
  return {
    steps,
    expect(name, ok, got) { steps.push({ name, ok: !!ok, got: got === undefined ? undefined : got }); return !!ok; },
    get ok() { return steps.length > 0 && steps.every((s) => s.ok); },
    failed() { return steps.filter((s) => !s.ok).map((s) => s.name); },
  };
}

/**
 * التجربة كاملة · opts: { url, key, setupCode, fetch, reference, remote, prefix, log }
 * يردّ { startedAt, remote, conditions: [{ id, title, status, reason, detail }], measurements }
 */
async function runTrial(opts) {
  const f = opts.fetch || globalThis.fetch;
  const log = opts.log || (() => {});
  const ref = opts.reference;
  const remote = !!opts.remote;
  const prefix = (opts.prefix || 't' + Date.now().toString(36)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  const org = (n) => `${prefix}-${n}`;
  const conditions = [];
  const measurements = {};
  const rebuildOrgs = [];
  const put = (id, title, status, reason, detail) => { conditions.push({ id, title, status, reason, detail }); log(`${id} ${status} · ${reason}`); };

  /** طلبٌ إلى منشأة · { status, body, ms } · الرمز في Authorization وحده */
  async function call(o, p, body, { token, source, method } = {}) {
    const headers = { 'content-type': 'application/json', 'x-trial-key': opts.key };
    if (token) headers.authorization = 'Bearer ' + token;
    if (source) headers['x-trial-source'] = source;
    const t0 = performance.now();
    const res = await f(`${opts.url.replace(/\/+$/, '')}/v1/org/${o}/${p}`, { method: method || 'POST', headers, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await res.text();
    const ms = performance.now() - t0;
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = { ok: false, code: 'non_json', text: text.slice(0, 200) }; }
    return { status: res.status, body: parsed, ms };
  }
  const rows = (r) => (r.body && r.body._meta ? r.body._meta.rowsWritten : NaN);
  const M = org('main');
  const auth = (op, body, o = {}) => call(M, 'auth/' + op, body, o);
  const chat = (op, token, body) => call(M, 'chat/' + op, body, { token });
  let keyN = 0;
  const cmd = (token, op, args, key) => call(M, 'cmd', { key: key || `rk-${prefix}-${String(++keyN).padStart(4, '0')}`, op, args }, { token });

  /* ═══ ١ · بناء المخطط ═══ */
  const probe = await call(org('probe'), 'trial/probe', {});
  const replay = await call(org('replay'), 'trial/schema/replay', {});
  const build = await call(M, 'trial/schema/build', {});
  {
    const c = checker();
    const rep = build.body.report || {};
    c.expect('build ok', build.status === 200 && build.body.ok, build.status);
    c.expect('schema version = app', rep.to === ref.schemaVersion, rep.to);
    c.expect('schema shape = phone (node:sqlite migrate)', rep.schemaHash === ref.schemaHash, rep.objects);
    c.expect('quick_check ok', rep.quickCheck === 'ok', rep.quickCheck);
    c.expect('foreign_key_check empty', rep.fkViolations === 0, rep.fkViolations);
    measurements.schemaBuildRows = rows(build);
    const pr = Object.fromEntries((probe.body.probes || []).map((p) => [p.name, p.ok ? 'allowed' : 'refused: ' + p.error]));
    put('1', 'schema build from latest migrations', c.ok ? STATUS.PASS : STATUS.FAIL,
      c.ok ? `built v${rep.to} with ${(rep.rewrites || []).length} rewrite(s) (${(rep.rewrites || []).join('; ')}); shape equals the phone; ${measurements.schemaBuildRows} rows written` : 'failed: ' + c.failed().join(', '),
      { steps: c.steps, rewrites: rep.rewrites, plannerStats: rep.plannerStats, replayAsIs: replay.body.replay || replay.body, probes: pr, foreignKeysPragma: probe.body.foreignKeysPragma, staticScan: ref.migrationReport });
  }

  /* ═══ ١١ (أوله) · الدخول بلا قوقل ═══ */
  const c11 = checker();
  const s = {};
  const dk = { O1: deviceKey(), O2: deviceKey(), A1: deviceKey(), A2: deviceKey(), B1: deviceKey() };
  const O = 'trial-owner';
  const A = 'trial-member-a';
  const B = 'trial-member-b';
  const boot = await auth('bootstrapOwner', { setupCode: opts.setupCode, uid: O, name: 'مالك تجربة مصطنع', deviceKey: dk.O1, label: 'جوال مصطنع ١' }, { source: 'dev-O1' });
  c11.expect('owner bootstrap with setup code', boot.status === 200 && boot.body.ok, boot.status);
  s.O = boot.body;
  const emergency = boot.body.emergencyCode;
  const boot2 = await auth('bootstrapOwner', { setupCode: opts.setupCode, uid: 'x', name: 'x', deviceKey: dk.O2 }, { source: 'dev-O2' });
  c11.expect('second bootstrap refused (409)', boot2.status === 409, boot2.status);
  const tok = (w) => s[w] && s[w].tokens && s[w].tokens.accessToken;
  const invA = await auth('createInvite', { uid: A, name: 'عضو تجربة أ', phone: '0500000101', role: 'staff' }, { token: tok('O') });
  const invB = await auth('createInvite', { uid: B, name: 'عضو تجربة ب', phone: '0500000102', role: 'staff' }, { token: tok('O') });
  c11.expect('owner issues invites', invA.body.ok && invB.body.ok, [invA.status, invB.status]);
  const redA = await auth('redeemInvite', { code: invA.body.code, deviceKey: dk.A1, label: 'جوال أ' }, { source: 'dev-A1' });
  const redB = await auth('redeemInvite', { code: invB.body.code, deviceKey: dk.B1, label: 'جوال ب' }, { source: 'dev-B1' });
  c11.expect('members redeem invite codes', redA.body.ok && redB.body.ok, [redA.status, redB.status]);
  s.A = redA.body; s.B = redB.body;
  measurements.redeemRows = rows(redA);
  const reuse = await auth('redeemInvite', { code: invA.body.code, deviceKey: dk.A2 }, { source: 'dev-A2' });
  c11.expect('used invite refused', reuse.status === 403, reuse.status);
  const brute = [];
  for (let i = 0; i < 6; i++) brute.push((await auth('redeemInvite', { code: 'ZZZZZZZZZZZZ', deviceKey: dk.A2 }, { source: 'brute' })).status);
  c11.expect('5 bad codes per hour then 429', brute.slice(0, 5).every((x) => x === 403) && brute[5] === 429, brute);
  const link = await auth('createLinkCode', {}, { token: tok('A') });
  const redLink = await auth('redeemLinkCode', { code: link.body.code, deviceKey: dk.A2, label: 'جوال أ الثاني' }, { source: 'dev-A2' });
  c11.expect('second device by link code', link.body.ok && redLink.body.ok, [link.status, redLink.status]);
  s.A2 = redLink.body;

  /* ═══ ١٢ · المحادثة على الكائن ═══ */
  {
    const c = checker();
    const names = { O: 'منشأة تجربة مصطنعة', A: 'عضو تجربة أ', B: 'عضو تجربة ب' };
    for (const w of ['O', 'A', 'B']) c.expect('directory ' + w, (await chat('putDirectory', tok(w), { name: names[w], sup: [] })).body.ok);
    const dAB = 'd_' + [A, B].sort().join('_');
    c.expect('direct thread', (await chat('createThread', tok('A'), { id: dAB, k: 'direct', p: [A, B].sort(), name: '' })).body.ok);
    const sent = await chat('sendMessage', tok('A'), { chat: dAB, msg: { id: 'm1', name: names.A, body: 'رسالة تجربة مصطنعة', link: null } });
    c.expect('send', sent.body.ok && sent.body.result === 'created', sent.status);
    measurements.messageRows = rows(sent);
    const recv = await chat('messagesSince', tok('B'), { chat: dAB, cursor: null });
    c.expect('receive', recv.body.ok && (recv.body.items || []).some((m) => m.id === 'm1' && m.from === A), recv.status);
    c.expect('resend is idempotent', (await chat('sendMessage', tok('A'), { chat: dAB, msg: { id: 'm1', name: names.A, body: 'رسالة تجربة مصطنعة', link: null } })).body.result === 'exists');
    // مراجعة المالك بسببها: لا يقرأ قبلها، ويقرأ بعدها، وتُغلق بثلاثين دقيقة بساعة الخادم
    c.expect('owner cannot read without review', (await chat('messagesSince', tok('O'), { chat: dAB, cursor: null })).status === 403);
    c.expect('open review with reason', (await chat('openReview', tok('O'), { chat: dAB, reason: 'سبب مراجعة مصطنع' })).body.ok);
    c.expect('owner reads during review', (await chat('messagesSince', tok('O'), { chat: dAB, cursor: null })).body.ok);
    await call(M, 'trial/clock', { offsetMs: 31 * 60_000 });
    c.expect('review closed after 30 min (server clock)', (await chat('messagesSince', tok('O'), { chat: dAB, cursor: null })).status === 403);
    // «انضم المالك»: مجموعةٌ ينشئها مشرف، والمالك يدخلها بسطره في الطلب نفسه
    c.expect('owner sets supervisor', (await chat('setRole', tok('O'), { email: A.toLowerCase() + '@members.invalid', sup: ['contracts'] })).body.ok);
    c.expect('supervisor creates group', (await chat('createThread', tok('A'), { id: 'g_trial01', k: 'group', p: [A], name: 'مجموعة تجربة', s: {}, a: [] })).body.ok);
    c.expect('creator adds member', (await chat('addMember', tok('A'), { id: 'g_trial01', uid: B })).body.ok);
    const j = await chat('joinGroup', tok('O'), { id: 'g_trial01', name: names.O });
    const line = j.body.ok ? await chat('getMessage', tok('A'), { chat: 'g_trial01', id: j.body.lineId }) : { body: {} };
    c.expect('"owner joined" line', j.body.ok && line.body.message && line.body.message.sys === 'join' && line.body.message.from === O, j.status);
    s.__chat = { c, names, dAB };
  }

  /* ═══ ٣ و٥ و١٠ · المجال ═══ */
  const fx = await call(M, 'trial/golden/fixtures', { extraUnits: 12 });
  const units = fx.body.units || [];
  const contract = (unitId, n) => ({ tenant: 'مستأجر تجربة مصطنع ' + n, phone: '05000002' + String(10 + n), idNumber: '10000002' + String(10 + n), unitId,
    valueHalalas: 1200000, cycle: 'شهرية', start: '2026-01-01', end: '2026-12-31', depositHalalas: 0, ejarNo: '', services: '', furnished: 'غير مؤثثة', typeSpecific: {} });
  const conf = await cmd(tok('O'), 'contract.confirm', contract(units[0], 1), `${prefix}-confirm-1`);
  const cid = conf.body.results && conf.body.results[0] && conf.body.results[0].contractId;
  measurements.confirm12Rows = rows(conf);
  const collect = (date, period, amount, key) => cmd(tok('A'), 'rent.collect', { contractId: cid, input: { installmentId: null, period, date, notes: 'تحصيل تجربة', discountHalalas: 0, lines: [{ method: 'cash', amountHalalas: amount }] } }, key);
  const col1 = await collect('2026-01-05', 'يناير', 100000);
  measurements.collectRows = rows(col1);

  /* ═══ ٥ · رفض القيد التفاؤلي ═══ */
  {
    const c = checker();
    c.expect('contract confirmed (12 installments)', conf.status === 200 && conf.body.results[0].installments === 12, conf.status);
    c.expect('member collection accepted', col1.status === 200, col1.status);
    const filed = await cmd(tok('O'), 'vat.file', { year: 2026, quarter: 1, filedAt: '2026-04-20' });
    c.expect('owner files Q1 VAT (period closed)', filed.status === 200, filed.status === 200 ? 200 : filed.body.message);
    const before = (await call(M, 'trial/stats', {})).body.counts;
    const late = await collect('2026-02-15', 'فبراير', 100000);
    c.expect('offline collection dated in the filed period rejected', late.status === 422 && late.body.code === 'rejected', [late.status, late.body.message]);
    const mid = await call(M, 'trial/stats', {});
    c.expect('rejected request left no domain row', JSON.stringify(mid.body.counts) === JSON.stringify(before));
    const batch = await cmd(tok('A'), 'batch', { items: [
      { op: 'rent.collect', args: { contractId: cid, input: { installmentId: null, period: 'فبراير', date: '2026-04-05', notes: 'تحصيل تجربة', discountHalalas: 0, lines: [{ method: 'cash', amountHalalas: 100000 }] } } },
      { op: 'rent.collect', args: { contractId: cid, input: { installmentId: null, period: 'مارس', date: '2026-03-30', notes: 'تحصيل تجربة', discountHalalas: 0, lines: [{ method: 'cash', amountHalalas: 100000 }] } } },
    ] });
    const after = (await call(M, 'trial/stats', {})).body.counts;
    c.expect('batch with one rejected item rejected whole (atomic)', batch.status === 422 && JSON.stringify(after) === JSON.stringify(before), [batch.status, rows(batch)]);
    put('5a', 'server rejects an optimistic entry atomically', c.ok ? STATUS.PASS : STATUS.FAIL, c.ok ? 'rejected whole request, no domain row kept; the rejection is stored under its request key' : 'failed: ' + c.failed().join(', '), { steps: c.steps });
    put('5b', 'phone returns to server state without disabling trg_je_frozen_* (or "pending")', STATUS.NOT_YET, 'phone-side sync client (pending state) is ق٢ work; not measurable from the server', null);
  }

  /* ═══ ٦ · هوية الطالب من رمز الخادم، ومفتاح الطلب ═══ */
  {
    const c = checker();
    const t = tok('A');
    const [h, p] = t.split('.').slice(0, 2);
    const forgedSig = `${h}.${p}.${b64url(crypto.randomBytes(32))}`;
    const forgedBody = `${h}.${b64url(Buffer.from(JSON.stringify({ typ: 'access', sub: O, dev: s.A.deviceId, role: 'owner', iat: 0, exp: 9e15, jti: 'x' })))}.${t.split('.')[2]}`;
    c.expect('forged signature 401', (await cmd(forgedSig, 'rent.collect', {})).status === 401);
    c.expect('forged claims (member claims owner) 401', (await cmd(forgedBody, 'contract.confirm', {})).status === 401);
    c.expect('garbage token 401', (await cmd('v1.zzz.yyy', 'rent.collect', {})).status === 401);
    c.expect('member cannot run owner command (403)', (await cmd(tok('A'), 'contract.confirm', contract(units[1], 2))).status === 403);
    const k = `${prefix}-confirm-1`;
    c.expect('another user reusing a request key 409', (await cmd(tok('A'), 'rent.collect', { contractId: cid, input: { installmentId: null, period: 'x', date: '2026-06-01', notes: '', discountHalalas: 0, lines: [{ method: 'cash', amountHalalas: 100 }] } }, k)).status === 409);
    const again = await cmd(tok('O'), 'contract.confirm', contract(units[0], 1), k);
    c.expect('replay returns the same result, writes nothing', again.status === 200 && again.body.replayed === true && rows(again) === 0 && again.body.results[0].contractId === cid, rows(again));
    c.expect('same key, other request 409', (await cmd(tok('O'), 'contract.confirm', contract(units[1], 2), k)).status === 409);
    s.__six = c;
  }

  /* ═══ ١١ (آخره) · سبعة أيام بلا اتصال، والتجديد، وسحب الجهاز، و«نسيت الرمز» ═══ */
  await call(M, 'trial/clock', { offsetMs: 7 * 86_400_000 });
  {
    const old = tok('A');
    const ex = await auth('verifyAccess', {}, { token: old });
    c11.expect('after 7 days offline the access token is expired', ex.status === 401 && ex.body.code === 'expired', ex.body.code);
    s.__six.expect('expired token 401 on a command', (await cmd(old, 'rent.collect', {})).status === 401);
    for (const w of ['O', 'A', 'A2', 'B']) {
      const r = await auth('refresh', { refreshToken: s[w].tokens.refreshToken });
      if (w === 'A') measurements.refreshRows = rows(r);
      c11.expect('refresh after 7 days ' + w, r.status === 200 && r.body.ok, r.status);
      if (r.body.ok) s[w].tokens = r.body;
    }
    const rv = await auth('revokeDevice', { deviceId: s.A2.deviceId }, { token: tok('O') });
    c11.expect('owner revokes a device', rv.body.ok, rv.status);
    c11.expect('revoked device: access 401', (await auth('verifyAccess', {}, { token: tok('A2') })).status === 401);
    c11.expect('revoked device: refresh 401', (await auth('refresh', { refreshToken: s.A2.tokens.refreshToken })).status === 401);
    s.__six.expect('revoked device cannot write', (await cmd(tok('A2'), 'rent.collect', {})).status === 401);
    const resets = [];
    for (let i = 0; i < 4; i++) resets.push((await auth('attestLockReset', { deviceKey: dk.A1 }, { token: tok('A') })).status);
    c11.expect('lock reset 3 per 24h, 4th refused by server clock', resets.slice(0, 3).every((x) => x === 200) && resets[3] === 429, resets);
    c11.expect('lock reset needs the bound device key', (await auth('attestLockReset', { deviceKey: dk.O1 }, { token: tok('O') })).status === 200 && (await auth('attestLockReset', { deviceKey: dk.A1 }, { token: tok('O') })).status === 403);
    const notes = await auth('listNotifications', {}, { token: tok('O') });
    const kinds = new Set((notes.body.items || []).map((n) => n.kind));
    c11.expect('owner notified (new device, lock reset, revoke)', ['new_device', 'lock_reset', 'device_revoked'].every((k) => kinds.has(k)), [...kinds]);
    const rec = await auth('recoverOwner', { code: emergency, deviceKey: dk.O2, label: 'جوال مالك بديل' }, { source: 'dev-O2' });
    c11.expect('owner recovers with the emergency code', rec.body.ok && rec.body.uid === O, rec.status);
  }

  /* ═══ العضو المُزال (٦ و١٢) ═══ */
  {
    const { c, dAB } = s.__chat;
    const rm = await auth('removeMember', { uid: B }, { token: tok('O') });
    s.__six.expect('owner removes member B', rm.body.ok, rm.status);
    s.__six.expect('removed member cannot write', (await cmd(tok('B'), 'rent.collect', {})).status === 401);
    c.expect('removed member cannot read chat', (await chat('messagesSince', tok('B'), { chat: dAB, cursor: null })).status === 401);
    const gs = await chat('groupsOf', tok('O'), { uid: B });
    for (const g of gs.body.items || []) await chat('removeMembers', tok('O'), { id: g.id, uids: [B] });
    const g = await chat('getThread', tok('O'), { id: 'g_trial01' });
    c.expect('removed member leaves groups (owner groupsOf → removeMembers)', gs.body.ok && (gs.body.items || []).length === 1 && g.body.thread && !g.body.thread.p.includes(B), g.body.thread && g.body.thread.p);
    put('12', 'chat on the object', c.ok ? STATUS.PASS : STATUS.FAIL, c.ok ? 'send/receive, review closes at 30 min by server clock, "owner joined" line, removed member out' : 'failed: ' + c.failed().join(', '), { steps: c.steps });
    put('6', 'forged request identity rejected (server tokens) · request keys', s.__six.ok ? STATUS.PASS : STATUS.FAIL,
      s.__six.ok ? 'forged/garbage/expired/revoked/removed → 401; foreign request key → 409; replay → same result with 0 rows; row ids derived server-side from (uid, key)' : 'failed: ' + s.__six.failed().join(', '), { steps: s.__six.steps });
    put('11', 'sign-in without Google, end to end (server side)', c11.ok ? STATUS.PASS : STATUS.FAIL,
      c11.ok ? 'setup code → owner + emergency code; invite codes; second device by link code; 7 days offline (server-clock offset) then refresh; device revoke → 401; lock reset 3/24h by server clock; recovery' : 'failed: ' + c11.failed().join(', '),
      { steps: c11.steps, note: 'the 7-day gap is a trial-only server clock offset; the phone side (AuthProvider, secure store) is not exercised here' });
  }

  /* ═══ ٣ · الصفوف المكتوبة ═══ */
  {
    const r = { collect: measurements.collectRows, confirm12: measurements.confirm12Rows, message: measurements.messageRows, refresh: measurements.refreshRows };
    const ok = Object.values(r).every((x) => Number.isFinite(x) && x > 0);
    const q = ok ? quotaModel(r) : null;
    measurements.quota = q;
    const status = !ok ? STATUS.FAIL : q.peakShare <= 0.5 ? STATUS.PASS : STATUS.FAIL;
    put('3', 'rows actually written (incl. index rows) vs 100k/day', status,
      ok ? `per op: collect ${r.collect}, confirm(12 inst.) ${r.confirm12}, chat msg ${r.message}, refresh ${r.refresh} · synthetic peak day ${q.peakDay} rows = ${round(q.peakShare * 100, 1)}% of ${DAILY_ROWS_WRITTEN} · month ${q.month}${remote ? '' : ' (local run, not Cloudflare)'}` : 'missing measurement',
      { quota: q, schemaBuildRows: measurements.schemaBuildRows, redeemRows: measurements.redeemRows, note: 'gl_bal does not exist in the app schema (v' + ref.schemaVersion + '): nothing to rebuild; first-upload days and the midnight-UTC resume are ق٢/ق٣ work' });
  }

  /* ═══ ١٠ · تطابق النتيجة مع الجوال ═══ */
  {
    const g = await call(org('golden'), 'trial/golden/run', {});
    const diff = g.body.ok ? digestDiff(g.body.digest, ref.golden) : ['golden run failed: ' + (g.body.error || g.body.code)];
    measurements.goldenRows = g.body.rowsWritten;
    put('10', 'result parity with the phone domain code (incl. memo text)', diff.length === 0 ? STATUS.PASS : STATUS.FAIL,
      diff.length === 0 ? `golden synthetic dataset: ${Object.values(ref.golden.tables).reduce((n, t) => n + t.rows, 0)} rows, ${ref.golden.entries.length} entries, identical digest ${ref.golden.hash.slice(0, 12)}` : diff.slice(0, 12).join(' | '),
      { serverHash: g.body.digest && g.body.digest.hash, referenceHash: ref.golden.hash, diff, referenceTz: ref.tz, rowsWritten: g.body.rowsWritten });

    /* ═══ ٢ · إعادة بناء جدولٍ له أبناء ═══ */
    // كل طريقةٍ على كائنٍ جديد بالمجموعة الذهبية: فلا يرث أحدها حال المفاتيح الأجنبية من غيره
    const variants = [];
    for (const table of ['contracts', 'journal_entries']) for (const mode of ['fk_off', 'defer']) {
      const o = org(`rb-${table === 'contracts' ? 'c' : 'j'}-${mode === 'fk_off' ? 'off' : 'defer'}`);
      rebuildOrgs.push(o);
      await call(o, 'trial/golden/run', {});
      const r = await call(o, 'trial/rebuild', { table, mode });
      const v = r.body.result || { table, mode, verdict: 'EXPLICIT_FAIL', error: r.body.code || String(r.status) };
      // الطلب التالي: هل بقي الفحص مطفأً، وهل يعيده PRAGMA ON في أول الطلب؟
      v.foreignKeysNextRequest = (await call(o, 'trial/fk', {})).body.foreignKeys;
      v.foreignKeysAfterOnAtStart = (await call(o, 'trial/fk', { set: 'on' })).body.foreignKeys;
      variants.push(v);
    }
    const lost = variants.filter((v) => v.verdict === 'SILENT_LOSS');
    put('2', 'rebuild migration of a table with ON DELETE CASCADE children', lost.length ? STATUS.FAIL : STATUS.PASS,
      (lost.length ? `children deleted silently in: ${lost.map((v) => v.table + '/' + v.mode).join(', ')} (defer_foreign_keys does not stop ON DELETE CASCADE on DROP TABLE)` : 'every variant preserved children or failed explicitly')
        + (variants.some((v) => v.foreignKeysNextRequest === 0) ? ' · PRAGMA foreign_keys = OFF outlives the request (ON is ignored once a transaction ran in the same request)' : ''),
      { variants: variants.map((v) => ({ table: v.table, mode: v.mode, verdict: v.verdict, foreignKeysInside: v.foreignKeysInside, foreignKeysAfter: v.foreignKeysAfter, foreignKeysNextRequest: v.foreignKeysNextRequest, foreignKeysAfterOnAtStart: v.foreignKeysAfterOnAtStart, droppedTriggers: v.droppedTriggers, children: v.children, fkViolations: v.fkViolations, error: v.error })),
        foreignKeysLeftOff: variants.filter((v) => v.foreignKeysNextRequest === 0).map((v) => v.table + '/' + v.mode) });
  }

  /* ═══ ٩ · أثقل طلب تحت حدّ المعالجة ═══ */
  {
    const timings = { ping: [], verifyAccess: [], refresh: [], chatSend: [], collect: [], confirm12: [] };
    for (let i = 0; i < 7; i++) timings.ping.push((await call(M, 'trial/ping', {})).ms);
    for (let i = 0; i < 5; i++) timings.verifyAccess.push((await auth('verifyAccess', {}, { token: tok('A') })).ms);
    for (let i = 0; i < 5; i++) {
      const r = await auth('refresh', { refreshToken: s.A.tokens.refreshToken });
      timings.refresh.push(r.ms);
      if (r.body.ok) s.A.tokens = r.body;
    }
    for (let i = 0; i < 5; i++) timings.chatSend.push((await chat('sendMessage', tok('A'), { chat: 'g_trial01', msg: { id: 'tm' + i, name: 'عضو تجربة أ', body: 'قياس ' + i, link: null } })).ms);
    for (let i = 0; i < 5; i++) timings.collect.push((await collect('2026-05-0' + (i + 1), 'قياس', 1000)).ms);
    for (let i = 0; i < 5; i++) {
      const r = await cmd(tok('O'), 'contract.confirm', contract(units[3 + i], 10 + i));
      if (r.status === 200) timings.confirm12.push(r.ms);
      else if (r.status >= 500) timings.__error = r.body.error || r.body.code;
    }
    const v = cpuVerdict(timings, { remote });
    if (timings.__error && /cpu|exceeded/i.test(String(timings.__error))) { v.status = STATUS.FAIL; v.reason = 'request failed: ' + timings.__error; }
    put('9', 'heaviest request under the CPU limit with 3x margin', v.status, v.reason, { ...v.detail, localCpuMs: ref.localCpuMs });
  }

  /* ═══ ٨ · الاسترجاع الزمني ═══ */
  {
    const P = org('pitr');
    const mark = await call(P, 'trial/pitr/mark', {});
    if (!mark.body.ok) {
      const unsupported = mark.body.code === 'unsupported';
      put('8', 'point-in-time recovery (bookmarks)', unsupported ? STATUS.NOT_YET : STATUS.FAIL, unsupported ? 'bookmark API absent in this runtime' : 'refused: ' + mark.body.error, { mark: mark.body });
    } else {
      const restore = await call(P, 'trial/pitr/restore', { bookmark: mark.body.bookmark }).catch((e) => ({ status: 0, body: { error: String(e) } }));
      // رفضٌ صريح من المحرّك: على Cloudflare فشلٌ مقيس، ومحلياً (miniflare بلا استرجاع) لم يُقس
      if (restore.body && restore.body.ok === false && (restore.body.code === 'refused' || restore.body.code === 'unsupported')) {
        put('8', 'point-in-time recovery (bookmarks)', remote ? STATUS.FAIL : STATUS.NOT_YET, 'restore refused: ' + (restore.body.error || restore.body.detail || restore.body.code), { restore: restore.body.code });
      } else {
        let check = null;
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          check = await call(P, 'trial/pitr/check', {}).catch(() => null);
          if (check && check.status === 200 && check.body.marker === null) break;
        }
        const ok = check && check.status === 200 && check.body.marker === null;
        const restarted = !!(check && check.body.instance && check.body.instance !== mark.body.instance);
        put('8', 'point-in-time recovery (bookmarks)', ok ? STATUS.PASS : STATUS.FAIL, ok ? 'bookmark taken, marker written after it, restore → marker gone' : `marker still present after restore (object ${restarted ? 'restarted' : 'did not restart'})`,
          { restoreStatus: restore.status, restarted, after: check && check.body.marker !== undefined ? (check.body.marker ? 'present' : 'absent') : null });
      }
    }
  }

  put('4', 'one transaction exceeding the daily write quota mid-way', STATUS.NOT_YET, 'not run automatically: it burns the account\'s whole daily quota (100k rows) and blocks every other check until 00:00 UTC; needs a deliberate manual run', null);
  put('7', 'WebSocket hibernation duration < 10% of 13,000 GB-s', STATUS.NOT_YET, 'the design polls once a minute (no WebSocket); GB-s needs account analytics, which the token cannot read', null);
  put('13', 'no traffic to Google from the phone', STATUS.NOT_YET, 'needs the emulator build pointed at this server with tcpdump (ق٠-٨ / android-e2e), not this server workflow', null);

  // تنظيف: الكائنات المصطنعة تُمسح
  for (const o of [...['main', 'golden', 'probe', 'replay', 'pitr'].map(org), ...rebuildOrgs]) await call(o, 'trial/reset', {}).catch(() => null);

  conditions.sort((a, b) => parseFloat(a.id) - parseFloat(b.id) || a.id.localeCompare(b.id));
  return { startedAt: new Date().toISOString(), remote, prefix, conditions, measurements };
}

/** الخلاصة نصاً: سطرٌ لكل شرط · وبلا سرٍّ ولا رمز */
function summarize(results, meta = {}) {
  const counts = { PASS: 0, FAIL: 0, 'NOT-YET': 0 };
  for (const c of results.conditions) counts[c.status] = (counts[c.status] || 0) + 1;
  const lines = [
    '# تجربة ق١ · Cloudflare (بيانات مصطنعة)',
    '',
    ...(meta.commit ? ['commit ' + meta.commit] : []),
    ...(meta.run ? ['run ' + meta.run] : []),
    `remote ${results.remote} · wrangler ${meta.wrangler || '?'} · node ${process.version}`,
    `success ${counts.FAIL === 0}`,
    `conditions PASS ${counts.PASS} · FAIL ${counts.FAIL} · NOT-YET ${counts['NOT-YET']}`,
    '',
    '| # | الشرط | الحال | السبب |',
    '|---|---|---|---|',
    ...results.conditions.map((c) => `| ${c.id} | ${c.title} | ${c.status} | ${String(c.reason).replace(/\|/g, '/').replace(/\n/g, ' ')} |`),
    '',
  ];
  return lines.join('\n');
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const key = process.env.TRIAL_KEY || '';
  const setupCode = process.env.TRIAL_SETUP_CODE || '';
  if (!args.url || !args.reference || !args.out || key.length < 32 || setupCode.length < 16) {
    console.error('usage: TRIAL_KEY=… TRIAL_SETUP_CODE=… node scripts/trial/run.js --url <worker url> --reference <ref.json> --out <dir> [--prefix p]');
    process.exit(2);
  }
  const reference = JSON.parse(fs.readFileSync(args.reference, 'utf8'));
  const results = await runTrial({ url: args.url, key, setupCode, reference, remote: !args.local, prefix: args.prefix, log: (l) => console.log(l) });
  fs.mkdirSync(args.out, { recursive: true });
  fs.writeFileSync(path.join(args.out, 'trial-results.json'), JSON.stringify(results, null, 2) + '\n');
  const meta = { commit: process.env.GITHUB_SHA, run: process.env.GITHUB_RUN_ID && `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`, wrangler: process.env.WRANGLER_VERSION };
  fs.writeFileSync(path.join(args.out, 'summary.md'), summarize(results, meta));
  // الفحص يفشل بشرطٍ فاشل وحده · وNOT-YET ليس فشلاً، ويظهر في الخلاصة
  process.exit(results.conditions.some((c) => c.status === STATUS.FAIL) ? 1 : 0);
}

if (require.main === module) main().catch((e) => { console.error('trial crashed: ' + (e && e.message ? e.message : String(e))); process.exit(1); });

module.exports = { runTrial, summarize, quotaModel, cpuVerdict, digestDiff, parseArgs, MONTH_MODEL, DAILY_ROWS_WRITTEN, STATUS };

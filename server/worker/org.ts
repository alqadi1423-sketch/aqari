/**
 * كائن المنشأة على الخادم (تجربة ق١ · دراسة البنية الخيار ٥: «قاعدة SQLite لكل منشأة» · F §٥.٢): قلبٌ لا يعرف HTTP ولا Cloudflare
 * إلا بواجهة تخزينه (cf.ts)، فيُختبر على Node ببديل node:sqlite، ويلفّه الكائن الدائم في index.ts.
 *
 *  - **طلبٌ بعد طلب:** سلسلة وعودٍ واحدة في الكائن، فلا يتداخل طلبان ولو انتظر أحدهما (WebCrypto).
 *  - **كل طلبٍ معاملةٌ ذرية واحدة:** الهوية والمحادثة بكتاباتٍ مجمّعة تُكتب في transactionSync واحدة (kv.ts)، والمجال في
 *    transactionSync واحدة مع سجلّ مفتاح الطلب · وخطأٌ في منتصفه لا يُبقي شيئاً.
 *  - **مفتاح الطلب (/cmd):** يمنع التكرار ويُرجع النتيجة نفسها لإعادته · ومفتاحٌ لغير صاحبه أو لطلبٍ آخر ٤٠٩ · والمعرّفات الحتمية في
 *    الطلب تُشتق هنا بـSHA-256 من (هوية الطالب من رمز الخادم + المفتاح) لا مما يرسله الجهاز (ثغرة الناقد الثانية).
 *  - **الهوية بلا قوقل:** server/auth كما هو · والمحادثة: server/chat كما هو، ودليل المنشأة من حسابات الهوية نفسها.
 *  - **ساعة الخادم:** Date.now، ومعها في وضع التجربة وحده إزاحةٌ تضبطها التجربة (لتقيس «سبعة أيام بلا اتصال» و«ثلاثون دقيقة»
 *    بلا انتظار) · لا يقبل أي طلبٍ وقتاً من الجهاز.
 *  - **نقاط التجربة (/trial/…):** في وضع التجربة وحده (MODE=trial)، وخلف بوابة العامل · ببياناتٍ مصطنعة وحدها.
 */
import { createAuthServer, type AuthServer } from '../auth/server';
import { createChatServer, type OrgDirectory } from '../chat/server';
import type { OrgMember } from '../chat/rules';
import { sha256Hex } from '../auth/crypto';
import { withDeterministicIds } from '../../src/domain/ids';
import { confirmContract, recordRentPayment } from '../../src/domain/contracts/service';
import { fileVatReturn } from '../../src/domain/vatFilings';
import type { DB } from '../../src/db/adapter';
import type { DurableObjectStorage, Env } from './cf';
import { countingStore, sqlDb, type CountingStore, type Counters } from './sqlDb';
import { BufferedKv, KV_DDL, SqlKv } from './kv';
import { buildSchema, replayAsIs, schemaShape, schemaVersionOf, errText, SRV_META_DDL, SCHEMA_VERSION } from './schemaBuild';
import { runGolden, domainDigest, appTables, seedGoldenFixtures, addGoldenUnits, GOLDEN_IDS } from './golden';
import { probeDo, rebuildProbe, fkPragmaSequence } from './probes';

export const REQUESTS_DDL = `CREATE TABLE IF NOT EXISTS srv_requests (
  key TEXT PRIMARY KEY, uid TEXT NOT NULL, op TEXT NOT NULL, args_hash TEXT NOT NULL,
  status INTEGER NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID`;

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_BATCH = 20;

export interface Reply { status: number; body: Record<string, unknown> }
export interface Incoming { method: string; path: string; headers: Record<string, string>; body: unknown }

type R = Record<string, unknown>;
type AuthCall = (a: AuthServer, token: string, r: R, source: string) => Promise<{ ok: boolean }>;

const s = (v: unknown) => String(v ?? '');
/** عمليات الهوية بأسمائها في server/auth · ما يُدخل رمزاً يُحسب لمصدره (عنوان الطالب) */
const AUTH_OPS: Record<string, AuthCall> = {
  bootstrapOwner: (a, _t, r, source) => a.bootstrapOwner({ ...r, source } as never),
  recoverOwner: (a, _t, r, source) => a.recoverOwner({ ...r, source } as never),
  redeemInvite: (a, _t, r, source) => a.redeemInvite({ ...r, source } as never),
  redeemLinkCode: (a, _t, r, source) => a.redeemLinkCode({ ...r, source } as never),
  refresh: (a, _t, r) => a.refresh({ refreshToken: s(r.refreshToken) }),
  verifyAccess: (a, t) => a.verifyAccess(t),
  createInvite: (a, t, r) => a.createInvite(t, r as never),
  revokeInvite: (a, t, r) => a.revokeInvite(t, s(r.inviteId)),
  createLinkCode: (a, t) => a.createLinkCode(t),
  listDevices: (a, t) => a.listDevices(t),
  revokeDevice: (a, t, r) => a.revokeDevice(t, s(r.deviceId)),
  removeMember: (a, t, r) => a.removeMember(t, s(r.uid)),
  listNotifications: (a, t) => a.listNotifications(t),
  ackNotification: (a, t, r) => a.ackNotification(t, s(r.id)),
  attestLockReset: (a, t, r) => a.attestLockReset(t, { deviceKey: s(r.deviceKey) }),
  freshProof: (a, t, r) => a.freshProof(t, { deviceKey: s(r.deviceKey), purpose: r.purpose as 'deleteAccount' }),
  deleteAccount: (a, t, r) => a.deleteAccount(t, { ticket: s(r.ticket) }),
};

/** أوامر المجال (/cmd) · كلٌّ بكود src/domain كما هو · ومن يحق له: المالك، أو كل عضوٍ قائم */
interface Cmd { who: 'owner' | 'member'; run(db: DB, args: R): R }
const CMDS: Record<string, Cmd> = {
  'contract.confirm': {
    who: 'owner',
    run: (db, a) => {
      const id = confirmContract(db, a as never);
      return { contractId: id, installments: db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM contract_installments WHERE contract_id = ?`, [id])!.n };
    },
  },
  'rent.collect': { who: 'member', run: (db, a) => ({ paymentId: recordRentPayment(db, s(a.contractId), a.input as never) }) },
  'vat.file': { who: 'owner', run: (db, a) => { fileVatReturn(db, Number(a.year), Number(a.quarter) as 1, s(a.filedAt) || undefined); return {}; } },
};

const json = (status: number, body: R): Reply => ({ status, body });
const failReply = (status: number, code: string, extra: R = {}): Reply => json(status, { ok: false, code, ...extra });

/** الحروف الست عشرية إلى بايتات · null لما ليس مفتاحاً صالحاً */
export function hexKey(h: string | undefined): Uint8Array | null {
  if (!h || !/^(?:[0-9a-fA-F]{2}){32,}$/.test(h)) return null;
  return new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));
}

/** وصف الرفض من المجال (RuleViolation أو خطأ القاعدة) · نصّه وحده، لا مكدّس */
function rejection(e: unknown): R {
  return { name: (e as { name?: string })?.name ?? 'Error', message: errText(e) };
}

export class OrgCore {
  private readonly store: CountingStore;
  private readonly db: DB;
  private readonly kv: SqlKv;
  private chain: Promise<unknown> = Promise.resolve();
  private ready = false;
  /** رقم هذا التشغيل للكائن (يتغيّر بإعادة تشغيله · يُرى به أثر abort في الاسترجاع الزمني) */
  private readonly instance = Math.random().toString(36).slice(2, 10);

  constructor(private readonly storage: DurableObjectStorage, private readonly env: Env, private readonly abort?: (why: string) => void) {
    this.store = countingStore(storage);
    this.db = sqlDb(this.store);
    this.kv = new SqlKv(this.store);
  }

  private get trial(): boolean { return this.env.MODE === 'trial'; }

  /** طلبٌ بعد طلب، ولكلٍّ عدّاده (_meta) */
  handle(req: Incoming): Promise<Reply> {
    const run = this.chain.then(async () => {
      this.init();
      this.store.resetCounters();
      let r: Reply;
      try {
        r = await this.route(req);
      } catch (e) {
        r = failReply(500, 'internal', { error: errText(e) });
      }
      const c: Counters = this.store.resetCounters();
      return { status: r.status, body: { ...r.body, _meta: { rowsWritten: c.rowsWritten, rowsRead: c.rowsRead, statements: c.statements } } };
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** جداول الخادم وحدها (srv_*) · مخطط التطبيق يُبنى بطلبه (/trial/schema/build) أو عند أول أمر */
  private init(): void {
    if (this.ready) return;
    this.store.sql.exec(KV_DDL);
    this.store.sql.exec(SRV_META_DDL);
    this.store.sql.exec(REQUESTS_DDL);
    this.ready = true;
  }

  private clockOffset(): number {
    if (!this.trial) return 0;
    return Number(this.kv.getSync<number>('srv:clock_offset') ?? 0);
  }
  private now = (): number => Date.now() + this.clockOffset();

  private authFor(kv: BufferedKv | SqlKv): AuthServer | null {
    const key = hexKey(this.env.AUTH_SIGNING_KEY);
    const setup = this.env.SETUP_CODE;
    if (!key || !setup) return null;
    return createAuthServer({ storage: kv, clock: this.now, signingKey: key, setupCode: setup });
  }

  private async route(req: Incoming): Promise<Reply> {
    const parts = req.path.replace(/^\/+/, '').split('/');
    const [area, ...rest] = parts;
    const op = rest.join('/');
    if (req.method === 'GET' && area === 'health') return json(200, { ok: true, schemaVersion: schemaVersionOf(this.db), appSchema: SCHEMA_VERSION });
    if (req.method !== 'POST') return failReply(405, 'method');
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as R) : {};
    const token = (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '');
    const source = req.headers['x-source'] || 'unknown';
    if (area === 'auth') return this.authOp(op, token, body, source);
    if (area === 'chat') return this.chatOp(op, token, body);
    if (area === 'cmd') return this.cmd(token, body);
    if (area === 'trial' && this.trial) return this.trialOp(op, body);
    return failReply(404, 'not_found');
  }

  /* ═══ الهوية والمحادثة ═══ */

  private async authOp(op: string, token: string, r: R, source: string): Promise<Reply> {
    const f = Object.prototype.hasOwnProperty.call(AUTH_OPS, op) ? AUTH_OPS[op] : null;
    if (!f) return failReply(404, 'unknown_op');
    const tx = new BufferedKv(this.kv, this.store);
    const auth = this.authFor(tx);
    if (!auth) return failReply(503, 'not_configured');
    let res: R & { ok: boolean };
    try {
      res = (await f(auth, token, r, source)) as R & { ok: boolean };
    } catch (e) {
      tx.rollback();
      return failReply(400, 'bad_request', { error: errText(e) });
    }
    tx.commit();
    return json(res.ok ? 200 : Number(res.status) || 400, res);
  }

  /** دليل المنشأة من حسابات الهوية: كل حسابٍ قائم غير المالك عضو · والبريد مصطنعٌ من رقمه (لا بريد حقيقي في التجربة) */
  private directory(kv: BufferedKv): OrgDirectory {
    const toMember = (a: { uid: string; name: string; role: string }): OrgMember | null =>
      a.role === 'owner' ? null : { uid: a.uid, name: a.name, email: a.uid.toLowerCase() + '@members.invalid', perm: {}, all: false, props: [] };
    return {
      member: async (uid) => {
        const a = await kv.get<{ uid: string; name: string; role: string }>('acct:' + uid);
        return a ? toMember(a) : null;
      },
      members: async () => [...(await kv.list<{ uid: string; name: string; role: string }>('acct:')).values()].map(toMember).filter((m): m is OrgMember => !!m),
    };
  }

  private async chatOp(op: string, token: string, r: R): Promise<Reply> {
    const tx = new BufferedKv(this.kv, this.store);
    const auth = this.authFor(tx);
    if (!auth) return failReply(503, 'not_configured');
    const owner = (await tx.get<{ ownerUid: string }>('org'))?.ownerUid;
    if (!owner) return failReply(404, 'no_owner');
    const chat = createChatServer({ org: owner, storage: tx, clock: this.now, auth, directory: this.directory(tx) });
    const res = await chat.dispatch(op, token, r);
    tx.commit();
    return json(res.ok ? 200 : Number((res as { status?: number }).status) || 400, res as R);
  }

  /* ═══ أوامر المجال بمفتاح الطلب ═══ */

  private ensureSchema(): void {
    if (schemaVersionOf(this.db) < SCHEMA_VERSION) buildSchema(this.db);
  }

  private async cmd(token: string, body: R): Promise<Reply> {
    const tx = new BufferedKv(this.kv, this.store);
    const auth = this.authFor(tx);
    if (!auth) return failReply(503, 'not_configured');
    const who = await auth.verifyAccess(token);
    if (!who.ok) return json(who.status, who as unknown as R);
    const key = s(body.key);
    const op = s(body.op);
    if (!KEY_RE.test(key)) return failReply(400, 'request_key');
    const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? (body.args as R) : {};
    const items: Array<{ op: string; args: R }> = op === 'batch'
      ? (Array.isArray(args.items) ? (args.items as Array<{ op: string; args: R }>) : [])
      : [{ op, args }];
    if (!items.length || items.length > MAX_BATCH) return failReply(400, 'batch_size');
    for (const it of items) {
      const c = it && Object.prototype.hasOwnProperty.call(CMDS, it.op) ? CMDS[it.op] : null;
      if (!c) return failReply(404, 'unknown_op', { op: it?.op ?? null });
      if (c.who === 'owner' && who.role !== 'owner') return failReply(403, 'owner_only', { op: it.op });
    }
    const argsHash = await sha256Hex(JSON.stringify([op, args]));
    const prev = this.store.sql.exec<{ uid: string; op: string; args_hash: string; status: number; result: string }>(
      `SELECT uid, op, args_hash, status, result FROM srv_requests WHERE key = ?`, key).toArray()[0];
    if (prev) {
      // مفتاحٌ مستعملٌ لغير صاحبه: ٤٠٩ بلا كشف ما خلفه · ولصاحبه بطلبٍ آخر: ٤٠٩ · وإعادته هو: النتيجة نفسها بلا تنفيذ
      if (prev.uid !== who.uid) return failReply(409, 'key_conflict');
      if (prev.op !== op || prev.args_hash !== argsHash) return failReply(409, 'key_reuse');
      return json(prev.status, { ...(JSON.parse(prev.result) as R), replayed: true });
    }
    this.ensureSchema();
    const seed = await sha256Hex(who.uid + '|' + key);
    const at = this.now();
    let status = 200;
    let result: R;
    try {
      result = this.store.transactionSync(() => {
        const out = withDeterministicIds(seed, () => items.map((it) => CMDS[it.op].run(this.db, it.args ?? {})));
        const res: R = { ok: true, results: out };
        this.store.sql.exec(`INSERT INTO srv_requests (key, uid, op, args_hash, status, result, at) VALUES (?,?,?,?,?,?,?)`,
          key, who.uid, op, argsHash, 200, JSON.stringify(res), at);
        return res;
      });
    } catch (e) {
      // الطلب كله مرفوض ولا يبقى منه صف · ويُحفظ رفضه تحت مفتاحه فتعيده إعادته كما هو
      status = 422;
      result = { ok: false, code: 'rejected', ...rejection(e) };
      this.store.transactionSync(() => this.store.sql.exec(
        `INSERT INTO srv_requests (key, uid, op, args_hash, status, result, at) VALUES (?,?,?,?,?,?,?)`,
        key, who.uid, op, argsHash, status, JSON.stringify(result), at));
    }
    return json(status, result);
  }

  /* ═══ نقاط التجربة ═══ */

  private counts(): Record<string, number> {
    const out: Record<string, number> = {};
    if (schemaVersionOf(this.db) === 0) return out;
    for (const t of appTables(this.db)) out[t] = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}"`)!.n;
    return out;
  }

  private async trialOp(op: string, r: R): Promise<Reply> {
    switch (op) {
      case 'ping':
        return json(200, { ok: true });
      case 'clock': {
        const off = Number(r.offsetMs);
        if (!Number.isFinite(off) || Math.abs(off) > 400 * 86_400_000) return failReply(400, 'offset');
        this.store.transactionSync(() => this.kv.putSync('srv:clock_offset', Math.trunc(off)));
        return json(200, { ok: true, offsetMs: Math.trunc(off) });
      }
      case 'schema/build': {
        const rep = buildSchema(this.db);
        return json(200, { ok: true, report: rep });
      }
      case 'schema/replay': {
        // على قاعدةٍ لم يُبنَ فيها مخطط التطبيق وحدها (كائنٌ للتجربة باسمٍ جديد)
        if (appTables(this.db).length) return failReply(409, 'not_empty');
        return json(200, { ok: true, replay: replayAsIs(this.db) });
      }
      case 'schema/shape':
        return json(200, { ok: true, version: schemaVersionOf(this.db), shape: schemaShape(this.db) });
      case 'fk': {
        // أول ما في الطلب: يُضبط ثم يُقرأ (لا كتابة قبله في الطلب، فلا معاملة ضمنية تبطله)
        if (r.set === 'on' || r.set === 'off') this.storage.sql.exec(`PRAGMA foreign_keys = ${r.set === 'on' ? 'ON' : 'OFF'}`).toArray();
        const v = this.storage.sql.exec<Record<string, number>>('PRAGMA foreign_keys').toArray()[0];
        return json(200, { ok: true, foreignKeys: Number(Object.values(v ?? {})[0] ?? NaN) });
      }
      case 'probe':
        return json(200, { ok: true, probes: probeDo(this.storage), foreignKeysPragma: fkPragmaSequence(this.storage) });
      case 'stats':
        return json(200, { ok: true, version: schemaVersionOf(this.db), counts: this.counts(), databaseSize: this.store.sql.databaseSize });
      case 'golden/fixtures': {
        this.ensureSchema();
        const extra = Math.max(0, Math.min(50, Math.trunc(Number(r.extraUnits) || 0)));
        const units = this.store.transactionSync(() => {
          seedGoldenFixtures(this.db);
          return extra ? addGoldenUnits(this.db, 1, extra) : [];
        });
        return json(200, { ok: true, units: [...GOLDEN_IDS.units, ...units], bank: GOLDEN_IDS.bank });
      }
      case 'golden/run': {
        this.ensureSchema();
        const before = this.store.counters.rowsWritten;
        const out = this.store.transactionSync(() => runGolden(this.db));
        const rows = this.store.counters.rowsWritten - before;
        return json(200, { ok: true, contracts: out.contracts, rowsWritten: rows, digest: domainDigest(this.db) });
      }
      case 'golden/digest':
        return json(200, { ok: true, digest: domainDigest(this.db) });
      case 'rebuild':
        this.ensureSchema();
        return json(200, { ok: true, result: rebuildProbe(this.storage, this.store, s(r.table), r.mode === 'fk_off' ? 'fk_off' : 'defer') });
      case 'pitr/mark': {
        if (!this.storage.getCurrentBookmark) return json(200, { ok: false, code: 'unsupported', detail: 'getCurrentBookmark missing' });
        try {
          const bookmark = await this.storage.getCurrentBookmark();
          const marker = 'm' + (await sha256Hex(String(Math.random()) + bookmark)).slice(0, 16);
          this.store.transactionSync(() => this.kv.putSync('srv:pitr_marker', marker));
          return json(200, { ok: true, bookmark, marker, instance: this.instance });
        } catch (e) { return json(200, { ok: false, code: 'refused', error: errText(e) }); }
      }
      case 'pitr/restore': {
        if (!this.storage.onNextSessionRestoreBookmark) return json(200, { ok: false, code: 'unsupported' });
        try {
          await this.storage.onNextSessionRestoreBookmark(s(r.bookmark));
        } catch (e) { return json(200, { ok: false, code: 'refused', error: errText(e) }); }
        // إعادة التشغيل تُطبّق الاسترجاع (كما في وثيقة Cloudflare: abort بعد onNextSessionRestoreBookmark) · فيفشل هذا الطلب نفسه
        // عند الطالب، والطلب التالي يوقظ الكائن بالقاعدة المسترجعة
        if (!this.abort) return json(200, { ok: false, code: 'unsupported', detail: 'abort missing' });
        this.abort('pitr restore');
        return json(200, { ok: true, restarting: false });
      }
      case 'pitr/check':
        return json(200, { ok: true, marker: this.kv.getSync<string>('srv:pitr_marker') ?? null, instance: this.instance });
      case 'reset':
        await this.storage.deleteAll();
        this.ready = false;
        return json(200, { ok: true });
      default:
        return failReply(404, 'unknown_trial_op');
    }
  }
}

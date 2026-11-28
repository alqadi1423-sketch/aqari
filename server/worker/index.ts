/**
 * عامل Cloudflare لتجربة ق١ (F الاستقلال عن قوقل §٥.٢ و§٦ و§٨ · دراسة البنية الخيار ٥) · ببياناتٍ مصطنعة وحدها:
 *
 *  - **البوابة:** كل طلبٍ إلى منشأة يحمل «x-trial-key» يطابق سرّ TRIAL_KEY (يولَّد لكل تشغيل في سير العمل ولا يُكتب في المستودع
 *    ولا في السجل) · وبلا السرّ في الإعداد يُرفض كل شيء (٥٠٣) · فلا يصل غريبٌ إلى كائنٍ ولا ينشئه.
 *  - **التوجيه:** «/v1/org/<المنشأة>/<المسار>» إلى كائنها الدائم (idFromName): كائنٌ بقاعدة SQLite لكل منشأة.
 *  - **المصدر:** عنوان الطالب (CF-Connecting-IP) لعدّ محاولات الرموز · وفي وضع التجربة وحده يُلحق به «x-trial-source» ليفصل
 *    التجربة بين أجهزتها المصطنعة (كلها من جهاز تشغيلٍ واحد).
 *  - **الحدود:** جسمٌ حتى ٢٥٦ ك.ب، وJSON وحده.
 * ولا مسارات ولا نطاقٌ خاص: workers.dev وحده (server/wrangler.toml).
 */
import type { DurableObjectState, Env } from './cf';
import { OrgCore, type Incoming } from './org';

const ORG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_BODY = 256 * 1024;

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

/** مقارنةٌ بزمنٍ ثابت لسرّين */
export function sameSecret(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0 && a.length > 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') return reply(200, { ok: true, service: 'aqari-org', mode: env.MODE ?? null });
    const m = /^\/v1\/org\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!m) return reply(404, { ok: false, code: 'not_found' });
    if (!env.TRIAL_KEY || env.TRIAL_KEY.length < 32) return reply(503, { ok: false, code: 'not_configured' });
    if (!sameSecret(request.headers.get('x-trial-key') ?? '', env.TRIAL_KEY)) return reply(401, { ok: false, code: 'gate' });
    if (!ORG_RE.test(m[1])) return reply(400, { ok: false, code: 'org' });
    const len = Number(request.headers.get('content-length') ?? 0);
    if (len > MAX_BODY) return reply(413, { ok: false, code: 'too_large' });
    const text = request.method === 'POST' ? await request.text() : '';
    if (text.length > MAX_BODY) return reply(413, { ok: false, code: 'too_large' });
    const ip = request.headers.get('cf-connecting-ip') ?? 'local';
    const trialSource = env.MODE === 'trial' ? (request.headers.get('x-trial-source') ?? '').slice(0, 64) : '';
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-source': trialSource ? ip + '|' + trialSource : ip,
    };
    const auth = request.headers.get('authorization');
    if (auth) headers['authorization'] = auth;
    const stub = env.ORG.get(env.ORG.idFromName(m[1]));
    return stub.fetch('https://org.internal/' + m[2], { method: request.method, headers, body: request.method === 'POST' ? text : undefined });
  },
};

/** الكائن الدائم: منشأةٌ واحدة بقاعدتها (SQLite · new_sqlite_classes في wrangler.toml) */
export class OrgObject {
  private readonly core: OrgCore;
  constructor(private readonly ctx: DurableObjectState, env: Env) {
    this.core = new OrgCore(ctx.storage, env, ctx.abort ? (why) => ctx.abort!(why) : undefined);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let body: unknown = null;
    if (request.method === 'POST') {
      const text = await request.text();
      try { body = text ? JSON.parse(text) : {}; } catch { return reply(400, { ok: false, code: 'json' }); }
    }
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const inc: Incoming = { method: request.method, path: url.pathname, headers, body };
    const r = await this.core.handle(inc);
    return reply(r.status, r.body);
  }
}

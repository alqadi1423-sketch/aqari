/**
 * المجموعة الذهبية المصطنعة لتجربة ق١ (الشرط ١٠ · «نتيجة الطلب على node:sqlite وعلى الكائن متطابقة بما فيها نصوص memo») ·
 * أسماءٌ وأرقامٌ مصطنعة كلها، لا بيانات حقيقية · تُشغَّل بكود المجال نفسه (src/domain) على أي DB: قاعدة الجوال (node:sqlite بـmigrate)
 * في الاختبار، وقاعدة الكائن الدائم على Cloudflare في التجربة · ثم يُقارن «بصمة المجال» بينهما.
 *
 * البصمة: كل صفٍّ في كل جدولٍ من جداول التطبيق بأعمدته كلها إلا ما لا يتكرر بين تشغيلين بطبعه (المعرّفات العشوائية وأوقات الإنشاء)،
 * والمراجع بين الصفوف تُستبدل بما يثبت (رقم القيد بدل معرّفه) · مرتّبةً · فاختلاف نصٍّ أو مبلغٍ أو تاريخٍ أو عددٍ يظهر في القسم نفسه.
 */
import type { DB, SqlValue } from '../../src/db/adapter';
import { confirmContract, recordRentPayment } from '../../src/domain/contracts/service';
import { DISCOUNT_AFTER_DUE } from '../../src/domain/contracts/installments';
import { sha256Hex } from '../../src/domain/ids';

/** وقتٌ ثابت لصفوف المجموعة التي يكتبها هذا الملف بنفسه (ما يكتبه المجال بوقته يُستثنى من البصمة) */
const AT = '2026-01-01T00:00:00.000Z';
export const GOLDEN_IDS = { property: 'gold_p1', units: ['gold_u1', 'gold_u2', 'gold_u3'], bank: 'gold_b1' } as const;

/** العقار والوحدات والبنك بمعرّفاتٍ ثابتة */
export function seedGoldenFixtures(db: DB): void {
  db.transaction(() => {
    db.run(`INSERT INTO properties (id, name, activity_type, activity_subtype, ownership, floors, created_at) VALUES (?,?,?,?,?,?,?)`,
      [GOLDEN_IDS.property, 'عقار ذهبي مصطنع', '', '', 'ملك', 2, AT]);
    GOLDEN_IDS.units.forEach((u, i) => db.run(
      `INSERT INTO units (id, property_id, unit_no, floor, type, subtype, rent_monthly_halalas, created_at) VALUES (?,?,?,?,?,?,?,?)`,
      [u, GOLDEN_IDS.property, 'G-' + (i + 1), 'الأرضي', 'سكني', '', 100000 + i * 10000, AT]));
    db.run(`INSERT INTO banks (id, name, opening_halalas, opening_date, created_at) VALUES (?,?,?,?,?)`,
      [GOLDEN_IDS.bank, 'بنك ذهبي مصطنع', 0, '2026-01-01', AT]);
  });
}

/** وحداتٌ مصطنعة إضافية في عقار المجموعة (لقياس توثيق عقودٍ كثيرة · الشرطان ٣ و٩) · المعرّفات gold_x<n> */
export function addGoldenUnits(db: DB, from: number, count: number): string[] {
  const ids: string[] = [];
  db.transaction(() => {
    for (let i = from; i < from + count; i++) {
      const id = 'gold_x' + i;
      db.run(`INSERT INTO units (id, property_id, unit_no, floor, type, subtype, rent_monthly_halalas, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        [id, GOLDEN_IDS.property, 'X-' + i, 'الأول', 'سكني', '', 100000, AT]);
      ids.push(id);
    }
  });
  return ids;
}

export function goldenContract(unitId: string, n: number, over: Partial<{ valueHalalas: number; cycle: string; depositHalalas: number }> = {}) {
  return {
    tenant: 'مستأجر ذهبي مصطنع ' + n, phone: '05' + String(n % 1e8).padStart(8, '0'), idNumber: '1' + String(n % 1e9).padStart(9, '0'), unitId,
    valueHalalas: over.valueHalalas ?? 1200000, cycle: over.cycle ?? 'شهرية', start: '2026-01-01', end: '2026-12-31',
    depositHalalas: over.depositHalalas ?? 0, ejarNo: '', services: '', furnished: 'غير مؤثثة', typeSpecific: {},
  };
}

export const installmentsOf = (db: DB, contractId: string): string[] =>
  db.all<{ id: string }>(`SELECT id FROM contract_installments WHERE contract_id = ? ORDER BY due_date`, [contractId]).map((r) => r.id);

/** السيناريو الذهبي: عقدٌ شهري باثني عشر قسطاً وعقدٌ ربع سنوي بتأمين، ثم تحصيلٌ كامل بالبنك وجزئيٌّ نقداً بخصمٍ بعد الاستحقاق */
export function runGolden(db: DB): { contracts: string[] } {
  seedGoldenFixtures(db);
  const c1 = confirmContract(db, goldenContract(GOLDEN_IDS.units[0], 1));
  const c2 = confirmContract(db, goldenContract(GOLDEN_IDS.units[1], 2, { valueHalalas: 2400000, cycle: 'ربع سنوية', depositHalalas: 100000 }));
  const i1 = installmentsOf(db, c1);
  const i2 = installmentsOf(db, c2);
  recordRentPayment(db, c1, { installmentId: i1[0], period: 'يناير', date: '2026-01-05', notes: 'تحصيل ذهبي ١', discountHalalas: 0,
    lines: [{ method: 'bank', bankId: GOLDEN_IDS.bank, amountHalalas: 100000 }] });
  recordRentPayment(db, c1, { installmentId: i1[1], period: 'فبراير', date: '2026-02-07', notes: 'تحصيل ذهبي ٢', discountHalalas: 20000,
    discountKind: DISCOUNT_AFTER_DUE, lines: [{ method: 'cash', amountHalalas: 80000 }] });
  recordRentPayment(db, c2, { installmentId: i2[0], period: 'الربع الأول', date: '2026-01-10', notes: 'تحصيل ذهبي ٣', discountHalalas: 0,
    lines: [{ method: 'bank', bankId: GOLDEN_IDS.bank, amountHalalas: 300000 }, { method: 'cash', amountHalalas: 300000 }] });
  return { contracts: [c1, c2] };
}

/* ═══ البصمة ═══ */

/** جداول المجال وحدها: لا جداول SQLite ولا المحرّك («_cf_» على Cloudflare، و«__miniflare…» في محاكيه المحلي) ولا الخادم («srv_») */
export const isAppObject = (name: string): boolean => !name.startsWith('sqlite_') && !name.startsWith('_') && !name.startsWith('srv_');
export function appTables(db: DB): string[] {
  return db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).map((r) => r.name).filter(isAppObject);
}

/** أعمدةٌ لا تتكرر بين تشغيلين بطبعها: أوقات الكتابة، وأعمدة الجهاز والمزامنة */
const VOLATILE = /^(created_at|updated_at|at|ts|stamp|device|device_id|by_device)$/;
/** جداول المزامنة والجهاز: حالها من الجهاز لا من الطلب · تُعدّ صفوفها ولا تُقارن قيمها */
const COUNT_ONLY = new Set(['meta', 'sync_ctl', 'sync_state', 'sync_outbox', 'sync_inbox', 'sync_rowtime', 'row_by', 'file_cache', 'audit_log']);

export interface DomainDigest {
  hash: string;
  tables: Record<string, { rows: number; hash: string }>;
  /** نص كل قيدٍ برقمه وسطوره (للعرض عند الاختلاف) */
  entries: Array<{ no: string; date: string; memo: string; status: string; lines: string[] }>;
}

export function domainDigest(db: DB): DomainDigest {
  // المعرّف (عشوائيٌّ في المجال) يُستبدل بمفتاحٍ ثابت من محتوى صفّه حيث يُشار إليه
  const entryNo = new Map(db.all<{ id: string; no: string }>(`SELECT id, no FROM journal_entries`).map((r) => [r.id, 'JE:' + r.no]));
  const contractNo = new Map(db.all<{ id: string; contract_no: string | null }>(`SELECT id, contract_no FROM contracts`).map((r) => [r.id, 'C:' + (r.contract_no ?? '')]));
  const known = (v: SqlValue): SqlValue => (typeof v === 'string' ? entryNo.get(v) ?? contractNo.get(v) ?? v : v);
  const tables: DomainDigest['tables'] = {};
  for (const t of appTables(db)) {
    const cols = db.all<{ name: string }>(`PRAGMA table_info("${t}")`).map((c) => c.name);
    const rows = db.all<Record<string, SqlValue>>(`SELECT * FROM "${t}"`);
    if (COUNT_ONLY.has(t)) { tables[t] = { rows: rows.length, hash: '' }; continue; }
    const keep = cols.filter((c) => !VOLATILE.test(c));
    const lines = rows.map((r) => JSON.stringify(keep.map((c) => {
      const v = r[c] instanceof Uint8Array ? '<blob ' + (r[c] as Uint8Array).length + '>' : r[c];
      if (c === 'id' || c.endsWith('_id') || c === 'reversed_by') return idRef(v, known);
      return v ?? null;
    }))).sort();
    tables[t] = { rows: rows.length, hash: sha256Hex(lines.join('\n')) };
  }
  const entries = db.all<{ id: string; no: string; date: string; memo: string; status: string }>(
    `SELECT id, no, date, memo, status FROM journal_entries ORDER BY no`).map((e) => ({
    no: e.no, date: e.date, memo: e.memo, status: e.status,
    lines: db.all<{ account_code: string; descr: string; debit_halalas: number; credit_halalas: number }>(
      `SELECT account_code, descr, debit_halalas, credit_halalas FROM journal_lines WHERE entry_id = ?`, [e.id])
      .map((l) => `${l.account_code} ${l.debit_halalas}/${l.credit_halalas} ${l.descr}`).sort(),
  }));
  const hash = sha256Hex(JSON.stringify([Object.entries(tables).sort(), entries]));
  return { hash, tables, entries };
}

/** مرجعٌ ثابت لمعرّف: رقم القيد أو العقد إن كان معرّفهما، وما ثبّته هذا الملف كما هو، وغيره «معرّف» فحسب (وجوده لا قيمته) */
function idRef(v: SqlValue, known: (v: SqlValue) => SqlValue): SqlValue {
  if (v === null || v === undefined) return null;
  const k = known(v);
  if (k !== v) return k;
  return typeof v === 'string' && v.startsWith('gold_') ? v : typeof v === 'string' && v.length > 0 ? '<id>' : v;
}

/** الأقسام المختلفة بين بصمتين (للخلاصة) */
export function digestDiff(a: DomainDigest, b: DomainDigest): string[] {
  const out: string[] = [];
  for (const t of new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])) {
    const x = a.tables[t], y = b.tables[t];
    if (!x || !y) out.push(`${t}: ${x ? 'missing on b' : 'missing on a'}`);
    else if (x.rows !== y.rows) out.push(`${t}: rows ${x.rows} vs ${y.rows}`);
    else if (x.hash !== y.hash) out.push(`${t}: values differ`);
  }
  const n = Math.max(a.entries.length, b.entries.length);
  for (let i = 0; i < n; i++) {
    if (JSON.stringify(a.entries[i]) !== JSON.stringify(b.entries[i])) out.push(`entry ${a.entries[i]?.no ?? b.entries[i]?.no}: differs`);
  }
  return out;
}

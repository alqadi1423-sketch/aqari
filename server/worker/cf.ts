/**
 * أنواع Cloudflare التي يستعملها العامل وحدها، مكتوبةً هنا بأقل ما يلزم (لا تُثبَّت حزمة @cloudflare/workers-types في المستودع) ·
 * أنواعٌ بلا كودٍ ولا أسماءٍ عامة، فلا تتعارض مع أنواع DOM في tsconfig الجذر · ويطابقها بديل node:sqlite في الاختبارات
 * (tests/helpers/doSqlStandIn.ts) · المرجع: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
 */

export type SqlStorageValue = ArrayBuffer | string | number | null;

/** ما يردّه sql.exec: الصفوف تُقرأ مرةً، والعدّادان بعد قراءتها */
export interface SqlCursor<T = Record<string, SqlStorageValue>> {
  toArray(): T[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface SqlStorage {
  /** عبارةٌ أو أكثر مفصولة بفاصلة منقوطة · والمعاملات (?) على العبارة الأخيرة وحدها · مئة معامل على الأكثر */
  exec<T = Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
  readonly databaseSize: number;
}

export interface DurableObjectStorage {
  readonly sql: SqlStorage;
  /** معاملةٌ متزامنة · المتداخلة نقاط حفظ · ورمي الخطأ يلغيها */
  transactionSync<T>(fn: () => T): T;
  deleteAll(): Promise<void>;
  /** الاسترجاع الزمني (Point-in-time recovery) · قد لا يتاح على كل خطة، فيُفحص وجوده قبل ندائه */
  getCurrentBookmark?(): Promise<string>;
  getBookmarkForTime?(t: number | Date): Promise<string>;
  onNextSessionRestoreBookmark?(bookmark: string): Promise<string>;
}

export interface DurableObjectState {
  readonly storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  /** يعيد تشغيل الكائن (يلزم بعد onNextSessionRestoreBookmark) */
  abort?(reason?: string): void;
}

export interface DurableObjectStub { fetch(input: Request | string, init?: RequestInit): Promise<Response> }
export interface DurableObjectId { toString(): string }
export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

/** إعداد العامل: الربط من wrangler.toml، والأسرار من «wrangler secret» (لا تُكتب في المستودع ولا في السجل) */
export interface Env {
  ORG: DurableObjectNamespace;
  /** مفتاح بوابة التجربة: كل طلبٍ بلا هذا المفتاح يُرفض قبل أن يصل إلى أي كائن · يولَّد لكل تشغيل في سير العمل */
  TRIAL_KEY?: string;
  /** مفتاح توقيع رموز الدخول (٣٢ بايتاً فأكثر، ست عشرية) · خادم الهوية */
  AUTH_SIGNING_KEY?: string;
  /** رمز التأسيس الذي يضعه المالك (١٦ محرفاً فأكثر) */
  SETUP_CODE?: string;
  /** يُكتب في wrangler.toml · «trial» يفتح نقاط التجربة (/trial/…) خلف البوابة */
  MODE?: string;
}

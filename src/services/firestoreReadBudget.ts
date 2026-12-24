import {
  getDoc,
  getDocs,
  type DocumentReference,
  type DocumentSnapshot,
  type Query,
  type QuerySnapshot,
  type Transaction
} from 'firebase/firestore';

// These are best-effort browser-side safeguards, not Firebase quota limits or security rules.
const STUDENT_SESSION_READ_LIMIT = 200;
const OFFICER_SESSION_READ_LIMIT = 2500;
const SESSION_STATE_KEY = 'betaclub_firestore_read_budget_v1';
const CACHE_TTL_MS = 30 * 60 * 1000;
const PUBLIC_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ENTERPRISE_READ_UNIT_BYTES = 4096;

interface ReadBudgetState {
  sessionId: string;
  reads: number;
  reserved: number;
  isOfficer: boolean;
  studentHistoryPageAllowances: number;
}

interface ReadTrace {
  file: string;
  functionName: string;
  collection: string;
  maximum: number;
}

interface CachedValue<T> {
  savedAt: number;
  value: T;
}

let budget: ReadBudgetState = {
  sessionId: '',
  reads: 0,
  reserved: 0,
  isOfficer: false,
  studentHistoryPageAllowances: 0
};
let forceTrace = false;
const memoryCache = new Map<string, CachedValue<unknown>>();

function readStoredBudget(): ReadBudgetState {
  if (typeof sessionStorage === 'undefined') return budget;
  try {
    const stored = sessionStorage.getItem(SESSION_STATE_KEY);
    if (!stored) return budget;
    const parsed = JSON.parse(stored) as Partial<ReadBudgetState>;
    if (
      typeof parsed.sessionId === 'string'
      && Number.isFinite(parsed.reads)
      && Number.isFinite(parsed.reserved)
    ) {
      return {
        sessionId: parsed.sessionId,
        reads: Number(parsed.reads),
        reserved: Number(parsed.reserved),
        isOfficer: parsed.isOfficer === true,
        studentHistoryPageAllowances: Number.isInteger(parsed.studentHistoryPageAllowances)
          ? Number(parsed.studentHistoryPageAllowances)
          : 0
      };
    }
  } catch (error) {
    console.warn('Could not restore the Firestore read budget:', error);
  }
  return budget;
}

function saveBudget(): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(SESSION_STATE_KEY, JSON.stringify(budget));
  } catch (error) {
    console.warn('Could not persist the Firestore read budget:', error);
  }
}

function ensureBudget(): void {
  const saved = readStoredBudget();
  if (saved.sessionId !== budget.sessionId || saved.reads > budget.reads) {
    budget = { ...saved, isOfficer: budget.isOfficer || saved.isOfficer };
  }
}

function currentReadLimit(): number {
  return budget.isOfficer
    ? OFFICER_SESSION_READ_LIMIT
    : STUDENT_SESSION_READ_LIMIT + budget.studentHistoryPageAllowances * 30;
}

function traceRead(
  trace: ReadTrace,
  docsRead: number,
  cache: 'app' | 'firestore-cache' | 'server-response',
  budgetUnits = Math.max(1, docsRead),
  estimatedBytes = 0
): void {
  const env = (import.meta as ImportMeta & { env?: { DEV?: boolean; MODE?: string } }).env;
  if (forceTrace || env?.DEV || env?.MODE === 'test') {
    console.info('[firestore-read]', JSON.stringify({
      functionName: trace.functionName,
      collection: trace.collection,
      documentsReturned: docsRead,
      estimatedBytes,
      sessionReadBudgetUnits: budget.reads,
      requestedMaximum: trace.maximum,
      clientBudgetUnits: budgetUnits,
      cache
    }));
  }
}

function reserve(trace: ReadTrace): void {
  ensureBudget();
  const limit = currentReadLimit();
  if (
    !Number.isInteger(trace.maximum)
    || trace.maximum < 1
    || budget.reads + budget.reserved + trace.maximum > limit
  ) {
    throw new Error(
      `Firestore read budget reached (${budget.reads + budget.reserved}/${limit}). This is a local per-tab safeguard, not a Firebase billing quota.`
    );
  }
  budget.reserved += trace.maximum;
  saveBudget();
}

export type ReadResultSource = 'app' | 'firestore-cache' | 'server-response';

/**
 * Estimates serialized byte size of a Firestore document payload so the local
 * safeguard approximates Firestore Enterprise 4 KiB read-unit billing.
 */
export function estimatePayloadBytes(data: unknown): number {
  if (data === undefined || data === null) return 0;
  try {
    const serialized = JSON.stringify(data);
    return typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(serialized).length
      : serialized.length;
  } catch {
    return 0;
  }
}

/**
 * Estimates Firestore Enterprise billable read units for a single document
 * (4 KiB chunks per document, minimum 1 unit for a server response).
 */
export function estimateDocumentReadUnits(data: unknown, source: ReadResultSource): number {
  if (source !== 'server-response') return 0;
  const bytes = estimatePayloadBytes(data);
  return Math.max(1, Math.ceil(bytes / ENTERPRISE_READ_UNIT_BYTES));
}

/**
 * The browser-side read guard estimates billable server reads. A cache-only
 * result does not contact Firestore and therefore must not consume that guard.
 * Server queries can still incur one minimum read even when they return no docs.
 */
export function estimateBillableReadUnits(returned: number, source: ReadResultSource): number {
  if (source !== 'server-response') return 0;
  const documentCount = Number.isFinite(returned) ? Math.max(0, Math.floor(returned)) : 0;
  return Math.max(1, documentCount);
}

function settle(
  trace: ReadTrace,
  returned: number,
  cache: 'firestore-cache' | 'server-response' = 'server-response',
  explicitUnits?: number,
  estimatedBytes = 0
): void {
  budget.reserved = Math.max(0, budget.reserved - trace.maximum);
  const chargedEstimate = cache !== 'server-response'
    ? 0
    : Math.max(estimateBillableReadUnits(returned, cache), explicitUnits ?? 0);
  budget.reads += chargedEstimate;
  saveBudget();
  traceRead(trace, returned, cache, chargedEstimate, estimatedBytes);
}

function release(trace: ReadTrace): void {
  budget.reserved = Math.max(0, budget.reserved - trace.maximum);
  saveBudget();
}

export async function trackedGetDocs<T = unknown>(
  ref: Query<T>,
  trace: ReadTrace
): Promise<QuerySnapshot<T>> {
  reserve(trace);
  try {
    const snapshot = await getDocs(ref);
    const source: 'firestore-cache' | 'server-response' = snapshot.metadata.fromCache ? 'firestore-cache' : 'server-response';
    let estimatedBytes = 0;
    let enterpriseUnits = 0;
    if (source === 'server-response') {
      for (const document of snapshot.docs) {
        const bytes = estimatePayloadBytes(document.data());
        estimatedBytes += bytes;
        enterpriseUnits += Math.max(1, Math.ceil(bytes / ENTERPRISE_READ_UNIT_BYTES));
      }
      enterpriseUnits = Math.max(1, enterpriseUnits);
    }
    settle(trace, snapshot.size, source, enterpriseUnits, estimatedBytes);
    return snapshot;
  } catch (error) {
    release(trace);
    throw error;
  }
}

export async function trackedGetDoc<T = unknown>(
  ref: DocumentReference<T>,
  trace: ReadTrace
): Promise<DocumentSnapshot<T>> {
  reserve(trace);
  try {
    const snapshot = await getDoc(ref);
    const source: 'firestore-cache' | 'server-response' = snapshot.metadata.fromCache ? 'firestore-cache' : 'server-response';
    const estimatedBytes = source === 'server-response' && snapshot.exists() ? estimatePayloadBytes(snapshot.data()) : 0;
    const enterpriseUnits = source === 'server-response'
      ? Math.max(1, Math.ceil(estimatedBytes / ENTERPRISE_READ_UNIT_BYTES))
      : 0;
    settle(trace, 1, source, enterpriseUnits, estimatedBytes);
    return snapshot;
  } catch (error) {
    release(trace);
    throw error;
  }
}

export async function trackedTransactionGet<T = unknown>(
  transaction: Transaction,
  ref: DocumentReference<T>,
  trace: ReadTrace
): Promise<DocumentSnapshot<T>> {
  reserve(trace);
  try {
    const snapshot = await transaction.get(ref);
    const source: 'firestore-cache' | 'server-response' = snapshot.metadata.fromCache ? 'firestore-cache' : 'server-response';
    const estimatedBytes = source === 'server-response' && snapshot.exists() ? estimatePayloadBytes(snapshot.data()) : 0;
    const enterpriseUnits = source === 'server-response'
      ? Math.max(1, Math.ceil(estimatedBytes / ENTERPRISE_READ_UNIT_BYTES))
      : 0;
    settle(trace, 1, source, enterpriseUnits, estimatedBytes);
    return snapshot;
  } catch (error) {
    release(trace);
    throw error;
  }
}

export function getSessionReadBudget(): { used: number; remaining: number; limit: number } {
  ensureBudget();
  const limit = currentReadLimit();
  return {
    used: budget.reads + budget.reserved,
    remaining: Math.max(0, limit - budget.reads - budget.reserved),
    limit
  };
}

export function setSessionReadBudgetRole(isOfficer: boolean, sessionId: string): void {
  ensureBudget();
  if (budget.sessionId !== sessionId) {
    const preserveLoginReads = (budget.sessionId === '' || budget.sessionId === 'anonymous')
      && sessionId !== 'anonymous';
    budget = {
      sessionId,
      reads: preserveLoginReads ? budget.reads : 0,
      reserved: 0,
      isOfficer,
      studentHistoryPageAllowances: 0
    };
  }
  budget.isOfficer = isOfficer;
  saveBudget();
}

export function grantStudentHistoryPageReadAllowance(): void {
  ensureBudget();
  if (budget.isOfficer) return;
  budget.studentHistoryPageAllowances += 1;
  saveBudget();
}

export function resetSessionReadBudget(): void {
  ensureBudget();
  budget.reads = 0;
  budget.reserved = 0;
  saveBudget();
}

export function getSessionCache<T>(key: string): T | null {
  const cacheKey = `betaclub_cache_v1_${key}`;
  const inMemory = memoryCache.get(cacheKey) as CachedValue<T> | undefined;
  if (inMemory && Date.now() - inMemory.savedAt < CACHE_TTL_MS) {
    traceRead({
      file: 'firestoreReadBudget.ts',
      functionName: 'getSessionCache',
      collection: key,
      maximum: 0
    }, 0, 'app', 0);
    return inMemory.value;
  }
  memoryCache.delete(cacheKey);
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const stored = sessionStorage.getItem(cacheKey);
    if (!stored) return null;
    const cached = JSON.parse(stored) as CachedValue<T>;
    if (
      !Number.isFinite(cached.savedAt)
      || Date.now() - cached.savedAt >= CACHE_TTL_MS
    ) {
      sessionStorage.removeItem(cacheKey);
      return null;
    }
    memoryCache.set(cacheKey, cached);
    traceRead({
      file: 'firestoreReadBudget.ts',
      functionName: 'getSessionCache',
      collection: key,
      maximum: 0
    }, 0, 'app', 0);
    return cached.value;
  } catch (error) {
    console.warn(`Could not read cached data for ${key}:`, error);
    return null;
  }
}

export function setSessionCache<T>(key: string, value: T): void {
  const cacheKey = `betaclub_cache_v1_${key}`;
  const cached: CachedValue<T> = { savedAt: Date.now(), value };
  memoryCache.set(cacheKey, cached);
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(cacheKey, JSON.stringify(cached));
  } catch (error) {
    console.warn(`Could not cache data for ${key}:`, error);
  }
}

/**
 * Durable cache for non-sensitive public reference data only (for example,
 * the public event/category catalog). Do not store student profiles, history,
 * submissions, or officer credentials in this cache.
 */
export function getPersistentPublicCache<T>(key: string): T | null {
  if (typeof localStorage === 'undefined') return null;
  const cacheKey = `betaclub_public_cache_v1_${key}`;
  try {
    const stored = localStorage.getItem(cacheKey);
    if (!stored) return null;
    const cached = JSON.parse(stored) as CachedValue<T>;
    if (
      !Number.isFinite(cached.savedAt)
      || Date.now() - cached.savedAt >= PUBLIC_CACHE_TTL_MS
    ) {
      localStorage.removeItem(cacheKey);
      return null;
    }
    traceRead({
      file: 'firestoreReadBudget.ts',
      functionName: 'getPersistentPublicCache',
      collection: key,
      maximum: 0
    }, 0, 'app', 0);
    return cached.value;
  } catch (error) {
    console.warn(`Could not read public cache for ${key}:`, error);
    return null;
  }
}

export function setPersistentPublicCache<T>(key: string, value: T): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      `betaclub_public_cache_v1_${key}`,
      JSON.stringify({ savedAt: Date.now(), value } satisfies CachedValue<T>)
    );
  } catch (error) {
    console.warn(`Could not save public cache for ${key}:`, error);
  }
}

export function clearPersistentPublicCache(key: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(`betaclub_public_cache_v1_${key}`);
  } catch (error) {
    console.warn(`Could not clear public cache for ${key}:`, error);
  }
}

export function clearSessionCache(key: string): void {
  const cacheKey = `betaclub_cache_v1_${key}`;
  memoryCache.delete(cacheKey);
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.removeItem(cacheKey);
  } catch (error) {
    console.warn(`Could not clear cached data for ${key}:`, error);
  }
}

export function clearSessionCachePrefix(prefix: string): void {
  const cachePrefix = `betaclub_cache_v1_${prefix}`;
  for (const key of memoryCache.keys()) {
    if (key.startsWith(cachePrefix)) memoryCache.delete(key);
  }
  if (typeof sessionStorage === 'undefined') return;
  try {
    const keysToRemove: string[] = [];
    for (let index = 0; index < sessionStorage.length; index++) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(cachePrefix)) keysToRemove.push(key);
    }
    keysToRemove.forEach(key => sessionStorage.removeItem(key));
  } catch (error) {
    console.warn(`Could not clear cached data for ${prefix}:`, error);
  }
}

export function resetSessionReadBudgetForTests(): void {
  budget = { sessionId: 'test', reads: 0, reserved: 0, isOfficer: false, studentHistoryPageAllowances: 0 };
  memoryCache.clear();
  if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(SESSION_STATE_KEY);
}

export function setFirestoreReadTraceForTests(enabled: boolean): void {
  forceTrace = enabled;
}

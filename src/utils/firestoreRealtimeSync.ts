import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { getFirebaseDb, ensureFirebaseSignedIn } from './firebaseConfig';
import { db, getOrCreateDeviceId, updateBankAccountBalances, updatePartyBalance } from '../db/db';

type SyncTableName = 'parties' | 'transactions' | 'items' | 'bankAccounts' | 'firms' | 'coWorkers';

const TABLE_TO_FS_COL: Record<SyncTableName, string> = {
  parties: 'parties',
  transactions: 'transactions',
  items: 'items',
  bankAccounts: 'bankAccounts',
  firms: 'subFirms',
  coWorkers: 'coWorkers',
};

const TABLE_PREFIX: Record<SyncTableName, string> = {
  parties: 'p',
  transactions: 'tx',
  items: 'item',
  bankAccounts: 'bank',
  firms: 'firm',
  coWorkers: 'cw',
};

export type FirestoreLiveStatus = 'DISCONNECTED' | 'CONNECTING' | 'LIVE' | 'ERROR';

type StatusListener = (status: FirestoreLiveStatus, detail?: string) => void;

let activeFirmId: string | null = null;
let activeUnsubscribers: Unsubscribe[] = [];
let hooksAttached = false;
let isApplyingRemote = false;
let suppressOutbound = false;
let currentStatus: FirestoreLiveStatus = 'DISCONNECTED';

export function isFirestoreAutoSyncEnabled(): boolean {
  try {
    return localStorage.getItem('vyapar_auto_sync_enabled') !== 'false';
  } catch {
    return true;
  }
}

export function setFirestoreAutoSyncEnabled(enabled: boolean) {
  try {
    localStorage.setItem('vyapar_auto_sync_enabled', enabled ? 'true' : 'false');
  } catch {}
  if (!enabled) {
    stopFirestoreRealtimeSync();
  }
}

export function setFirestoreOutboundSuppressed(suppressed: boolean) {
  suppressOutbound = suppressed;
}
let lastStatusDetail: string | undefined;
const statusListeners = new Set<StatusListener>();
const pendingPartyRecalcs = new Set<number>();
let recalcTimer: ReturnType<typeof setTimeout> | null = null;
let lastKnownWriteMs = 0;

function emitStatus(status: FirestoreLiveStatus, detail?: string) {
  currentStatus = status;
  lastStatusDetail = detail;
  statusListeners.forEach((fn) => {
    try {
      fn(status, detail);
    } catch {}
  });
}

export function subscribeFirestoreStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  listener(currentStatus, lastStatusDetail);
  return () => statusListeners.delete(listener);
}

export function getFirestoreLiveStatus(): { status: FirestoreLiveStatus; detail?: string } {
  return { status: currentStatus, detail: lastStatusDetail };
}

function nextMonotonicMs(): number {
  const now = Date.now();
  lastKnownWriteMs = Math.max(now, lastKnownWriteMs + 1);
  return lastKnownWriteMs;
}

function cursorStorageKey(firmId: string, col: string): string {
  return `vyapar_fs_cursor_${firmId}_${col}`;
}

function getCursorMs(firmId: string, col: string): number {
  try {
    const raw = localStorage.getItem(cursorStorageKey(firmId, col));
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function setCursorMs(firmId: string, col: string, value: number) {
  try {
    const prev = getCursorMs(firmId, col);
    if (value > prev) {
      localStorage.setItem(cursorStorageKey(firmId, col), String(value));
    }
  } catch {}
}

export function markAllFirestoreCursorsNow(firmId: string, nowMs: number = Date.now()) {
  for (const col of Object.values(TABLE_TO_FS_COL)) {
    setCursorMs(firmId, col, nowMs);
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Recursively strips undefined and null properties so Firestore writes satisfy
 * strict schema rules (rules expect omitted fields rather than null/undefined).
 */
function stripEmptyFields(value: any): any {
  if (Array.isArray(value)) {
    return value
      .filter((v) => v !== undefined && v !== null)
      .map((v) => (typeof v === 'object' ? stripEmptyFields(v) : v));
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null) continue;
      if (typeof v === 'number' && !Number.isFinite(v)) continue;
      out[k] = typeof v === 'object' ? stripEmptyFields(v) : v;
    }
    return out;
  }
  return value;
}

function sanitizeForFirestore(
  table: SyncTableName,
  record: Record<string, any>,
  docId: string,
  deviceId: string
): Record<string, any> {
  const cleaned = stripEmptyFields({ ...record });
  // Never expose plaintext coWorker PINs to all firm members in Firestore
  if (table === 'coWorkers') {
    delete cleaned.pin;
  }
  // Enforce non-negative constraints on numeric prices/amounts to satisfy rules
  for (const field of ['amount', 'paidAmount', 'salePrice', 'purchasePrice', 'minStockAlert']) {
    if (typeof cleaned[field] === 'number' && cleaned[field] < 0) {
      cleaned[field] = 0;
    }
  }
  if (typeof cleaned.taxRate === 'number') {
    cleaned.taxRate = Math.min(100, Math.max(0, cleaned.taxRate));
  }
  // Keep doc under 100 top-level keys limit
  cleaned.syncUid = docId;
  cleaned.cloudUpdatedAtMs = nextMonotonicMs();
  cleaned.updatedByDevice = String(deviceId || 'DEV_UNKNOWN').slice(0, 120);
  cleaned.isDeleted = false;
  return cleaned;
}

function makeDocId(table: SyncTableName, record: Record<string, any>, primKey: any, deviceId: string): string {
  if (record?.syncUid && typeof record.syncUid === 'string') {
    return record.syncUid.slice(0, 150);
  }
  const prefix = TABLE_PREFIX[table];
  if (primKey !== undefined && primKey !== null && Number.isFinite(Number(primKey))) {
    // Legacy migrated records use prefix_id; newly created client rows should already have syncUid
    return `${prefix}_${primKey}`;
  }
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}_${deviceId.slice(-6)}_${Date.now()}_${rand}`.slice(0, 150);
}

function normalizeText(v: any): string {
  return String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function scheduleBalanceRecalc(partyId?: number) {
  if (typeof partyId === 'number' && Number.isFinite(partyId)) {
    pendingPartyRecalcs.add(partyId);
  }
  if (recalcTimer) return;
  recalcTimer = setTimeout(async () => {
    recalcTimer = null;
    const ids = Array.from(pendingPartyRecalcs);
    pendingPartyRecalcs.clear();
    isApplyingRemote = true;
    try {
      for (const pid of ids) {
        await updatePartyBalance(pid);
      }
      await updateBankAccountBalances();
    } catch (err) {
      console.warn('[FirestoreLive] Balance recalc notice:', err);
    } finally {
      isApplyingRemote = false;
    }
  }, 200);
}

/**
 * Ensures this device is signed in anonymously to Firebase Auth and holds a
 * verified firms/{firmId}/members/{uid} document (PIN hash verified in rules).
 */
export async function ensureFirestoreFirmMember(
  firmId: string,
  pin: string,
  role: 'Owner' | 'Staff' = 'Owner'
): Promise<boolean> {
  const cleanFirmId = firmId.trim();
  const user = await ensureFirebaseSignedIn();
  const fdb = getFirebaseDb();
  const memberRef = doc(fdb, 'firms', cleanFirmId, 'members', user.uid);
  const existing = await getDoc(memberRef);
  if (existing.exists()) {
    return true;
  }

  const deviceId = getOrCreateDeviceId();
  const joinPinHash = await sha256Hex(`${cleanFirmId}:${pin.trim()}`);
  await setDoc(memberRef, {
    uid: user.uid,
    deviceId: deviceId.slice(0, 100),
    role,
    joinPinHash,
    joinedAtMs: Date.now(),
  });
  return true;
}

/**
 * Updates Owner PIN hash in Firestore secrets/auth (Owner device only).
 */
export async function updateFirmPinOnFirestore(
  firmId: string,
  newPin: string,
  currentPin: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await ensureFirebaseSignedIn();
    const fdb = getFirebaseDb();
    const cleanFirmId = firmId.trim();
    const currentPinHash = await sha256Hex(`${cleanFirmId}:${currentPin.trim()}`);
    const ownerPinHash = await sha256Hex(`${cleanFirmId}:${newPin.trim()}`);
    await updateDoc(doc(fdb, 'firms', cleanFirmId, 'secrets', 'auth'), {
      ownerPinHash,
      currentPinHash,
      updatedAtMs: nextMonotonicMs(),
    });
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not update Firestore PIN' };
  }
}

/**
 * Sets or rotates the shared Staff / Collection Agent login PIN in Firestore secrets/auth.
 * Requires the current Owner device + Owner PIN (verified server-side by firestore.rules).
 */
export async function updateStaffPinOnFirestore(
  firmId: string,
  ownerPin: string,
  newStaffPin: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const cleanStaff = newStaffPin.trim();
    if (!/^\d{4,6}$/.test(cleanStaff)) {
      return { success: false, error: 'Staff PIN must be 4 to 6 digits.' };
    }
    await ensureFirebaseSignedIn();
    const fdb = getFirebaseDb();
    const cleanFirmId = firmId.trim();
    const ownerPinHash = await sha256Hex(`${cleanFirmId}:${ownerPin.trim()}`);
    const staffPinHash = await sha256Hex(`${cleanFirmId}:${cleanStaff}`);
    await updateDoc(doc(fdb, 'firms', cleanFirmId, 'secrets', 'auth'), {
      ownerPinHash,
      currentPinHash: ownerPinHash,
      staffPinHash,
      updatedAtMs: nextMonotonicMs(),
    });
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not save Staff PIN in Firestore' };
  }
}

async function pushRecordToFirestore(
  table: SyncTableName,
  record: Record<string, any>,
  primKey: any
): Promise<void> {
  if (!activeFirmId || isApplyingRemote || suppressOutbound) return;
  try {
    await ensureFirebaseSignedIn();
    const fdb = getFirebaseDb();
    const deviceId = getOrCreateDeviceId();
    const docId = makeDocId(table, record, primKey, deviceId);
    const fsCol = TABLE_TO_FS_COL[table];
    const payload = sanitizeForFirestore(table, { ...record, id: primKey ?? record.id }, docId, deviceId);
    await setDoc(doc(fdb, 'firms', activeFirmId, fsCol, docId), payload, { merge: true });
    setCursorMs(activeFirmId, fsCol, payload.cloudUpdatedAtMs);
  } catch (err: any) {
    console.warn(`[FirestoreLive] Push failed (${table}):`, err?.message || err);
    emitStatus('ERROR', err?.message || 'Live upload failed');
  }
}

async function pushDeleteTombstoneToFirestore(
  table: SyncTableName,
  record: Record<string, any> | undefined,
  primKey: any
): Promise<void> {
  if (!activeFirmId || isApplyingRemote || suppressOutbound) return;
  try {
    await ensureFirebaseSignedIn();
    const fdb = getFirebaseDb();
    const deviceId = getOrCreateDeviceId();
    const docId = makeDocId(table, record || {}, primKey, deviceId);
    const fsCol = TABLE_TO_FS_COL[table];
    const updatedMs = nextMonotonicMs();
    const tombstone: Record<string, any> = {
      syncUid: docId,
      cloudUpdatedAtMs: updatedMs,
      updatedByDevice: String(deviceId || 'DEV_UNKNOWN').slice(0, 120),
      isDeleted: true,
    };
    if (typeof primKey === 'number' && Number.isFinite(primKey)) {
      tombstone.id = primKey;
    }
    // Preserve immutable createdAt field when soft-deleting transactions
    if (table === 'transactions' && record?.createdAt) {
      tombstone.createdAt = record.createdAt;
    }
    await setDoc(doc(fdb, 'firms', activeFirmId, fsCol, docId), tombstone, { merge: true });
    setCursorMs(activeFirmId, fsCol, updatedMs);
  } catch (err: any) {
    console.warn(`[FirestoreLive] Delete tombstone failed (${table}):`, err?.message || err);
  }
}

function attachDexieLiveHooksOnce() {
  if (hooksAttached) return;
  hooksAttached = true;

  const tables: SyncTableName[] = ['parties', 'transactions', 'items', 'bankAccounts', 'firms', 'coWorkers'];

  for (const tableName of tables) {
    const dexieTable = (db as any)[tableName];
    if (!dexieTable?.hook) continue;

    dexieTable.hook('creating', function (this: any, _primKey: any, obj: any) {
      if (isApplyingRemote || suppressOutbound || !activeFirmId) return;
      const deviceId = getOrCreateDeviceId();
      if (!obj.syncUid) {
        const rand = Math.random().toString(36).slice(2, 6);
        obj.syncUid = `${TABLE_PREFIX[tableName]}_${deviceId.slice(-6)}_${Date.now()}_${rand}`.slice(0, 150);
      }
      this.onsuccess = function (insertedKey: any) {
        if (isApplyingRemote || suppressOutbound || !activeFirmId) return;
        const snapshot = { ...obj, id: insertedKey };
        setTimeout(() => {
          void pushRecordToFirestore(tableName, snapshot, insertedKey);
        }, 0);
      };
    });

    dexieTable.hook('updating', function (this: any, modifications: any, primKey: any, obj: any) {
      if (isApplyingRemote || suppressOutbound || !activeFirmId) return;
      // Ignore balance-recalculation-only updates to save free writes and avoid loops
      const modKeys = Object.keys(modifications || {});
      if (
        modKeys.length === 0 ||
        modKeys.every((k) => k === 'currentBalance' || k === 'updatedAt' || k === 'syncUid')
      ) {
        return;
      }
      const capturedObj = { ...obj, ...modifications, id: primKey };
      setTimeout(() => {
        if (isApplyingRemote || suppressOutbound || !activeFirmId) return;
        void (async () => {
          const latest = (await dexieTable.get(primKey)) || capturedObj;
          if (!latest.syncUid) {
            latest.syncUid = `${TABLE_PREFIX[tableName]}_${primKey}`;
          }
          await pushRecordToFirestore(tableName, latest, primKey);
        })();
      }, 0);
    });

    dexieTable.hook('deleting', function (this: any, primKey: any, obj: any) {
      if (isApplyingRemote || suppressOutbound || !activeFirmId) return;
      const captured = obj ? { ...obj } : undefined;
      setTimeout(() => {
        void pushDeleteTombstoneToFirestore(tableName, captured, primKey);
      }, 0);
    });
  }
}

async function applyRemoteChange(table: SyncTableName, docId: string, rawData: Record<string, any>) {
  const dexieTable = (db as any)[table];
  if (!dexieTable) return;

  const data: Record<string, any> = { ...rawData };
  delete data.cloudUpdatedAtMs;
  delete data.updatedByDevice;
  const isDeleted = data.isDeleted === true;
  delete data.isDeleted;
  data.syncUid = data.syncUid || docId;

  isApplyingRemote = true;
  try {
    // 1. Find existing local record (by syncUid first, then id if same record, then domain key)
    let existing = await dexieTable.filter((r: any) => r?.syncUid === docId).first();
    if (!existing && typeof data.id === 'number') {
      const byId = await dexieTable.get(data.id);
      if (byId) {
        const sameUid = !byId.syncUid || byId.syncUid === docId;
        const sameDomain =
          table === 'parties'
            ? normalizeText(byId.name) === normalizeText(data.name) ||
              (byId.accountCode && byId.accountCode === data.accountCode)
            : table === 'transactions'
            ? normalizeText(byId.voucherNumber) === normalizeText(data.voucherNumber)
            : true;
        if (sameUid || sameDomain) {
          existing = byId;
        }
      }
    }
    if (!existing && table === 'parties' && !isDeleted) {
      const normName = normalizeText(data.name);
      const codeLower = normalizeText(data.accountCode);
      existing = await dexieTable
        .filter(
          (p: any) =>
            (codeLower && normalizeText(p.accountCode) === codeLower) ||
            (normName && normalizeText(p.name) === normName)
        )
        .first();
    }
    if (!existing && table === 'transactions' && data.voucherNumber && !isDeleted) {
      const vNorm = normalizeText(data.voucherNumber);
      const baseVNorm = vNorm.replace(/-[a-z0-9]{4}$/i, '');
      const pNorm = normalizeText(data.partyName);
      existing = await dexieTable
        .filter((t: any) => {
          const tv = normalizeText(t.voucherNumber);
          const sameParty = !pNorm || normalizeText(t.partyName) === pNorm;
          if (!sameParty) return false;
          if (tv === vNorm) return true;
          // Match retry-suffixed copy (e.g. REC-8161-6BTQ <-> REC-8161) only when one is the exact base of the other
          const tBase = tv.replace(/-[a-z0-9]{4}$/i, '');
          const isBaseAndSuffix = (vNorm !== baseVNorm && tv === baseVNorm) || (tv !== tBase && vNorm === tBase);
          return (
            isBaseAndSuffix &&
            t.date === data.date &&
            Number(t.amount || 0) === Number(data.amount || 0) &&
            t.type === data.type
          );
        })
        .first();
    }

    if (isDeleted) {
      if (existing?.id !== undefined) {
        await dexieTable.delete(existing.id);
        if (table === 'transactions' && existing.partyId) {
          scheduleBalanceRecalc(existing.partyId);
        }
      }
      return;
    }

    // For remote transactions, remap partyId if the party has a different local numeric id
    if (table === 'transactions' && data.partyName) {
      const pNorm = normalizeText(data.partyName);
      const localParty = await db.parties.filter((p) => normalizeText(p.name) === pNorm).first();
      if (localParty?.id) {
        data.partyId = localParty.id;
      }
    }

    if (existing?.id !== undefined) {
      await dexieTable.put({ ...existing, ...data, id: existing.id });
    } else {
      // Avoid ConstraintError if another distinct record already occupies data.id locally
      if (typeof data.id === 'number') {
        const occupied = await dexieTable.get(data.id);
        if (occupied) {
          delete data.id;
        }
      }
      await dexieTable.add(data);
    }

    if (table === 'transactions' && typeof data.partyId === 'number') {
      scheduleBalanceRecalc(data.partyId);
    } else if (table === 'parties' && typeof (existing?.id ?? data.id) === 'number') {
      scheduleBalanceRecalc(existing?.id ?? data.id);
    }
  } finally {
    isApplyingRemote = false;
  }
}

/**
 * Stops all active Firestore realtime listeners.
 */
export function stopFirestoreRealtimeSync() {
  for (const unsub of activeUnsubscribers) {
    try {
      unsub();
    } catch {}
  }
  activeUnsubscribers = [];
  activeFirmId = null;
  emitStatus('DISCONNECTED');
}

/**
 * Starts real-time (< 1 second) delta-based Firestore sync across all 6 accounting tables.
 * Uses where('cloudUpdatedAtMs', '>', cursorMs) so normal reloads cost 0–2 reads!
 */
export async function startFirestoreRealtimeSync(
  firmId: string,
  pin: string,
  role: 'Owner' | 'Staff' = 'Owner'
): Promise<boolean> {
  const cleanFirmId = firmId.trim();
  if (!cleanFirmId) return false;
  if (!isFirestoreAutoSyncEnabled()) {
    stopFirestoreRealtimeSync();
    return false;
  }
  if (activeFirmId === cleanFirmId && activeUnsubscribers.length > 0) {
    return true;
  }

  stopFirestoreRealtimeSync();
  emitStatus('CONNECTING');

  try {
    await ensureFirestoreFirmMember(cleanFirmId, pin || '1234', role);
    const fdb = getFirebaseDb();
    const localDeviceId = getOrCreateDeviceId();

    activeFirmId = cleanFirmId;
    attachDexieLiveHooksOnce();

    // If this device has never synced with Firestore yet, set cursor slightly back
    // ONLY if it already has data locally (avoid re-reading 8,600+ rows on startup!).
    const localTxCount = await db.transactions.count();
    const existingTxCursor = getCursorMs(cleanFirmId, 'transactions');
    if (existingTxCursor === 0 && localTxCount > 0) {
      // Seed cursor to 1 hour ago so only recent delta changes pull down immediately
      markAllFirestoreCursorsNow(cleanFirmId, Date.now() - 3600_000);
    }

    const tables: SyncTableName[] = ['parties', 'transactions', 'items', 'bankAccounts', 'firms', 'coWorkers'];
    let liveCount = 0;

    for (const table of tables) {
      const fsCol = TABLE_TO_FS_COL[table];
      const storedCursor = getCursorMs(cleanFirmId, fsCol);
      // 30-second overlap handles minor phone vs PC clock skew safely
      const queryCursor = storedCursor > 30_000 ? storedCursor - 30_000 : storedCursor;

      const q =
        queryCursor > 0
          ? query(collection(fdb, 'firms', cleanFirmId, fsCol), where('cloudUpdatedAtMs', '>', queryCursor))
          : collection(fdb, 'firms', cleanFirmId, fsCol);

      const unsub = onSnapshot(
        q,
        async (snapshot) => {
          liveCount += 1;
          emitStatus('LIVE');
          const changes = snapshot.docChanges();
          for (const change of changes) {
            if (change.type === 'removed') continue;
            const d = change.doc.data() as Record<string, any>;
            const updMs = typeof d.cloudUpdatedAtMs === 'number' ? d.cloudUpdatedAtMs : 0;
            if (updMs > lastKnownWriteMs) lastKnownWriteMs = updMs;
            if (updMs > 0) setCursorMs(cleanFirmId, fsCol, updMs);

            // Skip echoes of this device's own writes
            if (d.updatedByDevice === localDeviceId) continue;

            try {
              await applyRemoteChange(table, change.doc.id, d);
            } catch (err) {
              console.warn(`[FirestoreLive] Apply failed (${table}/${change.doc.id}):`, err);
            }
          }
        },
        (err) => {
          console.error(`[FirestoreLive] Listener error (${table}):`, err);
          emitStatus('ERROR', err.message);
        }
      );
      activeUnsubscribers.push(unsub);
    }

    if (liveCount === 0) {
      emitStatus('LIVE');
    }
    return true;
  } catch (err: any) {
    console.error('[FirestoreLive] Failed to start realtime sync:', err);
    emitStatus('ERROR', err?.message || 'Realtime sync unavailable');
    activeFirmId = null;
    return false;
  }
}

/**
 * One-time download of the full firm vault from Firestore for a brand-new device joining.
 * Sets local cursors right after so all future reloads only read deltas (0–2 reads).
 */
export async function downloadVaultFromFirestore(
  firmId: string,
  pin: string,
  role: 'Owner' | 'Staff' = 'Owner'
): Promise<any | null> {
  const cleanFirmId = firmId.trim();
  await ensureFirestoreFirmMember(cleanFirmId, pin, role);
  const fdb = getFirebaseDb();
  const firmSnap = await getDoc(doc(fdb, 'firms', cleanFirmId));
  if (!firmSnap.exists()) return null;
  const firmMeta = firmSnap.data() || {};

  const vault: Record<string, any> = {
    firmId: cleanFirmId,
    firmName: firmMeta.firmName || 'Shadab Computers',
    syncVersion: firmMeta.syncVersion || 1,
    securityPin: pin,
    parties: [],
    transactions: [],
    items: [],
    bankAccounts: [],
    firms: [],
    coWorkers: [],
  };

  let maxSeenMs = Date.now();
  const tableMap: Array<[SyncTableName, string]> = [
    ['parties', 'parties'],
    ['transactions', 'transactions'],
    ['items', 'items'],
    ['bankAccounts', 'bankAccounts'],
    ['firms', 'subFirms'],
    ['coWorkers', 'coWorkers'],
  ];

  await Promise.all(
    tableMap.map(async ([vaultKey, fsCol]) => {
      const snap = await getDocs(collection(fdb, 'firms', cleanFirmId, fsCol));
      const rows: any[] = [];
      let colMax = 0;
      snap.forEach((docSnap) => {
        const d = docSnap.data() as Record<string, any>;
        const updMs = typeof d.cloudUpdatedAtMs === 'number' ? d.cloudUpdatedAtMs : 0;
        if (updMs > colMax) colMax = updMs;
        if (d.isDeleted === true) return;
        const clean = { ...d };
        delete clean.cloudUpdatedAtMs;
        delete clean.updatedByDevice;
        delete clean.isDeleted;
        clean.syncUid = clean.syncUid || docSnap.id;
        rows.push(clean);
      });
      vault[vaultKey] = rows;
      if (colMax > maxSeenMs) maxSeenMs = colMax;
      setCursorMs(cleanFirmId, fsCol, colMax || Date.now());
    })
  );

  vault.lastUpdatedAt = new Date(maxSeenMs).toISOString();
  return vault;
}

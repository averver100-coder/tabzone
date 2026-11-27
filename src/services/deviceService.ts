import {
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDocs,
  query,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { DeviceStatus, TabletDevice } from '../types';
import { createAuditLog } from './auditService';
import { triggerAutoBackupIfNeeded } from './backupService';

const DEVICES_COLLECTION = 'devices';
const LOCAL_STORAGE_DEVICES_KEY = 'tabzone_devices_cache';
const LOCAL_STORAGE_DEVICES_TS_KEY = 'tabzone_devices_cache_ts';
const DEVICES_SEEDED_KEY = 'tabzone_devices_seeded_v1';
const DEVICES_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (rarely changing asset inventory)

// In-memory cache & deduplication state (zero onSnapshot listeners)
let cachedDevices: TabletDevice[] | null = null;
let devicesFetchInFlight: Promise<TabletDevice[]> | null = null;
let cachedDevicesCount: number | null = null;

export function compareDevices(a: TabletDevice, b: TabletDevice): number {
  if (a.cartName !== b.cartName) {
    return a.cartName === '보관함 1' ? -1 : 1;
  }
  if ((a.slotNumber || 0) !== (b.slotNumber || 0)) {
    return (a.slotNumber || 0) - (b.slotNumber || 0);
  }
  return (a.assetNumber || '').localeCompare(b.assetNumber || '', 'ko');
}

function buildDefaultDevices(): TabletDevice[] {
  const now = new Date().toISOString();
  const list: TabletDevice[] = [];

  (['보관함 1', '보관함 2'] as const).forEach((cartName, cartIdx) => {
    const cartPrefix = cartIdx === 0 ? 'TAB1' : 'TAB2';
    const idPrefix = cartIdx === 0 ? 'dev_cart1' : 'dev_cart2';
    for (let slot = 1; slot <= 30; slot++) {
      const padded = String(slot).padStart(2, '0');
      list.push({
        id: `${idPrefix}_${padded}`,
        cartName,
        slotNumber: slot,
        assetNumber: `${cartPrefix}-${padded}`,
        modelName: 'Galaxy Tab S6 Lite',
        serialNumber: '',
        status: '정상',
        notes: '',
        createdAt: now,
        updatedAt: now,
        updatedBy: '시스템 기본 등록',
      });
    }
  });

  return list.sort(compareDevices);
}

export function getLocalDevices(): TabletDevice[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_DEVICES_KEY);
    if (raw !== null) {
      const parsed: TabletDevice[] = JSON.parse(raw);
      return Array.isArray(parsed) ? [...parsed].sort(compareDevices) : [];
    }
  } catch {
    // Ignore error
  }
  return [];
}

function saveLocalDevices(devices: TabletDevice[]) {
  try {
    localStorage.setItem(LOCAL_STORAGE_DEVICES_KEY, JSON.stringify(devices));
    localStorage.setItem(LOCAL_STORAGE_DEVICES_TS_KEY, String(Date.now()));
  } catch {
    // Ignore error
  }
}

function isLocalDevicesCacheFresh(): boolean {
  try {
    const tsRaw = localStorage.getItem(LOCAL_STORAGE_DEVICES_TS_KEY);
    if (!tsRaw) return false;
    const ts = Number(tsRaw);
    if (Number.isNaN(ts)) return false;
    return Date.now() - ts < DEVICES_CACHE_TTL_MS;
  } catch {
    return false;
  }
}

// Local-only in-memory subscribers (does NOT open any Firestore listener)
const deviceListeners = new Set<(devices: TabletDevice[]) => void>();

export function addDevicesLocalListener(
  callback: (devices: TabletDevice[]) => void
): () => void {
  deviceListeners.add(callback);
  return () => {
    deviceListeners.delete(callback);
  };
}

function notifyAllDevices(devices: TabletDevice[]) {
  const sorted = [...devices].sort(compareDevices);
  cachedDevices = sorted;
  cachedDevicesCount = sorted.length;
  saveLocalDevices(sorted);
  deviceListeners.forEach((listener) => {
    try {
      listener(sorted);
    } catch (e) {
      console.error('Error notifying device listener:', e);
    }
  });
}

export function setCachedDevicesFromRestore(devices: TabletDevice[]) {
  notifyAllDevices(devices);
}

let isSeedingInFlight = false;

async function seedDefaultDevicesToFirestore(): Promise<TabletDevice[]> {
  if (isSeedingInFlight) return cachedDevices ?? getLocalDevices();
  isSeedingInFlight = true;
  try {
    const defaults = buildDefaultDevices();
    notifyAllDevices(defaults);
    try {
      localStorage.setItem(DEVICES_SEEDED_KEY, '1');
    } catch {
      // Ignore
    }

    const batch = writeBatch(db);
    defaults.forEach((dev) => {
      batch.set(doc(db, DEVICES_COLLECTION, dev.id), dev);
    });
    await batch.commit();
    return defaults;
  } catch (err) {
    console.warn('Default tablet devices Firestore seed notice:', err);
    return cachedDevices ?? getLocalDevices();
  } finally {
    isSeedingInFlight = false;
  }
}

/**
 * Fetch device count using Firestore aggregation getCountFromServer (or local cache if loaded)
 */
export async function fetchDevicesCount(forceRefresh = false): Promise<number> {
  if (!forceRefresh && cachedDevices !== null) {
    return cachedDevices.length;
  }
  if (!forceRefresh && cachedDevicesCount !== null) {
    return cachedDevicesCount;
  }
  try {
    const snap = await getCountFromServer(collection(db, DEVICES_COLLECTION));
    cachedDevicesCount = snap.data().count;
    return cachedDevicesCount;
  } catch {
    return getLocalDevices().length || 60;
  }
}

/**
 * One-shot fetch of tablet device list using getDocs with in-memory cache.
 * Replaces real-time onSnapshot to eliminate continuous background reads.
 */
export async function fetchDevices(forceRefresh = false): Promise<TabletDevice[]> {
  if (!forceRefresh && cachedDevices !== null) {
    return cachedDevices;
  }
  if (!forceRefresh && isLocalDevicesCacheFresh()) {
    const local = getLocalDevices();
    if (local.length > 0) {
      cachedDevices = local;
      cachedDevicesCount = local.length;
      return local;
    }
  }
  if (!forceRefresh && devicesFetchInFlight) {
    return devicesFetchInFlight;
  }

  devicesFetchInFlight = (async () => {
    try {
      const snapshot = await getDocs(query(collection(db, DEVICES_COLLECTION)));

      if (snapshot.empty) {
        let alreadySeeded = false;
        try {
          alreadySeeded = Boolean(localStorage.getItem(DEVICES_SEEDED_KEY));
        } catch {
          alreadySeeded = false;
        }

        if (!alreadySeeded && getLocalDevices().length === 0) {
          return await seedDefaultDevicesToFirestore();
        }
      }

      const devicesMap = new Map<string, TabletDevice>();
      snapshot.forEach((docSnap) => {
        const item = docSnap.data() as TabletDevice;
        if (item && item.id) {
          devicesMap.set(item.id, item);
        }
      });

      try {
        if (devicesMap.size > 0) {
          localStorage.setItem(DEVICES_SEEDED_KEY, '1');
        }
      } catch {
        // Ignore
      }

      const sorted = Array.from(devicesMap.values()).sort(compareDevices);
      notifyAllDevices(sorted);
      return sorted;
    } catch (error) {
      console.warn('Firestore fetchDevices fallback to local cache:', error);
      const cached = getLocalDevices();
      if (cached.length === 0) {
        const defaults = buildDefaultDevices();
        notifyAllDevices(defaults);
        return defaults;
      }
      notifyAllDevices(cached);
      return cached;
    } finally {
      devicesFetchInFlight = null;
    }
  })();

  return devicesFetchInFlight;
}

/**
 * Add a new tablet device (updates local memory state immediately without re-reading Firestore)
 */
export async function addDevice(
  operator: { uid: string; email: string },
  input: {
    cartName: '보관함 1' | '보관함 2';
    slotNumber: number;
    assetNumber: string;
    modelName: string;
    serialNumber?: string;
    status: DeviceStatus;
    notes?: string;
  }
): Promise<TabletDevice> {
  const id = 'dev_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
  const now = new Date().toISOString();

  const device: TabletDevice = {
    id,
    cartName: input.cartName,
    slotNumber: Math.max(1, Math.min(999, Number(input.slotNumber) || 1)),
    assetNumber: input.assetNumber.trim().slice(0, 50),
    modelName: (input.modelName.trim() || 'Galaxy Tab S6 Lite').slice(0, 100),
    serialNumber: (input.serialNumber || '').trim().slice(0, 100),
    status: input.status || '정상',
    notes: (input.notes || '').trim().slice(0, 300),
    createdAt: now,
    updatedAt: now,
    updatedBy: operator.email,
  };

  const base = cachedDevices ?? getLocalDevices();
  const next = [...base.filter((d) => d.id !== id), device];
  notifyAllDevices(next);

  try {
    await setDoc(doc(db, DEVICES_COLLECTION, id), device);
  } catch (err) {
    console.warn('Firestore addDevice notice, stored locally:', err);
  }

  await createAuditLog(
    operator,
    '기기 등록',
    `[${device.cartName}] ${device.assetNumber} (${device.modelName}) 등록`,
    `슬롯 ${device.slotNumber}번, 상태: ${device.status}`
  );

  triggerAutoBackupIfNeeded(operator, `기기 등록 (${device.assetNumber})`).catch(() => {});

  return device;
}

/**
 * Update an existing tablet device (updates local state immediately without re-reading Firestore)
 */
export async function updateDevice(
  operator: { uid: string; email: string },
  originalDevice: TabletDevice,
  updates: {
    cartName: '보관함 1' | '보관함 2';
    slotNumber: number;
    assetNumber: string;
    modelName: string;
    serialNumber?: string;
    status: DeviceStatus;
    notes?: string;
  }
): Promise<TabletDevice> {
  const updated: TabletDevice = {
    ...originalDevice,
    cartName: updates.cartName,
    slotNumber: Math.max(1, Math.min(999, Number(updates.slotNumber) || 1)),
    assetNumber: updates.assetNumber.trim().slice(0, 50),
    modelName: (updates.modelName.trim() || 'Galaxy Tab S6 Lite').slice(0, 100),
    serialNumber: (updates.serialNumber || '').trim().slice(0, 100),
    status: updates.status,
    notes: (updates.notes || '').trim().slice(0, 300),
    updatedAt: new Date().toISOString(),
    updatedBy: operator.email,
  };

  const base = cachedDevices ?? getLocalDevices();
  const next = base.map((d) => (d.id === originalDevice.id ? updated : d));
  notifyAllDevices(next);

  try {
    await setDoc(doc(db, DEVICES_COLLECTION, updated.id), updated, { merge: true });
  } catch (err) {
    console.warn('Firestore updateDevice notice, stored locally:', err);
  }

  await createAuditLog(
    operator,
    '기기 정보 수정',
    `[${updated.cartName}] ${updated.assetNumber} 상태/정보 수정 (${updated.status})`,
    `모델: ${updated.modelName}, 슬롯: ${updated.slotNumber}번${updated.notes ? `, 비고: ${updated.notes}` : ''}`
  );

  triggerAutoBackupIfNeeded(operator, `기기 정보 수정 (${updated.assetNumber})`).catch(() => {});

  return updated;
}

/**
 * Delete a tablet device (updates local state immediately without re-reading Firestore)
 */
export async function removeDevice(
  operator: { uid: string; email: string },
  device: TabletDevice
): Promise<void> {
  const base = cachedDevices ?? getLocalDevices();
  const next = base.filter((d) => d.id !== device.id);
  notifyAllDevices(next);

  try {
    await deleteDoc(doc(db, DEVICES_COLLECTION, device.id));
  } catch (err) {
    console.warn('Firestore removeDevice notice, deleted locally:', err);
  }

  await createAuditLog(
    operator,
    '기기 삭제',
    `[${device.cartName}] ${device.assetNumber} 기기 삭제`,
    `삭제자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(operator, `기기 삭제 (${device.assetNumber})`).catch(() => {});
}

/**
 * Reset/seed standard 60 tablets manually if requested by admin
 */
export async function resetDefault60Devices(
  operator: { uid: string; email: string }
): Promise<TabletDevice[]> {
  const defaults = await seedDefaultDevicesToFirestore();
  await createAuditLog(
    operator,
    '기본 기기리스트 초기화',
    '보관함 1·2 기본 60대 기기리스트 생성/복구',
    `실행자: ${operator.email}`
  );
  triggerAutoBackupIfNeeded(operator, '기본 60대 기기리스트 초기화').catch(() => {});
  return defaults;
}

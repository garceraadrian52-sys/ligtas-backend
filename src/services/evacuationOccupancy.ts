import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { memberStays } from './memberAttendance';
import { cachedFirestoreRead, invalidateFirestoreReadCache } from './firestoreReadCache';

type Row = Record<string, any>;
const activeStatuses = ['checked_in', 'active', 'inside'];
export const isActiveAttendance = (row: Row) => activeStatuses.includes(String(row.status ?? '').trim().toLowerCase());
const inactiveStatuses = ['checked_out', 'cancelled', 'canceled'];
const closedStatuses = ['CLOSED', 'DEACTIVATED', 'INACTIVE', 'UNAVAILABLE', 'MAINTENANCE'];
const isCenterClosed = (center: Row) => closedStatuses.includes(String(center.status ?? '').toUpperCase());

function whole(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function activeRecordMembers(row: Row): string[] {
  return (Array.isArray(row.memberIds) ? row.memberIds : []).filter((id): id is string =>
    typeof id === 'string' && id.length > 0 && !Object.prototype.hasOwnProperty.call(row.memberCheckouts ?? {}, id));
}

const memberKey = (household: string, member: string) => JSON.stringify([household, member]);

export function centerOccupancy(center: Row, records: Row[], households: Row[]) {
  const recorded = new Set<string>(), indexed = new Set<string>();
  let incomplete = false;
  for (const row of records) {
    if (!isActiveAttendance(row)) {
      if (!inactiveStatuses.includes(String(row.status ?? '').toLowerCase())) incomplete = true;
      continue;
    }
    const ids = activeRecordMembers(row);
    if (!row.householdId || !ids.length || new Set(row.memberIds).size !== row.memberIds.length
      || row.memberIds.some((id: unknown) => typeof id !== 'string' || !id)
      || (whole(row.peopleCount) !== null && whole(row.peopleCount) !== row.memberIds.length)) incomplete = true;
    for (const id of ids) {
      const key = memberKey(row.householdId || row.id, id);
      if (recorded.has(key)) incomplete = true;
      recorded.add(key);
    }
  }
  for (const row of households) {
    if (String(row.status ?? '').toLowerCase() === 'checked_out') continue;
    if (!Array.isArray(row.memberIds) || new Set(row.memberIds).size !== row.memberIds.length
      || row.memberIds.some((id: unknown) => typeof id !== 'string' || !id)) {
      incomplete = true;
      continue;
    }
    try {
      const stays = memberStays(row);
      for (const id of row.memberIds) {
        const stay = stays[id];
        if (center.id && !stay?.centerId) incomplete = true;
        if (center.id && stay?.centerId !== center.id) continue;
        const key = memberKey(row.householdId || row.id, id);
        if (indexed.has(key)) incomplete = true;
        indexed.add(key);
      }
    } catch {
      incomplete = true;
    }
  }
  const savedOccupancy = whole(center.occupied ?? center.currentOccupancy ?? center.occupancyCount);
  const aliasMismatch = ['occupied', 'currentOccupancy', 'occupancyCount'].some(key =>
    center[key] != null && whole(center[key]) !== savedOccupancy);
  const corroborated = new Set([...recorded].filter(key => indexed.has(key)));
  const agrees = recorded.size === indexed.size && corroborated.size === recorded.size;
  const state = incomplete || savedOccupancy === null ? 'unknown'
    : aliasMismatch ? 'review_required'
      : savedOccupancy > 0 && !recorded.size && !indexed.size ? 'legacy_or_unlinked'
        : agrees && savedOccupancy === recorded.size ? 'matched' : 'review_required';
  const confirmed = !incomplete && agrees && (recorded.size > 0 || state === 'matched') ? recorded.size : null;
  const capacity = whole(center.capacity ?? center.maxCapacity);
  const open = ['OPEN', 'AVAILABLE', 'FULL', 'NEARLY FULL'].includes(String(center.status ?? '').toUpperCase());
  const available = isCenterClosed(center) ? 0 : open && state === 'matched' && capacity !== null && capacity > 0
    ? Math.max(0, capacity - savedOccupancy!) : null;
  return { occupancy: { confirmed, available, state },
    reconciliation: { state, savedOccupancy, recordedMembers: recorded.size, activeMembers: indexed.size, aliasMismatch, incomplete },
    recorded, corroborated };
}

export async function occupancySnapshot(db: Firestore, tx: Transaction) {
  const [centers, records, activeHouseholds] = await Promise.all([
    tx.get(db.collection('evacuationCenters')),
    tx.get(db.collection('evacuationRecords').where('status', 'not-in', inactiveStatuses)),
    tx.get(db.collection('activeEvacuations')),
  ]);
  const centerRows = centers.docs.map(doc => ({ ...doc.data(), id: doc.id } as Row & { id: string }));
  const recordRows = records.docs.map(doc => ({ ...doc.data(), id: doc.id } as Row));
  const activeRows = activeHouseholds.docs.map(doc => ({ ...doc.data(), id: doc.id } as Row));
  const results = centerRows.map(center => ({ center, ...centerOccupancy(center,
    recordRows.filter(row => row.evacuationCenterId === center.id),
    activeRows.filter(row => row.evacuationCenterId === center.id || (Array.isArray(row.centerIds) && row.centerIds.includes(center.id)))) }));
  // Conflicting stays at multiple centers are evidence to review, never two people.
  const byMember = new Map<string, number[]>();
  results.forEach(({ recorded }, index) => recorded.forEach(key => {
    const locations = byMember.get(key) ?? [];
    locations.push(index);
    byMember.set(key, locations);
  }));
  for (const locations of byMember.values()) {
    if (locations.length < 2) continue;
    for (const index of locations) {
      const item = results[index];
      item.occupancy = { confirmed: null, available: isCenterClosed(item.center) ? 0 : null, state: 'review_required' };
      item.reconciliation.state = 'review_required';
    }
  }
  return { centers: results, checkedInMembers: byMember.size, evidence: [centers, records, activeHouseholds] };
}

const occupancyCacheKey = 'evacuation-occupancy:catalog';
const occupancyScopes = new WeakMap<Firestore, number>();
let nextOccupancyScope = 0;
export const invalidateOccupancy = () => invalidateFirestoreReadCache(occupancyCacheKey);
export const readCenterOccupancies = (db: Firestore) => {
  if (!occupancyScopes.has(db)) occupancyScopes.set(db, ++nextOccupancyScope);
  return cachedFirestoreRead(occupancyCacheKey + ':' + occupancyScopes.get(db), () => db.runTransaction(async tx => {
    const result = await occupancySnapshot(db, tx);
    return result.centers.map(({ center, occupancy }) => ({ id: center.id, ...occupancy }));
  }, { readOnly: true }), 10_000);
};

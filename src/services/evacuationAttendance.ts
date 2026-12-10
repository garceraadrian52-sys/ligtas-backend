import { createHash } from 'node:crypto';
import type { DocumentData, DocumentReference, Firestore, Transaction } from 'firebase-admin/firestore';
import boundaries from '../config/barangayBoundaries.json';
import { parseHouseholdJoinReference } from './householdReference';
import { validDocumentId, validText } from './inputValidation';
import { isMunicipalityAdmin, normalizeRole } from './roles';
import { auditRecord } from './auditLog';
import { memberStays, activeAttendanceFields, AttendanceError } from './memberAttendance';
import { householdRoster } from './householdAttendance';
import { isActiveAttendance } from './evacuationOccupancy';

export { AttendanceError } from './memberAttendance';
const fail = (status: number, message: string, code?: string): never => { throw new AttendanceError(status, message, code); };
const canonical = (value: unknown) => String(value ?? '').toLowerCase().replace(/^barangay[\s_-]*/, '').replace(/[\s_-]/g, '');
const localBarangays = new Set(boundaries.features.map(item => canonical(item.properties.id)));
function municipality(data: Record<string, any>) {
  for (const key of ['municipalityId', 'lguId', 'municipality']) {
    if (data[key] != null && !['balagtas', 'balagtasbulacan'].includes(String(data[key]).toLowerCase().replace(/[^a-z]/g, ''))) {
      fail(403, 'This record is outside the configured municipality.');
    }
  }
}
async function barangay(tx: Transaction, db: Firestore, id: unknown) {
  if (!validDocumentId(id) || !localBarangays.has(canonical(id))) fail(403, 'The barangay is outside the configured municipality.');
  const area = (await tx.get(db.doc('barangays/' + id))).data();
  if (!area) fail(403, 'The barangay assignment could not be verified.');
  municipality(area!);
}
async function operator(tx: Transaction, db: Firestore, uid: string, centerId: string) {
  if (!validDocumentId(centerId)) fail(400, 'Choose a valid evacuation center.');
  const profile = (await tx.get(db.doc('users/' + uid))).data();
  if (!profile || profile.disabled === true) fail(403, 'This account cannot record attendance.');
  const role = normalizeRole(profile!.role);
  if (!isMunicipalityAdmin(role) && role !== 'BARANGAY_OFFICIAL') fail(403, 'Only authorized officials can record attendance.');
  municipality(profile!);
  const location = await authorizedCenter(tx, db, centerId, profile!, role);
  if (role === 'BARANGAY_OFFICIAL') await barangay(tx, db, profile!.barangayId);
  return { profile: profile!, role, ...location };
}
async function authorizedCenter(tx: Transaction, db: Firestore, centerId: string, profile: DocumentData, role: string) {
  const centerRef = db.doc('evacuationCenters/' + centerId), center = (await tx.get(centerRef)).data();
  if (!center) fail(404, 'Evacuation center no longer exists.');
  municipality(center!);
  await barangay(tx, db, center!.barangayId);
  if (role === 'BARANGAY_OFFICIAL' && canonical(profile.barangayId) !== canonical(center!.barangayId)) {
    fail(403, 'You are not authorized to operate this evacuation center.');
  }
  return { center: center!, centerRef };
}
async function household(tx: Transaction, db: Firestore, reference: unknown) {
  const parsed = parseHouseholdJoinReference(reference);
  if (!parsed) fail(400, 'Scan a LigTAS household QR or enter a valid household ID.');
  const candidates = parsed!.id ? [await tx.get(db.doc('households/' + parsed!.id))]
    : (await tx.get(db.collection('households').where('displayId', 'in', parsed!.displayIds!).limit(2))).docs;
  if (candidates.length > 1) fail(409, 'This household reference is duplicated. Contact your barangay office.');
  const snapshot = candidates[0], data = snapshot?.data();
  if (!snapshot?.exists || !data) fail(404, 'Household not found.');
  municipality(data!);
  await barangay(tx, db, data!.barangayId);
  if (!Array.isArray(data!.members) || !data!.members.length || data!.members.length > 100
    || data!.members.some((member: any) => !validText(member.id, 150))
    || new Set(data!.members.map((member: any) => member.id)).size !== data!.members.length) {
    fail(409, 'Household members need administrator review.');
  }
  return { id: snapshot!.id, data: data! };
}
export function attendanceHousehold(db: Firestore, uid: string, centerId: string, reference: unknown) {
  return db.runTransaction(async tx => {
    await operator(tx, db, uid, centerId);
    const result = await household(tx, db, reference);
    const active = (await tx.get(db.doc('activeEvacuations/' + result.id))).data();
    // Return only the identity/member fields needed for check-in, never private contact/address data.
    return { id: result.id, displayId: result.data.displayId ?? null, name: result.data.name ?? result.data.householdName ?? 'Household',
      head: String(result.data.head ?? result.data.members.find((member: any) => member.relationship === 'Head')?.name ?? ''),
      barangayId: result.data.barangayId,
      members: result.data.members.map((member: any) => ({ id: member.id, name: String(member.name ?? member.id), relationship: String(member.relationship ?? 'Household member') })),
      activeMemberIds: Array.isArray(active?.memberIds) ? active.memberIds : [], activeCenterId: active?.evacuationCenterId ?? null,
      activeMemberCenters: Object.fromEntries(Object.entries(memberStays(active)).map(([id, stay]) => [id, stay.centerId])) };
  });
}
function totals(center: any) {
  const occupied = center.occupied ?? center.currentOccupancy ?? center.occupancyCount ?? 0;
  const capacity = center.capacity ?? center.maxCapacity ?? 0;
  if (!Number.isSafeInteger(occupied) || occupied < 0 || !Number.isSafeInteger(capacity) || capacity < 0
    || ['occupied', 'currentOccupancy', 'occupancyCount'].some(key => center[key] != null && center[key] !== occupied)) {
    fail(409, 'Center occupancy needs correction by an administrator.');
  }
  return { occupied, capacity };
}
export type AttendanceResult = {
  status: 'checked_in' | 'already_checked_in' | 'already_processed';
  addedCount: number; duplicateCount: number; centerId: string;
};
export function recordAttendance(db: Firestore, uid: string, centerId: string, body: any): Promise<AttendanceResult> {
  if (!validDocumentId(body?.id) || body.id.length > 150 || !validDocumentId(body?.householdId)
    || !Array.isArray(body.memberIds) || body.memberIds.length < 1 || body.memberIds.length > 100
    || body.memberIds.some((id: unknown) => !validText(id, 150))) fail(400, 'Choose a center and valid household members.');
  const selected: string[] = [...new Set<string>(body.memberIds)];
  const fingerprint = createHash('sha256').update(JSON.stringify({ centerId, householdId: body.householdId, manual: body.manual === true, duplicateReviewOnly: body.duplicateReviewOnly === true, selected: [...selected].sort() })).digest('hex');
  return db.runTransaction(async tx => {
    const { center, centerRef, profile, role } = await operator(tx, db, uid, centerId);
    const receiptRef = db.doc('evacuationSubmissions/' + body.id), receipt = (await tx.get(receiptRef)).data();
    if (receipt) {
      if (receipt.ownerId !== uid || receipt.fingerprint !== fingerprint) fail(409, 'This saved attendance belongs to a different request.');
      return { ...receipt.result, status: receipt.result.status === 'checked_in' ? 'already_processed' : receipt.result.status, addedCount: 0 };
    }
    const recordRef = db.doc('evacuationRecords/' + body.id), previous = (await tx.get(recordRef)).data();
    if (previous) {
      if (previous.recordedBy !== uid || previous.householdId !== body.householdId || previous.evacuationCenterId !== centerId
        || !Array.isArray(previous.memberIds) || previous.memberIds.some((id: string) => !selected.includes(id))) {
        fail(409, 'This saved attendance belongs to a different request.');
      }
      return { status: 'already_processed', addedCount: 0, duplicateCount: selected.length, centerId };
    }
    const manual = body.manual === true;
    if (manual && (!/^MANUAL-[A-Z0-9-]+$/i.test(body.householdId) || !validText(body.householdName, 200)
      || !Array.isArray(body.memberNames) || body.memberNames.length !== body.memberIds.length
      || body.memberNames.some((name: unknown) => !validText(name, 200)))) fail(400, 'Enter the household name and present members.');
    const found = manual ? null : await household(tx, db, body.householdId);
    const validMembers = found?.data.members.map((member: any) => member.id);
    if (validMembers && selected.some(id => !validMembers.includes(id))) fail(409, 'Household members changed. Look up the household again.');
    const activeRef = db.doc('activeEvacuations/' + body.householdId), active = (await tx.get(activeRef)).data();
    if (active) { municipality(active); await barangay(tx, db, active.barangayId); }
    const existing: string[] = active?.memberIds ?? [];
    if (!Array.isArray(existing) || existing.some(id => typeof id !== 'string') || new Set(existing).size !== existing.length) fail(409, 'Active attendance needs administrator review.');
    const stays = memberStays(active);
    if (Object.values(stays).some(stay => !validDocumentId(stay.centerId))) fail(409, 'Active attendance needs administrator review.');
    const eligible = selected.filter(id => !existing.includes(id));
    const reviewOnly = body.duplicateReviewOnly === true;
    const added = reviewOnly ? [] : eligible, now = new Date();
    const result: AttendanceResult = { status: reviewOnly && eligible.length ? 'already_processed' : added.length ? 'checked_in' : 'already_checked_in', addedCount: added.length,
      duplicateCount: selected.length - eligible.length, centerId: !added.length ? active?.evacuationCenterId ?? centerId : centerId };
    if (added.length) {
      const { occupied, capacity } = totals(center);
      if (center.active === false || center.isActive === false || ['FULL', 'CLOSED', 'UNAVAILABLE', 'INACTIVE', 'DEACTIVATED'].includes(String(center.status ?? 'OPEN').toUpperCase())) fail(409, 'This evacuation center is unavailable. Select an active center.');
      if (existing.length + added.length > 100 || (capacity > 0 && occupied + added.length > capacity)) fail(409, 'This center has insufficient capacity. Select another center.');
      const barangayId = found?.data.barangayId ?? profile.barangayId ?? center.barangayId;
      const names = added.map(id => found ? String(found.data.members.find((member: any) => member.id === id).name ?? id)
        : body.memberNames[body.memberIds.indexOf(id)]);
      tx.create(recordRef, { householdId: body.householdId, householdName: String(found?.data.name ?? found?.data.householdName ?? body.householdName ?? 'Household'),
        evacuationCenterId: centerId, evacuationCenter: String(center.name ?? centerId), memberIds: added, memberNames: names,
        absentMemberIds: validMembers ? validMembers.filter((id: string) => !existing.includes(id) && !selected.includes(id)) : [],
        peopleCount: added.length, barangayId, centerBarangayId: center.barangayId, manual,
        ...(manual ? { contact: typeof body.contact === 'string' ? body.contact.slice(0, 50) : '' } : {}),
        status: 'checked_in', recordedBy: uid, recordedByName: String(profile.name ?? profile.displayName ?? 'Official'),
        recordedAt: now, observedAt: typeof body.observedAt === 'string' && Number.isFinite(Date.parse(body.observedAt)) ? body.observedAt : now.toISOString(),
        createdAt: now, updatedAt: now, attendanceVersion: 3 });
      for (const id of added) stays[id] = { centerId, recordId: body.id, checkedInAt: now, centerBarangayId:center.barangayId };
      tx.set(activeRef, { householdId: body.householdId, ...activeAttendanceFields(stays),
        barangayId, lastAttendanceId: body.id, updatedAt: now });
      tx.update(centerRef, { occupied: occupied + added.length, currentOccupancy: occupied + added.length,
        occupancyCount: occupied + added.length, lastAttendanceId: body.id, updatedAt: now });
      tx.create(db.doc('auditLogs/attendance-' + body.id), auditRecord({ actorId: uid, actorName: String(profile.name ?? 'Official'), actorRole: role,
        actorBarangayId: profile.barangayId ?? null, action: 'evacuation_checkin', targetType: 'evacuationRecord', targetId: body.id,
        details: { centerId, peopleCount: added.length } }));
    }
    // A server-only receipt also makes all-duplicate submissions safe after a later checkout.
    tx.create(receiptRef, { ownerId: uid, fingerprint, result, createdAt: now });
    return result;
  });
}
export function checkoutCenterAttendance(db: Firestore, uid: string, centerId: string, recordId: string, selectedMemberIds?: unknown) {
  if (!validDocumentId(recordId)) fail(400, 'Choose a valid attendance record.');
  if (selectedMemberIds !== undefined && (!Array.isArray(selectedMemberIds) || !selectedMemberIds.length || selectedMemberIds.length > 100 || selectedMemberIds.some(id => !validText(id,150)) || new Set(selectedMemberIds).size !== selectedMemberIds.length)) fail(400, 'Select distinct active household members.');
  return db.runTransaction(async tx => {
    const { center, centerRef, profile, role } = await operator(tx, db, uid, centerId);
    const recordRef = db.doc('evacuationRecords/' + recordId), record = (await tx.get(recordRef)).data();
    if (!record || record.evacuationCenterId !== centerId) fail(404, 'Attendance record not found at this center.');
    const original: string[] = Array.isArray(record!.memberIds) ? record!.memberIds : [];
    const requested = selectedMemberIds as string[] | undefined;
    if (requested?.some(id => !original.includes(id))) fail(400, 'A selected member does not belong to this attendance record.');
    if (record!.status === 'checked_out') return { status: 'already_processed' };
    if (record!.status !== 'checked_in') fail(409, 'This attendance record is not checked in. No changes were made.');
    municipality(record!);
    await barangay(tx, db, record!.barangayId);
    if (!record!.manual) await household(tx, db, record!.householdId);
    const activeRef = db.doc('activeEvacuations/' + record!.householdId), active = (await tx.get(activeRef)).data();
    const { occupied } = totals(center);
    const remaining = original.filter(id => !Object.prototype.hasOwnProperty.call(record!.memberCheckouts || {}, id));
    const members = requested ? remaining.filter(id => requested.includes(id)) : remaining;
    if (!members.length) {
      if (requested?.every(id => Object.prototype.hasOwnProperty.call(record!.memberCheckouts || {}, id))) return { status: 'already_processed' };
      fail(409, 'Attendance totals need reconciliation by an administrator. No changes were made.');
    }
    const existing: string[] = active?.memberIds ?? [];
    const stays = memberStays(active);
    if (!active || !Array.isArray(members) || !Array.isArray(existing)
      || original.length !== record!.peopleCount || new Set(original).size !== original.length
      || new Set(existing).size !== existing.length || !remaining.every(id => existing.includes(id) && stays[id]?.centerId === centerId && (!stays[id].recordId || stays[id].recordId === recordId)) || occupied < members.length) fail(409, 'Attendance totals need reconciliation by an administrator. No changes were made.');
    const now = new Date(), next = occupied - members.length;
    const fullyCheckedOut = members.length === remaining.length;
    writeRecordCheckout(tx, recordRef, record!, members, uid, now, fullyCheckedOut);
    for (const id of members) delete stays[id];
    tx.update(activeRef, { ...activeAttendanceFields(stays), lastAttendanceId: recordId, updatedAt: now });
    tx.update(centerRef, { occupied: next, currentOccupancy: next, occupancyCount: next, lastAttendanceId: recordId, updatedAt: now });
    tx.create(db.collection('auditLogs').doc(), auditRecord({ actorId: uid, actorName: String(profile.name ?? 'Official'), actorRole: role,
      actorBarangayId: profile.barangayId ?? null, action: 'evacuation_checkout', targetType: 'evacuationRecord', targetId: recordId, details: { centerId, peopleCount: members.length, recordIds:[recordId] } }));
    return { status: fullyCheckedOut ? 'checked_out' : 'partially_checked_out', checkedOutCount: members.length };
  });
}
function writeRecordCheckout(tx: Transaction, ref: DocumentReference, record: DocumentData,
  members: string[], uid: string, now: Date, complete: boolean) {
  tx.update(ref, {
    status: complete ? 'checked_out' : 'checked_in',
    memberCheckouts: {
      ...record.memberCheckouts,
      ...Object.fromEntries(members.map(id => [id, { checkedOutAt: now, checkedOutBy: uid }])),
    },
    ...(complete ? { checkedOutAt: now, checkedOutBy: uid } : {}),
    updatedAt: now,
  });
}

const checkoutReviewMessage = 'Household attendance needs administrator review. No changes were made.';
const checkoutChangedMessage = 'Household attendance changed. Review the current members and try again.';

async function householdCheckoutPlan(tx: Transaction, db: Firestore, uid: string, centerId: string,
  householdId: string, actor: Awaited<ReturnType<typeof operator>>) {
  const activeRef = db.doc('activeEvacuations/' + householdId);
  const active = (await tx.get(activeRef)).data();
  if (!active || Array.isArray(active.memberIds) && active.memberIds.length === 0) {
    fail(409, checkoutChangedMessage, 'attendance_changed');
  }
  const ids: unknown = active!.memberIds;
  if ((active!.householdId !== undefined && active!.householdId !== householdId) || !Array.isArray(ids) || ids.length > 100
    || ids.some(id => !validText(id, 150)) || new Set(ids).size !== ids.length) fail(409, checkoutReviewMessage);
  municipality(active!);
  if (active!.barangayId !== undefined) await barangay(tx, db, active!.barangayId);

  const stays = memberStays(active);
  const centerIds = [...new Set(Object.values(stays).map(stay => stay.centerId))];
  if (centerIds.some(id => !validDocumentId(id))) fail(409, checkoutReviewMessage);
  if (!centerIds.includes(centerId)) fail(409, checkoutChangedMessage, 'attendance_changed');
  const centers = new Map(await Promise.all(centerIds.map(async id => {
    const location = id === centerId ? actor : await authorizedCenter(tx, db, id, actor.profile, actor.role);
    const { occupied } = totals(location.center);
    const checkoutCenter = { ...location, occupied, count: 0, lastRecordId: '' };
    return [id, checkoutCenter] as const;
  })));

  // Current stays have immutable record IDs. Resolve the older single-center index only
  // when a legacy stay lacks its record ID.
  const recordIds = [...new Set(Object.values(stays).map(stay => stay.recordId))];
  if (recordIds.some(id => id !== null && !validDocumentId(id))) fail(409, checkoutReviewMessage);
  const snapshots = recordIds.includes(null)
    ? (await tx.get(db.collection('evacuationRecords').where('householdId', '==', householdId)
      .where('status', '==', 'checked_in').limit(101))).docs
    : await Promise.all(recordIds.map(id => tx.get(db.doc('evacuationRecords/' + id))));
  if (snapshots.length > 100) fail(409, checkoutReviewMessage);

  const updates: { ref: DocumentReference; record: DocumentData; members: string[] }[] = [];
  const memberRows = new Map<string, {
    memberId: string; name: string; centerId: string; centerName: string; recordId: string;
  }>();
  for (const snapshot of snapshots) {
    const record = snapshot.data();
    if (!record || record.householdId !== householdId || record.status !== 'checked_in') fail(409, checkoutReviewMessage);
    const location = centers.get(record!.evacuationCenterId);
    const original: string[] = record!.memberIds;
    if (!location || !Array.isArray(original) || original.length !== record!.peopleCount || original.length > 100
      || original.some(id => !validText(id, 150)) || new Set(original).size !== original.length) fail(409, checkoutReviewMessage);
    municipality(record!);
    if (active!.barangayId === undefined || record!.barangayId !== active!.barangayId) await barangay(tx, db, record!.barangayId);
    const remaining = original.filter(id => !Object.prototype.hasOwnProperty.call(record!.memberCheckouts ?? {}, id));
    if (!remaining.length) fail(409, checkoutReviewMessage);
    for (const id of remaining) {
      const stay = stays[id];
      if (memberRows.has(id) || stay?.centerId !== record!.evacuationCenterId
        || (stay.recordId !== null && stay.recordId !== snapshot.id)) fail(409, checkoutReviewMessage);
      memberRows.set(id, {
        memberId: id, name: String(record!.memberNames?.[original.indexOf(id)] ?? id),
        centerId: stay.centerId, centerName: String(location!.center.name ?? stay.centerId), recordId: snapshot.id,
      });
    }
    location!.count += remaining.length;
    location!.lastRecordId = snapshot.id;
    updates.push({ ref: snapshot.ref, record: record!, members: remaining });
  }
  if (memberRows.size !== Object.keys(stays).length
    || [...centers.values()].some(center => center.occupied < center.count)) fail(409, checkoutReviewMessage);
  if (updates.some(({ record }) => !record.manual)) {
    const registered = await household(tx, db, householdId);
    if (registered.id !== householdId) fail(409, checkoutReviewMessage);
    for (const member of registered.data.members) {
      const row = memberRows.get(member.id);
      if (row) row.name = String(member.name ?? row.name);
    }
  }
  const members = [...memberRows.values()].sort((a, b) => a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0);
  const confirmation = createHash('sha256')
    .update(JSON.stringify({ uid, centerId, householdId, members })).digest('hex');
  const preview = {
    householdId, confirmation,
    members: members.map(({ memberId, name, centerId, centerName }) => ({ memberId, name, centerId, centerName })),
  };
  return { activeRef, centers, updates, preview };
}

export function previewHouseholdCheckout(db: Firestore, uid: string, centerId: string, householdId: string) {
  if (!validDocumentId(householdId)) fail(400, 'Choose a valid household.');
  return db.runTransaction(async tx => {
    const actor = await operator(tx, db, uid, centerId);
    return (await householdCheckoutPlan(tx, db, uid, centerId, householdId, actor)).preview;
  });
}

export function checkoutHouseholdAttendance(db: Firestore, uid: string, centerId: string, householdId: string, confirmation: unknown) {
  if (!validDocumentId(householdId)) fail(400, 'Choose a valid household.');
  if (typeof confirmation !== 'string' || !/^[0-9a-f]{64}$/.test(confirmation)) {
    fail(400, 'Review and confirm the household checkout first.');
  }
  return db.runTransaction(async tx => {
    const actor = await operator(tx, db, uid, centerId);
    const auditRef = db.doc('auditLogs/household-checkout-' + confirmation);
    const previous = (await tx.get(auditRef)).data();
    if (previous) {
      if (previous.actorId !== uid || previous.targetId !== householdId || previous.details?.centerId !== centerId
        || previous.action !== 'evacuation_household_checkout') fail(409, checkoutChangedMessage, 'attendance_changed');
      return { status: 'already_processed' as const, checkedOutCount: previous.details.peopleCount as number };
    }
    const { activeRef, centers, updates, preview } = await householdCheckoutPlan(tx, db, uid, centerId, householdId, actor);
    if (preview.confirmation !== confirmation) fail(409, checkoutChangedMessage, 'attendance_changed');

    const now = new Date();
    for (const { ref, record, members } of updates) writeRecordCheckout(tx, ref, record, members, uid, now, true);
    for (const { centerRef, occupied, count, lastRecordId } of centers.values()) {
      const next = occupied - count;
      tx.update(centerRef, { occupied: next, currentOccupancy: next, occupancyCount: next, lastAttendanceId: lastRecordId, updatedAt: now });
    }
    tx.update(activeRef, { ...activeAttendanceFields({}), lastAttendanceId: updates[updates.length - 1].ref.id, updatedAt: now });
    const checkedOutCount = preview.members.length;
    tx.create(auditRef, auditRecord({
      actorId: uid, actorName: String(actor.profile.name ?? 'Official'), actorRole: actor.role,
      actorBarangayId: actor.profile.barangayId ?? null, action: 'evacuation_household_checkout',
      targetType: 'household', targetId: householdId, module: 'Evacuation Centers',
      details: { centerId, peopleCount: checkedOutCount, recordIds: updates.map(({ ref }) => ref.id) },
    }));
    return { status: 'checked_out' as const, checkedOutCount };
  });
}

export async function listCenterAttendance(db: Firestore, uid: string) {
  const profile = (await db.doc('users/' + uid).get()).data();
  if (!profile || profile.disabled || (!isMunicipalityAdmin(profile.role) && normalizeRole(profile.role) !== 'BARANGAY_OFFICIAL')) fail(403, 'Only authorized officials can view attendance.');
  municipality(profile!);
  if (!isMunicipalityAdmin(profile!.role) && !localBarangays.has(canonical(profile!.barangayId))) fail(403, 'The barangay assignment could not be verified.');
  const records = db.collection('evacuationRecords');
  const centers = await db.collection('evacuationCenters').get();
  const permitted = new Map(centers.docs.filter(item => {
    const data = item.data();
    try { municipality(data); return localBarangays.has(canonical(data.barangayId)); } catch { return false; }
  }).map(item => [item.id, item.data()]));
  const assignedCenters = [...permitted].filter(([, center]) =>
    canonical(center.barangayId) === canonical(profile!.barangayId)).map(([id]) => id);
  const snapshots = isMunicipalityAdmin(profile!.role) ? [await records.get()] : await Promise.all([
    records.where('barangayId', '==', profile!.barangayId).get(),
    ...assignedCenters.map(id => records.where('evacuationCenterId', '==', id).get()),
  ]);
  const unique = new Map(snapshots.flatMap(snapshot => snapshot.docs).map(item => [item.id, item]));
  const rows = [...unique.values()].flatMap(item => {
    const data = item.data();
    const checkedOut = String(data.status).toLowerCase() === 'checked_out';
    if (!checkedOut && !isActiveAttendance(data)) return [];
    if (!permitted.has(data.evacuationCenterId) || !localBarangays.has(canonical(data.barangayId))) return [];
    if (!isMunicipalityAdmin(profile!.role) && canonical(data.barangayId) !== canonical(profile!.barangayId)
      && canonical(permitted.get(data.evacuationCenterId)!.barangayId) !== canonical(profile!.barangayId)) return [];
    try { municipality(data); } catch { return []; }
    const millis = (value: any): number | null => {
      const result = value?.toMillis?.() ?? (value instanceof Date ? value.getTime()
        : typeof value === 'string' ? Date.parse(value) : value);
      return typeof result === 'number' && Number.isFinite(result) ? result : null;
    };
    const originalIds: string[]=Array.isArray(data.memberIds) ? data.memberIds : [];
    const memberIds=checkedOut?originalIds:originalIds.filter(id=>!Object.prototype.hasOwnProperty.call(data.memberCheckouts||{},id));
    return [{ id: item.id, householdId: data.householdId, householdName: data.householdName ?? 'Household',
      householdDisplayId: data.householdDisplayId ?? data.householdReference ?? null,
      evacuationCenterId: data.evacuationCenterId, evacuationCenter: checkedOut ? data.evacuationCenter ?? data.centerName ?? permitted.get(data.evacuationCenterId)?.name ?? '' : permitted.get(data.evacuationCenterId)?.name ?? data.evacuationCenter ?? data.centerName ?? '',
      memberIds, memberNames: checkedOut||!data.memberCheckouts ? data.memberNames??[] : memberIds.map(id=>(data.memberNames||[])[originalIds.indexOf(id)]||'Name not recorded'), peopleCount: checkedOut||!data.memberCheckouts?data.peopleCount??0:memberIds.length,
      originalMemberIds: originalIds, originalMemberNames: data.memberNames ?? [], memberCheckouts: Object.fromEntries(Object.entries(data.memberCheckouts ?? {}).map(([id,checkout])=>[id,{checkedOutAt:millis((checkout as any)?.checkedOutAt)}])),
      checkedOutAt: millis(data.checkedOutAt), barangayId: data.barangayId ?? null,
      status: checkedOut ? 'checked_out' : 'checked_in', recordedBy: data.recordedBy ?? null,
      recordedAt: millis(data.observedAt) ?? millis(data.recordedAt) ?? millis(data.createdAt) }];
  });
  const householdIds = [...new Set(rows.filter(row => row.status === 'checked_in').map(row => row.householdId).filter(validDocumentId))];
  const centerNames = new Map([...permitted].map(([id, center]) => [id, String(center.name ?? '')]));
  const rosters = new Map(await Promise.all(householdIds.map(async id => {
    const house=await db.doc('households/' + id).get();
    const completeScope=isMunicipalityAdmin(profile!.role)||canonical(house.data()?.barangayId)===canonical(profile!.barangayId);
    const history=completeScope?[...unique.values()].filter(doc=>doc.data().householdId===id).map(doc=>({...doc.data(),id:doc.id})):
      (await records.where('householdId','==',id).get()).docs.map(doc=>({...doc.data(),id:doc.id}));
    return [id, house.exists ? householdRoster(id, house.data(), history, centerNames) : null] as const;
  })));
  return rows.map(row => ({...row, householdRoster:rosters.get(row.householdId) ?? null}));
}

function clearCenterStays(active: DocumentData) {
  if (!Array.isArray(active.memberIds) || new Set(active.memberIds).size !== active.memberIds.length
    || active.memberIds.some((id: unknown) => !validText(id, 150))) fail(409, checkoutReviewMessage);
  return memberStays(active);
}

async function centerClearPlan(tx: Transaction, db: Firestore, uid: string, centerId: string,
  actor: Awaited<ReturnType<typeof operator>>) {
  const records = await tx.get(db.collection('evacuationRecords')
    .where('evacuationCenterId', '==', centerId).where('status', '==', 'checked_in').limit(401));
  const indexed = await tx.get(db.collection('activeEvacuations').where('centerIds', 'array-contains', centerId).limit(401));
  const legacy = await tx.get(db.collection('activeEvacuations').where('evacuationCenterId', '==', centerId).limit(401));
  if (records.size > 400 || indexed.size > 400 || legacy.size > 400) fail(409, 'This center exceeds the safe transaction size. Check out households separately.');
  const active = new Map<string, { ref: DocumentReference; stays: ReturnType<typeof memberStays>; expected: Set<string> }>();
  const indexedDocs = new Map([...indexed.docs, ...legacy.docs].map(doc => [doc.id, doc]));
  for (const doc of indexedDocs.values()) active.set(doc.id, { ref: doc.ref, stays: clearCenterStays(doc.data()), expected: new Set() });
  const updates: { ref: DocumentReference; record: DocumentData; members: string[] }[] = [];
  const fingerprint: string[][] = [];
  let memberCount = 0;
  for (const snapshot of records.docs) {
    const record = snapshot.data();
    municipality(record);
    if (!validDocumentId(record.householdId) || !Array.isArray(record.memberIds)
      || record.memberIds.length !== record.peopleCount || new Set(record.memberIds).size !== record.memberIds.length) fail(409, checkoutReviewMessage);
    if (!active.has(record.householdId)) {
      const ref = db.doc('activeEvacuations/' + record.householdId);
      const data = (await tx.get(ref)).data();
      if (!data) fail(409, checkoutReviewMessage);
      active.set(record.householdId, { ref, stays: clearCenterStays(data!), expected: new Set() });
    }
    const householdActive = active.get(record.householdId)!;
    const members: string[] = record.memberIds.filter((id: string) => !Object.prototype.hasOwnProperty.call(record.memberCheckouts ?? {}, id));
    if (!members.length) fail(409, checkoutReviewMessage);
    for (const id of members) {
      const stay = householdActive.stays[id];
      if (!validText(id, 150) || !stay || stay.centerId !== centerId || (stay.recordId && stay.recordId !== snapshot.id)
        || householdActive.expected.has(id)) fail(409, checkoutReviewMessage);
      householdActive.expected.add(id);
      fingerprint.push([record.householdId, id, snapshot.id]);
    }
    memberCount += members.length;
    updates.push({ ref: snapshot.ref, record, members });
  }
  for (const item of active.values()) {
    const assigned = Object.keys(item.stays).filter(id => item.stays[id].centerId === centerId);
    if (assigned.length !== item.expected.size || assigned.some(id => !item.expected.has(id))) fail(409, checkoutReviewMessage);
  }
  const { occupied } = totals(actor.center);
  if (occupied !== memberCount) fail(409, 'Center occupancy does not match active attendance. An administrator must reconcile it before clearing.');
  if (updates.length + active.size + 2 > 450) fail(409, 'This center exceeds the safe transaction size. Check out households separately.');
  fingerprint.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const householdCount = [...active.values()].filter(item => item.expected.size > 0).length;
  const confirmation = createHash('sha256').update(JSON.stringify({ uid, centerId, occupied, fingerprint })).digest('hex');
  return { updates, active, preview: { centerId, centerName: String(actor.center.name ?? 'Evacuation Center'), householdCount, memberCount, confirmation } };
}

export function previewClearCenter(db: Firestore, uid: string, centerId: string) {
  return db.runTransaction(async tx => {
    const actor = await operator(tx, db, uid, centerId);
    return (await centerClearPlan(tx, db, uid, centerId, actor)).preview;
  });
}

export function clearEvacuationCenter(db: Firestore, uid: string, centerId: string, confirmation: unknown) {
  if (typeof confirmation !== 'string' || !/^[0-9a-f]{64}$/.test(confirmation)) fail(400, 'Review and confirm the center checkout first.');
  return db.runTransaction(async tx => {
    const actor = await operator(tx, db, uid, centerId);
    const auditRef = db.doc('auditLogs/center-clear-' + confirmation);
    const previous = (await tx.get(auditRef)).data();
    if (previous) {
      if (previous.actorId !== uid || previous.targetId !== centerId || previous.action !== 'evacuation_center_clear') fail(409, checkoutChangedMessage);
      return { status: 'already_processed' as const, checkedOutCount: previous.details.peopleCount, householdCount: previous.details.householdCount };
    }
    const plan = await centerClearPlan(tx, db, uid, centerId, actor);
    if (plan.preview.confirmation !== confirmation) fail(409, 'Center attendance changed. Review the updated totals before clearing.', 'attendance_changed');
    const now = new Date();
    for (const update of plan.updates) writeRecordCheckout(tx, update.ref, update.record, update.members, uid, now, true);
    for (const item of plan.active.values()) {
      if (!item.expected.size) continue;
      const remaining = Object.fromEntries(Object.entries(item.stays).filter(([, stay]) => stay.centerId !== centerId));
      tx.update(item.ref, { ...activeAttendanceFields(remaining), lastAttendanceId: auditRef.id, updatedAt: now });
    }
    tx.update(actor.centerRef, { occupied: 0, currentOccupancy: 0, occupancyCount: 0, lastAttendanceId: auditRef.id, updatedAt: now });
    tx.create(auditRef, auditRecord({ actorId: uid, actorName: String(actor.profile.name ?? 'Official'), actorRole: actor.role,
      actorBarangayId: actor.profile.barangayId ?? null, action: 'evacuation_center_clear', targetType: 'evacuationCenter', targetId: centerId,
      module: 'Evacuation Centers', details: { centerId, householdCount: plan.preview.householdCount, peopleCount: plan.preview.memberCount,
        recordIds: plan.updates.map(update => update.ref.id) } }));
    return { status: 'checked_out' as const, checkedOutCount: plan.preview.memberCount, householdCount: plan.preview.householdCount };
  });
}

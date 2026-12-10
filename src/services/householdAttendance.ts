import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import { cachedFirestoreRead } from './firestoreReadCache';
import { normalizeRole, isMunicipalityAdmin } from './roles';
import { validDocumentId } from './inputValidation';
import { AttendanceError } from './memberAttendance';
import { recordedMillis } from './reportAnalytics';
import { isActiveAttendance } from './evacuationOccupancy';
const databaseScopes=new WeakMap<object,number>();let nextScope=0;
export function householdHistory(db:Firestore,tx:Transaction,id:string,active:any) {
  const load=async()=>(await tx.get(db.collection('evacuationRecords').where('householdId','==',id))).docs.map(doc=>({...doc.data(),id:doc.id}));
  if(active?.attendanceVersion!==3)return load();
  if(!databaseScopes.has(db))databaseScopes.set(db,++nextScope);
  // Every v3 attendance mutation changes this index atomically. Unchanged revisions can
  // reuse history while occupancy and the active index are still read authoritatively.
  const version=createHash('sha256').update(JSON.stringify(active)).digest('hex');
  return cachedFirestoreRead('household-history:'+databaseScopes.get(db)+':'+id+':'+version,load,30_000);
}

export function householdRoster(id: string, household: any, records: any[], centerNames = new Map<string, string>()) {
  const members = (household.members ?? []).map((member: any) => {
    const events = records.filter(record => Array.isArray(record.memberIds) && record.memberIds.includes(member.id)
      && (isActiveAttendance(record) || String(record.status).toLowerCase() === 'checked_out')).map(record => {
      const checkout = record.memberCheckouts?.[member.id];
      const checkedOutAt = recordedMillis(checkout?.checkedOutAt ?? record.checkedOutAt);
      const checkedInAt = recordedMillis(record.observedAt ?? record.recordedAt ?? record.checkedInAt ?? record.createdAt);
      const active = isActiveAttendance(record) && !checkout;
      const savedName = record.evacuationCenter || record.centerName;
      const registeredName = centerNames.get(record.evacuationCenterId);
      return { recordId: record.id, centerId: record.evacuationCenterId,
        centerName: (active ? registeredName || savedName : savedName || registeredName) || 'Center name not recorded',
        checkedInAt, checkedOutAt, checkedOut:Boolean(checkout)||String(record.status).toLowerCase()==='checked_out', active };
    }).sort((a, b) => Math.max(b.checkedInAt ?? 0, b.checkedOutAt ?? 0) - Math.max(a.checkedInAt ?? 0, a.checkedOutAt ?? 0));
    const active = events.filter(event => event.active), latest = active[0] ?? events[0];
    return { id: member.id, name: member.name, relationship: member.relationship ?? 'Household member',
      status: active.length ? 'Checked In' : events.some(event => event.checkedOut) ? 'Checked Out' : 'Not Checked In',
      centerId: latest?.centerId ?? null, centerName: latest?.centerName ?? null,
      checkedInAt: latest?.checkedInAt ?? null, checkedOutAt: active.length ? null : latest?.checkedOutAt ?? null,
      requiresReview: active.length > 1, history: events };
  });
  return { id, name: household.name ?? household.householdName ?? 'Household', head: household.head ?? household.householdHead ?? '',
    displayId: household.displayId ?? null, barangayId: household.barangayId ?? null, totalMembers: members.length,
    checkedInCount: members.filter((member: any) => member.status === 'Checked In').length, members };
}
export function loadHouseholdAttendance(db: Firestore, uid: string, id: string) {
  if (!validDocumentId(id)) throw new AttendanceError(400, 'Invalid household ID.');
  return db.runTransaction(async transaction => {
    const profile = (await transaction.get(db.doc('users/' + uid))).data();
    const document = await transaction.get(db.doc('households/' + id));
    const household = document.data();
    if (!profile || profile.disabled === true) throw new AttendanceError(403, 'This account cannot view attendance.');
    if (!household) throw new AttendanceError(404, 'Household not found.');
    for (const data of [profile,household]) for (const field of ['municipalityId','lguId','municipality']) {
      if(data[field]!=null&&!['balagtas','balagtasbulacan'].includes(String(data[field]).toLowerCase().replace(/[^a-z]/g,'')))throw new AttendanceError(403,'This household is outside the configured municipality.');
    }
    const role = normalizeRole(profile.role);
    const member = profile.householdId === id && (household.createdBy === uid || household.memberUids?.includes(uid) || household.members?.some((item: any) => item.userId === uid));
    if (!isMunicipalityAdmin(role) && !(role === 'RESIDENT' && member)) throw new AttendanceError(403, 'Only household members and municipality administrators can view this household attendance.');
    const records = await transaction.get(db.collection('evacuationRecords').where('householdId', '==', id));
    const history = records.docs.map(doc => ({ ...doc.data(), id: doc.id }));
    const centerIds = [...new Set(records.docs.map(doc => doc.data().evacuationCenterId).filter(validDocumentId))];
    const centers = await Promise.all(centerIds.map(centerId => transaction.get(db.doc('evacuationCenters/' + centerId))));
    const centerNames = new Map(centers.filter(center => center.exists).map(center => [center.id, String(center.data()?.name ?? '')]));
    return householdRoster(id, household, history, centerNames);
  });
}

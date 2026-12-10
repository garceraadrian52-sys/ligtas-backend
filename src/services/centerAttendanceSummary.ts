import { recordedMillis } from './reportAnalytics';
import type { Firestore } from 'firebase-admin/firestore';
import { isMunicipalityAdmin } from './roles';
import { validDocumentId } from './inputValidation';
import { householdRoster, householdHistory } from './householdAttendance';
import { activeRecordMembers, centerOccupancy, isActiveAttendance, occupancySnapshot } from './evacuationOccupancy';
type Row=Record<string,any>;
export function summarizeCenterAttendance(center:Row, records:Row[], activeHouseholds:Row[]) {
 const { occupancy, reconciliation } = centerOccupancy(center, records, activeHouseholds);
 const activeRecords=records.filter(isActiveAttendance);
 const rows=activeRecords.map(row=>{
   const original=Array.isArray(row.memberIds)?row.memberIds:[];
   const ids=[...new Set(activeRecordMembers(row))];
   return {id:row.id,householdId:row.householdId||null,household:row.householdName||'Household name not recorded',householdDisplayId:row.householdDisplayId||null,
    peopleCount:ids.length,checkedInAt:row.recordedAt||row.checkedInAt||row.createdAt||null,recordedByName:row.recordedByName||null,
    members:ids.map(id=>({id,name:row.memberNames?.[original.indexOf(id)]||'Name not recorded',relationship:row.memberRelationships?.[original.indexOf(id)]||null}))};
 });
 rows.sort((a,b)=>(recordedMillis(b.checkedInAt)??-Infinity)-(recordedMillis(a.checkedInAt)??-Infinity));
 const checkoutHistory=records.flatMap(row=>(Array.isArray(row.memberIds)?row.memberIds:[]).flatMap((memberId:string,index:number)=>{
   const checkout=row.memberCheckouts?.[memberId];
   if(!checkout&&row.status!=='checked_out')return [];
   return [{recordId:row.id,householdId:row.householdId,household:row.householdName||'Household name not recorded',memberId,name:row.memberNames?.[index]||'Name not recorded',centerName:row.evacuationCenter||center.name||'Center name not recorded',checkedInAt:recordedMillis(row.recordedAt??row.checkedInAt??row.createdAt),checkedOutAt:recordedMillis(checkout?.checkedOutAt??row.checkedOutAt)}];
 })).sort((a,b)=>(b.checkedOutAt??0)-(a.checkedOutAt??0));
 return {records:rows,checkoutHistory,center,occupancy,activeOccupancy:occupancy.confirmed,
   reconciliation:{...reconciliation,recordCount:rows.length},checkedAt:new Date()};
}
export async function loadCenterAttendanceSummary(db:Firestore,actor:{role:string;barangayId:string|null},id:string) {
 if(!validDocumentId(id))throw Object.assign(new Error('Invalid center ID.'),{status:400});
 return db.runTransaction(async tx=>{
  const center=await tx.get(db.doc('evacuationCenters/'+id));
  if(!center.exists)throw Object.assign(new Error('Evacuation center not found.'),{status:404});
  const data=center.data()!;
  if(!isMunicipalityAdmin(actor.role)&&(actor.role!=='BARANGAY_OFFICIAL'||!actor.barangayId||actor.barangayId!==data.barangayId))throw Object.assign(new Error('This center is outside your assigned barangay.'),{status:403});
  const [records,catalog]=await Promise.all([
    tx.get(db.collection('evacuationRecords').where('evacuationCenterId','==',id)), occupancySnapshot(db, tx),
  ]);
  const active=catalog.evidence[2].docs.filter(doc=>{
    const row=doc.data();
    return row.evacuationCenterId===id || (Array.isArray(row.centerIds) && row.centerIds.includes(id));
  });
  const summary=summarizeCenterAttendance({...data,id:center.id},records.docs.map(doc=>({...doc.data(),id:doc.id})),active.map(doc=>({id:doc.id,...doc.data()})));
  const entry=catalog.centers.find(item=>item.center.id===id);
  if(entry?.occupancy.state==='review_required' && entry.occupancy.confirmed===null) {
    summary.occupancy=entry.occupancy;
    summary.activeOccupancy=entry.occupancy.confirmed;
    summary.reconciliation.state=entry.reconciliation.state;
  }
  const ids=[...new Set(summary.records.map(row=>row.householdId).filter(validDocumentId))];
  const households=await Promise.all(ids.map(householdId=>tx.get(db.doc('households/'+householdId))));
  const labels=new Map(households.filter(doc=>doc.exists).map(doc=>[doc.id,doc.data()?.displayId]));
  summary.records.forEach(row=>{const label=labels.get(row.householdId);if(typeof label==='string'&&/^HH-\d+$/i.test(label))row.householdDisplayId=label;});
  const centerNames = new Map(catalog.centers.map(({center}) => [center.id, String(center.name ?? '')]));
  const rosters=await Promise.all(households.filter(doc=>doc.exists).map(async household=>{
    const index=active.find(doc=>doc.id===household.id)?.data();
    const history=await householdHistory(db,tx,household.id,index);
    return householdRoster(household.id,household.data(),history,centerNames);
  }));
  return {...summary,households:rosters};
 }, { readOnly: true });
}

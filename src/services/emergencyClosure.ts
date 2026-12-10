import { createHash } from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { alertLifecycle } from './alertLifecycle';
import { logActionInTransaction, auditActor } from './auditLog';
import { validDocumentId } from './inputValidation';
import { isMunicipalityAdmin } from './roles';
import { occupancySnapshot } from './evacuationOccupancy';

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }); };
async function snapshot(db: Firestore, tx: Transaction) {
  const [mode, reports, alerts, attendance] = await Promise.all([
    tx.get(db.doc('systemSettings/emergencyMode')), tx.get(db.collection('reports').where('type','==','flood')),
    tx.get(db.collection('alerts').where('status','in',['Published','published','Active','active','Monitoring','monitoring'])),
    occupancySnapshot(db, tx),
  ]);
  const current = mode.data() ?? {};
  const activeReports = reports.docs.filter(doc => !['resolved','rejected','denied','cancelled','deactivated'].includes(String(doc.data().status ?? '').trim().toLowerCase()));
  const activeAlerts = alerts.docs.filter(doc => alertLifecycle(doc.data()) === 'published');
  // Review tokens fence changes between the displayed summary and confirmation, without extra documents.
  const reviewToken = createHash('sha256').update(JSON.stringify([mode.data(),...([reports,alerts,...attendance.evidence].map(result => result.docs.map(doc => [doc.id,doc.data()]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))))] )).digest('hex');
  return { current, activeAlerts, summary: {
    active: current.active === true, revision: Number.isSafeInteger(current.revision) ? current.revision : 0, reviewToken,
    activeFloodReports: activeReports.length, activeAlertCount: activeAlerts.length, checkedInMembers: attendance.checkedInMembers,
    alerts: activeAlerts.map(doc => ({id:doc.id,title:String(doc.data().title ?? 'Alert'),displayId:doc.data().displayId ?? null})),
    centers: attendance.centers.map(({ center, occupancy, reconciliation }) => ({
      id: center.id, name: String(center.name ?? 'Evacuation center'), savedOccupancy: reconciliation.savedOccupancy,
      checkedInMembers: reconciliation.recordedMembers, confirmedOccupancy: occupancy.confirmed, available: occupancy.available,
      occupancyState: occupancy.state,
    })),
  }};
}
export function emergencyOperationsSummary(db: Firestore) {
  return db.runTransaction(async tx => (await snapshot(db,tx)).summary, { readOnly: true });
}
export function endEmergencyOperations(db: Firestore, actor: {uid:string;name:string;role:string;barangayId?:string|null}, body: any) {
  if (!isMunicipalityAdmin(actor.role)) fail(403,'Only municipality administrators can end emergency operations.');
  if (!Number.isSafeInteger(body?.expectedRevision) || typeof body?.reviewToken !== 'string' || !/^[a-f0-9]{64}$/.test(body.reviewToken)
    || !Array.isArray(body.alertIds) || body.alertIds.length > 100 || new Set(body.alertIds).size !== body.alertIds.length || body.alertIds.some((id: unknown) => !validDocumentId(id))) fail(400,'Review emergency operations and choose valid alerts before confirming.');
  return db.runTransaction(async tx => {
    const state = await snapshot(db,tx);
    if (!state.summary.active) return {...state.current,active:false,alreadyEnded:true};
    if (state.summary.revision !== body.expectedRevision || state.summary.reviewToken !== body.reviewToken) fail(409,'Emergency operations changed. Review the latest summary before ending the emergency.');
    const alerts = state.activeAlerts.filter(doc => body.alertIds.includes(doc.id));
    if (alerts.length !== body.alertIds.length) fail(409,'A selected alert is no longer active. Review the latest summary.');
    const now = new Date(), reason = 'Emergency operations ended after administrator review.';
    for (const doc of alerts) {
      tx.update(doc.ref,{status:'deactivated',deactivatedAt:now,deactivatedBy:actor.uid,deactivatedByName:actor.name,deactivationReason:reason,updatedAt:now,revision:(doc.data().revision ?? 0)+1});
      logActionInTransaction(tx,{...auditActor(actor),action:'alert_deactivated',targetType:'alert',targetId:doc.id,details:{previousStatus:doc.data().status,status:'deactivated',reason}});
    }
    const next = {...state.current,active:false,revision:state.summary.revision+1,changedBy:actor.uid,changedAt:now,endedAt:now};
    tx.set(db.doc('systemSettings/emergencyMode'),next,{merge:true});
    logActionInTransaction(tx,{...auditActor(actor),action:'emergency_operations_ended',targetType:'emergencyMode',targetId:'emergencyMode',details:{active:false,revision:next.revision,count:alerts.length,peopleCount:state.summary.checkedInMembers}});
    return next;
  });
}

import { loadCenterAttendanceSummary } from '../services/centerAttendanceSummary';
import { invalidateOccupancy, readCenterOccupancies } from '../services/evacuationOccupancy';
import { createHash } from 'node:crypto';
import { resolveReportBarangay, ReportLocationError } from '../services/reportBarangay';
import { Router } from 'express';
import { db } from '../config/firebaseAdmin';
import { requireAuth, requireOfficial, type AuthenticatedRequest } from '../middleware/auth';
import { isMunicipalityAdmin } from '../services/roles';

import { validDocumentId, validText } from '../services/inputValidation';
import { respondToFirestoreResourceExhausted } from '../services/firestoreErrors';
import { allocateDisplayId } from '../services/recordDisplayIds';
import { logActionInTransaction } from '../services/auditLog';
import { invalidateFirestoreReadCache } from '../services/firestoreReadCache';
import {
  AttendanceError, attendanceHousehold, recordAttendance, checkoutCenterAttendance, listCenterAttendance,
  previewHouseholdCheckout, checkoutHouseholdAttendance, previewClearCenter, clearEvacuationCenter,
} from '../services/evacuationAttendance';
const router = Router();
router.use(requireAuth);
router.get('/occupancy', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ data: await readCenterOccupancies(db) }); }
  catch (error) {
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(503).json({ error: 'Occupancy could not be confirmed.' });
  }
});
router.use(requireOfficial);

async function attendanceOperation(res: any, run: () => Promise<unknown>) {
  try { res.json({ data: await run() }); }
  catch (error) {
    if (error instanceof AttendanceError) return res.status(error.status).json({ error: error.message, code: error.code });
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(503).json({ error: 'Attendance could not be synchronized. Your saved record can be retried.', code: 'unavailable' });
  }
}
router.get('/attendance', (req: AuthenticatedRequest, res) =>
  attendanceOperation(res, () => listCenterAttendance(db, req.user!.uid)));
router.post('/:id/household', (req: AuthenticatedRequest, res) =>
  attendanceOperation(res, () => attendanceHousehold(db, req.user!.uid, String(req.params.id), req.body?.reference)));
router.post('/:id/attendance', (req: AuthenticatedRequest, res) =>
  attendanceOperation(res, async () => {
    const result = await recordAttendance(db, req.user!.uid, String(req.params.id), req.body);
    invalidateOccupancy();
    return result;
  }));
router.get('/:id/attendance/households/:householdId/checkout', (req: AuthenticatedRequest, res) => {
  res.set('Cache-Control', 'no-store');
  return attendanceOperation(res, () => previewHouseholdCheckout(db, req.user!.uid, String(req.params.id), String(req.params.householdId)));
});
router.post('/:id/attendance/households/:householdId/checkout', (req: AuthenticatedRequest, res) =>
  attendanceOperation(res, async () => {
    const data = await checkoutHouseholdAttendance(db, req.user!.uid, String(req.params.id), String(req.params.householdId), req.body?.confirmation);
    if (data.status === 'checked_out') {
      invalidateFirestoreReadCache('auditLogs:');
      invalidateOccupancy();
    }
    return data;
  }));
router.get('/:id/attendance/clear', (req: AuthenticatedRequest, res) => {
  res.set('Cache-Control', 'no-store');
  return attendanceOperation(res, () => previewClearCenter(db, req.user!.uid, String(req.params.id)));
});
router.post('/:id/attendance/clear', (req: AuthenticatedRequest, res) => attendanceOperation(res, async () => {
  const result = await clearEvacuationCenter(db, req.user!.uid, String(req.params.id), req.body?.confirmation);
  invalidateFirestoreReadCache('auditLogs:');
  return result;
}));
router.post('/:id/attendance/:recordId/checkout', (req: AuthenticatedRequest, res) =>
  attendanceOperation(res, async () => {
    const result = await checkoutCenterAttendance(db, req.user!.uid, String(req.params.id), String(req.params.recordId), req.body?.memberIds);
    if (result.status !== 'already_processed') invalidateOccupancy();
    return result;
  }));

function timestampVersion(value: any): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? timestampVersion(value.getTime()) : 'invalid-date';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'invalid-number';
    const seconds = Math.floor(value / 1000);
    return `${seconds}:${(value - seconds * 1000) * 1_000_000}`;
  }
  if (typeof value === 'string') {
    const milliseconds = Date.parse(value);
    return Number.isFinite(milliseconds) ? timestampVersion(milliseconds) : `invalid-string:${value}`;
  }
  if (typeof value.toDate === 'function') return timestampVersion(value.toDate());
  const seconds = value.seconds ?? value._seconds;
  const nanoseconds = value.nanoseconds ?? value._nanoseconds;
  if (Number.isInteger(seconds) && Number.isInteger(nanoseconds)) return `${seconds}:${nanoseconds}`;
  return `opaque:${JSON.stringify(value)}`;
}

function updateError(message: string, statusCode: number) {
  return Object.assign(new Error(message), { statusCode });
}

// GET /evacuation-centers
router.get('/', async (req: AuthenticatedRequest, res) => {
  try {
    const centersRef = db.collection('evacuationCenters');
    const query = isMunicipalityAdmin(req.user!.role)
      ? centersRef
      : centersRef.where('barangayId', '==', req.user!.barangayId);

    const [snapshot, occupancy] = await Promise.all([query.get(), readCenterOccupancies(db).catch(() => [])]);
    const catalog = new Map(occupancy.map(({ id, ...status }) => [id, status]));
    const centers = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id,
      occupancySummary: catalog.get(doc.id) ?? { confirmed: null, available: null, state: 'unknown' } }));
    res.json({ data: centers });
  } catch (error) {
    console.error('List evacuation centers failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to load evacuation centers.' });
  }
});

// GET /evacuation-centers/:id/occupants — live, checked-in household members.
router.get('/:id/occupants', async (req: AuthenticatedRequest, res) => {
  if(req.query.summary==='1') {
    res.set('Cache-Control','no-store');
    try {return res.json({data:await loadCenterAttendanceSummary(db,req.user!,String(req.params.id))});}
    catch(error:any){return res.status(error.status||503).json({error:error.status?error.message:'Active evacuee records are temporarily unavailable.'});}
  }
  try {
    const center = await db.doc(`evacuationCenters/${req.params.id}`).get();
    if (!center.exists) return res.status(404).json({ error: 'Evacuation center not found.' });
    const centerData = center.data()!;
    if (!isMunicipalityAdmin(req.user!.role) && centerData.barangayId !== req.user!.barangayId) {
      return res.status(403).json({ error: 'This center belongs to another barangay.' });
    }
    const records = await db.collection('evacuationRecords')
      .where('evacuationCenterId', '==', req.params.id).get();
    const activeRecords = records.docs.filter((record) => record.data().status !== 'checked_out');
    const householdIds = [...new Set(activeRecords
      .map(record => String(record.data().householdId ?? ''))
      .filter(id => /^H-[A-Z0-9-]{5,36}$/i.test(id)))];
    const householdSnapshots = await Promise.all(householdIds.map(id => db.doc(`households/${id}`).get()));
    const householdDisplayIds = new Map(householdSnapshots
      .filter(snapshot => snapshot.exists)
      .map(snapshot => [snapshot.id, snapshot.data()?.displayId]));
    const households = activeRecords.map((record) => {
      const data = record.data();
      const names: string[] = Array.isArray(data.memberNames) ? data.memberNames : [];
      const relationships: string[] = Array.isArray(data.memberRelationships) ? data.memberRelationships : [];
      const rawDisplayId = householdDisplayIds.get(String(data.householdId ?? ''));
      return {
        id: record.id,
        household: data.householdName || 'Household',
        householdDisplayId: typeof rawDisplayId === 'string' && /^HH-\d{5,}$/i.test(rawDisplayId) ? rawDisplayId.toUpperCase() : null,
        members: (Array.isArray(data.memberIds) ? data.memberIds : []).map((id: string, index: number) => ({
          name: names[index] || id,
          relationship: relationships[index] || 'Household member',
        })),
      };
    });
    res.json({ data: households });
  } catch (error) {
    console.error('List evacuation occupants failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to load current occupants.' });
  }
});

router.get('/location-barangay', (req, res) => {
 try { res.json({data:resolveReportBarangay(Number(req.query.latitude),Number(req.query.longitude))}); }
 catch (error) { res.status(400).json({error:'Select an unambiguous location inside a Balagtas barangay.'}); }
});
// POST /evacuation-centers — LGU_ADMIN lang
router.post('/', async (req: AuthenticatedRequest, res) => {
  if (!isMunicipalityAdmin(req.user!.role)) {
    return res.status(403).json({ error: 'Only municipality administrators can register evacuation centers.' });
  }

  const { name, barangayId, capacity, address, latitude, longitude, facilities, contactPerson, contactNumber, availability = 'Available' } = req.body ?? {};
  if (!validText(name, 200) || !validText(barangayId, 1500) || capacity === undefined) {
    return res.status(400).json({ error: 'name, barangayId, and capacity are required.' });
  }

  if ([address, contactPerson, contactNumber].some(value => value != null && (typeof value !== 'string' || value.length > 500))) return res.status(400).json({ error: 'Address and contact fields must be text of at most 500 characters.' });
  if (!['Available','Unavailable'].includes(availability)) return res.status(400).json({error:'Select Available or Unavailable.'});
  if (!['number','string'].includes(typeof capacity) || !Number.isSafeInteger(Number(capacity)) || Number(capacity)<=0) return res.status(400).json({error:'Maximum capacity must be a positive whole number.'});
  if (!validText(address,500)) return res.status(400).json({error:'Location is required.'});
  if (contactNumber && !/^(09[0-9]{9}|\+639[0-9]{9})$/.test(contactNumber)) return res.status(400).json({error:'Enter a valid Philippine mobile number.'});
  let area;
  try { area=resolveReportBarangay(latitude,longitude); }
  catch(error) { return res.status(400).json({error:'Select a valid map location inside a Balagtas barangay.'}); }
  if (area.id!==barangayId) return res.status(400).json({error:'Barangay does not match the selected map location.'});
  try {
    if (!(await db.doc('barangays/' + barangayId).get()).exists) return res.status(400).json({error: 'Barangay does not exist.'});
    const now = new Date();
    const centerData = {
      name: String(name).trim(),
      barangayId,
      address: address ?? null,
      latitude: latitude ?? null,
      longitude: longitude ?? null,
      capacity: Number(capacity),
      maxCapacity: Number(capacity),
      occupied: 0,
      currentOccupancy: 0,
      facilities: Array.isArray(facilities) ? facilities.filter(value => typeof value === 'string') : [],
      contactPerson: typeof contactPerson === 'string' ? contactPerson : null,
      contactNumber: typeof contactNumber === 'string' ? contactNumber : null,
      occupancyCount: 0,
      status: availability === 'Available' ? 'OPEN' : 'INACTIVE',
      createdBy: req.user!.uid,
      createdAt: now,
      updatedAt: now,
    };
    const docRef = db.collection('evacuationCenters').doc();
    const displayId = await db.runTransaction(async (transaction) => {
      const normalizedName=String(name).trim().replace(/\s+/g,' ').toLowerCase();
      const lock=db.doc('centerRegistrations/'+createHash('sha256').update(barangayId+':'+normalizedName).digest('hex'));
      const claimed=await transaction.get(lock);
      const existing=await transaction.get(db.collection('evacuationCenters').where('barangayId','==',barangayId));
      if (claimed.exists || existing.docs.some(doc=>{
        const data=doc.data();
        return String(data.name || data.centerName || '').trim().replace(/\s+/g,' ').toLowerCase()===normalizedName || (typeof data.latitude==='number' && typeof data.longitude==='number' && Math.hypot((data.latitude-latitude)*111000,(data.longitude-longitude)*107000)<10);
      })) throw Object.assign(new Error('This evacuation center is already registered.'),{status:409});
      const displayId = await allocateDisplayId(transaction, db, 'evacuationCenters');
      transaction.create(lock,{centerId:docRef.id,createdAt:now});
      transaction.create(docRef, { ...centerData, displayId });
      logActionInTransaction(transaction,{actorId:req.user!.uid,actorName:req.user!.name,actorRole:req.user!.role,actorBarangayId:req.user!.barangayId,action:'evacuation_center_created',targetType:'evacuationCenter',targetId:docRef.id,details:{displayId,capacity:centerData.capacity}});
      return displayId;
    });
    invalidateFirestoreReadCache('auditLogs:');
    invalidateOccupancy();
    res.status(201).json({ data: { id: docRef.id, ...centerData, displayId } });
  } catch (error: any) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    console.error('Create evacuation center failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to register evacuation center.' });
  }
});

// Center management is audited and validated here for municipality administrators.
router.patch('/:id', async (req: AuthenticatedRequest, res) => {
  if (!isMunicipalityAdmin(req.user!.role)) {
    return res.status(403).json({ error: 'Only municipality administrators can edit evacuation center details.' });
  }
  const centerId = req.params.id;
  if (!validDocumentId(centerId)) return res.status(400).json({ error: 'Invalid evacuation center ID.' });

  const body = req.body ?? {};
  if (!Object.prototype.hasOwnProperty.call(body, 'expectedUpdatedAt')) {
    return res.status(400).json({ error: 'Refresh the evacuation center before saving your changes.' });
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  const barangayId = body.barangayId;
  const capacity = typeof body.capacity === 'number' || typeof body.capacity === 'string' ? Number(body.capacity) : NaN;
  const latitude = body.latitude === null || body.latitude === '' ? null : Number(body.latitude);
  const longitude = body.longitude === null || body.longitude === '' ? null : Number(body.longitude);
  const contactPerson = typeof body.contactPerson === 'string' ? body.contactPerson.trim() : '';
  const contactNumber = typeof body.contactNumber === 'string' ? body.contactNumber.trim() : '';
  const status = String(body.status ?? '').trim().toUpperCase();
  const deactivationReason = typeof body.deactivationReason === 'string' ? body.deactivationReason.trim() : '';
  const facilities = body.facilities;

  if (!validText(name, 200) || !validText(address, 500) || !validDocumentId(barangayId)) {
    return res.status(400).json({ error: 'Enter a center name, complete address, and valid barangay.' });
  }
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    return res.status(400).json({ error: 'Capacity must be a positive whole number.' });
  }
  const hasLatitude = latitude !== null && Number.isFinite(latitude) && Math.abs(latitude) <= 90;
  const hasLongitude = longitude !== null && Number.isFinite(longitude) && Math.abs(longitude) <= 180;
  if ((latitude !== null && !hasLatitude) || (longitude !== null && !hasLongitude) || (hasLatitude !== hasLongitude)) {
    return res.status(400).json({ error: 'Enter valid latitude and longitude together, or leave both blank.' });
  }
  if (status !== 'OPEN' && status !== 'CLOSED') {
    return res.status(400).json({ error: 'Choose Open or Closed. Full availability is calculated from occupancy.' });
  }
  if (deactivationReason.length > 1500) return res.status(400).json({ error: 'Deactivation reason must be at most 1500 characters.' });
  if ([contactPerson, contactNumber].some(value => value.length > 500)) {
    return res.status(400).json({ error: 'Contact fields must be at most 500 characters.' });
  }
  if (!Array.isArray(facilities) || facilities.length > 50 || facilities.some(value => typeof value !== 'string' || value.trim().length > 100)) {
    return res.status(400).json({ error: 'Choose valid center facilities.' });
  }

  try {
    if (!(await db.doc(`barangays/${barangayId}`).get()).exists) {
      return res.status(400).json({ error: 'Barangay does not exist.' });
    }

    const centerRef = db.doc(`evacuationCenters/${centerId}`);
    const result = await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(centerRef);
      if (!snapshot.exists) throw updateError('Evacuation center not found.', 404);
      const current = snapshot.data()!;
      if (timestampVersion(current.updatedAt) !== timestampVersion(body.expectedUpdatedAt)) {
        throw updateError('This center changed after you opened it. Refresh the details and review the latest values before saving.', 409);
      }

      const occupied = Number(current.occupied ?? current.currentOccupancy ?? current.occupancyCount ?? 0);
      if (!Number.isSafeInteger(occupied) || occupied < 0) {
        throw updateError('Current occupancy needs reconciliation before this center can be edited.', 409);
      }
      if (capacity < occupied) {
        throw updateError(`Capacity cannot be lower than the ${occupied} people currently checked in.`, 409);
      }
      const currentOperationalStatus = ['CLOSED', 'DEACTIVATED', 'INACTIVE', 'UNAVAILABLE', 'MAINTENANCE'].includes(String(current.status ?? 'OPEN').toUpperCase()) ? 'CLOSED' : 'OPEN';
      if (status === 'CLOSED' && currentOperationalStatus !== 'CLOSED') {
        if (!deactivationReason) throw updateError('Enter a reason for deactivating this center.', 400);
        const records = await transaction.get(db.collection('evacuationRecords').where('evacuationCenterId', '==', centerId));
        if (occupied > 0 || records.docs.some(record => record.data().status !== 'checked_out')) {
          throw updateError('Check out or transfer all current evacuees before deactivating this center.', 409);
        }
      }

      const before = {
        name: String(current.name ?? current.centerName ?? ''),
        address: String(current.address ?? current.location ?? ''),
        barangayId: String(current.barangayId ?? ''),
        latitude: current.latitude ?? current.coordinates?.latitude ?? null,
        longitude: current.longitude ?? current.coordinates?.longitude ?? null,
        capacity: Number(current.capacity ?? current.maxCapacity ?? 0),
        facilities: Array.isArray(current.facilities) ? current.facilities : [],
        contactPerson: String(current.contactPerson ?? ''),
        contactNumber: String(current.contactNumber ?? ''),
        status: currentOperationalStatus,
      };
      const after = {
        name,
        address,
        barangayId,
        latitude,
        longitude,
        capacity,
        facilities: [...new Set(facilities.map((value: string) => value.trim()).filter(Boolean))],
        contactPerson,
        contactNumber,
        status,
      };
      const changedFields = Object.keys(after).filter(key => JSON.stringify(before[key as keyof typeof before]) !== JSON.stringify(after[key as keyof typeof after]));
      if (!changedFields.length) return { center: { id: snapshot.id, ...current }, changed: false };

      const updatedAt = new Date();
      const updates = {
        ...after,
        maxCapacity: capacity,
        updatedAt,
        ...(status === 'CLOSED' && currentOperationalStatus !== 'CLOSED' ? {
          deactivationReason,
          deactivatedAt: updatedAt,
          deactivatedBy: req.user!.uid,
        } : {}),
        ...(status === 'OPEN' && currentOperationalStatus === 'CLOSED' ? {
          reactivatedAt: updatedAt,
          reactivatedBy: req.user!.uid,
        } : {}),
      };
      transaction.update(centerRef, updates);

      const redactedFields = changedFields.filter(field => field === 'contactPerson' || field === 'contactNumber');
      const isRedacted = (field: string) => redactedFields.some(redactedField => redactedField === field);
      const auditBefore = Object.fromEntries(changedFields.map(field => [field, isRedacted(field) ? '[redacted]' : before[field as keyof typeof before]]));
      const auditAfter = Object.fromEntries(changedFields.map(field => [field, isRedacted(field) ? '[redacted]' : after[field as keyof typeof after]]));
      logActionInTransaction(transaction, {
        actorId: req.user!.uid,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        actorEmail: req.user!.email, actorBarangayId: req.user!.barangayId,
        action: status !== currentOperationalStatus ? (status === 'CLOSED' ? 'evacuation_center_deactivated' : 'evacuation_center_reactivated') : 'evacuation_center_updated',
        targetType: 'evacuationCenter',
        targetId: centerId,
        details: { displayId: current.displayId ?? null, changedFields, redactedFields, before: auditBefore, after: auditAfter, ...(status === 'CLOSED' && currentOperationalStatus !== 'CLOSED' ? { reason: deactivationReason } : {}) },
      });
      return { center: { id: snapshot.id, ...current, ...updates }, changed: true };
    });

    if (result.changed) invalidateFirestoreReadCache('auditLogs:');
    invalidateOccupancy();
    res.json({ data: result.center });
  } catch (error: any) {
    if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message });
    console.error('Update evacuation center failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to update evacuation center.' });
  }
});

export default router;

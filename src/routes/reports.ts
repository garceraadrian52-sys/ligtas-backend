import { changeReportIncident, IncidentError, suggestRelatedReports } from '../services/reportIncidents';
import { Router } from 'express';
import { submitLocatedReport, ReportSubmissionError } from '../services/reportSubmission';
import { db } from '../config/firebaseAdmin';
import { requireAuth, requireOfficial, type AuthenticatedRequest } from '../middleware/auth';
import { isMunicipalityAdmin } from '../services/roles';
import { logAction, logActionInTransaction, auditActor } from '../services/auditLog';
import { invalidateFirestoreReadCache } from '../services/firestoreReadCache';
import { invalidateReportReads, listPendingReports, listReports } from '../services/reportReads';
import { isActiveVerifiedReport, reportStatus } from '../services/reportAnalytics';
import { respondToFirestoreResourceExhausted } from '../services/firestoreErrors';

import { validText, validDocumentId, validCoordinatePair } from '../services/inputValidation';
import { allocateDisplayId } from '../services/recordDisplayIds';
import { canReviewIncident, correctedReviewRouting, reportJurisdiction, reportReviewAssignment, resolveReportBarangay, ReportLocationError } from '../services/reportBarangay';
const router = Router();
router.param('id', (_req, res, next, id) => { if (!validDocumentId(id)) { res.status(400).json({ error: 'Invalid report ID.' }); return; } next(); });
router.post('/submit', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const data = await submitLocatedReport(db, req.user!.uid, req.body);
    if (!data.duplicate) {
      invalidateReportReads();
      invalidateFirestoreReadCache('auditLogs:');
    }
    res.status(data.duplicate ? 200 : 201).json({ data });
  } catch (error) {
    if (error instanceof ReportSubmissionError) { res.status(error.status).json({ error: error.message }); return; }
    if (respondToFirestoreResourceExhausted(res, error)) return;
    console.error('Submit located report failed:', error);
    res.status(503).json({ error: 'Report submission is temporarily unavailable. Your report remains saved for retry.' });
  }
});
// Native review actions require a BO profile. Browser requests also carry an
// Origin or fetch metadata header, which prevents older dashboards using those actions.
const isBrowserRequest = (req: AuthenticatedRequest) =>
  Boolean(req.get('origin') || req.get('sec-fetch-site'));

// The municipal queue exposes a summary outside the BO's incident jurisdiction.
router.get('/pending-queue', requireAuth, async (req: AuthenticatedRequest, res) => {
  const role = req.user!.role;
  if (role !== 'BARANGAY_OFFICIAL' && !isMunicipalityAdmin(role))
    return res.status(403).json({ error: 'Only Barangay Officials and municipality administrators can access the pending report queue.' });
  try {
    const reports = await listPendingReports();
    const data = reports.map(report => {
      const assignment = reportReviewAssignment(report, req.user!);
      if (assignment.canReview || isMunicipalityAdmin(req.user!.role)) return { ...report, ...assignment };
      const { id, displayId, type, reportType, location, priority, waterLevel, floodingLevel, roadStatus, createdAt, submittedAt } = report;
      return { id, displayId, type, reportType, location, priority, waterLevel, floodingLevel, roadStatus,
        createdAt, submittedAt, status: 'Pending', ...assignment };
    });
    res.set('Cache-Control', 'private, no-store').json({ data });
  } catch (error) {
    if (respondToFirestoreResourceExhausted(res, error)) return;
    console.error('Pending report queue failed:', error);
    res.status(503).json({ error: 'The pending report queue is temporarily unavailable.' });
  }
});

router.use(requireAuth, requireOfficial);

// GET /reports
router.get('/', async (req: AuthenticatedRequest, res) => {
  try {
    const admin = isMunicipalityAdmin(req.user!.role);
    const reports = await listReports(admin ? null : req.user!.barangayId);
    res.json({ data: admin ? reports.map(report => reportStatus(report) === 'Pending'
      ? { ...report, ...reportReviewAssignment(report, req.user!) } : report) : reports });
  } catch (error) {
    console.error('List reports failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to load reports.' });
  }
});

// Related reports are suggestions only; membership is committed by the incident transaction.
router.get('/:id/related', async (req: AuthenticatedRequest, res) => {
  try {
    const reports = await listReports(null);
    const anchor = reports.find(report => report.id === req.params.id);
    if (!anchor) return res.status(404).json({ error: 'Report not found.' });
    res.json({ data: suggestRelatedReports(anchor, reports, req.user!) });
  } catch (error) {
    if (error instanceof IncidentError) return res.status(error.status).json({ error: error.message });
    res.status(503).json({ error: 'Related reports are temporarily unavailable.' });
  }
});
router.post('/:id/incident', async (req: AuthenticatedRequest, res) => {
  const input = req.body || {};
  const nativeBO = req.user!.role === 'BARANGAY_OFFICIAL' && !isBrowserRequest(req);
  if (!nativeBO && !isMunicipalityAdmin(req.user!.role))
    return res.status(403).json({ error: 'Report verification is available to assigned Barangay Officials in the mobile app.' });
  try { res.json({ data: await changeReportIncident(req.user!, String(req.params.id), input) }); }
  catch (error) {
    if (error instanceof IncidentError) return res.status(error.status).json({ error: error.message });
    res.status(503).json({ error: 'The incident could not be saved. Refresh before retrying.' });
  }
});

// GET /reports/:id
router.get('/:id', async (req: AuthenticatedRequest, res) => {
  try {
    const snapshot = await db.doc(`reports/${req.params.id}`).get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Report not found.' });

    const data = snapshot.data()!;
    if (!isMunicipalityAdmin(req.user!.role) &&
      (reportStatus(data) === 'Pending' ? !canReviewIncident(req.user!, reportJurisdiction(data)) : data.barangayId !== req.user!.barangayId)) {
      return res.status(403).json({ error: 'This report belongs to another barangay.' });
    }

    res.json({ data: { id: snapshot.id, ...data } });
  } catch (error) {
    console.error('Get report failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to load report.' });
  }
});

// PATCH /reports/:id — BO review and municipality lifecycle decisions
router.patch('/:id', async (req: AuthenticatedRequest, res) => {
  const { status } = req.body ?? {};
  const resolving = status === 'Resolved';
  const municipalityAdmin = isMunicipalityAdmin(req.user!.role);
  const verifies = status === 'Verified' || status === 'Pending';
  if ((verifies && req.user!.role !== 'BARANGAY_OFFICIAL') || (!municipalityAdmin && isBrowserRequest(req)))
    return res.status(403).json({ error: 'Report verification is available to assigned Barangay Officials in the mobile app.' });
  if (resolving ? !municipalityAdmin : !municipalityAdmin && (req.user!.role !== 'BARANGAY_OFFICIAL' || !req.user!.barangayId)) {
    return res.status(403).json({ error: resolving ? 'Only municipality administrators can mark a report as Resolved.' : 'Only a municipality administrator or the assigned Barangay Official can review reports.' });
  }
  if (!['Pending', 'Verified', 'Rejected', 'Resolved'].includes(status)) {
    return res.status(400).json({ error: 'status must be Pending, Verified, Rejected, or Resolved.' });
  }

  try {
    const reportRef = db.doc(`reports/${req.params.id}`);
    let changed = false;

    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reportRef);
      if (!snapshot.exists) throw new Error('NOT_FOUND');

      const data = snapshot.data()!;
      const area = municipalityAdmin ? null : reportJurisdiction(data);
      if (!municipalityAdmin && !canReviewIncident(req.user!, area)) {
        if (!area) throw new Error('NEEDS_LOCATION_REVIEW');
        throw new Error('FORBIDDEN');
      }
      if (data.incidentId) throw new Error('GROUPED_REPORT');

      // Retrying the same decision must not restart measured response times.
      if (data.status === status && data.verification === status) { changed = false; return; }
      const knownStatus = ['pending','verified','approved','rejected','denied','resolved'].includes(String(data.status).toLowerCase()) ? data.status : data.verification;
      const currentStatus = String(knownStatus ?? '').toLowerCase();
      if (!resolving && currentStatus === 'resolved') throw new Error('ALREADY_RESOLVED');
      if (status === 'Verified' && reportStatus(data) !== 'Pending') throw new Error('NOT_PENDING');
      if (status === 'Resolved' && !['verified','approved','resolved'].includes(currentStatus)) throw new Error('NOT_VERIFIED');
      if (resolving && currentStatus !== 'resolved' && !isActiveVerifiedReport(data)) throw new Error('NOT_VERIFIED');

      const roadRef = data.roadConditionId ? db.doc(`roadConditions/${data.roadConditionId}`) : null;
      const roadSnap = roadRef ? await transaction.get(roadRef) : null;

      const updates: Record<string, any> = {
        status,
        verification: status,
        updatedAt: new Date(),
        ...(status === 'Verified' && area ? correctedReviewRouting(data, area, new Date()) : {}),
      };
      if (status === 'Verified' || status === 'Rejected') {
        updates.reviewedBy = req.user!.uid;
        updates.reviewedByName = req.user!.name;
        updates.reviewedAt = new Date();
      }
      if (status === 'Verified') {
        updates.verifiedBy = req.user!.uid;
        updates.verifiedByName = req.user!.name;
        updates.verifiedAt = new Date();
      }

      if (status === 'Pending' || (status === 'Rejected' && !municipalityAdmin)) {
        updates.verifiedBy = null; updates.verifiedByName = null; updates.verifiedAt = null;
      }
      if (status === 'Pending') {
        updates.reviewedBy = null; updates.reviewedByName = null; updates.reviewedAt = null;
      }
      updates.resolvedAt = status === 'Resolved' ? (currentStatus === 'resolved' ? data.resolvedAt ?? null : new Date()) : null;
      if (resolving) { updates.resolvedBy = req.user!.uid; updates.resolvedByName = req.user!.name; }
      transaction.update(reportRef, updates);
      changed = true;

      if (roadRef && roadSnap?.exists) {
        transaction.update(roadRef, { ...(status === 'Verified' && area ? correctedReviewRouting(data, area, updates.updatedAt) : {}), verification: status, reportStatus: status, resolvedAt: updates.resolvedAt, ...(resolving ? { resolvedBy: req.user!.uid, resolvedByName: req.user!.name } : {}), updatedAt: new Date() });
      }
    });

    if (changed) invalidateReportReads();

    const updated = await reportRef.get();
    const updatedData = updated.data()!;

    if (changed) await logAction({
      actorId: req.user!.uid,
      actorName: req.user!.name,
      actorRole: req.user!.role,
      actorEmail: req.user!.email, actorBarangayId: req.user!.barangayId,
      action: `report_${status.toLowerCase()}`,
      targetType: 'report',
      targetId: updated.id,
      details: { location: updatedData.location, status },
    });

    res.json({ data: { id: updated.id, ...updatedData } });
  } catch (error: any) {
    if (error.message === 'GROUPED_REPORT') return res.status(409).json({ error: 'Manage this grouped report through its incident, or ungroup it first.' });
    if (error.message === 'NOT_FOUND') return res.status(404).json({ error: 'Report not found.' });
    if (error.message === 'NEEDS_LOCATION_REVIEW') return res.status(403).json({ error: 'Needs location review / Unassigned. A municipality administrator must review the incident pin.' });
    if (error.message === 'NOT_PENDING') return res.status(409).json({ error: 'Only pending reports can be verified.' });
    if (error.message === 'FORBIDDEN') return res.status(403).json({ error: 'This report belongs to another barangay.' });
    if (error.message === 'NOT_VERIFIED') return res.status(409).json({ error: 'Verify the report before marking it resolved.' });
    if (error.message === 'ALREADY_RESOLVED') return res.status(409).json({ error: 'A report resolved by the LGU Admin cannot be reopened by a Barangay Official.' });
    console.error('Update report failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to update report.' });
  }
});

export default router;

// POST /reports — para sa officials na direktang magsumite ng report mula sa web
router.post('/', async (req: AuthenticatedRequest, res) => {
  const { type, location, description, waterLevel, roadStatus, floodingLevel, cause, barangayId, latitude, longitude } = req.body ?? {};

  if (!validText(location, 300) || !validText(description, 5000)) {
    return res.status(400).json({ error: 'type, location, and description are required.' });
  }
  if (!['flood', 'road'].includes(type)) {
    return res.status(400).json({ error: 'type must be flood or road.' });
  }

  if (!validCoordinatePair(latitude, longitude)) return res.status(400).json({ error: 'Enter valid latitude and longitude together.' });
  if ([waterLevel, roadStatus, floodingLevel, cause].some(value => value != null && !validText(value, 300))) return res.status(400).json({ error: 'Report details must be text of at most 300 characters.' });
  if (barangayId != null && !validDocumentId(barangayId)) return res.status(400).json({ error: 'Invalid barangay ID.' });
  let incidentBarangay;
  try { incidentBarangay = resolveReportBarangay(latitude, longitude); }
  catch (error) { if (error instanceof ReportLocationError) return res.status(400).json({ error: error.message }); throw error; }
  const targetBarangayId = incidentBarangay.id;
  const autoVerified = isMunicipalityAdmin(req.user!.role) || req.user!.role === 'BARANGAY_OFFICIAL';

  try {
    if (targetBarangayId && !(await db.doc('barangays/' + targetBarangayId).get()).exists) return res.status(400).json({ error: 'Barangay does not exist.' });
    const now = new Date();
    const baseData: Record<string, any> = {
      type,
      reportType: type,
      location: String(location).trim(),
      description: String(description).trim(),
      status: autoVerified ? 'Verified' : 'Pending',
      verification: autoVerified ? 'Verified' : 'Pending',
      submittedByOfficial: autoVerified,
      reporterId: req.user!.uid,
      reporterName: req.user!.name,
      createdByRole: req.user!.role,
      barangayId: targetBarangayId, barangayName: incidentBarangay.name, routingVersion: 1, routingSource: 'incident_coordinates', boundarySource: incidentBarangay.boundarySource,
      latitude: latitude ?? null,
      longitude: longitude ?? null,
      ...(autoVerified ? { verifiedBy: req.user!.uid, verifiedByName: req.user!.name, verifiedAt: now } : {}),
      createdAt: now,
      updatedAt: now,
    };

    if (type === 'flood') {
      baseData.waterLevel = waterLevel ?? 'Not specified';
    } else {
      baseData.roadStatus = roadStatus ?? 'Not specified';
      baseData.floodingLevel = floodingLevel ?? 'Not specified';
      baseData.cause = cause ?? 'Not specified';
    }

    const docRef = db.collection('reports').doc();
    const displayId = await db.runTransaction(async (transaction) => {
      const displayId = await allocateDisplayId(transaction, db, 'reports');
      transaction.create(docRef, { ...baseData, displayId });
      logActionInTransaction(transaction, {
        ...auditActor(req.user!), action: 'report_submitted_by_official',
        targetType: 'report', targetId: docRef.id,
        details: { type, status: baseData.status, verification: baseData.verification, barangayId: targetBarangayId, displayId },
      });
      return displayId;
    });
    invalidateReportReads();

    invalidateFirestoreReadCache('auditLogs:');

    res.status(201).json({ data: { id: docRef.id, ...baseData, displayId } });
  } catch (error) {
    console.error('Submit report failed:', error);
    if (respondToFirestoreResourceExhausted(res, error)) return;
    res.status(500).json({ error: 'Failed to submit report.' });
  }
});

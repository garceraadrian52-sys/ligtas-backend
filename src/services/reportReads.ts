import { newestReportFirst } from './reportOrder';
import { db } from '../config/firebaseAdmin';
import { Filter } from 'firebase-admin/firestore';
import { reportStatus } from './reportAnalytics';
import { cachedFirestoreRead, invalidateFirestoreReadCache } from './firestoreReadCache';

export type ReportRecord = Record<string, any> & { id: string };

/** Shared short-lived report reads keep dashboards, maps, analytics and lists from repeating the same query. */
export function listReports(barangayId: string | null): Promise<ReportRecord[]> {
  const key = barangayId === null ? 'reports:all' : `reports:barangay:${barangayId}`;
  return cachedFirestoreRead(key, async () => {
    const reports = db.collection('reports');
    const query = barangayId === null ? reports : reports.where('barangayId', '==', barangayId);
    const snapshot = await query.get();
    return snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id })).sort(newestReportFirst);
  });
}

export function listPendingReports(): Promise<ReportRecord[]> {
  return cachedFirestoreRead('reports:pending', async () => {
    const pending = ['Pending', 'pending', 'PENDING'];
    const snapshot = await db.collection('reports').where(Filter.or(
      Filter.where('status', 'in', pending), Filter.where('verification', 'in', pending),
    )).get();
    return snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }))
      .filter(report => reportStatus(report) === 'Pending').sort(newestReportFirst);
  });
}

export function invalidateReportReads(): void {
  invalidateFirestoreReadCache('reports:');
}

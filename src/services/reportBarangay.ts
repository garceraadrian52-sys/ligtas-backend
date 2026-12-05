import boundaries from '../config/barangayBoundaries.json';
import { isInBalagtas } from './balagtasMonitoring';
import { floodCoordinate } from './floodCoverage';

export class ReportLocationError extends Error { readonly status = 400; }
type Point = { latitude: number; longitude: number };
type Ring = number[][];
function ringPosition(point: Point, ring: Ring): 'edge' | 'inside' | 'outside' {
  const x = point.longitude, y = point.latitude;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j], [bx, by] = ring[i];
    const cross = (x - ax) * (by - ay) - (y - ay) * (bx - ax);
    if (Math.abs(cross) < 1e-12 && x >= Math.min(ax, bx) && x <= Math.max(ax, bx) && y >= Math.min(ay, by) && y <= Math.max(ay, by)) return 'edge';
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}
export function resolveReportBarangay(latitude: unknown, longitude: unknown, strictInterior = false) {
  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new ReportLocationError('Select the report location on the map before submitting.');
  }
  const point = { latitude, longitude };
  if (!isInBalagtas(point)) throw new ReportLocationError('Select a report location inside Balagtas.');
  let onBoundary = false;
  const matches = boundaries.features.filter(feature => {
    const geometry = feature.geometry;
    if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) return false;
    const polygons: Ring[][] = geometry.type === 'Polygon' ? [geometry.coordinates as Ring[]] : geometry.coordinates as unknown as Ring[][];
    let inside = false;
    for (const rings of polygons) {
      if (!rings.length) continue;
      const [outer, ...holes] = rings.map(ring => ringPosition(point, ring));
      if (outer === 'edge' || (outer === 'inside' && holes.includes('edge'))) onBoundary = true;
      if (outer !== 'outside' && holes.every(hole => hole === 'outside')) inside = true;
    }
    return inside;
  });
  if ((strictInterior && onBoundary) || matches.length !== 1) throw new ReportLocationError('The barangay at this pin could not be determined unambiguously. Move the pin inside the incident barangay and try again.');
  const feature = matches[0];
  return { id: feature.properties.id, name: feature.properties.name, boundarySource: feature.properties.sourceUrl };
}

type ReviewActor = { role: string; barangayId: string | null };
export function reportJurisdiction(report: Record<string, any>) {
  const pin = floodCoordinate({ latitude: report.latitude, longitude: report.longitude })
    ?? floodCoordinate(report.locationPoint) ?? floodCoordinate(report.coordinates);
  if (!pin) return null;
  try { return resolveReportBarangay(pin[0], pin[1], true); }
  catch (error) {
    if (error instanceof ReportLocationError) return null;
    throw error;
  }
}

export function canReviewIncident(actor: ReviewActor, area: ReturnType<typeof reportJurisdiction>) {
  return actor.role === 'BARANGAY_OFFICIAL' && Boolean(area && actor.barangayId === area.id);
}

export function reportReviewAssignment(report: Record<string, any>, actor: ReviewActor) {
  const area = reportJurisdiction(report);
  const canReview = canReviewIncident(actor, area);
  return {
    incidentBarangayId: area?.id ?? null,
    incidentBarangayName: area?.name ?? null,
    canReview,
    reviewBlockReason: !area ? 'Needs location review / Unassigned. A municipality administrator must review the incident pin.'
      : !canReview ? 'Assigned to ' + area.name + '. Only its Barangay Official can verify this report.' : null,
  };
}

export function correctedReviewRouting(report: Record<string, any>, area: NonNullable<ReturnType<typeof reportJurisdiction>>, now: Date) {
  if (report.barangayId === area.id && report.routingVersion === 1) return {};
  return { barangayId: area.id, barangayName: area.name, routingVersion: 1,
    routingSource: 'incident_coordinates', boundarySource: area.boundarySource,
    previousRoutingBarangayId: report.barangayId ?? null, routingCorrectedAt: now };
}

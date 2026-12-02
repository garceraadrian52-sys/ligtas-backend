import { validDocumentId } from './inputValidation';
export class AttendanceError extends Error {
  constructor(readonly status: number, message: string, readonly code = 'invalid_attendance') { super(message); }
}
/** One household remains the concurrency boundary, with an independent stay per member. */
export function memberStays(active: any): Record<string, { centerId: string; recordId: string | null; checkedInAt: any; centerBarangayId?: string }> {
  if (active?.attendanceVersion >= 3 && (!active.memberStays || typeof active.memberStays !== 'object' || Array.isArray(active.memberStays)
    || !Array.isArray(active.memberIds) || Object.keys(active.memberStays).length !== active.memberIds.length
    || active.memberIds.some((id: string) => !Object.prototype.hasOwnProperty.call(active.memberStays,id) || !validDocumentId(active.memberStays[id]?.centerId)))) {
    throw new AttendanceError(409,'Active attendance needs administrator review. No changes were made.');
  }
  return Object.fromEntries((Array.isArray(active?.memberIds) ? active.memberIds : []).map((id: string) => [id,
    active.memberStays?.[id] ?? { centerId: active.evacuationCenterId, recordId: null, checkedInAt: null, ...(typeof active.centerBarangayId==='string'?{centerBarangayId:active.centerBarangayId}:{}) }]));
}
export function activeAttendanceFields(stays: ReturnType<typeof memberStays>) {
  const centerIds = [...new Set(Object.values(stays).map(stay => stay.centerId))];
  return { memberIds: Object.keys(stays), memberStays: stays, centerIds,
    evacuationCenterId: centerIds.length === 1 ? centerIds[0] : null,
    centerBarangayId:centerIds.length===1 ? Object.values(stays)[0]?.centerBarangayId ?? null : null, attendanceVersion: 3 };
}

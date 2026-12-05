const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
let saved, writes = 0, audits = 0;
let actor = { role: 'BARANGAY_OFFICIAL', uid: 'tester', name: 'Tester', barangayId: 'barangay_borol_1st' };
const reference = { id: 'test', get: async () => ({ id: 'test', data: () => saved }) };
const db = { doc: () => reference, runTransaction: async callback => callback({ get: async () => ({ exists: true, data: () => ({barangayId:'barangay_borol_1st',latitude:14.82582422,longitude:120.90624966,...saved}) }), update: (_ref, updates) => { writes++; saved = { ...saved, ...updates }; } }) };
require.cache[require.resolve('../dist/config/firebaseAdmin')] = { exports: { db } };
require.cache[require.resolve('../dist/middleware/auth')] = { exports: { requireAuth(req, res, next) { req.user = actor; next(); }, requireOfficial(req, res, next) { next(); } } };
require.cache[require.resolve('../dist/services/auditLog')] = { exports: { logAction: async () => { audits++; } } };
const app = express(); app.use(express.json()); app.use('/reports', require('../dist/routes/reports').default);
let server, base;
before(async () => { server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); }); base = `http://127.0.0.1:${server.address().port}/reports/test`; });
after(() => { server.closeAllConnections(); server.close(); });
const update = status => fetch(base, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) });
test('resolving preserves the review and verification times, and retrying preserves resolution time', async () => {
  actor = { ...actor, role:'LGU_ADMIN' };
  const reviewedAt = new Date('2026-10-01T01:00:00Z');
  saved = { status: 'Verified', verification: 'Verified', createdAt: new Date('2026-10-01'), reviewedAt, verifiedAt: reviewedAt };
  assert.equal((await update('Resolved')).status, 200);
  assert.equal(saved.reviewedAt, reviewedAt); assert.equal(saved.verifiedAt, reviewedAt);
  const resolvedAt = saved.resolvedAt; const previousWrites = writes; const previousAudits = audits;
  assert.equal((await update('Resolved')).status, 200);
  assert.equal(saved.resolvedAt, resolvedAt); assert.equal(writes, previousWrites); assert.equal(audits, previousAudits);
  assert.equal(saved.resolvedBy,'tester');
  actor = { ...actor, role:'BARANGAY_OFFICIAL' };
  assert.equal((await update('Pending')).status, 409);
  assert.equal(saved.resolvedAt,resolvedAt);
});
test('retrying a verification does not move the measured review time', async () => {
  saved = { status: 'Pending', verification: 'Pending' };
  assert.equal((await update('Verified')).status, 200);
  const verifiedAt = saved.verifiedAt; const reviewedAt = saved.reviewedAt;
  assert.equal((await update('Verified')).status, 200);
  assert.equal(saved.verifiedAt, verifiedAt); assert.equal(saved.reviewedAt, reviewedAt);
});
test('unreviewed reports cannot acquire a resolution event',async()=>{
  actor = { ...actor, role:'LGU_ADMIN' };
  for(const status of ['Pending','Rejected']){
    saved={status,verification:status};
    assert.equal((await update('Resolved')).status,409);
    assert.equal(saved.resolvedAt,undefined);
  }
  actor = { ...actor, role:'BARANGAY_OFFICIAL' };
});

test('Residents, unassigned and foreign officials cannot change report decisions',async()=>{
  const original=actor;
  try {
    for(const next of [{role:'RESIDENT',barangayId:'barangay_borol_1st'},{role:'BARANGAY_OFFICIAL',barangayId:null},{role:'BARANGAY_OFFICIAL',barangayId:'wawa'}]) {
      actor={...original,...next};saved={status:'Pending',verification:'Pending'};
      const before=writes;
      for(const status of ['Verified','Rejected','Pending'])assert.equal((await update(status)).status,403);
      assert.equal((await update('Resolved')).status,next.role === 'LGU_ADMIN' ? 409 : 403);
      assert.equal(writes,before);assert.equal(saved.status,'Pending');
    }
  } finally {actor=original;}
});

test('LGU administrators cannot set a report to verified',async()=>{
 const original=actor;try {actor={...actor,role:'LGU_ADMIN',barangayId:null};saved={status:'Pending',verification:'Pending'};assert.equal((await update('Verified')).status,403);assert.equal(saved.status,'Pending');}finally{actor=original;}
});

test('individual report endpoints cannot leave an incident partially resolved or rejected', async () => {
  const original = actor;
  try {
    actor = { ...actor, role: 'LGU_ADMIN', barangayId: null };
    saved = { status: 'Verified', verification: 'Verified', incidentId: 'existing-incident' };
    const previousWrites = writes;
    for (const status of ['Resolved', 'Rejected', 'Pending', 'Verified']) {
      const response = await update(status);
      assert.equal(response.status, ['Pending', 'Verified'].includes(status) ? 403 : 409);
      if (response.status === 409) assert.match((await response.json()).error, /incident/);
    }
    assert.equal(writes, previousWrites); assert.equal(saved.status, 'Verified');
  } finally { actor = original; }
});

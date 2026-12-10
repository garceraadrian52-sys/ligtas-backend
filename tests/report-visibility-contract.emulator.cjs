const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const express = require('express');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const mobile = process.env.LIGTAS_MOBILE_PATH || path.resolve(__dirname, '../../ligtas-mobile');
const mobileRequire = createRequire(path.join(mobile, 'package.json'));
const sdk = mobileRequire('firebase/firestore');
const ts = mobileRequire('typescript');
const { initializeTestEnvironment, assertFails } = mobileRequire('@firebase/rules-unit-testing');
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^127\.0\.0\.1:\d+$/);
const projectId = 'demo-ligtas-report-contract';
const adminApp = initializeApp({ projectId }, 'report-visibility-contract');
const db = getFirestore(adminApp);
const actors = {
  resident: { role: 'RESIDENT', barangayId: 'barangay_borol_1st' },
  residentOther: { role: 'RESIDENT', barangayId: 'barangay_panginay' },
  bo1: { role: 'BARANGAY_OFFICIAL', barangayId: 'barangay_borol_1st' },
  bo2: { role: 'BARANGAY_OFFICIAL', barangayId: 'barangay_borol_1st' },
  other: { role: 'BARANGAY_OFFICIAL', barangayId: 'barangay_panginay' },
  admin: { role: 'LGU_ADMIN' }, superadmin: { role: 'SUPER_ADMIN' },
  unassignedBo: { role: 'BARANGAY_OFFICIAL' },
  disabledBo: { role: 'BARANGAY_OFFICIAL', barangayId: 'barangay_borol_1st', disabled: true },
};
// Only token verification is mocked. The real API auth middleware still reads
// the emulator profile and enforces active accounts, roles and barangay scope.
require.cache[require.resolve('../dist/config/firebaseAdmin')] = { exports: {
  db, auth: { async verifyIdToken(token) {
    if (!actors[token]) throw Object.assign(new Error('Invalid test token'), { code: 'auth/invalid-id-token' });
    return { uid: token, email: token + '@example.test' };
  } },
} };
const app = express(); app.use(express.json()); app.use('/reports', require('../dist/routes/reports').default);
const { invalidateReportReads } = require('../dist/services/reportReads');
let env, server, base;
const subscribers = [];

function loadMobileReports(uid) {
  const compile = (file, imports = {}) => {
    const output = {};
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(mobile, file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText, { exports: output, console, require: name => imports[name] || {} });
    return output;
  };
  const order = compile('src/services/reportOrder.ts');
  const presentation = compile('src/services/reportPresentation.ts');
  const validation = compile('src/services/validation.ts');
  return compile('src/services/reports.ts', {
    // The VM transpiles the real mobile service in a separate JS realm. Copy
    // literal query arrays into the SDK realm without changing their contents.
    'firebase/firestore': { ...sdk, where: (field, operation, value) => sdk.where(field, operation, Array.isArray(value) ? Array.from(value) : value) },
    './reportOrder': order, '@/services/reportPresentation': presentation,
    '@/services/validation': validation,
    '@/services/firebase': { db: env.authenticatedContext(uid).firestore(), auth: { currentUser: { uid } } },
    '@/services/outbox': { registerOutboxHandler() {} },
  });
}
function subscribe(uid, kind = 'official') {
  const api = loadMobileReports(uid);
  let rows = [], received = false, failure;
  const waits = new Set();
  const notify = items => { rows = Array.from(items); received = true; for (const next of waits) next(); };
  const fail = () => { failure = new Error('Actual mobile Firestore listener was rejected for ' + uid); for (const next of waits) next(); };
  const stop = kind === 'mine' ? api.watchMyReports(notify, fail)
    : kind === 'feed' ? api.watchReportFeed(notify, fail)
    : api.watchReports(notify, fail, actors[uid].barangayId);
  subscribers.push(stop);
  return { until(predicate) { return new Promise((resolve, reject) => {
    let timer;
    const check = () => {
      if (failure || received && predicate(rows)) { clearTimeout(timer); waits.delete(check); failure ? reject(failure) : resolve(rows); }
    };
    timer = setTimeout(() => { waits.delete(check); reject(new Error('Listener timed out for ' + uid + ': ' + rows.map(r => r.id))); }, 15000);
    waits.add(check); check();
  }); } };
}
const request = async (uid, endpoint, method = 'GET', body, headers = {}) => {
  const response = await fetch(base + '/reports' + endpoint, {
    method, headers: { ...(uid ? { Authorization: 'Bearer ' + uid } : {}), 'Content-Type': 'application/json', ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, ...(await response.json()) };
};
const input = (id, ownerId, extra = {}) => ({
  id, ownerId, type: 'flood', location: 'Incident pin in Borol 1st', description: 'Local emulator fixture',
  latitude: 14.82582422, longitude: 120.90624966, waterLevel: 'Knee Level', ...extra,
});
before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules: fs.readFileSync(path.join(mobile, 'firestore.rules'), 'utf8') } });
  await Promise.all(Object.entries(actors).map(([id, data]) => db.doc('users/' + id).set({ name: id, ...data })));
  await Promise.all(['barangay_borol_1st', 'barangay_panginay'].map(id => db.doc('barangays/' + id).set({ name: id })));
  await db.doc('reports/old').set({ reporterId: 'resident', type: 'flood', status: 'Pending', verification: 'Pending', barangayId: 'barangay_borol_1st', createdAt: new Date('2026-11-22T00:00:00Z') });
  invalidateReportReads();
  server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  subscribers.forEach(stop => stop()); server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
  await env?.cleanup(); await db.terminate(); await deleteApp(adminApp);
});

test('a new Borol 1st resident report reaches both assigned BO live queues and its owner, newest first, while unrelated BOs remain denied', async () => {
  const one = subscribe('bo1'), two = subscribe('bo2'), mine = subscribe('resident', 'mine');
  const created = await request('resident', '/submit', 'POST', input('new', 'resident'));
  assert.equal(created.status, 201); assert.equal(created.data.status, 'Pending');
  for (const stream of [one, two]) {
    const rows = await stream.until(rows => rows.some(row => row.id === 'new'));
    assert.deepEqual(rows.filter(row => row.status === 'Pending').map(row => row.id), ['new', 'old']);
  }
  assert.deepEqual((await mine.until(rows => rows.some(row => row.id === 'new'))).map(row => row.id), ['new', 'old']);
  for (const uid of ['bo1', 'bo2', 'admin', 'superadmin']) assert.equal((await request(uid, '/new')).status, 200);
  assert.equal((await request('other', '/new')).status, 403);
  assert.equal((await request(null, '/new')).status, 401);
  await assertFails(sdk.getDoc(sdk.doc(env.authenticatedContext('other').firestore(), 'reports/new')));
  const repeated = await request('resident', '/submit', 'POST', input('new', 'resident'));
  assert.equal(repeated.status, 200); assert.equal(repeated.data.duplicate, true);
  assert.equal((await db.collection('reports').get()).size, 2);
});

test('verification and rejection remain scoped and update the existing mobile Feed without creating reports', async () => {
  const feed = subscribe('other', 'feed');
  assert.equal((await request('other', '/new', 'PATCH', { status: 'Verified' })).status, 403);
  assert.equal((await request('resident', '/new', 'PATCH', { status: 'Verified' })).status, 403);
  assert.equal((await request('bo2', '/new', 'PATCH', { status: 'Verified' })).status, 200);
  const rows = await feed.until(rows => rows.some(row => row.id === 'new'));
  assert.equal(rows.find(row => row.id === 'new').verification, 'Verified');
  assert.equal((await request('bo1', '/new', 'PATCH', { status: 'Rejected' })).status, 200);
  await feed.until(rows => !rows.some(row => row.id === 'new'));
  assert.equal((await db.doc('reports/new').get()).get('status'), 'Rejected');
  assert.equal((await db.collection('reports').get()).size, 2);
});

test('authenticated BO submissions auto-verify inside and outside their assigned area, independently of client flags', async () => {
  const own = await request('bo1', '/submit', 'POST', input('official-own', 'bo1', { official: true }));
  assert.equal(own.status, 201); assert.equal(own.data.status, 'Verified');
  assert.equal((await db.doc('reports/official-own').get()).get('verifiedBy'), 'bo1');
  const cross = await request('bo1', '/submit', 'POST', input('official-cross', 'bo1', {
    official: false, latitude: 14.79272494, longitude: 120.89851665,
    barangayId: 'barangay_borol_1st', status: 'Verified', verification: 'Verified',
  }));
  assert.equal(cross.status, 201); assert.equal(cross.data.barangayId, 'barangay_panginay'); assert.equal(cross.data.status, 'Verified');
  const stored = (await db.doc('reports/official-cross').get()).data();
  assert.equal(stored.reporterId, 'bo1'); assert.equal(stored.verifiedBy, 'bo1'); assert.equal(stored.createdByRole, 'BARANGAY_OFFICIAL');
  assert.ok(stored.verifiedAt); assert.equal(stored.submittedByOfficial, true);
  assert.equal((await request('bo1', '/official-cross', 'PATCH', { status: 'Verified' })).status, 403);
  assert.equal((await request('other', '/official-cross')).status, 200);
  const residentCross = await request('resident', '/submit', 'POST', input('resident-cross', 'resident', {
    official: true, latitude: 14.79272494, longitude: 120.89851665, verification: 'Verified', barangayId: 'barangay_borol_1st',
  }));
  assert.equal(residentCross.data.status, 'Pending'); assert.equal(residentCross.data.barangayId, 'barangay_panginay');
  assert.equal((await db.doc('users/resident').get()).get('barangayId'), 'barangay_borol_1st');
  assert.equal((await request('bo1', '/resident-cross', 'PATCH', { status: 'Verified' })).status, 403);
  assert.equal((await request('other', '/resident-cross', 'PATCH', { status: 'Verified' })).status, 200);
  const reviewed = (await db.doc('reports/resident-cross').get()).data();
  assert.equal(reviewed.reporterId, 'resident'); assert.equal(reviewed.verifiedBy, 'other'); assert.equal(reviewed.reviewedBy, 'other');
  const audits = () => db.collection('auditLogs').where('targetId', '==', 'resident-cross').get();
  assert.equal((await audits()).size, 1);
  assert.equal((await request('other', '/resident-cross', 'PATCH', { status: 'Verified' })).status, 200);
  assert.equal((await audits()).size, 1);
  assert.deepEqual((await db.doc('reports/resident-cross').get()).get('verifiedAt'), reviewed.verifiedAt);
});

test('concurrent BO retries create one report, road mirror, display ID and atomic verification audit', async () => {
  const body = input('bo-retry', 'bo1', { type: 'road', roadStatus: 'Passable', latitude: 14.79272494, longitude: 120.89851665 });
  const responses = await Promise.all([request('bo1', '/submit', 'POST', body), request('bo1', '/submit', 'POST', body)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
  const report = (await db.doc('reports/bo-retry').get()).data();
  const mirror = (await db.doc('roadConditions/bo-retry').get()).data();
  assert.equal(report.status, 'Verified'); assert.equal(mirror.reportStatus, 'Verified'); assert.equal(mirror.status, 'Passable');
  assert.equal(report.reporterId, 'bo1'); assert.equal(mirror.verifiedBy, 'bo1');
  const audits = await db.collection('auditLogs').where('targetId', '==', 'bo-retry').get();
  assert.equal(audits.size, 1);
  const audit = audits.docs[0].data();
  assert.equal(audit.action, 'report_submitted_by_official'); assert.equal(audit.actorId, 'bo1');
  assert.equal(audit.actorRole, 'BARANGAY_OFFICIAL'); assert.equal(audit.actorBarangayId, 'barangay_borol_1st');
  assert.equal(audit.details.barangayId, 'barangay_panginay'); assert.equal(audit.details.status, 'Verified');
  assert.equal(audit.details.displayId, report.displayId);
});

test('official web submission uses the same authenticated BO policy and atomic audit, while residents and disabled accounts remain denied', async () => {
  for (const type of ['flood', 'road']) {
    const created = await request('bo1', '', 'POST', input('unused', 'forged', { type, latitude: 14.79272494, longitude: 120.89851665, reporterId: 'forged', role: 'SUPER_ADMIN' }));
    assert.equal(created.status, 201); assert.equal(created.data.status, 'Verified');
    assert.equal(created.data.reporterId, 'bo1'); assert.equal(created.data.verifiedBy, 'bo1');
    assert.equal(created.data.barangayId, 'barangay_panginay');
    assert.equal((await db.collection('auditLogs').where('targetId', '==', created.data.id).get()).size, 1);
  }
  assert.equal((await request('resident', '', 'POST', input('forged', 'resident'))).status, 403);
  assert.equal((await request('disabledBo', '/submit', 'POST', input('disabled', 'disabledBo'))).status, 403);
  assert.equal((await request(null, '/submit', 'POST', input('anonymous', 'bo1'))).status, 401);
  assert.equal((await db.doc('reports/disabled').get()).exists, false);
});

test('Panginay resident submissions in Borol 1st stay Pending and can only be reviewed by Borol 1st officials', async () => {
  const created = await request('residentOther', '/submit', 'POST', input('resident-reverse', 'residentOther', { role: 'BARANGAY_OFFICIAL', official: true, status: 'Verified', barangayId: 'barangay_panginay' }));
  assert.equal(created.status, 201); assert.equal(created.data.status, 'Pending'); assert.equal(created.data.barangayId, 'barangay_borol_1st');
  assert.equal((await request('other', '/resident-reverse', 'PATCH', { status: 'Verified' })).status, 403);
  assert.equal((await request('bo1', '/resident-reverse', 'PATCH', { status: 'Verified' })).status, 200);
  const stored = (await db.doc('reports/resident-reverse').get()).data();
  assert.equal(stored.verifiedBy, 'bo1'); assert.equal(stored.reporterId, 'residentOther');
  assert.equal((await db.doc('users/residentOther').get()).get('barangayId'), 'barangay_panginay');
});

test('municipal pending summaries are readable across assignments while verification and details follow the polygon', async () => {
  const known = { latitude: 14.79272494, longitude: 120.89851665 };
  const boundaries = require('../dist/config/barangayBoundaries.json');
  const panginay = boundaries.features.find(feature => feature.properties.id === 'barangay_panginay');
  const ring = panginay.geometry.type === 'Polygon' ? panginay.geometry.coordinates[0] : panginay.geometry.coordinates[0][0];
  const [longitude, latitude] = ring[0];
  const seed = { type: 'flood', status: 'Pending', verification: 'Pending', barangayId: 'barangay_borol_1st',
    location: 'Borol 1st text label', description: 'Private incident details', reporterId: 'resident',
    photoUrl: 'https://example.test/private.jpg', createdAt: new Date('2026-11-28') };
  const points = { 'polygon-panginay': known, 'polygon-group': known, 'edge': {latitude,longitude},
    'outside': {latitude: 14.6, longitude:120.9}, 'missing': {} };
  await Promise.all(Object.entries(points).map(([id, point]) => db.doc('reports/' + id).set({...seed, ...point})));
  invalidateReportReads();

  for (const uid of ['bo1', 'other', 'unassignedBo', 'admin']) {
    const queue = await request(uid, '/pending-queue');
    assert.equal(queue.status, 200);
    const row = queue.data.find(report => report.id === 'polygon-panginay');
    assert.equal(row.incidentBarangayId, 'barangay_panginay');
    assert.match(row.incidentBarangayName, /Panginay/);
    assert.equal(row.canReview, uid === 'other');
    assert.equal(row.photoUrl, ['other', 'admin'].includes(uid) ? seed.photoUrl : undefined);
    if (uid === 'bo1') assert.match(row.reviewBlockReason, /Assigned to .*Panginay/);
    for (const id of ['edge', 'outside', 'missing']) {
      const unassigned = queue.data.find(report => report.id === id);
      assert.equal(unassigned.incidentBarangayId, null);
      assert.equal(unassigned.canReview, false);
      assert.match(unassigned.reviewBlockReason, /Needs location review/);
    }
  }
  assert.equal((await request('resident', '/pending-queue')).status, 403);
  assert.equal((await request('disabledBo', '/pending-queue')).status, 403);
  assert.equal((await request('bo1', '/polygon-panginay')).status, 403);
  assert.equal((await request('other', '/polygon-panginay')).status, 200);
  assert.equal((await request('bo1', '/polygon-panginay', 'PATCH', {status:'Verified'})).status, 403);
  assert.equal((await request('other', '/edge', 'PATCH', {status:'Verified'})).status, 403);
  assert.equal((await request('other', '/outside', 'PATCH', {status:'Verified'})).status, 403);
  const group = { operation:'group', reportIds:['polygon-panginay','polygon-group'] };
  const browser = { Origin:'https://example.test', 'Sec-Fetch-Mode':'cors' };
  for (const uid of ['admin', 'superadmin', 'other']) {
    assert.equal((await request(uid, '/polygon-panginay', 'PATCH', {status:'Verified'}, browser)).status, 403);
    assert.equal((await request(uid, '/polygon-panginay', 'PATCH', {status:'Rejected'}, browser)).status, 403);
    assert.equal((await request(uid, '/polygon-panginay/incident', 'POST', group, browser)).status, uid === 'other' ? 403 : 409);
  }
  assert.equal((await request('bo1', '/polygon-panginay/incident', 'POST', group)).status, 403);
  assert.equal((await db.collection('auditLogs').where('targetId','==','polygon-panginay').get()).size, 0);
  assert.equal((await request('other', '/polygon-panginay/incident', 'POST', group)).status, 200);
  const verified = (await db.doc('reports/polygon-panginay').get()).data();
  assert.equal(verified.verifiedBy, 'other');
  assert.equal(verified.barangayId, 'barangay_panginay');
  assert.equal((await request('admin', '/polygon-panginay/incident', 'POST', { operation:'resolve' }, browser)).status, 200);
  assert.equal((await db.doc('reports/polygon-panginay').get()).get('verifiedBy'), 'other');

  await db.doc('reports/reject-history').set({...seed, ...known, status:'Verified', verification:'Verified', verifiedBy:'old-bo'});
  for (const uid of ['admin', 'superadmin']) {
    assert.equal((await request(uid, '/reject-history', 'PATCH', {status:'Rejected'})).status, 403);
  }
  assert.equal((await db.doc('reports/reject-history').get()).get('status'), 'Verified');
  assert.equal((await db.doc('reports/reject-history').get()).get('verifiedBy'), 'old-bo');
  assert.equal((await db.collection('auditLogs').where('targetId','==','reject-history').get()).size, 0);
});

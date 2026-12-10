const assert = require('node:assert/strict');
const { test, before, beforeEach, after } = require('node:test');
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) {
  test('evacuation attendance real transaction integration', { skip: 'Requires local Firestore emulator' }, () => {});
} else {
  assert.match(host, /^(127\.0\.0\.1|localhost):\d+$/);
  const projectId = 'demo-ligtas-attendance';
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const app = initializeApp({ projectId }, 'attendance-regressions');
  const db = getFirestore(app);
  const { recordAttendance, checkoutCenterAttendance, attendanceHousehold } = require('../dist/services/evacuationAttendance');
  const express = require('express');
  // Real authorization middleware, token verification stubbed only at the Auth SDK boundary.
  require.cache[require.resolve('../dist/config/firebaseAdmin')] = { exports: { db, auth: { verifyIdToken: async token => ({ uid: token }) } } };
  // Reload the router/middleware after supplying the isolated emulator SDK.
  delete require.cache[require.resolve('../dist/middleware/auth')];
  delete require.cache[require.resolve('../dist/routes/evacuationCenters')];
  const api = express(); api.use(express.json()); api.use('/evacuation-centers', require('../dist/routes/evacuationCenters').default);
  let server, base;
  before(async () => { server = await new Promise(resolve => { const instance = api.listen(0, '127.0.0.1', () => resolve(instance)); }); base = 'http://127.0.0.1:' + server.address().port; });
  beforeEach(async () => {
    const response = await fetch(`http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
    assert.equal(response.ok, true);
    await Promise.all(Object.entries({
      'barangays/borol_1st': { name: 'Borol 1st' }, 'barangays/borol_2nd': { name: 'Borol 2nd' },
      'users/operator': { role: 'BARANGAY_OFFICIAL', barangayId: 'borol_1st' },
      'users/outsider': { role: 'BARANGAY_OFFICIAL', barangayId: 'borol_2nd' },
      'users/resident': { role: 'RESIDENT', barangayId: 'borol_1st' },
      'users/disabled': { role: 'BARANGAY_OFFICIAL', barangayId: 'borol_1st', disabled: true },
      'evacuationCenters/center': { name: 'Center', barangayId: 'borol_1st', capacity: 10, occupied: 0, currentOccupancy: 0, occupancyCount: 0, status: 'OPEN' },
      'households/H-ABCDE': { name: 'Household', displayId: 'HH-00001', barangayId: 'borol_2nd', members: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }] },
    }).map(([path, data]) => db.doc(path).set(data)));
  });
  after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await db.terminate(); await deleteApp(app); });
  const input = (id, memberIds = ['a', 'b']) => ({ id, householdId: 'H-ABCDE', memberIds });
  test('panel revisions: four-member household splits centers, concurrent duplicates count once and individual checkout retains the other stays',async()=>{
    await db.doc('users/second-operator').set({role:'BARANGAY_OFFICIAL',barangayId:'borol_2nd'});
    await db.doc('evacuationCenters/second').set({name:'Second center',barangayId:'borol_2nd',capacity:10,occupied:0,currentOccupancy:0,occupancyCount:0,status:'OPEN'});
    const original={name:'Household',displayId:'HH-00001',barangayId:'borol_2nd',createdBy:'resident',memberUids:['resident'],members:['a','b','c','d'].map(id=>({id,name:id}))};
    await db.doc('households/H-ABCDE').set(original);await db.doc('users/resident').update({householdId:'H-ABCDE'});
    await recordAttendance(db,'operator','center',input('first',['a']));await recordAttendance(db,'second-operator','second',input('second',['b']));
    const {loadHouseholdAttendance}=require('../dist/services/householdAttendance');
    let roster=await loadHouseholdAttendance(db,'resident','H-ABCDE');assert.equal(roster.totalMembers,4);assert.equal(roster.checkedInCount,2);assert.deepEqual(roster.members.map(row=>[row.id,row.status,row.centerId]),[['a','Checked In','center'],['b','Checked In','second'],['c','Not Checked In',null],['d','Not Checked In',null]]);
    const {loadCenterAttendanceSummary}=require('../dist/services/centerAttendanceSummary');
    const summary=await loadCenterAttendanceSummary(db,{role:'BARANGAY_OFFICIAL',barangayId:'borol_1st'},'center');assert.equal(summary.activeOccupancy,1);assert.equal(summary.reconciliation.state,'matched');assert.equal(summary.households[0].checkedInCount,2);
    const concurrent=await Promise.all([recordAttendance(db,'operator','center',input('third-a',['c'])),recordAttendance(db,'second-operator','second',input('third-b',['c']))]);assert.equal(concurrent.reduce((count,row)=>count+row.addedCount,0),1);
    const occupancy=async()=>((await db.doc('evacuationCenters/center').get()).get('occupied')+(await db.doc('evacuationCenters/second').get()).get('occupied'));
    assert.equal(await occupancy(),3);await checkoutCenterAttendance(db,'operator','center','first',['a']);await checkoutCenterAttendance(db,'operator','center','first',['a']);assert.equal(await occupancy(),2);
    roster=await loadHouseholdAttendance(db,'resident','H-ABCDE');assert.equal(roster.members[0].status,'Checked Out');assert.ok(roster.members[0].checkedOutAt);assert.equal(roster.members[1].status,'Checked In');assert.equal(roster.members[3].status,'Not Checked In');assert.deepEqual((await db.doc('households/H-ABCDE').get()).data(),original);
    assert.deepEqual((await db.doc('evacuationRecords/first').get()).get('memberIds'),['a']);
  });
  const call = (path, uid = 'operator', body) => fetch(base + '/evacuation-centers' + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(uid ? { Authorization: 'Bearer ' + uid } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const householdCheckoutPath = '/center/attendance/households/H-ABCDE/checkout';
  const seedSecondCenter = barangayId => db.doc('evacuationCenters/second').set({
    name: 'Second center', barangayId, capacity: 10, occupied: 0, currentOccupancy: 0, occupancyCount: 0, status: 'OPEN',
  });
  for (const role of ['LGU_ADMIN', 'SUPER_ADMIN']) {
    test(role + ' can use Web checkout across centers and Mobile receives the same aggregate counts', async () => {
      await seedSecondCenter('borol_2nd');
      await db.doc('users/web-operator').set({ role });
      assert.equal((await call('/center/attendance','operator',input('first',['a', 'c']))).status,200);
      assert.equal((await call('/second/attendance','outsider',input('second-stay',['b']))).status,200);
      const getOccupancy = async uid => {
        const response = await call('/occupancy', uid);
        assert.equal(response.status, 200);
        return (await response.json()).data;
      };
      const expected = [{id:'center',confirmed:2,available:8,state:'matched'},{id:'second',confirmed:1,available:9,state:'matched'}];
      assert.deepEqual(await getOccupancy('resident'), expected);
      assert.deepEqual(await getOccupancy('operator'), expected);
      assert.deepEqual((await (await call('/', 'web-operator')).json()).data.map(({id, occupancySummary})=>({id,...occupancySummary})), expected);
      assert.equal((await call('/occupancy', null)).status, 401);
      assert.equal((await call('/occupancy', 'disabled')).status, 403);
      const individual = await call('/center/attendance/first/checkout','web-operator',{memberIds:['c']});
      assert.equal(individual.status,200);
      assert.equal((await individual.json()).data.status,'partially_checked_out');
      assert.equal((await getOccupancy('resident'))[0].confirmed,1);
      const { data: preview } = await (await call(householdCheckoutPath,'web-operator')).json();
      assert.deepEqual(preview.members.map(member=>[member.memberId,member.centerId]),[['a','center'],['b','second']]);
      const outcome=await call(householdCheckoutPath,'web-operator',{confirmation:preview.confirmation});
      assert.equal(outcome.status,200);
      assert.equal((await outcome.json()).data.status,'checked_out');
      assert.deepEqual((await getOccupancy('operator')).map(row=>[row.confirmed,row.available]),[[0,10],[0,10]]);
      const first=(await db.doc('evacuationRecords/first').get()).data();
      assert.deepEqual(first.memberIds,['a','c']);
      assert.deepEqual(Object.keys(first.memberCheckouts).sort(),['a','c']);
      assert.equal((await db.doc('evacuationRecords/second-stay').get()).get('status'),'checked_out');
    });
  }
  test('household checkout previews exact members, clears two authorized centers once, and keeps prior and new stays intact', async () => {
    await seedSecondCenter('borol_1st');
    await recordAttendance(db, 'operator', 'center', input('first', ['a', 'c']));
    await recordAttendance(db, 'operator', 'second', input('second-stay', ['b']));
    await checkoutCenterAttendance(db, 'operator', 'center', 'first', ['c']);
    const first = (await db.doc('evacuationRecords/first').get()).data();
    const response = await call(householdCheckoutPath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { data: preview } = await response.json();
    assert.deepEqual(preview.members, [
      { memberId: 'a', name: 'A', centerId: 'center', centerName: 'Center' },
      { memberId: 'b', name: 'B', centerId: 'second', centerName: 'Second center' },
    ]);
    const confirm = { confirmation: preview.confirmation };
    const results = await Promise.all([call(householdCheckoutPath, 'operator', confirm), call(householdCheckoutPath, 'operator', confirm)]);
    assert(results.every(result => result.status === 200));
    const outcomes = await Promise.all(results.map(result => result.json()));
    assert.deepEqual(outcomes.map(result => result.data.status).sort(), ['already_processed', 'checked_out']);
    assert(outcomes.every(result => result.data.checkedOutCount === 2));
    for (const id of ['center', 'second']) {
      const { occupied, currentOccupancy, occupancyCount } = (await db.doc('evacuationCenters/' + id).get()).data();
      assert.deepEqual([occupied, currentOccupancy, occupancyCount], [0, 0, 0]);
    }
    const checkedOut = (await db.doc('evacuationRecords/first').get()).data();
    assert.deepEqual(checkedOut.recordedAt, first.recordedAt);
    assert.deepEqual(checkedOut.memberIds, first.memberIds);
    assert.deepEqual(checkedOut.memberCheckouts.c, first.memberCheckouts.c);
    assert.equal(checkedOut.memberCheckouts.a.checkedOutBy, 'operator');
    assert.equal((await db.doc('evacuationRecords/second-stay').get()).get('status'), 'checked_out');
    const { loadHouseholdAttendance } = require('../dist/services/householdAttendance');
    await db.doc('households/H-ABCDE').update({ createdBy: 'resident' });
    await db.doc('users/resident').update({ householdId: 'H-ABCDE' });
    const roster = await loadHouseholdAttendance(db, 'resident', 'H-ABCDE');
    assert(roster.members.every(member => member.status === 'Checked Out' && member.history.length === 1));

    await recordAttendance(db, 'operator', 'center', input('new-stay', ['a']));
    const retry = await call(householdCheckoutPath, 'operator', confirm);
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).data.status, 'already_processed');
    assert.equal((await db.doc('evacuationCenters/center').get()).get('occupied'), 1);
    assert.equal((await db.doc('evacuationRecords/new-stay').get()).get('status'), 'checked_in');
    assert.equal((await db.collection('auditLogs').where('action', '==', 'evacuation_household_checkout').get()).size, 1);
  });
  test('a household spanning an unauthorized center cannot be partially checked out or confirmed by a different official', async () => {
    await seedSecondCenter('borol_2nd');
    await db.doc('users/admin').set({ role: 'LGU_ADMIN' });
    await recordAttendance(db, 'operator', 'center', input('first', ['a']));
    await recordAttendance(db, 'outsider', 'second', input('second-stay', ['b']));
    const authorizedResponse = await call(householdCheckoutPath, 'admin');
    assert.equal(authorizedResponse.status, 200);
    const { data: preview } = await authorizedResponse.json();
    assert.equal((await call(householdCheckoutPath)).status, 403);
    assert.equal((await call(householdCheckoutPath, 'operator', { confirmation: preview.confirmation })).status, 403);
    for (const uid of [null, 'resident', 'disabled', 'outsider']) {
      assert.equal((await call(householdCheckoutPath, uid)).status, uid === null ? 401 : 403);
    }
    for (const id of ['center', 'second']) assert.equal((await db.doc('evacuationCenters/' + id).get()).get('occupied'), 1);
    assert.equal((await db.collection('auditLogs').where('action', '==', 'evacuation_household_checkout').get()).size, 0);
  });
  test('household checkout rejects stale and inconsistent confirmations without changing any occupancy or history', async () => {
    await seedSecondCenter('borol_1st');
    await recordAttendance(db, 'operator', 'center', input('first', ['a']));
    const { data: initial } = await (await call(householdCheckoutPath)).json();
    await recordAttendance(db, 'operator', 'second', input('new-stay', ['b']));
    const stale = await call(householdCheckoutPath, 'operator', { confirmation: initial.confirmation });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'attendance_changed');
    await db.doc('users/other-operator').set({ role: 'BARANGAY_OFFICIAL', barangayId: 'borol_1st' });
    const { data: current } = await (await call(householdCheckoutPath)).json();
    assert.equal((await call(householdCheckoutPath, 'other-operator', { confirmation: current.confirmation })).status, 409);
    await db.doc('evacuationCenters/second').update({ occupied: 0, currentOccupancy: 0, occupancyCount: 0 });
    assert.equal((await call(householdCheckoutPath, 'operator', { confirmation: current.confirmation })).status, 409);
    assert.equal((await db.doc('evacuationCenters/center').get()).get('occupied'), 1);
    for (const id of ['first', 'new-stay']) assert.equal((await db.doc('evacuationRecords/' + id).get()).get('status'), 'checked_in');
    assert.equal((await db.collection('auditLogs').where('action', '==', 'evacuation_household_checkout').get()).size, 0);
  });
  test('real concurrent cross-barangay checks and partial duplicates increment occupancy only for unique members', async () => {
    const results = await Promise.all([recordAttendance(db, 'operator', 'center', input('one')), recordAttendance(db, 'operator', 'center', input('two'))]);
    assert.equal(results.filter(result => result.status === 'checked_in').length, 1);
    assert.equal((await db.collection('evacuationRecords').get()).size, 1);
    assert.equal((await db.doc('evacuationCenters/center').get()).get('occupied'), 2);
    const partial = await recordAttendance(db, 'operator', 'center', input('partial', ['b', 'c'])); assert.equal(partial.addedCount, 1); assert.equal(partial.duplicateCount, 1);
    const record = (await db.doc('evacuationRecords/partial').get()).data(); assert.deepEqual(record.memberIds, ['c']); assert.equal(record.barangayId, 'borol_2nd');
    const center = (await db.doc('evacuationCenters/center').get()).data(); assert.deepEqual([center.occupied, center.currentOccupancy, center.occupancyCount], [3, 3, 3]);
    assert.equal((await db.doc('households/H-ABCDE').get()).get('members')[0].id, 'a');
  });
  test('real receipts keep duplicate/lost-response retries terminal after checkout and checkout retries decrement once', async () => {
    await recordAttendance(db, 'operator', 'center', input('first'));
    await recordAttendance(db, 'operator', 'center', input('duplicate'));
    await Promise.all([checkoutCenterAttendance(db, 'operator', 'center', 'first'), checkoutCenterAttendance(db, 'operator', 'center', 'first')]);
    assert.equal((await recordAttendance(db, 'operator', 'center', input('first'))).status, 'already_processed');
    assert.equal((await recordAttendance(db, 'operator', 'center', input('duplicate'))).status, 'already_checked_in');
    assert.equal((await recordAttendance(db, 'operator', 'center', { ...input('old-failed-duplicate'), duplicateReviewOnly: true })).status, 'already_processed');
    assert.equal((await db.doc('evacuationCenters/center').get()).get('occupied'), 0);
    assert.equal((await db.doc('evacuationRecords/first').get()).get('status'), 'checked_out');
    assert.equal((await db.collection('evacuationRecords').get()).size, 1);
  });
  test('real API requires authentication, center authorization and enabled official roles on every new endpoint', async () => {
    for (const uid of [null, 'resident', 'disabled', 'outsider']) {
      const expected = uid === null ? 401 : 403;
      assert.equal((await call('/center/household', uid, { reference: 'HH-00001' })).status, expected);
      assert.equal((await call('/center/attendance', uid, input('blocked'))).status, expected);
      assert.equal((await call('/center/attendance/missing/checkout', uid, {})).status, expected);
    }
    const response = await call('/center/attendance', 'operator', { ...input('accepted'), recordedBy: 'outsider', barangayId: 'borol_1st' });
    assert.equal(response.status, 200); assert.equal((await response.json()).data.status, 'checked_in');
    const record = (await db.doc('evacuationRecords/accepted').get()).data(); assert.equal(record.recordedBy, 'operator'); assert.equal(record.barangayId, 'borol_2nd');
    assert.equal((await call('/attendance')).status, 200);
  });
  test('foreign municipality and unverified household references fail without mutating attendance', async () => {
    await db.doc('households/H-ABCDE').update({ municipalityId: 'other-municipality' });
    await assert.rejects(attendanceHousehold(db, 'operator', 'center', 'HH-00001'), error => error.status === 403);
    await assert.rejects(recordAttendance(db, 'operator', 'center', input('foreign')), error => error.status === 403);
    assert.equal((await db.collection('evacuationRecords').get()).size, 0);
    assert.equal((await db.doc('evacuationCenters/center').get()).get('occupied'), 0);
  });
}

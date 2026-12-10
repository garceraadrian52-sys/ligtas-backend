const { test } = require('node:test');
const assert = require('node:assert/strict');
const { householdStore } = require('./helpers/householdStore.cjs');
const { recordAttendance, previewClearCenter, clearEvacuationCenter, checkoutCenterAttendance } = require('../dist/services/evacuationAttendance');

async function fixture() {
  const store = householdStore();
  store.records.set('users/bo', { role: 'BARANGAY_OFFICIAL', name: 'Operator', barangayId: 'wawa' });
  store.records.set('users/outsider', { role: 'BARANGAY_OFFICIAL', barangayId: 'borol_1st' });
  store.records.set('users/disabled', { role: 'BARANGAY_OFFICIAL', barangayId: 'wawa', disabled: true });
  store.records.set('users/admin', { role: 'LGU_ADMIN' });
  store.records.set('barangays/borol_1st', { name: 'Borol 1st' });
  for (const id of ['center', 'other']) store.records.set('evacuationCenters/' + id, { name: id, barangayId: 'wawa', occupied: 0, currentOccupancy: 0, occupancyCount: 0, capacity: 100, status: 'OPEN' });
  store.records.set('households/H-SECOND', { ...store.household, displayId: 'HH-00002' });
  const checkin = (id, center, householdId, memberIds) => recordAttendance(store.db, 'bo', center, { id, householdId, memberIds });
  await checkin('first', 'center', 'H-DELACRUZ', ['manual-maria']);
  await checkin('second', 'center', 'H-SECOND', ['head', 'manual-ana']);
  await checkin('elsewhere', 'other', 'H-DELACRUZ', ['head']);
  return { ...store, checkin };
}

test('clears multiple households atomically, preserves other-center members, household data and history, and audits once', async () => {
  const store = await fixture();
  const household = JSON.stringify(store.records.get('households/H-DELACRUZ'));
  const other = JSON.stringify(store.records.get('evacuationCenters/other'));
  const elsewhere = JSON.stringify(store.records.get('evacuationRecords/elsewhere'));
  const preview = await previewClearCenter(store.db, 'bo', 'center');
  assert.equal(preview.householdCount, 2);
  assert.equal(preview.memberCount, 3);
  const result = await clearEvacuationCenter(store.db, 'bo', 'center', preview.confirmation);
  assert.equal(result.checkedOutCount, 3);
  assert.equal(store.records.get('evacuationCenters/center').occupied, 0);
  assert.equal(store.records.get('evacuationCenters/center').status, 'OPEN');
  for (const id of ['first', 'second']) {
    const row = store.records.get('evacuationRecords/' + id);
    assert.equal(row.status, 'checked_out');
    assert.equal(Object.keys(row.memberCheckouts).length, row.peopleCount);
    assert(row.checkedOutAt instanceof Date);
    assert(row.recordedAt);
  }
  assert.deepEqual(store.records.get('activeEvacuations/H-DELACRUZ').memberIds, ['head']);
  assert.equal(JSON.stringify(store.records.get('households/H-DELACRUZ')), household);
  assert.equal(JSON.stringify(store.records.get('evacuationCenters/other')), other);
  assert.equal(JSON.stringify(store.records.get('evacuationRecords/elsewhere')), elsewhere);
  assert.equal((await clearEvacuationCenter(store.db, 'bo', 'center', preview.confirmation)).status, 'already_processed');
  const audits = [...store.records.values()].filter(row => row.action === 'evacuation_center_clear');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].details.peopleCount, 3);
  assert.equal(audits[0].details.householdCount, 2);
});

test('residents, disabled operators and other-barangay officials cannot preview or clear a center', async () => {
  const store = await fixture();
  const preview = await previewClearCenter(store.db, 'bo', 'center');
  for (const uid of ['maria', 'disabled', 'outsider']) {
    await assert.rejects(previewClearCenter(store.db, uid, 'center'), error => error.status === 403);
    await assert.rejects(clearEvacuationCenter(store.db, uid, 'center', preview.confirmation), error => error.status === 403);
  }
  assert.equal(store.records.get('evacuationCenters/center').occupied, 3);
  assert.equal((await previewClearCenter(store.db, 'admin', 'center')).memberCount, 3);
});

test('changed attendance invalidates confirmation without partial checkout', async () => {
  const store = await fixture();
  const preview = await previewClearCenter(store.db, 'bo', 'center');
  await store.checkin('new-arrival', 'center', 'H-DELACRUZ', ['manual-ana']);
  const before = JSON.stringify([...store.records]);
  await assert.rejects(clearEvacuationCenter(store.db, 'bo', 'center', preview.confirmation), error => error.status === 409 && error.code === 'attendance_changed');
  assert.equal(JSON.stringify([...store.records]), before);
});

test('concurrent clears and lost-response retries create one clear operation', async () => {
  const store = await fixture();
  const preview = await previewClearCenter(store.db, 'bo', 'center');
  const results = await Promise.all([clearEvacuationCenter(store.db, 'bo', 'center', preview.confirmation), clearEvacuationCenter(store.db, 'bo', 'center', preview.confirmation)]);
  assert.deepEqual(results.map(row => row.status), ['checked_out', 'already_processed']);
  assert.equal(store.records.get('evacuationCenters/center').occupied, 0);
  await store.checkin('later', 'center', 'H-DELACRUZ', ['manual-maria']);
  await clearEvacuationCenter(store.db, 'bo', 'center', preview.confirmation);
  assert.equal(store.records.get('evacuationCenters/center').occupied, 1);
});

test('partial previous checkouts are excluded and inconsistent occupancy blocks all writes', async () => {
  const store = await fixture();
  await checkoutCenterAttendance(store.db, 'bo', 'center', 'second', ['head']);
  const preview = await previewClearCenter(store.db, 'bo', 'center');
  assert.equal(preview.memberCount, 2);
  store.records.get('evacuationCenters/center').occupied = 10;
  store.records.get('evacuationCenters/center').currentOccupancy = 10;
  store.records.get('evacuationCenters/center').occupancyCount = 10;
  const before = JSON.stringify([...store.records]);
  await assert.rejects(clearEvacuationCenter(store.db, 'bo', 'center', preview.confirmation), error => error.status === 409);
  assert.equal(JSON.stringify([...store.records]), before);
});

test('empty centers report zero affected members and invalid confirmations are rejected', async () => {
  const store = await fixture();
  store.records.set('evacuationCenters/empty', { name: 'Empty Center', barangayId: 'wawa', occupied: 0, capacity: 10, status: 'OPEN' });
  const preview = await previewClearCenter(store.db, 'bo', 'empty');
  assert.equal(preview.memberCount, 0);
  assert.equal(preview.householdCount, 0);
  assert.throws(() => clearEvacuationCenter(store.db, 'bo', 'center', undefined), error => error.status === 400);
  await assert.rejects(clearEvacuationCenter(store.db, 'bo', 'other', preview.confirmation), error => error.status === 409);
});

test('oversized or inconsistent center attendance fails without any writes', async () => {
  const store = await fixture();
  for (let i = 0; i < 401; i++) store.records.set('evacuationRecords/extra-' + i, { evacuationCenterId: 'center', status: 'checked_in' });
  const before = JSON.stringify([...store.records]);
  await assert.rejects(previewClearCenter(store.db, 'bo', 'center'), error => error.status === 409);
  assert.equal(JSON.stringify([...store.records]), before);
});

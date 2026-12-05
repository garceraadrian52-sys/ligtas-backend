const {test,beforeEach}=require('node:test'),assert=require('node:assert/strict');
const {householdStore}=require('./helpers/householdStore.cjs');
require.cache[require.resolve('../dist/config/firebaseAdmin')]={exports:{db:{}}};
const {recordAttendance,checkoutCenterAttendance,previewHouseholdCheckout,checkoutHouseholdAttendance}=require('../dist/services/evacuationAttendance');
const {loadHouseholdAttendance}=require('../dist/services/householdAttendance');
const {loadCenterAttendanceSummary}=require('../dist/services/centerAttendanceSummary');
let store;
beforeEach(()=>{
 store=householdStore();store.household.members.push({id:'fourth',name:'Fourth Member',relationship:'Child'});
 for(const id of ['borol_1st','borol_2nd'])store.records.set('barangays/'+id,{name:id});
 for(const [uid,area]of [['bo','borol_1st'],['other-bo','borol_2nd']])store.records.set('users/'+uid,{role:'BARANGAY_OFFICIAL',barangayId:area});
 store.records.set('users/admin',{role:'LGU_ADMIN'});
 for(const [id,area]of [['a','borol_1st'],['b','borol_2nd']])store.records.set('evacuationCenters/'+id,{name:'Center '+id,barangayId:area,occupied:0,currentOccupancy:0,occupancyCount:0,capacity:100,status:'OPEN'});
});
const body=(id,memberIds)=>({id,householdId:'H-DELACRUZ',memberIds});
test('one selected member of four checks in; others remain not checked in and all retain their household',async()=>{
 const before=JSON.stringify(store.household);await recordAttendance(store.db,'bo','a',body('one',['head']));
 const roster=await loadHouseholdAttendance(store.db,'juan','H-DELACRUZ');
 assert.equal(roster.totalMembers,4);assert.equal(roster.checkedInCount,1);
 assert.deepEqual(roster.members.map(m=>m.status),['Checked In','Not Checked In','Not Checked In','Not Checked In']);
 assert.equal(store.records.get('evacuationCenters/a').occupied,1);assert.equal(JSON.stringify(store.household),before);
});
test('members independently occupy different centers; individual checkout changes only its own center and retains history',async()=>{
 await recordAttendance(store.db,'bo','a',body('one',['head']));await recordAttendance(store.db,'other-bo','b',body('two',['manual-maria']));
 let roster=await loadHouseholdAttendance(store.db,'juan','H-DELACRUZ');assert.equal(roster.checkedInCount,2);assert.equal(roster.members[0].centerId,'a');assert.equal(roster.members[1].centerId,'b');
 assert.deepEqual(store.records.get('activeEvacuations/H-DELACRUZ').centerIds,['a','b']);
 const summary=await loadCenterAttendanceSummary(store.db,{role:'BARANGAY_OFFICIAL',barangayId:'borol_1st'},'a');assert.equal(summary.activeOccupancy,1);assert.equal(summary.households[0].checkedInCount,2);assert.equal(summary.reconciliation.state,'matched');
 await checkoutCenterAttendance(store.db,'bo','a','one',['head']);await checkoutCenterAttendance(store.db,'bo','a','one',['head']);
 roster=await loadHouseholdAttendance(store.db,'juan','H-DELACRUZ');assert.equal(roster.checkedInCount,1);assert.equal(roster.members[0].status,'Checked Out');assert.ok(roster.members[0].checkedOutAt);assert.equal(roster.members[1].status,'Checked In');
 assert.equal(store.records.get('evacuationCenters/a').occupied,0);assert.equal(store.records.get('evacuationCenters/b').occupied,1);
 assert.deepEqual(store.records.get('evacuationRecords/one').memberIds,['head']);assert.equal(roster.members[0].history.length,1);
 const logs=[...store.records].filter(([path,row])=>path.startsWith('auditLogs/')&&row.action==='evacuation_checkout').map(([,row])=>row);
 assert.equal(logs.length,1);assert.deepEqual(logs[0].details.recordIds,['one']);
});
test('concurrent requests at different centers cannot check in the same member twice',async()=>{
 const results=await Promise.all([recordAttendance(store.db,'bo','a',body('one',['head'])),recordAttendance(store.db,'other-bo','b',body('two',['head']))]);
 assert.equal(results.reduce((sum,row)=>sum+row.addedCount,0),1);
 assert.equal(store.records.get('evacuationCenters/a').occupied+store.records.get('evacuationCenters/b').occupied,1);
});
test('partial duplicates at another center add only eligible selected members',async()=>{
 await recordAttendance(store.db,'bo','a',body('one',['head']));const result=await recordAttendance(store.db,'other-bo','b',body('two',['head','manual-maria']));
 assert.equal(result.addedCount,1);assert.equal(result.duplicateCount,1);assert.deepEqual(store.records.get('evacuationRecords/two').memberIds,['manual-maria']);
 await assert.rejects(checkoutCenterAttendance(store.db,'bo','b','two',['manual-maria']),e=>e.status===403);
});
test('unrelated residents, BOs, disabled accounts and stale membership profiles cannot read private household attendance',async()=>{
 for(const uid of ['other','bo'])await assert.rejects(loadHouseholdAttendance(store.db,uid,'H-DELACRUZ'),e=>e.status===403);
 store.records.get('users/juan').disabled=true;await assert.rejects(loadHouseholdAttendance(store.db,'juan','H-DELACRUZ'),e=>e.status===403);
});
test('legacy single-center active indices remain compatible and acquire per-member tracking without a migration',async()=>{
 store.records.set('activeEvacuations/H-DELACRUZ',{householdId:'H-DELACRUZ',memberIds:['head'],evacuationCenterId:'a',barangayId:'wawa',centerBarangayId:'borol_1st'});
 store.records.set('evacuationRecords/legacy',{householdId:'H-DELACRUZ',memberIds:['head'],memberNames:['Juan'],peopleCount:1,status:'checked_in',evacuationCenterId:'a',barangayId:'wawa'});
 Object.assign(store.records.get('evacuationCenters/a'),{occupied:1,currentOccupancy:1,occupancyCount:1});
 await recordAttendance(store.db,'other-bo','b',body('two',['manual-maria']));await checkoutCenterAttendance(store.db,'bo','a','legacy',['head']);
 assert.equal(store.records.get('evacuationRecords/legacy').status,'checked_out');assert.equal(store.records.get('evacuationCenters/b').occupied,1);
});
test('household checkout resolves legacy stays using attendance evidence and decrements only those members', async () => {
 const householdId = 'H-DELACRUZ';
 const timestamp = new Date('2026-12-04T08:00:00Z');
 const legacyIndex = {memberIds:['head'],evacuationCenterId:'a'};
 store.records.set('activeEvacuations/'+householdId, legacyIndex);
 store.records.set('evacuationRecords/legacy', {
   householdId,memberIds:['head'],memberNames:['Juan'],peopleCount:1,status:'checked_in',
   evacuationCenterId:'a',barangayId:'wawa',recordedAt:timestamp,
 });
 Object.assign(store.records.get('evacuationCenters/a'),{occupied:5,currentOccupancy:5,occupancyCount:5});
 const preview = await previewHouseholdCheckout(store.db, 'bo', 'a', householdId);
 assert.deepEqual(preview.members, [{memberId:'head',name:'Juan Dela Cruz',centerId:'a',centerName:'Center a'}]);
 store.records.set('activeEvacuations/'+householdId, {...legacyIndex,householdId:'H-OTHER'});
 await assert.rejects(checkoutHouseholdAttendance(store.db, 'bo', 'a', householdId, preview.confirmation), error => error.status === 409);
 store.records.set('activeEvacuations/'+householdId, legacyIndex);
 store.records.get('evacuationRecords/legacy').barangayId = 'other-municipality';
 await assert.rejects(checkoutHouseholdAttendance(store.db, 'bo', 'a', householdId, preview.confirmation), error => error.status === 403);
 assert.equal(store.records.get('evacuationCenters/a').occupied, 5);
 store.records.get('evacuationRecords/legacy').barangayId = 'wawa';
 const result = await checkoutHouseholdAttendance(store.db, 'bo', 'a', householdId, preview.confirmation);
 assert.deepEqual(result, {status:'checked_out',checkedOutCount:1});
 assert.equal(store.records.get('evacuationCenters/a').occupied, 4);
 assert.equal(store.records.get('evacuationRecords/legacy').recordedAt, timestamp);
 assert.equal(store.records.get('evacuationRecords/legacy').status, 'checked_out');
 assert.deepEqual(store.records.get('activeEvacuations/'+householdId).memberIds, []);
});
test('center history remains accessible after the last member checks out and never changes occupancy',async()=>{
 await recordAttendance(store.db,'bo','a',body('one',['head','manual-maria']));
 await checkoutCenterAttendance(store.db,'bo','a','one',['head']);
 let summary=await loadCenterAttendanceSummary(store.db,{role:'LGU_ADMIN',barangayId:null},'a');
 assert.equal(summary.checkoutHistory.length,1);assert.equal(summary.checkoutHistory[0].memberId,'head');assert.equal(summary.activeOccupancy,1);
 await checkoutCenterAttendance(store.db,'bo','a','one',['manual-maria']);
 summary=await loadCenterAttendanceSummary(store.db,{role:'LGU_ADMIN',barangayId:null},'a');
 assert.equal(summary.records.length,0);assert.equal(summary.checkoutHistory.length,2);assert.ok(summary.checkoutHistory.every(row=>Number.isFinite(row.checkedOutAt)));
 assert.equal(summary.activeOccupancy,0);assert.equal(store.records.get('evacuationCenters/a').occupied,0);
});
test('unchanged v3 attendance reuses household history while checkout invalidates it immediately',async()=>{
 await recordAttendance(store.db,'bo','a',body('one',['head','manual-maria']));let historyReads=0;
 const transaction=store.db.runTransaction.bind(store.db);
 store.db.runTransaction=callback=>transaction(tx=>{const read=tx.get.bind(tx);tx.get=ref=>{if(ref.collection==='evacuationRecords'&&ref.filters.some(([field])=>field==='householdId'))historyReads++;return read(ref);};return callback(tx);});
 const actor={role:'LGU_ADMIN',barangayId:null};await loadCenterAttendanceSummary(store.db,actor,'a');assert.equal(historyReads,1);
 await loadCenterAttendanceSummary(store.db,actor,'a');assert.equal(historyReads,1);
 await checkoutCenterAttendance(store.db,'bo','a','one',['head']);const summary=await loadCenterAttendanceSummary(store.db,actor,'a');
 assert.equal(historyReads,2);assert.equal(summary.households[0].members[0].status,'Checked Out');assert.equal(summary.activeOccupancy,1);
});
test('malformed member-center indices fail safely instead of reassigning an active member',async()=>{
 await recordAttendance(store.db,'bo','a',body('one',['head']));delete store.records.get('activeEvacuations/H-DELACRUZ').memberStays.head;
 const before=JSON.stringify([...store.records]);await assert.rejects(recordAttendance(store.db,'other-bo','b',body('two',['head'])),e=>e.status===409);
 assert.equal(JSON.stringify([...store.records]),before);
});
test('legacy numeric timestamps and checkouts without a recorded time keep their original status and evidence',()=>{
 const {householdRoster}=require('../dist/services/householdAttendance');
 const roster=householdRoster('H-DELACRUZ',store.household,[{id:'legacy',householdId:'H-DELACRUZ',memberIds:['head','manual-maria'],evacuationCenterId:'a',recordedAt:1700000000000,status:'checked_out',memberCheckouts:{head:{checkedOutAt:1700001000000}}}]);
 assert.equal(roster.members[0].checkedInAt,1700000000000);assert.equal(roster.members[0].checkedOutAt,1700001000000);
 assert.equal(roster.members[1].status,'Checked Out');assert.equal(roster.members[1].checkedOutAt,null);
});

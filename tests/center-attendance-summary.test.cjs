const {test}=require('node:test');const assert=require('node:assert/strict');const {summarizeCenterAttendance,loadCenterAttendanceSummary}=require('../dist/services/centerAttendanceSummary');
const record=(id,members,extra={})=>({id,householdId:'house',householdName:'Recorded household',status:'checked_in',memberIds:members,memberNames:members.map(id=>'Member '+id),peopleCount:members.length,recordedAt:'2026-11-21T00:00:00Z',...extra});
test('an unexplained saved balance never becomes an occupied headcount or advertised spare capacity',()=>{
 const center={id:'gym',status:'OPEN',capacity:500,occupied:51,currentOccupancy:51,occupancyCount:51};
 const result=summarizeCenterAttendance(center,[record('stay',['a'])],[{id:'house',evacuationCenterId:'gym',memberIds:['a']}]);
 assert.deepEqual(result.occupancy,{confirmed:1,available:null,state:'review_required'});
 assert.equal(result.reconciliation.savedOccupancy,51);
 assert.equal(result.reconciliation.recordedMembers,1);
 assert.equal(result.reconciliation.activeMembers,1);
 const reconciled={...center,occupied:1,currentOccupancy:1,occupancyCount:1};
 assert.deepEqual(summarizeCenterAttendance(reconciled,[record('stay',['a'])],[{id:'house',evacuationCenterId:'gym',memberIds:['a']}]).occupancy,
   {confirmed:1,available:499,state:'matched'});
});
test('summary deduplicates actual members and preserves saved legacy occupancy without writing',()=>{const center={occupied:12,currentOccupancy:12,occupancyCount:12};const result=summarizeCenterAttendance(center,[],[]);assert.equal(result.reconciliation.state,'legacy_or_unlinked');assert.equal(result.center.occupied,12);assert.equal(result.reconciliation.recordCount,0);assert.deepEqual(center,{occupied:12,currentOccupancy:12,occupancyCount:12});});
test('matched check-ins, partial check-outs and transfers remain tied to the current center',()=>{const records=[record('one',['a']),record('two',['b'],{recordedAt:'2026-11-21T01:00:00Z'}),record('old',['x'],{status:'checked_out'})];const result=summarizeCenterAttendance({occupied:2,currentOccupancy:2,occupancyCount:2},records,[{householdId:'house',memberIds:['a','b']}]);assert.equal(result.reconciliation.state,'matched');assert.equal(result.records.length,2);assert.equal(result.records[0].id,'two');assert.equal(result.reconciliation.recordedMembers,2);assert.equal(summarizeCenterAttendance({occupied:1},records,[{householdId:'house',memberIds:['a']}]).reconciliation.state,'review_required');});
test('mismatched member identities, inconsistent aliases, unknown statuses and incomplete legacy records require review',()=>{assert.equal(summarizeCenterAttendance({occupied:1},[record('one',['a'])],[{householdId:'house',memberIds:['b']}]).reconciliation.state,'review_required');assert.equal(summarizeCenterAttendance({occupied:1,currentOccupancy:2},[record('one',['a'])],[{householdId:'house',memberIds:['a']}]).reconciliation.state,'review_required');assert.equal(summarizeCenterAttendance({occupied:3},[{id:'legacy',status:'checked_in',peopleCount:3}],[]).reconciliation.state,'unknown');assert.equal(summarizeCenterAttendance({occupied:0},[{status:'not-recorded'}],[]).reconciliation.state,'unknown');});
test('read-only attendance endpoint denies residents and foreign or unassigned BOs before reading household records',async()=>{let queries=0;const db={doc:()=>({}),collection:()=>{queries++;throw Error('must not query')},runTransaction:async cb=>cb({get:async()=>({exists:true,data:()=>({barangayId:'wawa',occupied:0})})})};for(const actor of [{role:'RESIDENT',barangayId:'wawa'},{role:'BARANGAY_OFFICIAL',barangayId:'santol'},{role:'BARANGAY_OFFICIAL',barangayId:null}])await assert.rejects(loadCenterAttendanceSummary(db,actor,'center'),{status:403});assert.equal(queries,0);});

test('individual checkouts count active people rather than households while retaining original evidence',()=>{
 const original=record('r',['a','b'],{memberCheckouts:{a:{checkedOutAt:new Date(),checkedOutBy:'bo'}}});const before=JSON.stringify(original);
 const summary=summarizeCenterAttendance({occupied:1},[original],[{id:'house',householdId:'house',memberIds:['b']}]);
 assert.equal(summary.activeOccupancy,1);assert.equal(summary.records[0].peopleCount,1);assert.equal(summary.records[0].members[0].id,'b');assert.equal(summary.records[0].members[0].name,'Member b');assert.equal(summary.reconciliation.state,'matched');assert.equal(JSON.stringify(original),before);
});

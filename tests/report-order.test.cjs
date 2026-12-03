const {test}=require('node:test'),assert=require('node:assert/strict');
const {newestReportFirst}=require('../dist/services/reportOrder');
test('backend report chronology ignores status, priority and review times; serialized timestamps and stable ID ties are ordered before pagination',()=>{
 const records=[{id:'old',createdAt:{seconds:1},priority:'Critical',updatedAt:'2099-01-01'},
  {id:'resolved',createdAt:{_seconds:300},status:'Resolved'},
  {id:'b',createdAt:new Date(200000)},{id:'a',createdAt:{toMillis:()=>200000}},
  {id:'legacy',submittedAt:'1970-01-01T08:01:40+08:00'}];
 assert.deepEqual([...records].sort(newestReportFirst).map(r=>r.id),['resolved','a','b','legacy','old']);
 assert.equal(records[0].id,'old');
});

test('the shared report API reader sorts complete legacy/new results and preserves scoped cache reuse',async()=>{
 let reads=0,scope=null;
 const records=[{id:'old',createdAt:{seconds:1},status:'Pending'},
 {id:'latest',submittedAt:'2026-12-03T00:00:00Z',status:'Resolved'},
 {id:'no-created-at',submittedAt:'2026-12-02T00:00:00Z',status:'Rejected'}];
 const source={where(field,op,value){assert.equal(field,'barangayId');assert.equal(op,'==');scope=value;return this;},async get(){reads++;return {docs:records.map(row=>({id:row.id,data:()=>({...row})}))};}};
 require.cache[require.resolve('../dist/config/firebaseAdmin')]={exports:{db:{collection(name){assert.equal(name,'reports');return source;}}}};
 const {listReports,invalidateReportReads}=require('../dist/services/reportReads');invalidateReportReads();
 assert.deepEqual((await listReports('wawa')).map(row=>row.id),['latest','no-created-at','old']);
 assert.equal(scope,'wawa');assert.equal(reads,1);await listReports('wawa');assert.equal(reads,1);
 invalidateReportReads();await listReports('wawa');assert.equal(reads,2);
});

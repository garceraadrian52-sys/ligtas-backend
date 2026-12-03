const {test,beforeEach,before,after}=require('node:test'),assert=require('node:assert/strict'),express=require('express');
const {householdStore}=require('./helpers/householdStore.cjs');let store;
const db={doc:(...args)=>store.db.doc(...args),collection:(...args)=>store.db.collection(...args),runTransaction:(...args)=>store.db.runTransaction(...args)};
require.cache[require.resolve('../dist/config/firebaseAdmin')]={exports:{db,auth:{verifyIdToken:async uid=>({uid})}}};
const {emergencyOperationsSummary,endEmergencyOperations}=require('../dist/services/emergencyClosure');
const actor={uid:'admin',name:'Administrator',role:'LGU_ADMIN',barangayId:null};
beforeEach(()=>{
 store=householdStore();store.records.set('users/admin',{role:'LGU_ADMIN'});store.records.set('users/bo',{role:'BARANGAY_OFFICIAL',barangayId:'wawa'});
 store.records.set('systemSettings/emergencyMode',{active:true,revision:2});
 store.records.set('reports/active',{type:'flood',status:'Pending'});store.records.set('reports/history',{type:'flood',status:'Resolved'});
 for(const id of ['one','two'])store.records.set('alerts/'+id,{title:id,status:'published',validityMode:'manual',publishedAt:new Date('2026-01-01')});
 store.records.set('alerts/draft',{title:'Draft',status:'draft'});store.records.set('alerts/history',{title:'History',status:'deactivated'});
 store.records.set('evacuationCenters/a',{name:'Center',occupied:1});store.records.set('evacuationRecords/stay',{householdId:'H-DELACRUZ',evacuationCenterId:'a',memberIds:['head'],status:'checked_in'});
});
const request=summary=>({expectedRevision:summary.revision,reviewToken:summary.reviewToken,alertIds:['one']});
test('closure summary counts current individual members and active records without writing',async()=>{
 const before=JSON.stringify([...store.records]);const summary=await emergencyOperationsSummary(db);
 assert.equal(summary.activeFloodReports,1);assert.equal(summary.activeAlertCount,2);assert.equal(summary.checkedInMembers,1);assert.equal(summary.centers[0].checkedInMembers,1);assert.equal(JSON.stringify([...store.records]),before);
});
test('authorized closure deactivates only explicitly selected alerts and preserves unresolved reports, stays and history',async()=>{
 const before=new Map([...store.records].map(([path,value])=>[path,JSON.stringify(value)]));const summary=await emergencyOperationsSummary(db);
 const result=await endEmergencyOperations(db,actor,request(summary));assert.equal(result.active,false);assert.equal(result.revision,3);
 assert.equal(store.records.get('alerts/one').status,'deactivated');assert.equal(store.records.get('alerts/two').status,'published');
 for(const path of ['reports/active','reports/history','evacuationRecords/stay','households/H-DELACRUZ','alerts/draft','alerts/history','evacuationCenters/a'])assert.equal(JSON.stringify(store.records.get(path)),before.get(path));
 const logs=[...store.records].filter(([path])=>path.startsWith('auditLogs/')).map(([,data])=>data);assert.ok(logs.some(log=>log.action==='emergency_operations_ended'));assert.ok(logs.some(log=>log.action==='alert_deactivated'));
 const count=logs.length;await endEmergencyOperations(db,actor,request(summary));assert.equal([...store.records].filter(([path])=>path.startsWith('auditLogs/')).length,count);
});
test('changed attendance or alerts invalidate a previously reviewed closure snapshot',async()=>{
 const summary=await emergencyOperationsSummary(db);store.records.get('evacuationRecords/stay').memberIds.push('second');
 await assert.rejects(endEmergencyOperations(db,actor,request(summary)),e=>e.status===409);assert.equal(store.records.get('systemSettings/emergencyMode').active,true);assert.equal(store.records.get('alerts/one').status,'published');
});
test('non-admin roles and invalid selections cannot close an emergency',async()=>{
 const summary=await emergencyOperationsSummary(db);
 for(const role of ['RESIDENT','BARANGAY_OFFICIAL'])await assert.rejects(async()=>endEmergencyOperations(db,{...actor,role},request(summary)),e=>e.status===403);
 await assert.rejects(endEmergencyOperations(db,actor,{...request(summary),alertIds:['draft']}),e=>e.status===409);
 await assert.rejects(async()=>endEmergencyOperations(db,actor,{...request(summary),alertIds:['one','one']}),e=>e.status===400);
});
const app=express();app.use(express.json());app.use('/',require('../dist/routes/support').default);let server,base;
before(async()=>{server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});base='http://127.0.0.1:'+server.address().port;});
after(()=>{server.closeAllConnections();server.close();});
test('closure endpoints enforce verified authentication and municipal roles',async()=>{
 for(const uid of ['', 'juan','bo']){
  const headers=uid?{Authorization:'Bearer '+uid}:{};
  assert.equal((await fetch(base+'/emergency-mode/summary',{headers})).status,uid?403:401);
  assert.equal((await fetch(base+'/emergency-mode/end',{method:'POST',headers})).status,uid?403:401);
 }
 const response=await fetch(base+'/emergency-mode/summary',{headers:{Authorization:'Bearer admin'}});assert.equal(response.status,200);
});

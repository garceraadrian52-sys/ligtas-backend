const assert=require('node:assert/strict');
const {test,before,after}=require('node:test');
const host=process.env.FIRESTORE_EMULATOR_HOST;
if(!host){test('panel emergency closure real transaction',{skip:'Requires local Firestore emulator'},()=>{});}
else{
 assert.match(host,/^127\.0\.0\.1:\d+$/);
 const projectId='demo-ligtas-panel-emergency';
 const {initializeApp,deleteApp}=require('firebase-admin/app'),{getFirestore}=require('firebase-admin/firestore');
 const app=initializeApp({projectId},'panel-emergency'),db=getFirestore(app);
 require.cache[require.resolve('../dist/config/firebaseAdmin')]={exports:{db}};
 const {emergencyOperationsSummary,endEmergencyOperations}=require('../dist/services/emergencyClosure');
 const actor={uid:'admin',name:'Test Admin',role:'LGU_ADMIN'};
 before(async()=>{
  const reset=await fetch(`http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`,{method:'DELETE'});assert(reset.ok);
  await Promise.all(Object.entries({
   'systemSettings/emergencyMode':{active:true,revision:1},'reports/flood':{type:'flood',status:'Pending'},
   'alerts/one':{title:'Active alert',status:'published',validityMode:'manual'},'alerts/two':{title:'Keep active',status:'published',validityMode:'manual'},
   'evacuationCenters/center':{name:'Center',occupied:1},'evacuationRecords/stay':{householdId:'original-household',memberIds:['original-member'],evacuationCenterId:'center',status:'checked_in',recordedAt:new Date()},
  }).map(([path,data])=>db.doc(path).set(data)));
 });
 after(async()=>{await db.terminate();await deleteApp(app);});
 test('real Firestore review token rejects changed operations, then closes only selected alerts with atomic logs and no attendance changes',async()=>{
  const summary=await emergencyOperationsSummary(db);
  await db.doc('reports/flood').update({description:'Reviewed separately'});
  await assert.rejects(endEmergencyOperations(db,actor,{expectedRevision:summary.revision,reviewToken:summary.reviewToken,alertIds:['one']}),e=>e.status===409);
  assert.equal((await db.doc('systemSettings/emergencyMode').get()).get('active'),true);assert.equal((await db.collection('auditLogs').get()).size,0);
  const current=await emergencyOperationsSummary(db),before=(await db.doc('evacuationRecords/stay').get()).data();
  await endEmergencyOperations(db,actor,{expectedRevision:current.revision,reviewToken:current.reviewToken,alertIds:['one']});
  assert.equal((await db.doc('systemSettings/emergencyMode').get()).get('active'),false);
  assert.equal((await db.doc('alerts/one').get()).get('status'),'deactivated');assert.equal((await db.doc('alerts/two').get()).get('status'),'published');
  assert.deepEqual((await db.doc('evacuationRecords/stay').get()).data(),before);assert.equal((await db.doc('reports/flood').get()).get('status'),'Pending');
  assert.equal((await db.doc('evacuationCenters/center').get()).get('occupied'),1);assert.equal((await db.collection('auditLogs').get()).size,2);
 });
}

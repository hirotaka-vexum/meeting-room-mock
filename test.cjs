// node test.cjs [--chrome]   Google への接続なし
const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict');
const day='2030-05-10', start=Date.parse(day+'T09:00+09:00');
let now=start-86400000, locked=false, fail=false;
const api={
 Date:class extends Date {static now(){return now}},
 LockService:{getScriptLock:()=>({waitLock(){assert(!locked);locked=true},releaseLock(){locked=false}})},
 Sheets:{Spreadsheets:{
  get:()=>({sheets:names.map((title,sheetId)=>({properties:{title,sheetId}}))}),
  Values:{batchGet:(_,opts)=>({valueRanges:opts.ranges.map(range=>({values:db[range.split('!')[0]]}))})},
  batchUpdate:({requests})=>{
   assert(locked);
   const copy=structuredClone(db);
   for(const request of requests){
    const op=request.updateCells||request.appendCells;
    const row=op.rows[0].values.map(c=>Object.values(c.userEnteredValue)[0]);
    if(op.start) copy[names[op.start.sheetId]][op.start.rowIndex][op.start.columnIndex]=row[0];
    else {if(fail) throw Error('failed');copy[names[op.sheetId]].push(row);}
   }
   db=copy;
  }
 }}
};
vm.createContext(api);
const headers=vm.runInContext(fs.readFileSync(__dirname+'/Code.gs','utf8')+'\nHEAD',api);
const names=Object.keys(headers);
let db=Object.fromEntries(names.map(n=>[n,[headers[n]]]));
db.rooms.push([1,'第1会議室',10,15,true],[2,'役員会議室',20,30,true]);
db.users.push([1,'佐野','ACTIVE','MEMBER'],[2,'三宅','ACTIVE','ADMIN'],[3,'休職','LEAVE','MEMBER']);
const book=(a='09',b='10',userId=1)=>api.createReservation({roomId:'1',start:day+'T'+a+':00',end:day+'T'+b+':00',userId});
const admin=api.cancelReservationAsAdmin, own=api.cancelOwnReservation, detail=api.getReservationDetail;
const reject=(fn,message)=>assert.throws(fn,e=>e.message===message);
assert.equal(book().id,1);
assert.throws(()=>book(),/すでに/);
assert.throws(()=>book('09','09',3),/開始日時/);
assert.throws(()=>book('09','10',3),/有効/);
book('10','11');book('11','12');
assert.throws(()=>book('12','13'),/3件/);
now++; assert.throws(()=>own(1,1,''),/24/); now--;
own(1,1,'');assert.equal(detail(1).history[0].reason,'（理由の記載なし）');
assert.equal(detail(1).history[0].proxy,false);
book();
for(const id of [undefined,'',999]) reject(()=>admin(id,1,''),'対象の予約が見つかりません。');
reject(()=>admin(1,1,''),'代理キャンセルの権限がありません。');
for(const reason of [undefined,'',' 　 ']) reject(()=>admin(1,2,reason),'代理キャンセルの理由を入力してください。');
reject(()=>admin(1,2,'あ'.repeat(201)),'理由は200文字以内で入力してください。');
const state='この予約はキャンセルできる状態ではありません。';
reject(()=>admin(1,2,'理由'),state);
fail=true;reject(()=>admin(4,2,'理由'),'failed');fail=false;
assert.equal(detail(4).status,'BOOKED');assert.equal(detail(4).history.length,0);
now++; const why='あ'.repeat(200);
assert.equal(admin('04','2',' '+why+'　').message,'キャンセルしました。');
reject(()=>admin(4,2,why),state);
assert.equal(detail(4).history.length,1);
assert.equal(detail(4).history[0].reason,why);assert(detail(4).history[0].proxy);
for(const [i,status] of ['IN_USE','USED','AUTO_CANCELED'].entries()){
 const row=db.reservations[2].slice();row[0]=5+i;row[1]=2;row[4]=2;row[5]=status;db.reservations.push(row);
 reject(()=>admin(row[0],2,'理由'),state);
}
book();
assert.equal(api.getReservations(day).rows.map(r=>r.id).join(),'1,4,8,2,3,5,6,7');
console.log('GAS mock OK');
async function browserTest(){
 const b=await require('playwright').chromium.launch({channel:'chrome'});
 try{
 const p=await b.newPage();
 p.setDefaultTimeout(6000);
 p.on('pageerror',console.error);
 await p.exposeFunction('rpc',(method,args)=>api[method](...args));
 await p.addInitScript(()=>{
  window.google={script:{run:{withSuccessHandler(ok){return {withFailureHandler(bad){return new Proxy({},{get:(_,method)=>(...args)=>window.rpc(method,args).then(ok,bad)})}}}}}};
 });
 await p.goto(require('node:url').pathToFileURL(__dirname+'/index.html').href);
 await p.waitForSelector('#notice:not(:empty)');
 await p.locator('#day').fill(day);
 await p.waitForSelector('#rows tr:nth-child(8)');
 for(const label of ['予約済','利用中','利用済','キャンセル済','自動キャンセル済']) assert((await p.innerText('#rows')).includes(label));
 assert.equal(await p.locator('.off').count(),3);
 assert.equal(await p.locator('.off td').first().evaluate(e=>getComputedStyle(e).textDecorationLine),'line-through');
 await p.selectOption('#actor','2');
 await p.locator('.detail').nth(2).click();
 await p.fill('#reason','調整');
 await p.click('#execute');
 await p.waitForSelector('#history article');
 await p.click('#close');
 await p.setViewportSize({width:375,height:800});
 assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await p.click('#next');
 await p.getByText('この日に予約されている会議室はありません。').waitFor();
 await p.click('#new');await p.selectOption('#room','1');await p.click('#create button');
 await p.waitForSelector('#info:not([hidden])');
 assert((await p.innerText('#feedback')).includes('予約ID 9'));
 await p.click('#execute');await p.waitForSelector('#history article');
 assert((await p.innerText('#history')).includes('（理由の記載なし）'));
 console.log('Chrome OK');
 }finally{await b.close()}
}
if(process.argv.includes('--chrome')) browserTest().catch(e=>{console.error(e);process.exitCode=1});
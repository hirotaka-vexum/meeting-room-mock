const BOOK = '1M3owmlpBJPAqlCVK48FcPD-vjizcFBxl4SEE_ZvzyvY';
const TZ = 'Asia/Tokyo';
const HEAD = {
  rooms: ['id','name','capacity','grace_minutes','is_active'],
  users: ['id','name','status','role'],
  reservations: ['id','room_id','start_at','end_at','user_id','status','created_at'],
  cancellations: ['id','reservation_id','canceled_by','canceled_at','is_proxy','reason']
};
const DAY = 86400000;
const EPOCH = Date.UTC(1899,11,30) - 9*3600000;
const missing = '対象の予約が見つかりません。';

function doGet() {
  return HtmlService.createHtmlOutputFromFile('index').setTitle('会議室予約')
    .addMetaTag('viewport','width=device-width, initial-scale=1');
}

// エディタからのみ実行。既存の行・タブには書き込まない。
function setup_() {
  const book = SpreadsheetApp.openById(BOOK);
  if (Session.getScriptTimeZone() !== TZ) throw Error('プロジェクトを Asia/Tokyo に設定してください。');
  if (book.getSpreadsheetTimeZone() !== TZ) {
    if (book.getSheets().some(s => s.getLastRow())) throw Error('既存データを確認し、シートを日本時間に設定してください。');
    book.setSpreadsheetTimeZone(TZ);
  }
  for (const [name,header] of Object.entries(HEAD)) {
    const sheet = book.getSheetByName(name) || book.insertSheet(name);
    if (sheet.getLastRow()) continue;
    sheet.appendRow(header);
    sheet.setFrozenRows(1);
    sheet.getRange(1,1,1,header.length).setBackground('#164e48').setFontColor('white').setFontWeight('bold');
    if (name === 'rooms') {
      sheet.getRange(2,1,5,5).setValues([10,10,15,30,20].map((n,i) =>
        [i+1,i===4?'役員会議室':'第'+(i+1)+'会議室',n,i===4?30:15,true]));
    }
    const dates = name==='reservations'?['C2:D','G2:G']:name==='cancellations'?['D2:D']:[];
    dates.forEach(range => sheet.getRange(range).setNumberFormat('yyyy/mm/dd hh:mm:ss'));
    sheet.setColumnWidths(1,header.length,155);
  }
}

function locked_(work) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return work(); } finally { lock.releaseLock(); }
}

// 日時は Sheets のシリアル値で一括取得し、日本時間のミリ秒に変換する。
function read_(names) {
  const ranges = names.map(n => n+'!A:'+String.fromCharCode(64+HEAD[n].length));
  const result = Sheets.Spreadsheets.Values.batchGet(BOOK,{
    ranges, valueRenderOption:'UNFORMATTED_VALUE',dateTimeRenderOption:'SERIAL_NUMBER'
  });
  const db = {};
  names.forEach((name,i) => {
    const [header,...rows] = result.valueRanges[i].values || [];
    if (!header || header.join()!==HEAD[name].join()) throw Error(name+' の列名と順序を確認してください。');
    db[name] = [];
    rows.forEach((values,j) => {
      if (!values.length || values.every(v=>v==='')) return;
      const row = {index:j+1};
      header.forEach((key,k) => {
        let v = values[k];
        if (key.endsWith('_at')) {
          if (!Number.isFinite(v)) throw Error(name+' の'+(j+2)+'行目の日時を確認してください。');
          v = Math.round(v*DAY)+EPOCH;
        } else if (key==='id'||key.endsWith('_id')||key==='canceled_by') {
          v = id_(v);
          if (!Number.isSafeInteger(v)) throw Error(name+' の'+(j+2)+'行目のIDを確認してください。');
        }
        row[key] = v;
      });
      db[name].push(row);
    });
  });
  return db;
}
function id_(v) {
  return ['number','string'].includes(typeof v) && String(v).trim() && Number.isSafeInteger(Number(v)) ? Number(v) : NaN;
}
function next_(rows) { return rows.reduce((max,r)=>Math.max(max,r.id),0)+1; }
function find_(rows,id) { return rows.find(r=>r.id===id_(id)); }
function canceled_(r) { return ['CANCELED','AUTO_CANCELED'].includes(r.status); }
function local_(ms) { return new Date(ms+9*3600000).toISOString().slice(0,19); }
function parse_(s) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/.test(s)) throw Error('日時を正しく入力してください。');
  const ms = Date.parse(s+'+09:00');
  if (!Number.isFinite(ms)||!local_(ms).startsWith(s)) throw Error('日時を正しく入力してください。');
  return ms;
}
function view_(db,r) {
  return {id:r.id, room:find_(db.rooms,r.room_id)?.name || '#'+r.room_id,
    user:find_(db.users,r.user_id)?.name || '#'+r.user_id, userId:r.user_id,
    start:local_(r.start_at),end:local_(r.end_at),status:r.status};
}
function getReservations(date) {
  const start = parse_(date+'T00:00');
  const db = read_(['rooms','users','reservations']);
  const rows = db.reservations.filter(r=>r.start_at>=start && r.start_at<start+DAY)
    .sort((a,b)=>a.room_id-b.room_id || a.start_at-b.start_at || a.id-b.id);
  return {rows:rows.map(r=>view_(db,r)), rooms:db.rooms.filter(r=>r.is_active===true),
    users:db.users.filter(u=>u.status==='ACTIVE')};
}
function getReservationDetail(reservationId) {
  const db = read_(['rooms','users','reservations','cancellations']);
  const r = find_(db.reservations,reservationId);
  if (!r) throw Error(missing);
  const history = db.cancellations.filter(h=>h.reservation_id===r.id).map(h=>({
    actor:find_(db.users,h.canceled_by)?.name || '#'+h.canceled_by,
    time:local_(h.canceled_at),proxy:h.is_proxy,reason:h.reason || '（理由の記載なし）'
  }));
  return {...view_(db,r),history,canOwn:r.status==='BOOKED' && r.start_at-Date.now()>=DAY};
}

function sheetIds_() {
  const map = {};
  Sheets.Spreadsheets.get(BOOK,{fields:'sheets(properties(sheetId,title))'}).sheets
    .forEach(s=>map[s.properties.title]=s.properties.sheetId);
  return map;
}
function dateCell_(ms) {
  return {userEnteredValue:{numberValue:(ms-EPOCH)/DAY},
    userEnteredFormat:{numberFormat:{type:'DATE_TIME',pattern:'yyyy/mm/dd hh:mm:ss'}}};
}
function cell_(v) {
  if (typeof v==='object') return v;
  const key = typeof v==='boolean'?'boolValue':typeof v==='number'?'numberValue':'stringValue';
  return {userEnteredValue:{[key]:v}};
}
function append_(sheetId,values) {
  return {appendCells:{sheetId,rows:[{values:values.map(cell_)}],fields:'userEnteredValue,userEnteredFormat.numberFormat'}};
}

function createReservation(input) {
  const {roomId,start,end,userId} = input || {};
  if ([roomId,start,end,userId].some(v=>v==null || !String(v).trim()))
    throw Error('会議室・開始日時・終了日時・予約者をすべて指定してください。');
  const a = parse_(start), b = parse_(end);
  if (a>=b) throw Error('開始日時は終了日時より前にしてください。');
  return locked_(()=>{
    const db = read_(['rooms','users','reservations']);
    const user = find_(db.users,userId), room = find_(db.rooms,roomId);
    if (user?.status!=='ACTIVE') throw Error('有効な予約者を選択してください。');
    if (room?.is_active!==true) throw Error('利用可能な会議室を選択してください。');
    const active = db.reservations.filter(r=>!canceled_(r));
    if (active.some(r=>r.room_id===room.id && a<r.end_at && b>r.start_at))
      throw Error('この時間帯はすでに予約されています。');
    if (active.filter(r=>r.user_id===user.id && local_(r.start_at).slice(0,10)===start.slice(0,10)).length>=3)
      throw Error('予約は1人1日3件までです。');
    const id = next_(db.reservations);
    const row = [id,room.id,dateCell_(a),dateCell_(b),user.id,'BOOKED',dateCell_(Date.now())];
    Sheets.Spreadsheets.batchUpdate({requests:[append_(sheetIds_().reservations,row)]},BOOK);
    return {id,message:'予約しました。予約ID '+id};
  });
}

function cancelOwnReservation(reservationId,actorId,reason) {
  return cancel_(reservationId,actorId,reason,false);
}
function cancelReservationAsAdmin(reservationId,actorId,reason) {
  return cancel_(reservationId,actorId,reason,true);
}
function cancel_(reservationId,actorId,reason,proxy) {
  return locked_(()=>{
    const db = read_(['reservations','users','cancellations']);
    const r = find_(db.reservations,reservationId);
    if (!r) throw Error(missing);
    const actor = find_(db.users,actorId);
    if (proxy && actor?.role!=='ADMIN') throw Error('代理キャンセルの権限がありません。');
    if (!proxy && actor?.id!==r.user_id) throw Error('予約者本人のみキャンセルできます。');
    const why = String(reason??'').trim();
    if (proxy && !why) throw Error('代理キャンセルの理由を入力してください。');
    if (Array.from(why).length>200) throw Error('理由は200文字以内で入力してください。');
    if (r.status!=='BOOKED') throw Error('この予約はキャンセルできる状態ではありません。');
    if (proxy && actor.id===r.user_id) throw Error('自分の予約には本人キャンセルを使用してください。');
    const now = Date.now();
    if (!proxy && r.start_at-now<DAY) throw Error('本人キャンセルは開始24時間前までです。');
    const ids = sheetIds_();
    // 状態変更と履歴追加を同じ原子的なリクエストで確定する。
    Sheets.Spreadsheets.batchUpdate({requests:[
      {updateCells:{start:{sheetId:ids.reservations,rowIndex:r.index,columnIndex:5},
        rows:[{values:[cell_('CANCELED')]}],fields:'userEnteredValue'}},
      append_(ids.cancellations,[next_(db.cancellations),r.id,actor.id,dateCell_(now),proxy,why])
    ]},BOOK);
    return {id:r.id,message:'キャンセルしました。'};
  });
}

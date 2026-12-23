const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
const testToken = 'test-only-token-012345678901234567890123456789';
const day = '2030-01-15';
const instant = time => `${day}T${time}:00+09:00`;
const headers = {
  rooms: ['id', 'name', 'capacity', 'grace_minutes', 'is_active'],
  users: ['id', 'name', 'status', 'role'],
  reservations: ['id', 'room_id', 'start_at', 'end_at', 'user_id', 'status', 'created_at'],
  cancellations: ['id', 'reservation_id', 'canceled_by', 'canceled_at', 'is_proxy', 'reason']
};

// 本番と同じ公開関数を、実データに書き込まないシート・ロックの代替実装で実行する。
function fixture() {
  let now = new Date('2030-01-14T10:00:00+09:00').getTime();
  let locked = false;
  let busy = false;
  let failWrite = false;
  let batchCount = 0;
  let readCount = 0;
  class TestDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const sheets = {
    rooms: [headers.rooms, [1, '第1会議室', 10, 15, true], [2, '第2会議室', 10, 15, true],
      [3, '第3会議室', 15, 15, true], [4, '第4会議室', 30, 15, false], [5, '役員会議室', 20, 30, true]],
    users: [headers.users, [1, '社員1', 'ACTIVE', 'MEMBER'], ['2', '社員2', 'ACTIVE', 'MEMBER'],
      [3, '管理者', 'ACTIVE', 'ADMIN'], [4, '休職者', 'LEAVE', 'MEMBER'], [5, '退職者', 'RETIRED', 'MEMBER'],
      [6, '休職管理者', 'LEAVE', 'ADMIN']],
    reservations: [headers.reservations],
    cancellations: [headers.cancellations]
  };
  const names = Object.keys(sheets);
  function decode(cell) {
    const value = cell.userEnteredValue;
    if (cell.userEnteredFormat?.numberFormat?.type === 'DATE_TIME') {
      return new TestDate(Math.round((value.numberValue - 25569) * 86400000 - 9 * 3600000));
    }
    return value.numberValue ?? value.boolValue ?? value.stringValue;
  }
  const db = {
    getId: () => 'test-spreadsheet',
    getSheetByName: name => ({
      getSheetId: () => names.indexOf(name),
      getLastRow: () => sheets[name].length,
      getRange: (row, column, height, width) => ({
        getValues() {
          readCount++;
          return sheets[name].slice(row - 1, row - 1 + height).map(values =>
            Array.from({ length: width }, (_, index) => values[column - 1 + index] ?? ''));
        }
      })
    })
  };
  const context = vm.createContext({
    Date: TestDate,
    console,
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => ({ SPREADSHEET_ID: 'test-spreadsheet', GAS_API_TOKEN: testToken })[key] || null
    }) },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput(content) { return { content, setMimeType() { return this; } }; }
    },
    SpreadsheetApp: { openById: id => { assert.equal(id, 'test-spreadsheet'); return db; } },
    LockService: { getScriptLock: () => ({
      tryLock() { if (locked || busy) return false; locked = true; return true; },
      releaseLock() { assert.equal(locked, true); locked = false; }
    }) },
    Sheets: { Spreadsheets: { batchUpdate(body, id) {
      assert.equal(locked, true, 'writes must take place under the script lock');
      assert.equal(id, 'test-spreadsheet');
      if (failWrite) throw new Error('Simulated Sheets request failure');
      batchCount++;
      for (const request of body.requests) {
        if (request.updateCells) {
          const { start, rows } = request.updateCells;
          sheets[names[start.sheetId]][start.rowIndex][start.columnIndex] = decode(rows[0].values[0]);
        } else {
          const { sheetId, rows } = request.appendCells;
          sheets[names[sheetId]].push(...rows.map(row => row.values.map(decode)));
        }
      }
    } } }
  });
  vm.runInContext(source, context);
  function seed(id, room, startTime, endTime, user, status = 'BOOKED') {
    sheets.reservations.push([id, room, new TestDate(instant(startTime)), new TestDate(instant(endTime)), user, status,
      new TestDate('2030-01-01T09:00:00+09:00')]);
  }
  const input = (roomId = 1, start = '10:00', end = '11:00', userId = 1) => ({
    roomId, startAt: `${day}T${start}`, endAt: `${day}T${end}`, userId
  });
  const call = (name, ...args) => context[name](...args);
  return {
    sheets, seed, input, call,
    get batchCount() { return batchCount; }, get readCount() { return readCount; },
    get locked() { return locked; },
    setNow(value) { now = new Date(value).getTime(); }, setBusy(value) { busy = value; },
    setFailWrite(value) { failWrite = value; }
  };
}

test('F-1: 100件を上限なしで取得し、会議室・時刻順と全5状態を保持する', () => {
  const f = fixture();
  const states = ['BOOKED', 'IN_USE', 'USED', 'CANCELED', 'AUTO_CANCELED'];
  for (let i = 100; i > 0; i--) f.seed(i, (i % 5) + 1, i % 2 ? '10:00' : '09:00', '11:00', 1, states[i % 5]);
  const result = f.call('listReservations', day);
  assert.equal(result.ok, true);
  assert.equal(result.reservations.length, 100);
  assert.equal(f.readCount, 3, 'one range read per sheet');
  assert.equal(new Set(result.reservations.map(r => r.statusLabel)).size, 5);
  for (let i = 1; i < result.reservations.length; i++) {
    const previous = result.reservations[i - 1];
    const next = result.reservations[i];
    assert.ok(previous.roomId < next.roomId || (previous.roomId === next.roomId && previous.startAt <= next.startAt));
  }
  assert.equal(f.call('listReservations', '2030-01-16').reservations.length, 0);
  assert.equal(f.call('listReservations', '2030-02-30').ok, false);
});

test('F-2: B-1、B-2、B-3、B-4の順序と重複境界', () => {
  const f = fixture();
  f.seed(1, 1, '10:00', '11:00', 1);
  assert.equal(f.call('createReservation', { ...f.input(), roomId: '', userId: 4 }).message,
    '会議室、開始日時、終了日時、予約者を指定してください。');
  assert.equal(f.call('createReservation', f.input(1, '11:00', '11:00', 4)).message,
    '開始日時は終了日時より前にしてください。');
  assert.equal(f.call('createReservation', { ...f.input(), startAt: '2030-02-30T10:00' }).ok, false);
  assert.equal(f.call('createReservation', f.input(1, '10:00', '11:00', 4)).message,
    '予約者は在籍中の社員を指定してください。');
  assert.equal(f.call('createReservation', f.input(1, '10:59', '12:00', 2)).message,
    '同じ会議室に時間帯が重複する予約があります。');
  assert.equal(f.call('createReservation', f.input(1, '11:00', '12:00', '2')).reservationId, 2);
  assert.equal(f.sheets.reservations[2][5], 'BOOKED');
  assert.equal(f.sheets.reservations[2][4], 2);
  assert.equal(f.call('createReservation', f.input(4, '10:00', '11:00', 2)).ok, false);
});

test('F-2: キャンセル済みの枠に再予約可能、1日3件の上限とB-4優先', () => {
  const f = fixture();
  f.seed(1, 1, '10:00', '11:00', 1, 'CANCELED');
  f.seed(2, 2, '10:00', '11:00', 1, 'AUTO_CANCELED');
  f.seed(3, 3, '10:00', '11:00', 1);
  assert.equal(f.call('createReservation', f.input(3)).message, '同じ会議室に時間帯が重複する予約があります。');
  assert.equal(f.call('createReservation', f.input(5)).message, '予約は1人1日3件までです。');
  assert.equal(f.call('createReservation', f.input(1, '10:00', '11:00', 2)).ok, true);
  assert.equal(f.call('createReservation', f.input(2, '10:00', '11:00', 2)).ok, true);
});

test('予約一覧は開始日を基準とし、翌日の時間帯の重複も判定する', () => {
  const f = fixture();
  assert.equal(f.call('createReservation', { ...f.input(1, '23:00', '00:00'), endAt: '2030-01-16T01:00' }).ok, true);
  assert.equal(f.call('listReservations', day).reservations.length, 1);
  assert.equal(f.call('listReservations', '2030-01-16').reservations.length, 0);
  const nextDay = { roomId: 1, userId: 2, startAt: '2030-01-16T00:30', endAt: '2030-01-16T02:00' };
  assert.equal(f.call('createReservation', nextDay).ok, false);
  assert.equal(f.call('createReservation', { ...nextDay, startAt: '2030-01-16T01:00' }).ok, true);
});

test('F-3/F-5: 本人キャンセルの24時間境界、任意理由、履歴と枠の解放', () => {
  const f = fixture();
  f.seed(1, 1, '10:00', '11:00', 1);
  assert.equal(f.call('cancelOwnReservation', 1, 2, '').ok, false);
  assert.equal(f.call('cancelOwnReservation', '1', '1', '').ok, true);
  const result = f.call('getReservationDetail', 1);
  assert.equal(result.reservation.status, 'CANCELED');
  assert.equal(result.history[0].reason, '（理由の記載なし）');
  assert.equal(result.history[0].canceledBy, 1);
  assert.equal(result.history[0].canceledAt, '2030-01-14 10:00:00');
  assert.equal(result.history[0].isProxy, false);
  assert.equal(f.call('createReservation', f.input(1, '10:00', '11:00', 2)).ok, true);
  f.setNow('2030-01-14T10:00:00.001+09:00');
  assert.equal(f.call('cancelOwnReservation', 2, 2, '').ok, false);
});

test('F-4: §9の複数エラーの優先順位と文言、全キャンセル不可状態', () => {
  const f = fixture();
  for (const [index, status] of ['IN_USE', 'USED', 'CANCELED', 'AUTO_CANCELED'].entries()) {
    f.seed(index + 1, 1, '10:00', '11:00', 1, status);
  }
  const tooLong = 'あ'.repeat(201);
  assert.equal(f.call('cancelReservationAsAdmin', '', 1, '').message, '対象の予約が見つかりません。');
  assert.equal(f.call('cancelReservationAsAdmin', '999', 1, '').message, '対象の予約が見つかりません。');
  assert.equal(f.call('cancelReservationAsAdmin', '1', '2', '').message, '代理キャンセルの権限がありません。');
  assert.equal(f.call('cancelReservationAsAdmin', 1, 999, tooLong).message, '代理キャンセルの権限がありません。');
  assert.equal(f.call('cancelReservationAsAdmin', 1, 3, ' \t\n　').message, '代理キャンセルの理由を入力してください。');
  assert.equal(f.call('cancelReservationAsAdmin', 1, 3, tooLong).message, '理由は200文字以内で入力してください。');
  for (let id = 1; id <= 4; id++) {
    assert.equal(f.call('cancelReservationAsAdmin', id, 3, '理由').message, 'この予約はキャンセルできる状態ではありません。');
  }
  assert.equal(f.batchCount, 0);
  assert.equal(f.sheets.cancellations.length, 1);
});

test('F-4/F-5: 24時間以内、200文字、数値ID照合、原子的な保存、再試行', () => {
  const f = fixture();
  f.seed('1', 1, '10:00', '11:00', 1);
  f.setNow('2030-01-15T10:01:00+09:00');
  const reason = '😀'.repeat(200);
  assert.equal(f.call('cancelReservationAsAdmin', 1, '03', '  ' + reason + '　').message, 'キャンセルしました。');
  assert.equal(f.batchCount, 1);
  assert.equal(f.sheets.reservations[1][5], 'CANCELED');
  assert.equal(f.sheets.cancellations[1][5], reason);
  const detail = f.call('getReservationDetail', 1);
  assert.equal(detail.history[0].isProxy, true);
  assert.equal(detail.history[0].canceledByName, '管理者');
  assert.equal(detail.history[0].canceledAt, '2030-01-15 10:01:00');
  assert.equal(f.call('cancelReservationAsAdmin', 1, 3, '再試行').ok, false);
  assert.equal(f.batchCount, 1);
  assert.equal(f.sheets.cancellations.length, 2);
});

test('共通基盤: ロックが取得できない場合、保存失敗時も新規履歴を残さない', () => {
  const f = fixture();
  f.seed(1, 1, '10:00', '11:00', 1);
  f.setBusy(true);
  assert.equal(f.call('createReservation', f.input()).ok, false);
  f.setBusy(false);
  f.setFailWrite(true);
  assert.throws(() => f.call('cancelReservationAsAdmin', 1, 3, '理由'), /Simulated/);
  assert.equal(f.sheets.reservations[1][5], 'BOOKED');
  assert.equal(f.sheets.cancellations.length, 1);
  assert.equal(f.locked, false);
  f.setFailWrite(false);
  assert.equal(f.call('cancelReservationAsAdmin', 1, 3, '=1+1').ok, true);
  assert.equal(f.sheets.cancellations[1][5], '=1+1');
});

test('GASの接続入口: 接続キーが不正な場合はデータを取得・更新しない', () => {
  const f = fixture();
  const event = body => ({ postData: { contents: JSON.stringify(body) } });
  assert.equal(JSON.parse(f.call('doGet').content).ok, false);
  const rejected = JSON.parse(f.call('doPost', event({ token: 'wrong', action: 'listReservations', args: [day] })).content);
  assert.equal(rejected.connectionError, true);
  assert.equal(f.readCount, 0);
  assert.equal(f.batchCount, 0);
  const unsupported = JSON.parse(f.call('doPost', event({ token: testToken, action: 'constructor', args: [] })).content);
  assert.equal(unsupported.ok, false);
  assert.equal(f.readCount, 0);
  assert.equal(JSON.parse(f.call('doPost', event({ token: testToken, action: 'listReservations', args: [day] })).content).ok, true);
});

test('Vercelの入口からGASの5機能へ接続し、判定文言を維持する', async t => {
  const f = fixture();
  const handler = (await import('../api/reservations.mjs')).default;
  const gasUrl = 'https://script.google.com/macros/s/test-deployment/exec';
  const originalUrl = process.env.GAS_WEB_APP_URL;
  const originalToken = process.env.GAS_API_TOKEN;
  t.after(() => {
    if (originalUrl === undefined) delete process.env.GAS_WEB_APP_URL;
    else process.env.GAS_WEB_APP_URL = originalUrl;
    if (originalToken === undefined) delete process.env.GAS_API_TOKEN;
    else process.env.GAS_API_TOKEN = originalToken;
  });
  const invoke = (action, ...args) => handler.fetch(new Request('https://test.vercel.app/api/reservations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args, token: 'ignored-client-token' })
  }));
  let upstreamCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    upstreamCalls++;
    assert.equal(String(url), gasUrl);
    assert.equal(options.redirect, 'follow');
    const payload = JSON.parse(options.body);
    assert.equal(payload.token, testToken);
    const output = f.call('doPost', { postData: { contents: options.body } });
    return new Response(output.content, { headers: { 'Content-Type': 'application/json' } });
  });

  delete process.env.GAS_WEB_APP_URL;
  delete process.env.GAS_API_TOKEN;
  assert.equal((await invoke('listReservations', day)).status, 503);
  process.env.GAS_WEB_APP_URL = gasUrl;
  process.env.GAS_API_TOKEN = testToken;
  assert.equal((await invoke('constructor')).status, 400);
  assert.equal((await handler.fetch(new Request('https://test.vercel.app/api/reservations'))).status, 405);
  assert.equal(upstreamCalls, 0);

  const listing = await (await invoke('listReservations', day)).json();
  assert.deepEqual(listing.reservations, []);
  const booked = await (await invoke('createReservation', f.input())).json();
  assert.equal(booked.ok, true);
  const id = booked.reservationId;
  const rejected = await (await invoke('cancelReservationAsAdmin', id, 2, '')).json();
  assert.equal(rejected.message, '代理キャンセルの権限がありません。');
  assert.equal((await (await invoke('cancelOwnReservation', id, 1, '')).json()).ok, true);
  assert.equal((await (await invoke('getReservationDetail', id)).json()).history[0].reason, '（理由の記載なし）');
  const second = await (await invoke('createReservation', f.input(1, '10:00', '11:00', 2))).json();
  assert.equal((await (await invoke('cancelReservationAsAdmin', second.reservationId, 3, '業務上の理由')).json()).message,
    'キャンセルしました。');
  assert.equal((await (await invoke('getReservationDetail', second.reservationId)).json()).history[0].isProxy, true);
});

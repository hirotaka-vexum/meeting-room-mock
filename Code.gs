const DEFAULT_SPREADSHEET_ID = '1rhbh8xw6gIlWCRr1eUKTLXeS89GTE6VFQYkJWWP7JpQ';
const SHEET_COLUMNS = {
  rooms: ['id', 'name', 'capacity', 'grace_minutes', 'is_active'],
  users: ['id', 'name', 'status', 'role'],
  reservations: ['id', 'room_id', 'start_at', 'end_at', 'user_id', 'status', 'created_at'],
  cancellations: ['id', 'reservation_id', 'canceled_by', 'canceled_at', 'is_proxy', 'reason']
};
const STATUS_LABELS = {
  BOOKED: '予約済',
  IN_USE: '利用中',
  USED: '利用済',
  CANCELED: 'キャンセル済',
  AUTO_CANCELED: '自動キャンセル済'
};
const DAY_MS = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

function doGet() {
  return jsonResponse_(failure_('Vercelの予約画面からアクセスしてください。'));
}

// Vercelのサーバーから既存の5機能を呼び出す入口。
function doPost(e) {
  let request;
  try {
    request = JSON.parse(e.postData.contents);
  } catch (error) {
    return jsonResponse_(failure_('リクエストの形式が正しくありません。'));
  }

  const expectedToken = PropertiesService.getScriptProperties().getProperty('GAS_API_TOKEN');
  if (!expectedToken || expectedToken.length < 32 || !request || request.token !== expectedToken) {
    return jsonResponse_({ ok: false, connectionError: true, message: 'GASの接続設定を確認してください。' });
  }

  const operations = new Map([
    ['listReservations', listReservations],
    ['createReservation', createReservation],
    ['cancelOwnReservation', cancelOwnReservation],
    ['cancelReservationAsAdmin', cancelReservationAsAdmin],
    ['getReservationDetail', getReservationDetail]
  ]);
  const operation = operations.get(request.action);
  if (!operation || !Array.isArray(request.args)) {
    return jsonResponse_(failure_('指定された操作は利用できません。'));
  }

  try {
    return jsonResponse_(operation(...request.args));
  } catch (error) {
    console.error('予約処理に失敗しました。', error.message);
    return jsonResponse_({ ok: false, connectionError: true, message: 'GASの処理に失敗しました。' });
  }
}

function jsonResponse_(result) {
  return ContentService.createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}

// F-1: 指定日を開始日とする予約の一覧。
function listReservations(date) {
  const dayStart = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? parseDateTime_(date + 'T00:00') : null;
  if (!dayStart) return failure_('表示する日付を指定してください。');

  const db = openDatabase_();
  const rooms = readTable_(db, 'rooms').records;
  const users = readTable_(db, 'users').records;
  const reservations = readReservationsForDate_(db, dayStart);
  return {
    ok: true,
    rooms: rooms.map(room => ({ id: numericId_(room.id), name: room.name, isActive: room.is_active === true })),
    reservations: buildReservationList_(reservations, rooms, users)
  };
}

// F-2: 予約の登録。重複と件数の確認から採番、保存までを排他制御する。
function createReservation(input) {
  return withReservationLock_(() => {
    const db = openDatabase_();
    const validation = validateRegistration_(db, input || {});
    if (!validation.ok) return validation;
    const id = insertReservation_(db, validation);
    return { ok: true, message: '予約を登録しました。', reservationId: id };
  });
}

// F-3: 本人によるキャンセル。24時間ちょうどは操作可能。
function cancelOwnReservation(reservationId, actorId, reason) {
  return withReservationLock_(() => {
    const db = openDatabase_();
    const table = readTable_(db, 'reservations');
    const reservation = findReservationById_(table.records, reservationId);
    const now = new Date();
    const validation = validateOwnCancellation_(reservation, actorId, reason, now);
    if (!validation.ok) return validation;
    commitCancellation_(db, table, reservation, actorId, validation.reason, false, now);
    return { ok: true, message: 'キャンセルしました。' };
  });
}

// F-4: 総務部管理者による代理キャンセル。§9の判定順序と文言を使用する。
function cancelReservationAsAdmin(reservationId, actorId, reason) {
  return withReservationLock_(() => {
    const db = openDatabase_();
    const table = readTable_(db, 'reservations');
    const reservation = findReservationById_(table.records, reservationId);
    if (!reservation) return failure_('対象の予約が見つかりません。');

    const users = readTable_(db, 'users').records;
    const validation = validateProxyCancellation_(reservation, findUserById_(users, actorId), reason);
    if (!validation.ok) return validation;

    commitCancellation_(db, table, reservation, actorId, validation.reason, true, new Date());
    return { ok: true, message: 'キャンセルしました。' };
  });
}

// F-5: 詳細とキャンセル記録。Dateは文字列化してから画面に返す。
function getReservationDetail(reservationId) {
  const db = openDatabase_();
  const reservation = findReservationById_(readTable_(db, 'reservations').records, reservationId);
  if (!reservation) return failure_('対象の予約が見つかりません。');

  const rooms = readTable_(db, 'rooms').records;
  const users = readTable_(db, 'users').records;
  const detail = buildReservationList_([reservation], rooms, users)[0];
  const history = isCanceled_(reservation.status)
    ? readCancellationHistory_(db, reservation, users) : [];
  return { ok: true, reservation: detail, history };
}

function openDatabase_() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID') || DEFAULT_SPREADSHEET_ID;
  return SpreadsheetApp.openById(id);
}

function readTable_(db, name) {
  const sheet = db.getSheetByName(name);
  const columns = SHEET_COLUMNS[name];
  const lastRow = sheet ? sheet.getLastRow() : 0;
  if (lastRow === 0) {
    throw new Error(name + ' シートが見つからないか、列定義がありません。');
  }
  const values = sheet.getRange(1, 1, lastRow, columns.length).getValues();
  if (columns.some((column, index) => values[0][index] !== column)) {
    throw new Error(name + ' シートの列定義が要件と一致しません。');
  }
  const records = values.slice(1).flatMap((row, index) => {
    if (row.every(value => value === '')) return [];
    const record = { rowNumber: index + 2 };
    columns.forEach((column, columnIndex) => { record[column] = row[columnIndex]; });
    return [record];
  });
  return { sheet, records };
}

function readReservationsForDate_(db, dayStart) {
  const dayEnd = dayStart.getTime() + DAY_MS;
  return readTable_(db, 'reservations').records.filter(reservation => {
    const start = parseDateTime_(reservation.start_at);
    return start && start >= dayStart && start.getTime() < dayEnd;
  });
}

function buildReservationList_(reservations, rooms, users) {
  const roomNames = new Map(rooms.map(room => [numericId_(room.id), room.name]));
  const userNames = new Map(users.map(user => [numericId_(user.id), user.name]));
  return reservations.slice().sort((a, b) =>
    numericId_(a.room_id) - numericId_(b.room_id) ||
    parseDateTime_(a.start_at) - parseDateTime_(b.start_at) ||
    numericId_(a.id) - numericId_(b.id)
  ).map(reservation => ({
    id: numericId_(reservation.id),
    roomId: numericId_(reservation.room_id),
    roomName: roomNames.get(numericId_(reservation.room_id)) || '',
    startAt: formatDateTime_(reservation.start_at),
    endAt: formatDateTime_(reservation.end_at),
    userId: numericId_(reservation.user_id),
    userName: userNames.get(numericId_(reservation.user_id)) || '',
    status: reservation.status,
    statusLabel: STATUS_LABELS[reservation.status] || reservation.status,
    createdAt: formatDateTime_(reservation.created_at)
  }));
}

function validateRegistration_(db, input) {
  // B-1: 必須項目。
  if (['roomId', 'startAt', 'endAt', 'userId'].some(key => isBlank_(input[key]))) {
    return failure_('会議室、開始日時、終了日時、予約者を指定してください。');
  }
  // B-2: 日時とその前後関係。
  const start = parseDateTime_(input.startAt);
  const end = parseDateTime_(input.endAt);
  if (!start || !end) return failure_('開始日時と終了日時を正しく入力してください。');
  if (start >= end) return failure_('開始日時は終了日時より前にしてください。');

  // B-3: 予約者の在籍状態。
  const userId = numericId_(input.userId);
  const user = findUserById_(readTable_(db, 'users').records, userId);
  if (!user || user.status !== 'ACTIVE') return failure_('予約者は在籍中の社員を指定してください。');

  const roomId = numericId_(input.roomId);
  const table = readTable_(db, 'reservations');
  // B-4、B-5: 隣接は許可し、キャンセル済・自動キャンセル済を除外する。
  const overlap = table.records.some(reservation => {
    if (numericId_(reservation.room_id) !== roomId || isCanceled_(reservation.status)) return false;
    const existingStart = parseDateTime_(reservation.start_at);
    const existingEnd = parseDateTime_(reservation.end_at);
    return existingStart && existingEnd && start < existingEnd && end > existingStart;
  });
  if (overlap) return failure_('同じ会議室に時間帯が重複する予約があります。');

  // B-6: 予約の開始日単位で、履歴を含め1人1日3件まで。
  const startDate = formatDateTime_(start).slice(0, 10);
  const count = table.records.filter(reservation => numericId_(reservation.user_id) === userId &&
    formatDateTime_(reservation.start_at).slice(0, 10) === startDate).length;
  if (count >= 3) return failure_('予約は1人1日3件までです。');

  // §7: 会議室の外部キーと使用可能フラグを確認する。
  const room = findById_(readTable_(db, 'rooms').records, roomId);
  if (!room || room.is_active !== true) return failure_('使用可能な会議室を指定してください。');

  return { ok: true, table, roomId, start, end, userId };
}

function insertReservation_(db, validated) {
  const { table, roomId, start, end, userId } = validated;
  const id = nextId_(table.records);
  const values = [id, roomId, start, end, userId, 'BOOKED', new Date()];
  Sheets.Spreadsheets.batchUpdate({ requests: [appendRowRequest_(table.sheet, values)] }, db.getId());
  return id;
}

function validateOwnCancellation_(reservation, actorId, reason, now) {
  if (!reservation) return failure_('対象の予約が見つかりません。');
  if (numericId_(actorId) === null || numericId_(reservation.user_id) !== numericId_(actorId)) {
    return failure_('予約者本人のみキャンセルできます。');
  }
  if (reservation.status !== 'BOOKED') return failure_('この予約はキャンセルできる状態ではありません。');
  const start = parseDateTime_(reservation.start_at);
  if (!start || now.getTime() > start.getTime() - DAY_MS) {
    return failure_('予約開始の24時間前を過ぎているため、本人はキャンセルできません。');
  }
  const trimmedReason = normalizeReason_(reason);
  if (Array.from(trimmedReason).length > 200) return failure_('理由は200文字以内で入力してください。');
  return { ok: true, reason: trimmedReason };
}

function validateProxyCancellation_(reservation, actor, reason) {
  if (!actor || actor.role !== 'ADMIN') return failure_('代理キャンセルの権限がありません。');
  const trimmedReason = normalizeReason_(reason);
  if (!trimmedReason) return failure_('代理キャンセルの理由を入力してください。');
  if (Array.from(trimmedReason).length > 200) return failure_('理由は200文字以内で入力してください。');
  if (reservation.status !== 'BOOKED') return failure_('この予約はキャンセルできる状態ではありません。');
  return { ok: true, reason: trimmedReason };
}

function commitCancellation_(db, reservations, reservation, actorId, reason, isProxy, now) {
  const cancellations = readTable_(db, 'cancellations');
  const values = [nextId_(cancellations.records), numericId_(reservation.id), numericId_(actorId), now, isProxy, reason];
  // 同一スプレッドシート内の状態更新と履歴追記を1回のアトミックな更新で確定する。
  const statusUpdate = {
    updateCells: {
      start: {
        sheetId: reservations.sheet.getSheetId(),
        rowIndex: reservation.rowNumber - 1,
        columnIndex: SHEET_COLUMNS.reservations.indexOf('status')
      },
      rows: [{ values: [cellData_('CANCELED')] }],
      fields: 'userEnteredValue'
    }
  };
  Sheets.Spreadsheets.batchUpdate({ requests: [statusUpdate, appendRowRequest_(cancellations.sheet, values)] }, db.getId());
}

function readCancellationHistory_(db, reservation, users) {
  return readTable_(db, 'cancellations').records
    .filter(record => numericId_(record.reservation_id) === numericId_(reservation.id))
    .map(record => {
      const actor = findUserById_(users, record.canceled_by);
      const reason = normalizeReason_(record.reason);
      return {
        id: numericId_(record.id),
        canceledBy: numericId_(record.canceled_by),
        canceledByName: actor ? actor.name : '',
        canceledAt: formatDateTime_(record.canceled_at),
        isProxy: record.is_proxy === true,
        reason: !record.is_proxy && !reason ? '（理由の記載なし）' : reason
      };
    });
}

function withReservationLock_(operation) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return failure_('他の予約操作を処理中です。時間をおいて再度お試しください。');
  try {
    return operation();
  } finally {
    lock.releaseLock();
  }
}

function appendRowRequest_(sheet, values) {
  return {
    appendCells: {
      sheetId: sheet.getSheetId(),
      rows: [{ values: values.map(cellData_) }],
      fields: 'userEnteredValue,userEnteredFormat.numberFormat'
    }
  };
}

function cellData_(value) {
  if (value instanceof Date) {
    // Sheetsの日付は1899-12-30を起点とするシリアル値。対象シートの時刻はJST。
    return {
      userEnteredValue: { numberValue: (value.getTime() + JST_OFFSET_MS) / DAY_MS + 25569 },
      userEnteredFormat: { numberFormat: { type: 'DATE_TIME', pattern: 'yyyy-mm-dd hh:mm:ss' } }
    };
  }
  if (typeof value === 'number') return { userEnteredValue: { numberValue: value } };
  if (typeof value === 'boolean') return { userEnteredValue: { boolValue: value } };
  // 理由などの文字列は数式として解釈されない形式で保存する。
  return { userEnteredValue: { stringValue: String(value) } };
}

function findById_(records, id) {
  const target = numericId_(id);
  return target === null ? undefined : records.find(record => numericId_(record.id) === target);
}

function findReservationById_(records, id) {
  return findById_(records, id);
}

function findUserById_(records, id) {
  return findById_(records, id);
}

function nextId_(records) {
  return records.reduce((max, record) => Math.max(max, numericId_(record.id) ?? 0), 0) + 1;
}

function numericId_(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || isBlank_(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isBlank_(value) {
  return value === null || value === undefined || (typeof value === 'string' && !value.trim());
}

function isCanceled_(status) {
  return status === 'CANCELED' || status === 'AUTO_CANCELED';
}

function normalizeReason_(reason) {
  return typeof reason === 'string' ? reason.trim() : '';
}

function parseDateTime_(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== 'string') return null;
  const local = value.replace(' ', 'T');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(local)) return null;
  const date = new Date(local + '+09:00');
  if (!Number.isFinite(date.getTime())) return null;
  // Dateが2月30日などを翌月に繰り上げた場合も入力エラーとする。
  const normalized = new Date(date.getTime() + JST_OFFSET_MS).toISOString().slice(0, local.length);
  return normalized === local ? date : null;
}

function formatDateTime_(value) {
  const date = parseDateTime_(value);
  return date ? new Date(date.getTime() + JST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ') : '';
}

function failure_(message) {
  return { ok: false, message };
}

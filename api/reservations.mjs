const ACTIONS = new Set([
  'listReservations',
  'createReservation',
  'cancelOwnReservation',
  'cancelReservationAsAdmin',
  'getReservationDetail'
]);

function json(result, status = 200, headers = {}) {
  return Response.json(result, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers }
  });
}

function failure(message, status, headers) {
  return json({ ok: false, message }, status, headers);
}

function getGasUrl() {
  try {
    const url = new URL(process.env.GAS_WEB_APP_URL);
    if (url.protocol === 'https:' && url.host === 'script.google.com' &&
        url.pathname.endsWith('/exec') && !url.username && !url.password) {
      return url;
    }
  } catch {
    // URLが未設定または不正な場合は、接続設定エラーとして扱う。
  }
  return null;
}

export default {
  async fetch(request) {
    if (request.method !== 'POST') {
      return failure('POSTでアクセスしてください。', 405, { Allow: 'POST' });
    }
    const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return failure('リクエストの形式が正しくありません。', 415);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return failure('リクエストの形式が正しくありません。', 400);
    }
    if (!payload || !ACTIONS.has(payload.action) || !Array.isArray(payload.args)) {
      return failure('指定された操作は利用できません。', 400);
    }

    const gasUrl = getGasUrl();
    const token = process.env.GAS_API_TOKEN;
    if (!gasUrl || !token || token.length < 32) {
      return failure('VercelのGAS接続設定が完了していません。', 503);
    }

    try {
      // 接続キーはVercelのサーバーだけが保持し、ブラウザには返さない。
      const response = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: payload.action, args: payload.args, token }),
        redirect: 'follow',
        signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) return failure('GASに接続できません。デプロイ設定を確認してください。', 502);

      const result = await response.json().catch(() => null);
      if (!result || typeof result.ok !== 'boolean') {
        return failure('GASに接続できません。ウェブアプリのURLとアクセス設定を確認してください。', 502);
      }
      if (result.connectionError) return failure(result.message, 502);
      return json(result);
    } catch {
      return failure('GASへの接続に失敗しました。接続設定を確認してください。', 502);
    }
  }
};

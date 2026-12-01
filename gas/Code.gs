/**
 * Hair Ciel LINE予約 — GAS（スプレッドシートにバインド）
 *
 * スクリプトプロパティ（「プロジェクトの設定」→「スクリプト プロパティ」）
 *   CHANNEL_ACCESS_TOKEN : Messaging API チャネルの長期チャネルアクセストークン
 *   MINIAPP_CHANNEL_IDS  : ミニアプリの内部チャネルID（カンマ区切り。開発用・審査用・本番用）
 *   MINIAPP_URL          : 予約画面のURL（https://miniapp.line.me/<LIFF ID>）
 *
 * 予約枠は「slots」シートで管理する（1行＝1枠＝30分。reservation_id が空なら空き枠）。
 */

const SLOT_MIN = 30;
const TZ = 'Asia/Tokyo';
const SHOP = 'Hair Ciel（ヘアシエル）';

/* ---------- 入口 ---------- */

/**
 * GET：ログイン前に取得してよい公開情報（メニュー・担当者・空き枠）だけを返す。
 * 個人情報は含めない。予約画面はLINEのログイン処理と同時にこれを取りに行き、表示までの時間を短くする。
 */
function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'public') {
    try {
      return json_(Object.assign({ ok: true }, publicData_()));
    } catch (err) {
      console.error(err);
      return json_({ ok: false, error: 'server_error' });
    }
  }
  return json_({ ok: true, service: 'hair-ciel' });
}

function publicData_() {
  const master = cached_('master', MASTER_TTL, () => ({ menus: readRows_('menus'), staff: readRows_('staff') }));
  return { menus: master.menus, staff: master.staff, freeSlots: cached_('free_slots', SLOTS_TTL, freeSlots_) };
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'invalid_json' });
  }
  // LINEプラットフォームからのWebhook
  if (Array.isArray(body.events)) {
    // GASでは署名ヘッダー（x-line-signature）を読めないため、宛先のボットIDが一致するものだけ処理する。
    // 偽のイベントが届いても、応答トークンが本物でなければ返信は失敗し、予約データも変更されない。
    const botId = PropertiesService.getScriptProperties().getProperty('BOT_USER_ID');
    if (botId && body.destination !== botId) return json_({ ok: true });
    body.events.slice(0, 20).forEach(handleEvent_);
    return json_({ ok: true });
  }
  // ミニアプリからのAPI呼び出し
  try {
    return json_(handleApi_(body));
  } catch (err) {
    console.error(err);
    // 内部のエラー内容は返さず、決めておいたエラーコードだけを返す
    const code = String(err.message || '');
    return json_({ ok: false, error: PUBLIC_ERRORS.indexOf(code) >= 0 ? code : 'server_error' });
  }
}

/** 画面に返してよいエラーコード */
const PUBLIC_ERRORS = ['no_id_token', 'invalid_id_token', 'invalid_request', 'unknown_action', 'not_found', 'too_many_reservations', 'busy'];

/** 1人が同時に持てる「予約済」の件数の上限（予約枠を埋めるいたずらを防ぐ） */
const MAX_ACTIVE_RESERVATIONS = 2;

/** リクエストの形式を確認する（想定外の値はすべて拒否） */
function validate_(req) {
  const ACTIONS = ['init', 'me', 'slots', 'reserve', 'notify', 'counseling'];
  const bad = () => { throw new Error('invalid_request'); };
  if (ACTIONS.indexOf(req.action) < 0) throw new Error('unknown_action');
  const id = /^[A-Z]\d{2}$/;
  if (req.action === 'slots' || req.action === 'reserve') {
    if (!id.test(req.menuId || '') || !id.test(req.staffId || '')) bad();
  }
  if (req.action === 'reserve') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.date || '') || !/^\d{2}:\d{2}$/.test(req.start || '')) bad();
  }
  if (req.action === 'notify' && !/^R\d{13}$/.test(req.reservationId || '')) bad();
  if (req.reason !== undefined && (typeof req.reason !== 'string' || req.reason.length > 80)) bad();
  if (req.notify !== undefined && typeof req.notify !== 'boolean') bad();
  if (req.action === 'counseling') {
    const a = req.answers;
    if (!a || typeof a !== 'object' || (a.concerns && !Array.isArray(a.concerns))) bad();
  }
}

/* ---------- ミニアプリAPI ---------- */

function handleApi_(req) {
  const t0 = Date.now();
  const user = verifyIdToken_(req.idToken); // { userId, name }
  const t1 = Date.now();
  validate_(req);
  switch (req.action) {
    case 'init': {
      const master = cached_('master', MASTER_TTL, () => ({ menus: readRows_('menus'), staff: readRows_('staff') }));
      const t2 = Date.now();
      const isFirst = !findRow_('customers', 'user_id', user.userId);
      const t3 = Date.now();
      const freeSlots = cached_('free_slots', SLOTS_TTL, freeSlots_); // 空き枠も一緒に返し、日時画面に進むときの通信をなくす
      const t4 = Date.now();
      return {
        ok: true, menus: master.menus, staff: master.staff, isFirst, freeSlots,
        _ms: { token: t1 - t0, master: t2 - t1, customer: t3 - t2, slots: t4 - t3 }, // 処理時間の内訳（計測用）
      };
    }
    case 'me': // 初めてのお客様かどうかだけを返す（画面表示のあとに裏で呼ぶ）
      return { ok: true, isFirst: !findRow_('customers', 'user_id', user.userId) };
    case 'slots':
      return { ok: true, days: availableStarts_(req.menuId, req.staffId) };
    case 'reserve':
      return reserve_(user, req);
    case 'notify':
      return notifyReserved_(user, req.reservationId, req.reason);
    case 'counseling':
      return saveCounseling_(user, req.answers || {});
    default:
      throw new Error('unknown_action');
  }
}

/**
 * ミニアプリのIDトークンをLINEの検証エンドポイントで確認し、ユーザーIDを取り出す。
 * 高速化のため、
 *   - トークン内の aud（発行先チャネルID）を見て、該当するチャネルIDから先に検証する
 *   - 検証済みのトークンは、有効期限の範囲内で最長10分だけキャッシュに記憶する
 *     （キーはトークンのSHA-256ハッシュ。トークンそのものは保存しない）
 */
function verifyIdToken_(idToken) {
  if (!idToken || typeof idToken !== 'string' || idToken.length > 4000) throw new Error('no_id_token');
  const cache = CacheService.getScriptCache();
  const key = 'tok_' + sha256Hex_(idToken);
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);

  const ids = prop_('MINIAPP_CHANNEL_IDS').split(',').map(s => s.trim()).filter(String);
  const aud = audOf_(idToken);
  const order = ids.indexOf(aud) >= 0 ? [aud] : ids; // aud が登録済みのチャネルでなければ従来どおり全部試す
  for (const clientId of order) {
    const res = UrlFetchApp.fetch('https://api.line.me/oauth2/v2.1/verify', {
      method: 'post',
      payload: { id_token: idToken, client_id: clientId },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() === 200) {
      const p = JSON.parse(res.getContentText());
      const user = { userId: p.sub, name: p.name || '' };
      const ttl = Math.min(600, Math.floor(Number(p.exp) - Date.now() / 1000) - 30);
      if (ttl > 0) cache.put(key, JSON.stringify(user), ttl);
      return user;
    }
  }
  throw new Error('invalid_id_token');
}

/** IDトークン（JWT）の aud を取り出す（署名の検証はLINE側で行うので、ここでは並び順を決めるだけに使う） */
function audOf_(jwt) {
  try {
    const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Utilities.newBlob(Utilities.base64Decode(part + '==='.slice((part.length + 3) % 4))).getDataAsString();
    return String(JSON.parse(json).aud || '');
  } catch (e) {
    return '';
  }
}

function sha256Hex_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

/**
 * 読み込みに時間がかかるデータを、スクリプトのキャッシュに短時間だけ記憶する。
 *   master（メニュー・担当者）：10分（5分ごとに warmCache で更新）。シートの編集は最大5分で反映される
 *   free_slots（空き枠）：6分（5分ごとに warmCache で更新）。予約・キャンセルのときはすぐに消す。予約の確定時はシートを直接確認するので、
 *   記憶した空き枠が古くてもダブルブッキングにはならない
 */
function cached_(key, ttl, fn) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const v = fn();
  const s = JSON.stringify(v);
  if (s.length < 90000) cache.put(key, s, ttl); // キャッシュ1件の上限（100KB）を超えるときは記憶しない
  return v;
}

const MASTER_TTL = 600; // 秒
const SLOTS_TTL = 360;  // 秒

/**
 * 5分ごとの時間主導型トリガーで実行し、キャッシュを常に新しい状態に保つ。
 * キャッシュが切れた状態で予約画面を開くと、シートの読み込みに約2〜3秒余分にかかるため。
 */
function warmCache() {
  const cache = CacheService.getScriptCache();
  cache.put('master', JSON.stringify({ menus: readRows_('menus'), staff: readRows_('staff') }), MASTER_TTL);
  const slots = JSON.stringify(freeSlots_());
  if (slots.length < 90000) cache.put('free_slots', slots, SLOTS_TTL);
}

/** warmCache を5分ごとに動かすトリガーを作る（最初に1回だけ手動で実行。重複しないように作り直す） */
function setupWarmTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'warmCache').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('warmCache').timeBased().everyMinutes(5).create();
  warmCache();
}

/** 空き枠（未来の、予約が入っていない30分枠）を担当者・日付ごとにまとめて返す */
function freeSlots_() {
  const now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
  const out = {};
  readRows_('slots').forEach(s => {
    if (s.reservation_id || `${s.date} ${s.start}` <= now) return;
    const byDate = out[s.staff_id] = out[s.staff_id] || {};
    (byDate[s.date] = byDate[s.date] || []).push(s.start);
  });
  Object.keys(out).forEach(st => Object.keys(out[st]).forEach(d => out[st][d].sort()));
  return out;
}

/** 指定メニュー・担当者で予約できる開始時刻を日付ごとに返す */
function availableStarts_(menuId, staffId) {
  const menu = findRow_('menus', 'menu_id', menuId);
  if (!menu) throw new Error('menu_not_found');
  const need = Math.ceil(Number(menu.duration_min) / SLOT_MIN);
  const now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');

  const byDate = {};
  readRows_('slots')
    .filter(s => s.staff_id === staffId)
    .forEach(s => (byDate[s.date] = byDate[s.date] || []).push(s));

  const days = [];
  Object.keys(byDate).sort().forEach(date => {
    const list = byDate[date].sort((a, b) => a.start.localeCompare(b.start));
    const starts = [];
    for (let i = 0; i + need <= list.length; i++) {
      const run = list.slice(i, i + need);
      const free = run.every(s => !s.reservation_id);
      const continuous = run.every((s, k) => k === 0 || diffMin_(run[k - 1].start, s.start) === SLOT_MIN);
      if (free && continuous && `${date} ${run[0].start}` > now) starts.push(run[0].start);
    }
    if (starts.length) days.push({ date, starts });
  });
  return days;
}

/** 予約を確定する（同時予約はLockServiceで防ぐ） */
function reserve_(user, req) {
  const T = [['start', Date.now()]];
  const mark = name => T.push([name, Date.now()]);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('busy');
  mark('lock');
  try {
    // メニュー・担当者は記憶済みのものを使う（シートを読み直さない）
    const master = cached_('master', MASTER_TTL, () => ({ menus: readRows_('menus'), staff: readRows_('staff') }));
    const menu = master.menus.find(m => m.menu_id === req.menuId);
    const staff = master.staff.find(m => m.staff_id === req.staffId);
    if (!menu || !staff) throw new Error('not_found');
    // 担当者が対応していないメニューは予約できない
    if (staff.menu_ids.split(',').indexOf(menu.menu_id) < 0) throw new Error('invalid_request');
    mark('master');
    // 1人あたりの予約件数を制限する
    const today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    const active = readRows_('reservations').filter(r => r.user_id === user.userId && r.status === '予約済' && r.date >= today);
    if (active.length >= MAX_ACTIVE_RESERVATIONS) throw new Error('too_many_reservations');
    mark('limit');
    const need = Math.ceil(Number(menu.duration_min) / SLOT_MIN);

    const sh = sheet_('slots');
    const values = sh.getDataRange().getValues();
    const h = values[0];
    const c = name => h.indexOf(name);
    const rows = [];
    for (let r = 1; r < values.length; r++) {
      const v = values[r];
      if (str_(v[c('date')]) === req.date && str_(v[c('staff_id')]) === req.staffId) {
        rows.push({ r: r + 1, start: str_(v[c('start')]), rid: str_(v[c('reservation_id')]) });
      }
    }
    rows.sort((a, b) => a.start.localeCompare(b.start));
    const i = rows.findIndex(x => x.start === req.start);
    const run = rows.slice(i, i + need);
    const ok = i >= 0 && run.length === need && run.every(x => !x.rid) &&
      run.every((x, k) => k === 0 || diffMin_(run[k - 1].start, x.start) === SLOT_MIN);
    mark('slots_read');
    if (!ok) return { ok: false, error: 'slot_taken' };

    const rid = 'R' + Utilities.formatDate(new Date(), TZ, 'yyMMddHHmmss') + Math.floor(Math.random() * 10);
    // 枠の行が連続していれば1回でまとめて書き込む（1マスずつ書くより速い）
    const col = c('reservation_id') + 1;
    const contiguous = run.every((x, k) => k === 0 || x.r === run[k - 1].r + 1);
    if (contiguous) sh.getRange(run[0].r, col, run.length, 1).setValues(run.map(() => [rid]));
    else run.forEach(x => sh.getRange(x.r, col).setValue(rid));
    CacheService.getScriptCache().remove('free_slots'); // 記憶していた空き枠を消す
    mark('slots_write');

    const end = addMin_(req.start, need * SLOT_MIN);
    appendRow_('reservations', {
      reservation_id: rid,
      created_at: nowStr_(),
      user_id: user.userId,
      display_name: user.name,
      menu_id: menu.menu_id,
      staff_id: staff.staff_id,
      date: req.date,
      start: req.start,
      end: end,
      status: '予約済',
    });
    SpreadsheetApp.flush(); // 書き込みを確定させてからロックを外す
    mark('append');
    lock.releaseLock(); // 書き込みが終わったらすぐにロックを外し、通知の送信中に他の予約を待たせない
    const reservation = { id: rid, date: req.date, start: req.start, end, menu: menu.name, staff: staff.name };
    // ミニアプリからトークに送れない環境では、同じ呼び出しの中でプッシュ通知を送る（通信を1回減らす）
    let notified = false;
    if (req.notify === true) {
      try {
        push_(user.userId, [{ type: 'text', text: reservationText_({ reservation_id: rid, date: req.date, start: req.start, end, menu_id: menu.menu_id, staff_id: staff.staff_id, menu_name: menu.name, staff_name: staff.name }, '✅ ご予約を承りました') }]);
        notified = true;
      } catch (err) {
        console.error('push failed', err); // 通知に失敗しても予約自体は成立しているので、エラーにはしない
      }
      mark('push');
    }
    const ms = {};
    for (let k = 1; k < T.length; k++) ms[T[k][0]] = T[k][1] - T[k - 1][1];
    // 処理時間の内訳を記録する（「プロジェクトの設定」→「スクリプト プロパティ」の LAST_RESERVE_MS で確認できる）
    PropertiesService.getScriptProperties().setProperty('LAST_RESERVE_MS',
      JSON.stringify(Object.assign({ at: nowStr_(), notify: req.notify === true, reason: limit_(req.reason, 40), slots: need }, ms)));
    return { ok: true, reservation, notified, _ms: ms };
  } finally {
    lock.releaseLock();
  }
}

/** ミニアプリからトークに送れなかったときだけ、プッシュで予約確定を送る（1通消費） */
function notifyReserved_(user, rid, reason) {
  console.log('notify fallback', JSON.stringify({ rid, reason: limit_(reason, 80) }));
  const r = findRow_('reservations', 'reservation_id', rid);
  if (!r || r.user_id !== user.userId) throw new Error('not_found');
  push_(user.userId, [{ type: 'text', text: reservationText_(r, '✅ ご予約を承りました') }]);
  return { ok: true };
}

/** 初回カウンセリングの回答を保存し、「初回」タグを付ける */
function saveCounseling_(user, a) {
  if (!a.consent) return { ok: false, error: 'consent_required' };
  const existing = findRow_('customers', 'user_id', user.userId);
  const row = {
    user_id: user.userId,
    display_name: user.name,
    name: limit_(a.name, 50),
    kana: limit_(a.kana, 50),
    concerns: (a.concerns || []).slice(0, 10).map(s => limit_(s, 30)).join(','),
    style: limit_(a.style, 500),
    scalp_note: limit_(a.scalp_note, 500),
    consent: '同意',
    visit_count: existing ? existing.visit_count : '0',
    tags: existing ? existing.tags : '初回',
    created_at: existing ? existing.created_at : nowStr_(),
  };
  if (existing) updateRow_('customers', 'user_id', user.userId, row);
  else appendRow_('customers', row);
  return { ok: true };
}

/* ---------- Webhook ---------- */

function handleEvent_(ev) {
  if (ev.type === 'follow') {
    reply_(ev.replyToken, [{ type: 'text', text: welcomeText_() }]);
    return;
  }
  if (ev.type === 'message' && ev.message.type === 'text') {
    // ミニアプリが liff.sendMessages で送る「予約番号：Rxxxx」に応答メッセージで返す（無料）
    const m = ev.message.text.match(/予約番号[:：]\s*(R\d+)/);
    if (m) {
      const r = findRow_('reservations', 'reservation_id', m[1]);
      if (r && r.user_id === ev.source.userId) {
        reply_(ev.replyToken, [{ type: 'text', text: reservationText_(r, '✅ ご予約を承りました') }]);
      }
    }
  }
}

/* ---------- キャンセル時の予約枠の解放 ---------- */

/**
 * シートを手で編集したときに自動で動く（シンプルトリガー）。
 * reservations シートの status を「キャンセル」にしたら、その予約で埋めていた枠を空ける。
 */
function onEdit(e) {
  try {
    const sh = e.range.getSheet();
    if (sh.getName() !== 'reservations') return;
    const h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    const statusCol = h.indexOf('status') + 1;
    const ridCol = h.indexOf('reservation_id') + 1;
    const r0 = e.range.getRow(), r1 = e.range.getLastRow();
    const c0 = e.range.getColumn(), c1 = e.range.getLastColumn();
    if (statusCol < c0 || statusCol > c1) return;
    for (let r = Math.max(r0, 2); r <= r1; r++) {
      if (str_(sh.getRange(r, statusCol).getValue()) === 'キャンセル') {
        releaseSlots_(str_(sh.getRange(r, ridCol).getValue()));
      }
    }
  } catch (err) {
    console.error('onEdit', err);
  }
}

/** 指定した予約番号で埋まっている枠を空ける。空けた枠の数を返す */
function releaseSlots_(rid) {
  if (!/^R\d{13}$/.test(rid)) return 0;
  const sh = sheet_('slots');
  const values = sh.getDataRange().getValues();
  const c = values[0].map(String).indexOf('reservation_id');
  let n = 0;
  for (let r = 1; r < values.length; r++) {
    if (str_(values[r][c]) === rid) {
      sh.getRange(r + 1, c + 1).setValue('');
      n++;
    }
  }
  if (n) CacheService.getScriptCache().remove('free_slots');
  return n;
}

/* ---------- 毎日の自動処理（時間主導型トリガーで1日1回） ---------- */

function dailyJobs() {
  const today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const tomorrow = shiftDate_(today, 1);
  const reservations = readRows_('reservations');

  reservations.forEach(r => {
    // 0) キャンセルされた予約の枠が残っていたら空ける（onEdit が動かなかった場合の保険）
    if (r.status === 'キャンセル') { releaseSlots_(r.reservation_id); return; }
    // 1) 前日リマインド
    if (r.status === '予約済' && r.date === tomorrow && !r.reminder_sent_at) {
      push_(r.user_id, [{ type: 'text', text: reservationText_(r, '⏰ 明日のご予約のお知らせ') }]);
      updateRow_('reservations', 'reservation_id', r.reservation_id, { reminder_sent_at: nowStr_() });
    }
    // 来店済みにしたのに来店日が空なら、予約日を来店日として記録し、回数とタグを更新
    if (r.status === '来店済' && !r.visited_at) {
      updateRow_('reservations', 'reservation_id', r.reservation_id, { visited_at: r.date });
      r.visited_at = r.date;
      updateCustomerAfterVisit_(r);
    }
    if (r.status !== '来店済' || !r.visited_at) return;
    // 2) 来店3日後のお礼
    if (!r.thanks_sent_at && shiftDate_(r.visited_at, 3) <= today) {
      push_(r.user_id, [{ type: 'text', text: thanksText_(r) }]);
      updateRow_('reservations', 'reservation_id', r.reservation_id, { thanks_sent_at: nowStr_() });
    }
    // 3) 来店30日後の次回予約の案内（すでに次の予約があれば送らない）
    if (!r.followup_sent_at && shiftDate_(r.visited_at, 30) <= today) {
      const hasNext = reservations.some(x => x.user_id === r.user_id && x.status === '予約済' && x.date >= today);
      if (!hasNext) push_(r.user_id, [{ type: 'text', text: followupText_() }]);
      updateRow_('reservations', 'reservation_id', r.reservation_id, { followup_sent_at: hasNext ? '送信不要（次回予約あり）' : nowStr_() });
    }
  });
}

function updateCustomerAfterVisit_(r) {
  const c = findRow_('customers', 'user_id', r.user_id);
  const menu = findRow_('menus', 'menu_id', r.menu_id);
  const count = (c ? Number(c.visit_count || 0) : 0) + 1;
  const tags = new Set((c && c.tags ? c.tags.split(',') : []).filter(String));
  tags.delete('初回');
  tags.add(count >= 2 ? 'リピーター' : '初回来店済');
  if (menu) tags.add(menu.name);
  const patch = { visit_count: String(count), tags: Array.from(tags).join(',') };
  if (c) updateRow_('customers', 'user_id', r.user_id, patch);
  else appendRow_('customers', Object.assign({ user_id: r.user_id, display_name: r.display_name, created_at: nowStr_() }, patch));
}

/* ---------- メッセージ文面 ---------- */

function reservationText_(r, title) {
  // 名前が渡されていればシートを読み直さない（予約直後の通知を速くするため）
  const menu = r.menu_name ? { name: r.menu_name } : findRow_('menus', 'menu_id', r.menu_id);
  const staff = r.staff_name ? { name: r.staff_name } : findRow_('staff', 'staff_id', r.staff_id);
  return [
    title,
    '',
    `日時：${jpDate_(r.date)} ${r.start}〜${r.end}`,
    `メニュー：${menu ? menu.name : ''}`,
    `担当：${staff ? staff.name : ''}`,
    `予約番号：${r.reservation_id}`,
    '',
    '変更・キャンセルは、このトークでお知らせください。',
    '',
    `${SHOP}`,
    '鎌倉駅から徒歩10分（海沿いの通り）',
  ].join('\n');
}

function thanksText_(r) {
  return [
    '先日はご来店ありがとうございました🌊',
    '',
    '仕上がりはいかがでしょうか。',
    'ご自宅でのケアで気になることがあれば、',
    'このトークでお気軽にご相談ください。',
    '',
    SHOP,
  ].join('\n');
}

function followupText_() {
  const url = prop_('MINIAPP_URL');
  return [
    '前回のご来店から1か月が経ちました。',
    '髪の状態を保つために、そろそろ次回のご予約はいかがでしょうか。',
    '',
    'ご予約はこちらから',
    url,
    '',
    SHOP,
  ].join('\n');
}

function welcomeText_() {
  return [
    '🎁 友だち追加の方限定 🎁',
    '初回ご来店時に、頭皮・髪質診断と',
    'ヘッドスパ（10分）をプレゼントします。',
    '',
    'はじめまして、Hair Ciel（ヘアシエル）です。',
    '友だち追加ありがとうございます。',
    '',
    'ご予約は、画面下のメニューの',
    '「ご予約」からどうぞ✨',
  ].join('\n');
}

/* ---------- Messaging API ---------- */

function reply_(replyToken, messages) {
  callLine_('https://api.line.me/v2/bot/message/reply', { replyToken, messages });
}

function push_(to, messages) {
  callLine_('https://api.line.me/v2/bot/message/push', { to, messages });
}

function callLine_(url, payload) {
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + prop_('CHANNEL_ACCESS_TOKEN') },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) console.error(url, res.getResponseCode(), res.getContentText());
}

/* ---------- シート操作 ---------- */

let ss_ = null; // 1回の実行の中ではスプレッドシートを開き直さない
function sheet_(name) {
  if (!ss_) ss_ = SpreadsheetApp.getActive();
  return ss_.getSheetByName(name);
}

function readRows_(name) {
  const values = sheet_(name).getDataRange().getValues();
  const h = values.shift().map(String);
  return values.filter(v => v.some(x => x !== '')).map(v => {
    const o = {};
    h.forEach((k, i) => (o[k] = str_(v[i])));
    return o;
  });
}

function findRow_(name, key, value) {
  return readRows_(name).find(o => o[key] === value) || null;
}

/** 先頭が = + - @ の文字列は数式として扱われないように ' を付ける（数式インジェクション対策） */
function safe_(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

function appendRow_(name, obj) {
  const sh = sheet_(name);
  const h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  const row = h.map(k => safe_(obj[k]));
  const r = sh.getLastRow() + 1;
  sh.getRange(r, 1, 1, h.length).setNumberFormat('@').setValues([row]);
}

function updateRow_(name, key, value, patch) {
  const sh = sheet_(name);
  const values = sh.getDataRange().getValues();
  const h = values[0].map(String);
  const k = h.indexOf(key);
  for (let r = 1; r < values.length; r++) {
    if (str_(values[r][k]) === value) {
      Object.keys(patch).forEach(col => {
        const c = h.indexOf(col);
        if (c >= 0) sh.getRange(r + 1, c + 1).setNumberFormat('@').setValue(safe_(patch[col]));
      });
      return;
    }
  }
}

/* ---------- 初期設定（最初に1回だけ手動で実行） ---------- */

function setup() {
  ['menus', 'staff', 'slots', 'reservations', 'customers'].forEach(n => {
    const sh = sheet_(n);
    sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).setNumberFormat('@');
  });
  // reservations の status 列に選択肢を設定
  const sh = sheet_('reservations');
  const col = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].indexOf('status') + 1;
  const rule = SpreadsheetApp.newDataValidation().requireValueInList(['予約済', '来店済', 'キャンセル'], true).build();
  sh.getRange(2, col, sh.getMaxRows() - 1, 1).setDataValidation(rule);
  // Webhookの宛先確認に使うボットのユーザーIDを保存する
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/info', {
    headers: { Authorization: 'Bearer ' + prop_('CHANNEL_ACCESS_TOKEN') },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() === 200) {
    PropertiesService.getScriptProperties().setProperty('BOT_USER_ID', JSON.parse(res.getContentText()).userId);
  } else {
    console.error('bot info', res.getResponseCode(), res.getContentText());
  }
  // 毎日18時台に dailyJobs を実行するトリガー（重複しないように作り直す）
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'dailyJobs').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('dailyJobs').timeBased().everyDays(1).atHour(18).inTimezone(TZ).create();
}

/* ---------- 小さな関数 ---------- */

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function prop_(k) {
  const v = PropertiesService.getScriptProperties().getProperty(k);
  if (!v) throw new Error('missing_property:' + k);
  return v;
}
function str_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return v === null || v === undefined ? '' : String(v);
}
function limit_(s, n) {
  return String(s || '').slice(0, n);
}
function nowStr_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
}
function toMin_(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}
function diffMin_(a, b) {
  return toMin_(b) - toMin_(a);
}
function addMin_(hhmm, add) {
  const t = toMin_(hhmm) + add;
  return ('0' + Math.floor(t / 60)).slice(-2) + ':' + ('0' + (t % 60)).slice(-2);
}
function shiftDate_(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return Utilities.formatDate(dt, 'UTC', 'yyyy-MM-dd');
}
function jpDate_(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const w = '日月火水木金土'.charAt(new Date(Date.UTC(y, m - 1, d)).getUTCDay());
  return `${m}月${d}日（${w}）`;
}

(() => {
  'use strict';

  const CFG = window.HAIR_CIEL_CONFIG;
  const env = new URLSearchParams(location.search).get('env');
  const LIFF_ID = CFG.liffIds[env] || CFG.liffIds.prod;

  const state = { menus: [], staff: [], freeSlots: {}, isFirst: true, publicReady: null, liffReady: null, menu: null, staffMember: null, days: [], date: '', start: '', reservation: null };
  const $ = (sel) => document.querySelector(sel);

  const ERROR_TEXT = {
    slot_taken: 'その時間はちょうど埋まってしまいました。別の時間をお選びください。',
    too_many_reservations: 'ご予約は同時に2件までです。変更・キャンセルはLINEのトークでお知らせください。',
    busy: 'ただいま混み合っています。少し待ってからもう一度お試しください。',
    invalid_id_token: 'LINEのログイン情報を確認できませんでした。画面を閉じて、もう一度開いてください。',
    no_id_token: 'LINEのログイン情報を確認できませんでした。画面を閉じて、もう一度開いてください。',
    network: '通信できませんでした。電波の良い場所でもう一度お試しください。',
    unexpected: '予約を送信できませんでした。お手数ですが、画面を閉じてもう一度お試しください。',
  };
  const errorText = (code) => ERROR_TEXT[code] || 'エラーが発生しました。時間をおいてもう一度お試しください。';

  /* ---------- 表示の切り替え ---------- */

  function announce(text) {
    const live = $('#live');
    live.textContent = '';
    setTimeout(() => { live.textContent = text; }, 50);
  }

  function show(step) {
    document.querySelectorAll('.step').forEach((s) => { s.hidden = s.id !== `step-${step}`; });
    document.querySelectorAll('.progress li').forEach((li) => {
      if (li.dataset.step === step) li.setAttribute('aria-current', 'step');
      else li.removeAttribute('aria-current');
    });
    $('.progress').hidden = !['menu', 'staff', 'time', 'confirm'].includes(step);
    const h1 = $(`#step-${step} h1`);
    if (h1) h1.focus(); // 画面が切り替わったことを読み上げで伝えるため見出しにフォーカスを移す
    window.scrollTo(0, 0);
  }

  function setError(id, message) {
    const el = $(id);
    if (message) { el.textContent = message; el.hidden = false; } else { el.hidden = true; }
  }

  /** ラジオボタンの選択肢を作る（文字は textContent で入れ、HTMLとして解釈させない） */
  function radio(name, value, label, sub) {
    const wrap = document.createElement('label');
    wrap.className = 'choice';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = value;
    const span = document.createElement('span');
    span.textContent = label;
    if (sub) {
      const small = document.createElement('small');
      small.textContent = sub;
      span.appendChild(small);
    }
    wrap.append(input, span);
    return wrap;
  }

  function fillSummary(dl, rows) {
    dl.replaceChildren();
    rows.forEach(([k, v]) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    });
  }

  const yen = (n) => `${Number(n).toLocaleString('ja-JP')}円`;
  function jpDate(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    const w = '日月火水木金土'.charAt(new Date(Date.UTC(y, m - 1, d)).getUTCDay());
    return `${m}月${d}日（${w}）`;
  }

  /* ---------- API ---------- */

  async function api(action, params = {}) {
    const idToken = liff.getIDToken();
    let res;
    try {
      // Content-Type を text/plain にして、ブラウザの事前確認（CORSのプリフライト）を発生させない
      res = await fetch(CFG.apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action, idToken, ...params }),
        referrerPolicy: 'no-referrer',
      });
    } catch (e) {
      return { ok: false, error: 'network' };
    }
    try { return await res.json(); } catch (e) { return { ok: false, error: 'server_error' }; }
  }

  /** 通信中はボタンを押せなくし、ボタンの文字を「〜しています…」に変えて読み上げでも伝える */
  async function withBusy(button, fn, busyLabel) {
    const label = button.textContent;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (busyLabel) { button.textContent = busyLabel; announce(busyLabel); }
    try { return await fn(); } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = label;
    }
  }

  /**
   * 空き枠（30分単位）から、選んだメニューの長さ分つづけて空いている開始時刻を日付ごとに求める。
   * 予約を確定するときにサーバー側でもう一度スプレッドシートと照合するので、ここでの計算は表示用。
   */
  function computeDays(staffId, durationMin) {
    const SLOT = 30;
    const need = Math.ceil(Number(durationMin) / SLOT);
    const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
    const byDate = state.freeSlots[staffId] || {};
    return Object.keys(byDate).sort().map((date) => {
      const free = new Set(byDate[date].map(toMin));
      const starts = byDate[date].filter((t) => {
        if (`${date} ${t}` <= nowJst()) return false; // 端末に保存していた古い情報から、過ぎた時間を除く
        const s0 = toMin(t);
        for (let k = 1; k < need; k++) if (!free.has(s0 + k * SLOT)) return false;
        return true;
      });
      return { date, starts };
    }).filter((d) => d.starts.length > 0);
  }

  /** 日本時間の現在時刻を「YYYY-MM-DD HH:MM」で返す */
  function nowJst() {
    const d = new Date(Date.now() + 9 * 3600 * 1000);
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }

  /** 空き枠を最新にする（予約の直前に枠が埋まったときに使う） */
  async function refreshSlots() {
    const r = await fetchPublic();
    if (r.ok) { applyPublic(r); writeCache(r); }
    return r.ok;
  }

  /* ---------- 公開情報（メニュー・担当者・空き枠）：ログイン不要 ---------- */

  const CACHE_KEY = 'hc_public_v1';

  /** ログイン前に取得してよい情報だけを GET で受け取る（個人情報は含まれない） */
  async function fetchPublic() {
    try {
      const res = await fetch(`${CFG.apiUrl}?action=public`, { referrerPolicy: 'no-referrer' });
      return await res.json();
    } catch (e) {
      return { ok: false, error: 'network' };
    }
  }

  function applyPublic(d) {
    state.menus = d.menus || [];
    state.staff = d.staff || [];
    state.freeSlots = d.freeSlots || {};
  }

  /** 前回の公開情報を端末に保存しておき、次回はすぐに表示する（保存できない環境では何もしない） */
  function readCache() {
    try {
      const v = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      return v && Array.isArray(v.menus) && v.menus.length ? v : null;
    } catch (e) {
      return null;
    }
  }
  function writeCache(d) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ menus: d.menus, staff: d.staff, freeSlots: d.freeSlots, savedAt: Date.now() }));
    } catch (e) { /* 保存できなくても動作には影響しない */ }
  }

  /* ---------- 各ステップ ---------- */

  function renderMenus() {
    const list = $('#menu-list');
    list.replaceChildren(...state.menus.map((m) => radio('menu', m.menu_id, m.name, `${m.duration_min}分・${yen(m.price)}`)));
  }

  function renderStaff() {
    const list = $('#staff-list');
    const available = state.staff.filter((s) => s.menu_ids.split(',').includes(state.menu.menu_id));
    list.replaceChildren(...available.map((s) => radio('staff', s.staff_id, s.name, s.role)));
  }

  function renderTimes() {
    const select = $('#date-select');
    const hasDays = state.days.length > 0;
    $('#time-empty').hidden = hasDays;
    select.disabled = !hasDays;
    select.replaceChildren(...state.days.map((d) => {
      const o = document.createElement('option');
      o.value = d.date;
      o.textContent = `${jpDate(d.date)}（空き${d.starts.length}枠）`;
      return o;
    }));
    if (hasDays) { state.date = state.date && state.days.some((d) => d.date === state.date) ? state.date : state.days[0].date; select.value = state.date; }
    renderStarts();
  }

  function renderStarts() {
    const day = state.days.find((d) => d.date === state.date);
    $('#time-list').replaceChildren(...(day ? day.starts.map((t) => radio('start', t, t)) : []));
  }

  function selected(form, name) {
    const el = form.querySelector(`input[name="${name}"]:checked`);
    return el ? el.value : '';
  }

  /* ---------- イベント ---------- */

  $('#form-menu').addEventListener('submit', (e) => {
    e.preventDefault();
    const id = selected(e.target, 'menu');
    if (!id) { setError('#menu-error', 'メニューを1つ選んでください。'); return; }
    setError('#menu-error');
    state.menu = state.menus.find((m) => m.menu_id === id);
    renderStaff();
    show('staff');
  });

  $('#form-staff').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = selected(e.target, 'staff');
    if (!id) { setError('#staff-error', '担当者を1人選んでください。'); return; }
    setError('#staff-error');
    state.staffMember = state.staff.find((s) => s.staff_id === id);
    // 空き枠は画面を開いたときに取りに行っている。まだ届いていなければ待つ（通常はすでに届いている）
    const btn = e.target.querySelector('button[type="submit"]');
    if (state.publicReady) await withBusy(btn, () => state.publicReady, '空き状況を確認しています…');
    state.days = computeDays(id, state.menu.duration_min);
    renderTimes();
    show('time');
  });

  $('#date-select').addEventListener('change', (e) => {
    state.date = e.target.value;
    renderStarts();
    announce(`${jpDate(state.date)}の開始時刻を表示しました`);
  });

  $('#form-time').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = selected(e.target, 'start');
    if (!t) { setError('#time-error', '開始時刻を選んでください。'); return; }
    setError('#time-error');
    state.start = t;
    fillSummary($('#summary'), [
      ['メニュー', `${state.menu.name}（${state.menu.duration_min}分・${yen(state.menu.price)}）`],
      ['担当', state.staffMember.name],
      ['日時', `${jpDate(state.date)} ${state.start}〜`],
    ]);
    setError('#confirm-error');
    show('confirm');
  });

  document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => show(b.dataset.back)));

  /** トークにお客様のメッセージとして送れる環境か。送れない理由は記録用に返す */
  function sendCapability() {
    // LINEミニアプリの中では確認用の関数そのものがエラーになることがあるため、必ず try で囲む
    try {
      if (!liff.isInClient()) return { ok: false, reason: 'not_in_client' };
      if (liff.isApiAvailable && !liff.isApiAvailable('sendMessages')) return { ok: false, reason: 'api_unavailable' };
      return { ok: true, reason: '' };
    } catch (e) {
      return { ok: false, reason: `check_error:${(e && (e.code || e.message)) || 'unknown'}`.slice(0, 80) };
    }
  }

  $('#reserve-btn').addEventListener('click', (e) => {
    const btn = e.currentTarget; // await のあとは e.currentTarget が null になるので先に控えておく
    // 想定外のエラーでも画面が止まったままにならないよう、必ずメッセージを出す
    reserve(btn).catch(() => {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      setError('#confirm-error', errorText('unexpected'));
    });
  });

  async function reserve(btn) {
    // ログイン処理が終わっていなければ待つ（ログインし直しで画面が移動する場合は中断）
    if (!(await state.liffReady)) return;
    const cap = sendCapability();
    $('#confirm-wait').hidden = false;
    try {
      await reserveInner(btn, cap);
    } finally {
      $('#confirm-wait').hidden = true;
    }
  }

  async function reserveInner(btn, cap) {
    // 送れない環境なら、予約の保存と同じ呼び出しでプッシュ通知も頼む（通信を1回減らす）
    const r = await withBusy(btn, () => api('reserve', {
      menuId: state.menu.menu_id, staffId: state.staffMember.staff_id, date: state.date, start: state.start,
      notify: !cap.ok, reason: cap.reason,
    }), '予約を確定しています…');
    if (!r.ok) {
      if (r.error === 'slot_taken') {
        // 枠が埋まっていたら空き枠を取り直して日時の画面に戻す
        await withBusy(btn, refreshSlots, '空き状況を確認しています…');
        state.days = computeDays(state.staffMember.staff_id, state.menu.duration_min);
        renderTimes();
        show('time');
        setError('#time-error', errorText('slot_taken'));
        return;
      }
      if (r.error === 'invalid_id_token' && relogin()) return;
      setError('#confirm-error', errorText(r.error)); $('#confirm-error').focus?.(); return;
    }
    state.reservation = r.reservation;
    if (cap.ok) await sendConfirmation(r.reservation);
    if (state.isFirst) show('counseling'); else finish();
  }

  /**
   * 予約確定の通知：トークにお客様のメッセージとして送る（ボットは無料の応答メッセージで詳細を返す）。
   * 送信に失敗したときだけGASにプッシュ通知を頼む（無料メッセージ1通を消費）。
   */
  async function sendConfirmation(rv) {
    try {
      // 送信が返ってこない場合に備えて、5秒で打ち切ってプッシュ通知に切り替える
      await Promise.race([
        liff.sendMessages([{ type: 'text', text: `予約番号：${rv.id}\nこの内容で予約しました。` }]),
        new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), 5000)),
      ]);
      return;
    } catch (e) {
      const reason = `send_error:${(e && (e.code || e.message)) || 'unknown'}`.slice(0, 80);
      await api('notify', { reservationId: rv.id, reason });
    }
  }

  function finish() {
    const rv = state.reservation;
    fillSummary($('#done-summary'), [
      ['予約番号', rv.id],
      ['日時', `${jpDate(rv.date)} ${rv.start}〜${rv.end}`],
      ['メニュー', rv.menu],
      ['担当', rv.staff],
    ]);
    show('done');
  }

  $('#skip-counseling').addEventListener('click', finish);

  $('#form-counseling').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const el = (n) => f.elements.namedItem(n);
    const name = el('name').value.trim();
    const kana = el('kana').value.trim();
    const consent = el('consent').checked;
    const kanaOk = /^[ァ-ヶー\s　]+$/.test(kana);
    setError('#c-name-error', name ? '' : 'お名前を入力してください。');
    setError('#c-kana-error', kanaOk ? '' : 'フリガナをカタカナで入力してください。');
    setError('#c-consent-error', consent ? '' : '同意にチェックを入れてください。');
    el('name').setAttribute('aria-invalid', String(!name));
    el('kana').setAttribute('aria-invalid', String(!kanaOk));
    el('consent').setAttribute('aria-invalid', String(!consent));
    const firstInvalid = f.querySelector('[aria-invalid="true"]');
    if (firstInvalid) { firstInvalid.focus(); return; }

    const answers = {
      name, kana, consent,
      concerns: Array.from(f.querySelectorAll('input[name="concerns"]:checked')).map((c) => c.value),
      style: el('style').value.trim(),
      scalp_note: el('scalp_note').value.trim(),
    };
    const btn = f.querySelector('button[type="submit"]');
    const r = await withBusy(btn, () => api('counseling', { answers }), '送信しています…');
    if (!r.ok) { setError('#c-consent-error', errorText(r.error)); return; }
    state.isFirst = false;
    finish();
  });

  $('#close-btn').addEventListener('click', () => { if (liff.isInClient()) liff.closeWindow(); });
  $('#retry-btn').addEventListener('click', () => location.reload());

  /* ---------- 起動 ---------- */

  /** IDトークンの有効期限が切れている（または1分以内に切れる）か */
  function tokenExpired() {
    try {
      const d = liff.getDecodedIDToken();
      return !d || !d.exp || d.exp * 1000 < Date.now() + 60 * 1000;
    } catch (e) {
      return false;
    }
  }

  /**
   * ログインし直してIDトークンを取り直す。LINEアプリの外でだけ行い、無限に繰り返さないよう1回に限る。
   * 行った場合は true を返す（ページが移動するので、呼び出し元は処理を止める）。
   */
  function relogin() {
    try {
      if (liff.isInClient() || sessionStorage.getItem('hc_relogin')) return false;
      sessionStorage.setItem('hc_relogin', '1');
      liff.logout();
      liff.login({ redirectUri: `${location.origin}${location.pathname}?env=${env || 'prod'}` }); // ログイン時に付いたパラメータは外す
      return true;
    } catch (e) {
      return false;
    }
  }

  function fatal(code) {
    $('#fatal-message').textContent = errorText(code);
    show('error');
  }

  /** LIFFの初期化とログイン確認。表示とは並行して進める。使える状態になれば true を返す */
  async function initLiff() {
    try {
      await liff.init({ liffId: LIFF_ID });
      if (!liff.isLoggedIn()) { liff.login(); return false; }
      // 外部ブラウザでは保存済みのIDトークン（有効期限 約1時間）が切れていることがあるので、取り直す
      if (tokenExpired() && relogin()) return false;
      return true;
    } catch (e) {
      fatal(e && e.message);
      return false;
    }
  }

  async function start() {
    // 公開情報の取得とLINEのログイン処理を同時に始める（順番に待たない）
    const publicP = fetchPublic();
    state.liffReady = initLiff();
    // 前回の内容が端末にあれば、すぐにメニューを表示する
    const cached = readCache();
    let shown = false;
    if (cached) { applyPublic(cached); renderMenus(); show('menu'); shown = true; }

    state.publicReady = publicP.then((pub) => {
      if (!pub.ok) return false;
      writeCache(pub);
      const untouched = !$('#step-menu').hidden && !selected($('#form-menu'), 'menu');
      applyPublic(pub);
      if (!shown || untouched) renderMenus(); // まだ何も選んでいなければ最新の内容で描き直す
      return true;
    });
    const fresh = await state.publicReady;
    if (!fresh && !shown) { fatal('network'); return; }
    if (!shown) { show('menu'); shown = true; }

    if (!(await state.liffReady)) return;
    // 初めてのお客様かどうかは、表示とは別に裏で確認する（予約完了後のカウンセリング表示に使う）
    const me = await api('me');
    if (me.ok) {
      state.isFirst = me.isFirst;
      try { sessionStorage.removeItem('hc_relogin'); } catch (e) { /* 使えない環境では何もしない */ }
    } else if (me.error === 'invalid_id_token') {
      relogin();
    }
  }

  start();
})();

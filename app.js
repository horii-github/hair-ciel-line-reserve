(() => {
  'use strict';

  const CFG = window.HAIR_CIEL_CONFIG;
  const env = new URLSearchParams(location.search).get('env');
  const LIFF_ID = CFG.liffIds[env] || CFG.liffIds.prod;

  const state = { menus: [], staff: [], isFirst: false, menu: null, staffMember: null, days: [], date: '', start: '', reservation: null };
  const $ = (sel) => document.querySelector(sel);

  const ERROR_TEXT = {
    slot_taken: 'その時間はちょうど埋まってしまいました。別の時間をお選びください。',
    too_many_reservations: 'ご予約は同時に2件までです。変更・キャンセルはLINEのトークでお知らせください。',
    busy: 'ただいま混み合っています。少し待ってからもう一度お試しください。',
    invalid_id_token: 'LINEのログイン情報を確認できませんでした。画面を閉じて、もう一度開いてください。',
    no_id_token: 'LINEのログイン情報を確認できませんでした。画面を閉じて、もう一度開いてください。',
    network: '通信できませんでした。電波の良い場所でもう一度お試しください。',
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

  async function withBusy(button, fn) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try { return await fn(); } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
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
    const btn = e.target.querySelector('button[type="submit"]');
    const r = await withBusy(btn, () => api('slots', { menuId: state.menu.menu_id, staffId: id }));
    if (!r.ok) { setError('#staff-error', errorText(r.error)); return; }
    state.days = r.days;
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

  $('#reserve-btn').addEventListener('click', async (e) => {
    const r = await withBusy(e.currentTarget, () => api('reserve', {
      menuId: state.menu.menu_id, staffId: state.staffMember.staff_id, date: state.date, start: state.start,
    }));
    if (!r.ok) { setError('#confirm-error', errorText(r.error)); $('#confirm-error').focus?.(); return; }
    state.reservation = r.reservation;
    await sendConfirmation(r.reservation);
    if (state.isFirst) show('counseling'); else finish();
  });

  /**
   * 予約確定の通知：まずトークにお客様のメッセージとして送り（ボットは無料の応答メッセージで詳細を返す）、
   * 送れない環境のときだけGASにプッシュ通知を頼む（無料メッセージ1通を消費）。
   */
  async function sendConfirmation(rv) {
    try {
      if (liff.isInClient() && liff.isApiAvailable && liff.isApiAvailable('sendMessages') !== false) {
        await liff.sendMessages([{ type: 'text', text: `予約番号：${rv.id}\nこの内容で予約しました。` }]);
        return;
      }
    } catch (e) { /* 送れなかったときはプッシュに切り替える */ }
    await api('notify', { reservationId: rv.id });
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
    const r = await withBusy(btn, () => api('counseling', { answers }));
    if (!r.ok) { setError('#c-consent-error', errorText(r.error)); return; }
    state.isFirst = false;
    finish();
  });

  $('#close-btn').addEventListener('click', () => { if (liff.isInClient()) liff.closeWindow(); });
  $('#retry-btn').addEventListener('click', () => location.reload());

  /* ---------- 起動 ---------- */

  async function start() {
    try {
      await liff.init({ liffId: LIFF_ID });
      if (!liff.isLoggedIn()) { liff.login(); return; }
      const r = await api('init');
      if (!r.ok) throw new Error(r.error);
      state.menus = r.menus;
      state.staff = r.staff;
      state.isFirst = r.isFirst;
      renderMenus();
      show('menu');
    } catch (e) {
      $('#fatal-message').textContent = errorText(e && e.message);
      show('error');
    }
  }

  start();
})();

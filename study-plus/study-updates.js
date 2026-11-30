/*
 * WORD FRONTLINE Study Plus: update notes (アップデートノート)
 *
 * Tells students what is new, on the start screen:
 *   - after a new note is added, it opens once by itself on a calm start
 *     screen (no other dialog open, no game running): after loading, when
 *     the student comes back to the start screen, or when a dialog closes;
 *     rewards of the motivation layer wait for it and appear after it
 *   - the "📰 アップデートノート" chip under the logo opens it any time;
 *     the chip says NEW until the newest note has been opened on this device
 *
 * Only the id of the newest note that was opened is stored, in this browser,
 * under its own key. Nothing is sent anywhere.
 */
'use strict';

(() => {
  const UPDATES_VERSION = '1.0.0';
  const STORAGE_KEY = 'wordFrontline:study-plus:updates:v1';
  // First try after loading. The order with rewards does not depend on these
  // delays: a reward that is about to show on the start screen asks
  // openIfPending() first, waits while the notes are open and appears after.
  const AUTO_OPEN_DELAY = 350;
  // Later tries: back on the start screen, or another dialog was closed.
  const RETRY_DELAY = 120;
  const ID_PATTERN = /^\d{4}-\d{2}-\d{2}(?:-\d+)?$/;

  /*
   * 先生へ：新しいお知らせは、この UPDATE_NOTES のいちばん上に足してください。
   *   id       … 公開する日（"2027-01-15" の形。同じ日に2つ目なら "2027-01-15-2"）
   *              新しい id を足すと、生徒の画面で1回だけ自動で開きます。
   *   version  … 表示する版（例："Ver.4.4"）
   *   title    … 見出し
   *   summary  … ひとことで言うと（①②…を付けて見出しの下に出す。なくてもよい）
   *   features … 大きく見せる新機能（なくてもよい）。tone は "term"（ピンク）・"reverse"（水色）
   *   items    … 小さく並べる新機能
   * 試験日は変わることがあるので、「あと○日」は書かないでください（自己テストで確かめます）。
   */
  const UPDATE_NOTES = deepFreeze([
    {
      id: '2026-11-30',
      version: 'Ver.4.3',
      title: '定期テストモードと「日本語→英語」の出題が登場！',
      summary: [
        '定期テストの範囲（単語テストの数回分）を、まとめて学習できる',
        '日本語を見て英単語を選ぶ「日→英」も選べる'
      ],
      features: [
        {
          icon: '📝',
          tone: 'term',
          title: '定期テストモード',
          body: '単語テストの数回分をまとめた「定期テストの範囲」で学習できます。期末試験は第5回＋第6回、学年末試験は第7回〜第9回。テストが近づくと、日付から自動でこの範囲になります（自分で別の範囲を選んでいるときは、お知らせが出ます）。',
          where: 'スタート画面の範囲のカード（「範囲を変更 →」）から、いつでも範囲を変えられます。制覇マップでは、回ごとの進み具合も見られます。'
        },
        {
          icon: '🔁',
          tone: 'reverse',
          title: '日本語→英語の出題',
          body: '日本語の意味を見て、英単語を選ぶ問題です。「英→日」「日→英」「ミックス（1問ごとにどちらか）」から選べます。日→英で正解すると戦功＋3のボーナス（その回に一度まちがえた単語は除く）。',
          where: '「ゲーム開始」→「作戦モード選択」の「出題形式」で選びます。設定からも変えられます。'
        }
      ],
      items: [
        { icon: '🔥', title: 'コンボと効果音', body: '続けて正解するとコンボ！ 5・10・15…連続で演出が出ます。効果音は「作戦モード選択」の🔊ボタンか設定でオフにできます。' },
        { icon: '🏆', title: '自己ベスト', body: '最高コンボや、1日にいちばん多く答えた数などをスタート画面に記録します。' },
        { icon: '📋', title: '結果のふりかえり', body: '結果画面に、新しく制覇した単語・倒した苦手・ミスした単語が並びます。タップすると発音が聞けます。' },
        { icon: '🎯', title: 'おすすめで出撃', body: '「ゲーム開始」の横に、いまのあなたにおすすめの学習が出ます。1タップで出撃できます。' }
      ]
    },
    {
      id: '2026-10-23',
      version: 'Ver.4.2',
      title: '続けたくなる仕組みが登場',
      items: [
        { icon: '⭐', title: '階級', body: '答えるほど「戦功」がたまり、二等兵から元帥まで昇進します。' },
        { icon: '🗺️', title: '制覇マップ', body: '範囲の単語を1語1マスで色分け。3回続けて正解すると「制覇」です。' },
        { icon: '📦', title: '補給箱と装備', body: '正解やボス撃破で、補給箱が出ることがあります。称号・紋章・部隊カラーなどで部隊をかざれます。' },
        { icon: '📖', title: '単語カード図鑑', body: 'ボス戦で倒すか3回続けて正解するとカード、5回続けて正解すると金カード。' },
        { icon: '🥇', title: '今日の目標', body: '1問で銅、20問で銀、苦手を5語倒すと金メダル。' },
        { icon: '🎖️', title: '本日の作戦', body: '日替わりの特別ステージ。正答率70%以上で特別補給箱。' },
        { icon: '🖼️', title: '週間戦績カード', body: '1週間の記録を画像にして、保存・提出できます。' },
        { icon: '👻', title: 'ゴースト戦', body: '約1週間前の自分と勝負します。' },
        { icon: '🎫', title: '保険チケット', body: '7日続けるごとに1枚。休んだあと、次に答えたときに自動で使われ、学習継続日数を守ります。' }
      ]
    },
    {
      id: '2026-08-13',
      version: 'Ver.4.0〜4.1',
      title: 'STUDY PLUS スタート',
      items: [
        { icon: '🗂️', title: 'テスト範囲', body: '第1回〜第9回などから範囲を選んで学習。日付から、次のテストの範囲を自動で選びます。' },
        { icon: '📅', title: '学習継続日数', body: '1問答えた日を1日として、続けた日数を数えます。' }
      ]
    }
  ]);

  if (typeof openModal !== 'function' || typeof closeLayer !== 'function'
    || typeof showScreen !== 'function' || typeof GAME_STATE === 'undefined') {
    console.error('Study Plus update notes could not start.');
    return;
  }

  const $ = selector => document.querySelector(selector);
  const CIRCLED = '①②③④⑤⑥⑦⑧⑨';
  const storageOk = storageWorks();
  let seenId = readSeen();
  let autoPending = false;
  let dialogWatcher = null;

  injectInterface();
  installHooks();

  document.addEventListener('DOMContentLoaded', () => {
    wireEvents();
    renderChip();
    // A browser that cannot keep the "read" mark would show it on every
    // visit, so there it only waits behind the NEW chip.
    autoPending = storageOk && isUnseen();
    if (autoPending) {
      watchDialogs();
      setTimeout(openIfPending, AUTO_OPEN_DELAY);
    }
    runSelfTests();
    document.documentElement.dataset.studyPlusUpdates = UPDATES_VERSION;
  });

  /* ------------------------------------------------------------------ */
  /* Read mark                                                           */
  /* ------------------------------------------------------------------ */

  function latestId() {
    return UPDATE_NOTES[0]?.id || '';
  }

  function isUnseenFor(seen, latest) {
    return !!latest && (!seen || seen < latest);
  }

  function isUnseen() {
    return isUnseenFor(seenId, latestId());
  }

  function readSeen() {
    try {
      const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      return typeof data?.seen === 'string' ? data.seen : '';
    } catch {
      return '';
    }
  }

  function storageWorks() {
    try {
      const probe = `${STORAGE_KEY}:probe`;
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
      return true;
    } catch {
      return false;
    }
  }

  function markLatestSeen() {
    const latest = latestId();
    if (!isUnseenFor(seenId, latest)) return;
    seenId = latest;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ seen: latest, at: Date.now() }));
    } catch {
      /* Remembered for this page only. */
    }
  }

  /* ------------------------------------------------------------------ */
  /* Interface                                                           */
  /* ------------------------------------------------------------------ */

  function injectInterface() {
    const badge = $('#startScreen .boss-variant-badge');
    if (badge && !$('#updateNotesButton')) {
      badge.insertAdjacentHTML('afterend', `
        <button id="updateNotesButton" class="update-chip" type="button" aria-haspopup="dialog" aria-controls="updateNotesLayer">
          <span class="update-chip-icon" aria-hidden="true">📰</span><span>アップデートノート</span><b class="update-chip-new" aria-hidden="true">NEW</b>
        </button>`);
    }
    if (!$('#updateNotesLayer')) {
      document.body.insertAdjacentHTML('beforeend', `
        <div id="updateNotesLayer" class="modal-layer hidden" role="dialog" aria-modal="true" aria-labelledby="updateNotesTitle">
          <div class="modal update-modal">
            <div class="update-head">
              <div>
                <p class="update-kicker">UPDATE NOTE</p>
                <h2 id="updateNotesTitle">アップデートノート</h2>
              </div>
              <button id="updateNotesCloseTop" class="icon-close" type="button" aria-label="閉じる">×</button>
            </div>
            <div id="updateNotesBody" class="update-body"></div>
            <div class="modal-actions">
              <button id="updateNotesClose" class="primary-btn" type="button">閉じる</button>
            </div>
          </div>
        </div>`);
    }
  }

  function renderChip() {
    const chip = $('#updateNotesButton');
    if (!chip) return;
    const unseen = isUnseen();
    chip.classList.toggle('is-new', unseen);
    chip.setAttribute('aria-label', unseen ? 'アップデートノート（新しいお知らせがあります）' : 'アップデートノート');
  }

  function renderBody(unseen) {
    const body = $('#updateNotesBody');
    if (!body) return;
    const [latest, ...older] = UPDATE_NOTES;
    body.innerHTML = `
      ${latest ? noteHtml(latest, { latest: true, unseen }) : '<p>お知らせはまだありません。</p>'}
      ${older.length ? `
        <details class="update-history">
          <summary>これまでのアップデート（${older.length}件）</summary>
          ${older.map(note => noteHtml(note)).join('')}
        </details>` : ''}`;
  }

  function noteHtml(note, { latest = false, unseen = false } = {}) {
    const summary = note.summary?.length
      ? `<ol class="update-summary">${note.summary.map((line, index) => (
        `<li><b aria-hidden="true">${CIRCLED[index] || '・'}</b><span>${escapeHtml(line)}</span></li>`
      )).join('')}</ol>` : '';
    const features = note.features?.length
      ? `<div class="update-features">${note.features.map(featureHtml).join('')}</div>` : '';
    const subhead = note.features?.length && note.items?.length
      ? '<h4 class="update-subhead">そのほかの新しいこと</h4>' : '';
    const items = note.items?.length
      ? `<ul class="update-items">${note.items.map(itemHtml).join('')}</ul>` : '';
    return `
      <article class="update-note${latest ? ' latest' : ''}">
        <p class="update-meta">
          <span class="update-ver">${escapeHtml(note.version)}</span>
          <time datetime="${escapeHtml(note.id.slice(0, 10))}">${escapeHtml(formatDate(note.id))}</time>
          ${unseen ? '<span class="update-new">NEW</span>' : ''}
        </p>
        <h3 class="update-title">${escapeHtml(note.title)}</h3>
        ${summary}${features}${subhead}${items}
      </article>`;
  }

  function featureHtml(feature) {
    const tone = ['term', 'reverse'].includes(feature.tone) ? ` tone-${feature.tone}` : '';
    return `
      <section class="update-feature${tone}">
        <span class="update-icon" aria-hidden="true">${escapeHtml(feature.icon)}</span>
        <div>
          <h4>${escapeHtml(feature.title)}</h4>
          <p>${escapeHtml(feature.body)}</p>
          ${feature.where ? `<p class="update-where">${escapeHtml(feature.where)}</p>` : ''}
        </div>
      </section>`;
  }

  function itemHtml(item) {
    return `
      <li>
        <span class="update-icon" aria-hidden="true">${escapeHtml(item.icon)}</span>
        <span><strong>${escapeHtml(item.title)}</strong><span class="update-text">${escapeHtml(item.body)}</span></span>
      </li>`;
  }

  /* ------------------------------------------------------------------ */
  /* Open and close                                                      */
  /* ------------------------------------------------------------------ */

  function notesOpen() {
    const layer = $('#updateNotesLayer');
    return !!layer && !layer.classList.contains('hidden');
  }

  function openNotes() {
    if (!$('#updateNotesLayer') || notesOpen()) return false;
    renderBody(isUnseen());
    openModal('#updateNotesLayer');
    const modal = $('#updateNotesLayer .modal');
    if (modal) modal.scrollTop = 0;
    markLatestSeen();
    if (!isUnseen()) stopAutoOpen();
    renderChip();
    return true;
  }

  function closeNotes() {
    if (!notesOpen()) return;
    closeLayer('#updateNotesLayer');
    renderChip();
    // Rewards that waited for this dialog appear now, in the same step: with a
    // delay, a dialog opened in between (settings…) would make them wait again
    // until the next start screen.
    window.WordFrontlineMotivation?.showPendingCelebrations?.();
  }

  // Only on the start screen, with nothing else open and no game running.
  function calmStartScreen() {
    if (typeof state === 'undefined' || state !== GAME_STATE.START) return false;
    if ($('#startScreen')?.classList.contains('hidden')) return false;
    return !document.querySelector('.modal-layer:not(.hidden)');
  }

  // Opens the notes now if they still wait to open by themselves and the start
  // screen is calm. Tried after loading, on each return to the start screen
  // and after any dialog closes, until they have opened once (or were read
  // with the chip). The motivation layer also asks just before it shows a
  // reward, so on the start screen the notes always come first.
  function openIfPending() {
    if (!autoPending) return false;
    if (!isUnseen()) {
      stopAutoOpen();
      return false;
    }
    if (!calmStartScreen()) return false;
    stopAutoOpen();
    return openNotes();
  }

  function stopAutoOpen() {
    autoPending = false;
    dialogWatcher?.disconnect();
    dialogWatcher = null;
  }

  // A dialog that was open at the planned moment (range picker, settings,
  // a reward…) has closed: try again.
  function watchDialogs() {
    if (dialogWatcher || typeof MutationObserver !== 'function') return;
    dialogWatcher = new MutationObserver(records => {
      if (!autoPending) return;
      const closed = records.some(record => record.target.classList.contains('hidden')
        && !String(record.oldValue || '').split(/\s+/).includes('hidden'));
      if (closed) setTimeout(openIfPending, RETRY_DELAY);
    });
    for (const layer of document.querySelectorAll('.modal-layer')) {
      dialogWatcher.observe(layer, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    }
  }

  function topModalLayer() {
    return [...document.querySelectorAll('.modal-layer:not(.hidden)')]
      .sort((a, b) => (Number(getComputedStyle(a).zIndex) || 0) - (Number(getComputedStyle(b).zIndex) || 0))
      .at(-1) || null;
  }

  // While the notes are the top dialog: Escape closes them, Tab is left to the
  // game's focus trap, and other keys (1–4, Space, P, Enter) never reach the
  // game. Their normal action on the focused button or toggle still happens.
  function handleKeys(event) {
    if (!notesOpen() || topModalLayer()?.id !== 'updateNotesLayer') return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeNotes();
      return;
    }
    if (event.key === 'Tab') return;
    event.stopImmediatePropagation();
  }

  function wireEvents() {
    $('#updateNotesButton')?.addEventListener('click', () => openNotes());
    $('#updateNotesClose')?.addEventListener('click', closeNotes);
    $('#updateNotesCloseTop')?.addEventListener('click', closeNotes);
    $('#updateNotesLayer')?.addEventListener('click', event => {
      if (event.target === event.currentTarget) closeNotes();
    });
    window.addEventListener('keydown', handleKeys, true);
    // Read in another tab: drop the NEW mark here too.
    window.addEventListener('storage', event => {
      if (event.key !== STORAGE_KEY) return;
      seenId = readSeen();
      renderChip();
    });
  }

  function installHooks() {
    const previousShowScreen = showScreen;
    showScreen = function showScreenUpdates(which) {
      const result = previousShowScreen(which);
      if (which === 'start') {
        renderChip();
        if (autoPending) setTimeout(openIfPending, RETRY_DELAY);
      }
      return result;
    };
  }

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  function formatDate(id) {
    const [year, month, day] = String(id).slice(0, 10).split('-').map(Number);
    return `${year}年${month}月${day}日`;
  }

  function validDate(id) {
    const [year, month, day] = String(id).slice(0, 10).split('-').map(Number);
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
  }

  function deepFreeze(value) {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(deepFreeze);
      Object.freeze(value);
    }
    return value;
  }

  /* ------------------------------------------------------------------ */
  /* Self tests                                                          */
  /* ------------------------------------------------------------------ */

  function runSelfTests() {
    const tests = [];
    const test = (name, fn) => {
      try {
        tests.push({ name, ok: !!fn() });
      } catch (error) {
        tests.push({ name, ok: false, error: String(error) });
      }
    };
    const ids = UPDATE_NOTES.map(note => note.id);
    const entries = UPDATE_NOTES.flatMap(note => [...(note.features || []), ...(note.items || [])]);
    test('お知らせは新しい順で、id が重ならない', () => ids.length > 0
      && ids.every((id, index) => ID_PATTERN.test(id) && validDate(id) && (index === 0 || ids[index - 1] > id)));
    test('どのお知らせにも版・見出し・中身がある', () => UPDATE_NOTES.every(note => note.version && note.title
      && (note.features?.length || note.items?.length)
      && (note.summary || []).every(line => typeof line === 'string' && line.trim())
      && (note.summary || []).length <= CIRCLED.length)
      && entries.every(entry => entry.icon && entry.title && entry.body));
    test('「あと○日」を書かない（先生の方針）', () => !/あと\s*[0-9０-９〇一二三四五六七八九十]+\s*日/.test(JSON.stringify(UPDATE_NOTES)));
    test('公開日を「年月日」で出す', () => formatDate('2026-11-30') === '2026年11月30日' && formatDate('2026-08-13-2') === '2026年8月13日');
    test('ありえない日付の id を見つける', () => validDate('2026-11-30') && !validDate('2026-02-31'));
    test('新しいお知らせだけを未読にする', () => isUnseenFor('', '2026-11-30')
      && isUnseenFor('2026-10-23', '2026-11-30')
      && !isUnseenFor('2026-11-30', '2026-11-30')
      && !isUnseenFor('2026-12-01', '2026-11-30')
      && isUnseenFor('2026-11-30', '2026-11-30-2'));
    test('文字はHTMLとして読まない', () => escapeHtml('<b>"A&B"</b>') === '&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;');
    test('立ち上げ画面にボタンと窓がある', () => !!$('#updateNotesButton') && !!$('#updateNotesLayer')?.classList.contains('modal-layer'));
    test('窓は範囲選択より上、お祝いより下', () => {
      const z = id => Number(getComputedStyle(document.getElementById(id)).zIndex) || 0;
      return z('updateNotesLayer') > z('rangeLayer') && z('updateNotesLayer') < z('mtvCelebrateLayer');
    });
    const passed = tests.filter(item => item.ok).length;
    console.group(`WORD FRONTLINE update notes self tests: ${passed}/${tests.length}`);
    for (const item of tests) (item.ok ? console.log : console.warn)(`${item.ok ? 'PASS' : 'FAIL'}: ${item.name}`, item.error || '');
    console.groupEnd();
    return tests;
  }

  window.WordFrontlineUpdateNotes = Object.freeze({
    version: UPDATES_VERSION,
    latestId,
    isUnseen,
    open: openNotes,
    // Asked by the motivation layer before it shows a reward (see above).
    openIfPending,
    notes: () => UPDATE_NOTES,
    runSelfTests
  });
})();

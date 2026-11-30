/* WORD FRONTLINE Study Plus: test ranges, term-exam mode, independent saves, and study-day streaks. */
'use strict';

(() => {
  const PLUS_VERSION = '4.3.0';
  const data = window.WordFrontlineData;
  const streak = window.WordFrontlineStreak;
  // "10月26–27日", "12月7日まで", "3月4～9日", "11月30日〜12月7日", "3月4日から9日"
  // (read after NFKC, so full-width digits and "～" also work).
  const DATE_PATTERN = /(\d{1,2})月(\d{1,2})日?(?:\s*(?:[–—―‐\-〜~]|から)\s*(?:(\d{1,2})月)?(\d{1,2})日)?/;
  const DASH_BEFORE = /[–—―‐\-〜~]\s*$/;
  const NOTICE_DISMISS_KEEP = 12;

  if (!data?.words?.length || !data?.ranges?.length) {
    console.error('Study Plus vocabulary could not be loaded.');
    return;
  }

  // Each preset stays the automatic default through the last day written in
  // its "date" (word-frontline-data.js), so changing a date there also moves
  // the automatic switch. The next preset becomes the default on the
  // following local calendar day. A preset without a date (the whole list)
  // is the default after the last dated test of the school year.
  const AUTO_RANGE_WINDOWS = Object.freeze(
    data.ranges
      .map((range, index) => ({ id: range.id, through: rangeSchedule(range)?.endNumber ?? null, index }))
      .filter(entry => entry.through !== null)
      .sort((a, b) => a.through - b.through || a.index - b.index)
      .map(({ id, through }) => Object.freeze({ id, through }))
  );
  const FALLBACK_RANGE_ID = (
    data.ranges.find(range => range.id === 'all')
    || data.ranges.filter(range => !rangeSchedule(range)).at(-1)
    || data.ranges.at(-1)
  ).id;

  const original = {
    initializeWords,
    updateWordStats,
    renderModeGrid,
    showScreen,
    startGame,
    resetProgress,
    runSelfTests
  };

  let logoTapCount = 0;
  let logoTapTimer = 0;
  let secretKeyBuffer = '';

  injectInterface();
  installOverrides();

  document.addEventListener('DOMContentLoaded', initializePlus);

  function academicDayNumber(month, day) {
    return (month < 4 ? month + 12 : month) * 100 + day;
  }

  function schoolYearOf(now = new Date()) {
    return now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  }

  // Test days of a preset in the current school year (April–March).
  // "12月7日まで" / "〜12月7日" mean only the last day of the period is known.
  // Impossible dates ("2月31日") and periods that end before they start are
  // rejected, so a typo never moves the automatic switch silently.
  function rangeSchedule(range, now = new Date()) {
    const text = String(range?.date || '').normalize('NFKC');
    const match = DATE_PATTERN.exec(text);
    if (!match) return null;
    const month = Number(match[1]);
    const day = Number(match[2]);
    const endMonth = match[3] ? Number(match[3]) : month;
    const endDay = match[4] ? Number(match[4]) : day;
    const schoolYear = schoolYearOf(now);
    const yearFor = value => (value >= 4 ? schoolYear : schoolYear + 1);
    const realDate = (m, d) => {
      const date = new Date(yearFor(m), m - 1, d);
      return m >= 1 && m <= 12 && date.getMonth() === m - 1 && date.getDate() === d ? date : null;
    };
    const start = realDate(month, day);
    const end = realDate(endMonth, endDay);
    if (!start || !end || end < start) return null;
    const untilOnly = !match[4] && (
      /^\s*まで/.test(text.slice(match.index + match[0].length))
      || DASH_BEFORE.test(text.slice(0, match.index))
    );
    return { start: untilOnly ? null : start, end, untilOnly, endNumber: academicDayNumber(endMonth, endDay) };
  }

  function calendarDaysFrom(from, to) {
    const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
    const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
    return Math.round((b - a) / 86400000);
  }

  function monthDay(date) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }

  // short: for chips ("あと7日" / "期間中" / "終了").
  // long: says what the count is about ("12/7まで あと7日" / "テストまで あと94日").
  function rangeStatus(range, now = new Date()) {
    const schedule = rangeSchedule(range, now);
    if (!schedule) return { phase: 'none', days: null, short: '', long: '' };
    const toEnd = calendarDaysFrom(now, schedule.end);
    if (toEnd < 0) return { phase: 'after', days: null, short: '終了', long: 'テスト終了' };
    if (schedule.untilOnly) {
      const deadline = monthDay(schedule.end);
      return toEnd === 0
        ? { phase: 'during', days: 0, short: '今日まで', long: `今日（${deadline}）まで` }
        : { phase: 'before', days: toEnd, short: `あと${toEnd}日`, long: `${deadline}まで あと${toEnd}日` };
    }
    const toStart = calendarDaysFrom(now, schedule.start);
    if (toStart > 0) return { phase: 'before', days: toStart, short: `あと${toStart}日`, long: `テストまで あと${toStart}日` };
    return toStart === 0
      ? { phase: 'during', days: 0, short: '今日から', long: '今日からテスト' }
      : { phase: 'during', days: 0, short: '期間中', long: 'テスト期間中' };
  }

  function isTermRange(range) {
    return range?.kind === 'term';
  }

  function roundsOf(range) {
    return (Array.isArray(range?.rounds) ? range.rounds : [])
      .map(id => data.ranges.find(candidate => candidate.id === id))
      .filter(Boolean);
  }

  // "期末試験・第5回＋第6回" → "期末試験"
  function termName(range) {
    return String(range?.label || '').split('・')[0] || '定期テスト';
  }

  // "第5回・GW課題" → "第5回"
  function roundName(range) {
    return String(range?.label || '').split('・')[0];
  }

  function automaticRangeForDate(date = new Date()) {
    const today = academicDayNumber(date.getMonth() + 1, date.getDate());
    const rangeWindow = AUTO_RANGE_WINDOWS.find(candidate => today <= candidate.through);
    const rangeId = rangeWindow?.id || FALLBACK_RANGE_ID;
    return data.ranges.find(range => range.id === rangeId) || data.ranges[0];
  }

  function defaultRange(date = new Date()) {
    return automaticRangeForDate(date);
  }

  function selectedRange() {
    return data.ranges.find(range => range.id === save?.selectedRangeId) || defaultRange();
  }

  function isOfficialSource() {
    return save?.activeWordSource !== 'custom' || !save?.importedWords;
  }

  function wordsForRange(range = selectedRange()) {
    return data.words.filter(word =>
      word.lesson >= range.lessonStart && word.lesson <= range.lessonEnd
    );
  }

  function toGameRow(word) {
    return {
      english: word.english,
      pos: word.pos,
      shortMeaning: makeShortMeaning(word.meaning),
      fullMeaning: `Lesson ${word.lesson}｜${word.meaning}`,
      contextCue: ''
    };
  }

  function buildEditorTSV() {
    const range = selectedRange();
    const lines = ['english\tfullMeaning\tpos\tshortMeaning\tcontextCue'];
    for (const word of wordsForRange(range)) {
      lines.push([
        word.english,
        `Lesson ${word.lesson}｜${word.meaning}`,
        word.pos,
        makeShortMeaning(word.meaning),
        ''
      ].map(cell => String(cell).replace(/[\t\r\n]+/g, ' ')).join('\t'));
    }
    return lines.join('\n');
  }

  function installOverrides() {
    initializeWords = function initializeStudyPlusWords() {
      const hasValidRange = data.ranges.some(range => range.id === save.selectedRangeId);
      // Pre-4.1 saves did not record intent. Preserve a non-default choice as
      // manual, but treat the historical exam-1 default as automatic.
      const legacyManualRange = !save.rangeSelectionMode
        && hasValidRange
        && save.selectedRangeId !== 'exam-1';
      const keepManualRange = (save.rangeSelectionMode === 'manual' || legacyManualRange) && hasValidRange;
      save.selectedRangeId = keepManualRange ? save.selectedRangeId : defaultRange().id;
      save.rangeSelectionMode = keepManualRange ? 'manual' : 'auto';
      save.activeWordSource = save.activeWordSource === 'custom' && save.importedWords
        ? 'custom'
        : 'official';

      if (!isOfficialSource()) {
        const rememberedProgress = { ...(save.progress || {}) };
        original.initializeWords();
        save.progress = { ...rememberedProgress, ...(save.progress || {}) };
        saveProgress();
        renderRangeSummary();
        return;
      }

      const activeRows = wordsForRange().map(toGameRow);
      wordData = normalizeWordData(activeRows);
      senseList = buildSenseList(wordData);

      if (senseList.length < 4) {
        console.warn('Selected range was too small. Falling back to the original built-in list.');
        original.initializeWords();
        renderRangeSummary();
        return;
      }

      if (!save.progress || typeof save.progress !== 'object') save.progress = {};
      for (const sense of senseList) {
        if (!save.progress[sense.senseId]) save.progress[sense.senseId] = defaultStats();
      }

      const valid = new Set(senseList.map(sense => sense.senseId));
      const signature = coverageListSignature();
      if (save.coverageSignature !== signature) {
        save.coverageQueue = [];
        save.coverageCycle = 0;
        save.coverageSignature = signature;
        save.coverageActiveSenseId = '';
      } else {
        save.coverageQueue = [...new Set((save.coverageQueue || []).filter(id => valid.has(id)))];
        if (!valid.has(save.coverageActiveSenseId) || !save.coverageQueue.includes(save.coverageActiveSenseId)) {
          save.coverageActiveSenseId = '';
        }
      }

      saveProgress();
      renderWeakMini();
      renderRangeSummary();
    };

    updateWordStats = function updateWordStatsStudyPlus(sense, correct, reaction) {
      const result = original.updateWordStats(sense, correct, reaction);
      // A timeout is not an answer: it does not count as studying today.
      const timedOut = !correct && Number(reaction) >= questionTimeLimit * 1000 - 1;
      if (!timedOut) streak?.record({ correct: Boolean(correct) });
      renderStreak();
      return result;
    };

    renderModeGrid = function renderModeGridStudyPlus() {
      original.renderModeGrid();
      const range = selectedRange();
      const coverage = document.querySelector('.mode-card[data-mode="coverage"] small');
      if (coverage && isOfficialSource()) {
        coverage.textContent = `${range.label}（Lesson ${range.lessonStart}–${range.lessonEnd}・${range.wordCount}語）を${estimatedMinutes(range.wordCount)}で1周し、ミスを1分暗記→苦手ボス2周で復習。`;
      }
      renderRangeSummary();
    };

    showScreen = function showScreenStudyPlus(which) {
      const calm = which === 'start' || which === 'modes';
      if (calm) {
        lastSeenDay = new Date().toDateString();
        refreshAutomaticRange();
      }
      original.showScreen(which);
      if (calm) {
        renderRangeSummary();
        renderStreak();
      }
    };

    // Last check before playing: a date change missed while a dialog was open
    // never sends a student into yesterday's range.
    startGame = function startGameStudyPlus(...args) {
      lastSeenDay = new Date().toDateString();
      if (refreshAutomaticRange()) {
        showToast(`日付が変わったので「${selectedRange().label}」に切り替えて始めます。`);
      }
      return original.startGame(...args);
    };

    resetProgress = function resetProgressStudyPlus(keepWords = true) {
      const rangeId = save?.selectedRangeId || defaultRange().id;
      const rangeSelectionMode = save?.rangeSelectionMode === 'manual' ? 'manual' : 'auto';
      const source = keepWords && save?.importedWords ? save.activeWordSource : 'official';
      original.resetProgress(keepWords);
      save.selectedRangeId = rangeId;
      save.rangeSelectionMode = rangeSelectionMode;
      save.activeWordSource = source;
      saveProgress();
      initializeWords();
      if (document.querySelector('#resetStreak')?.checked) streak?.clear();
      renderStreak();
    };

    runSelfTests = function runSelfTestsStudyPlus() {
      const tests = [];
      const test = (name, condition) => {
        try {
          tests.push({ name, ok: Boolean(typeof condition === 'function' ? condition() : condition) });
        } catch (error) {
          tests.push({ name, ok: false, error: String(error) });
        }
      };
      const auto = (year, monthIndex, day) => automaticRangeForDate(new Date(year, monthIndex, day)).id;
      const range = selectedRange();
      const expected = wordsForRange(range).length;
      test('Excel-derived vocabulary has 1,450 rows', data.words.length === 1450);
      test('Lessons 1 through 68 are present', new Set(data.words.map(word => word.lesson)).size === 68);
      test('Selected range count matches active senses', !isOfficialSource() || senseList.length === expected);
      test('Selected range has safe four-choice capacity', senseList.length >= 4);
      test('Study Plus uses an independent vocabulary source', data.version === '2026.08.13-1450');
      test('Every range word count matches its lessons', () => data.ranges.every(item => wordsForRange(item).length === item.wordCount));
      test('Range IDs are unique', () => new Set(data.ranges.map(item => item.id)).size === data.ranges.length);
      test('Every test date can be read', () => data.ranges.filter(item => item.id !== 'all').every(item => rangeSchedule(item)));
      test('Term exams are made of their rounds', () => data.ranges.filter(isTermRange).every(term => {
        const rounds = roundsOf(term);
        return rounds.length === term.rounds.length
          && rounds[0].lessonStart === term.lessonStart
          && rounds.at(-1).lessonEnd === term.lessonEnd
          && rounds.reduce((sum, round) => sum + round.wordCount, 0) === term.wordCount;
      }));
      test('Final exam covers rounds 5 and 6', () => {
        const term = data.ranges.find(item => item.id === 'term-kimatsu');
        return term?.lessonStart === 40 && term?.lessonEnd === 56 && term?.wordCount === 367;
      });
      test('Year-end exam covers round 7 onward', () => {
        const term = data.ranges.find(item => item.id === 'term-gakunenmatsu');
        return term?.lessonStart === 57 && term?.lessonEnd === 68 && term?.wordCount === 255;
      });
      test('Mid-August automatically selects exam 3', auto(2026, 7, 13) === 'exam-3');
      test('Summer range starts after exam 2', auto(2026, 5, 23) === 'exam-2' && auto(2026, 5, 24) === 'exam-3');
      test('Final exam mode runs from the day after exam 6 through December 7',
        auto(2026, 10, 17) === 'exam-6'
        && auto(2026, 10, 18) === 'term-kimatsu'
        && auto(2026, 10, 30) === 'term-kimatsu'
        && auto(2026, 11, 7) === 'term-kimatsu'
        && auto(2026, 11, 8) === 'exam-7');
      test('Winter and January range boundaries are correct',
        auto(2026, 11, 15) === 'exam-7'
        && auto(2026, 11, 16) === 'exam-8'
        && auto(2027, 0, 13) === 'exam-8'
        && auto(2027, 0, 14) === 'exam-9'
        && auto(2027, 1, 9) === 'exam-9');
      test('Year-end exam mode runs from February 10 through March 9',
        auto(2027, 1, 10) === 'term-gakunenmatsu'
        && auto(2027, 2, 9) === 'term-gakunenmatsu'
        && auto(2027, 2, 10) === 'all'
        && auto(2027, 2, 31) === 'all'
        && auto(2027, 3, 1) === 'exam-1');
      test('"まで" counts down to the last day', () =>
        rangeStatus({ date: '12月7日まで' }, new Date(2026, 10, 30)).long === '12/7まで あと7日'
        && rangeStatus({ date: '12月7日まで' }, new Date(2026, 11, 7)).phase === 'during'
        && rangeStatus({ date: '12月7日まで' }, new Date(2026, 11, 8)).phase === 'after');
      test('Dates typed in other common ways are read the same', () => {
        const now = new Date(2026, 10, 30);
        const key = date => `${date.getMonth() + 1}/${date.getDate()}`;
        const wide = rangeSchedule({ date: '3月4～9日' }, now);
        const fullWidth = rangeSchedule({ date: '１２月７日まで' }, now);
        const leading = rangeSchedule({ date: '～12月7日' }, now);
        const kara = rangeSchedule({ date: '3月4日から9日' }, now);
        return key(wide.start) === '3/4' && key(wide.end) === '3/9' && !wide.untilOnly
          && fullWidth.untilOnly && key(fullWidth.end) === '12/7'
          && leading.untilOnly && key(leading.end) === '12/7'
          && key(kara.start) === '3/4' && key(kara.end) === '3/9';
      });
      test('Impossible or reversed dates are rejected', () =>
        rangeSchedule({ date: '2月31日' }) === null
        && rangeSchedule({ date: '3月9–4日' }) === null
        && rangeSchedule({ date: '未定' }) === null);
      test('An undated range never replaces the whole list as the year-end default', () => FALLBACK_RANGE_ID === 'all');
      test('Test periods count down to the first day', () =>
        rangeStatus({ date: '3月4–9日' }, new Date(2027, 1, 10)).days === 22
        && rangeStatus({ date: '3月4–9日' }, new Date(2027, 2, 5)).phase === 'during'
        && rangeStatus({ date: '3月4–9日' }, new Date(2026, 10, 30)).phase === 'before');
      test('Term notice appears only for a different range during term mode', () =>
        termNoticeFor(data.ranges.find(item => item.id === 'exam-7'), new Date(2026, 10, 30))?.kind === 'term-now'
        && termNoticeFor(data.ranges.find(item => item.id === 'term-kimatsu'), new Date(2026, 10, 30)) === null
        && termNoticeFor(data.ranges.find(item => item.id === 'exam-7'), new Date(2026, 11, 10)) === null
        && termNoticeFor(data.ranges.find(item => item.id === 'term-kimatsu'), new Date(2026, 11, 10))?.kind === 'term-over');
      for (const result of streak?.runSelfTests?.() || []) tests.push(result);
      const passed = tests.filter(testCase => testCase.ok).length;
      console.group(`WORD FRONTLINE Study Plus tests: ${passed}/${tests.length}`);
      for (const testCase of tests) {
        (testCase.ok ? console.log : console.warn)(`${testCase.ok ? 'PASS' : 'FAIL'}: ${testCase.name}`);
      }
      console.groupEnd();
      return tests;
    };
  }

  function injectInterface() {
    const tagline = document.querySelector('#startScreen .tagline');
    if (tagline && !document.querySelector('#plusDashboard')) {
      tagline.insertAdjacentHTML('afterend', `
        <div id="termNotice" class="term-notice hidden" role="region" aria-label="定期テストのお知らせ">
          <span class="term-notice-icon" aria-hidden="true">📝</span>
          <span class="term-notice-text">
            <strong id="termNoticeTitle">定期テストモード</strong>
            <small id="termNoticeBody"></small>
          </span>
          <button id="termNoticeSwitch" class="term-notice-switch" type="button">この範囲に切り替える</button>
          <button id="termNoticeClose" class="term-notice-close" type="button" aria-label="このお知らせを閉じる">×</button>
        </div>
        <div id="plusDashboard" class="plus-dashboard">
          <button id="rangeSummaryButton" class="plus-panel range-summary" type="button">
            <span id="selectedRangeKicker" class="plus-kicker">今回のテスト範囲</span>
            <strong id="selectedRangeName">読み込み中…</strong>
            <small id="selectedRangeMeta">Lessonを確認中</small>
            <em>範囲を変更 →</em>
          </button>
          <div id="studyStreakCard" class="plus-panel streak-card" aria-live="polite">
            <span class="plus-kicker">学習継続</span>
            <strong><b id="studyStreakDays">0</b><span>日</span></strong>
            <small id="studyStreakMeta">今日はまだ未学習</small>
            <span id="studyStreakTickets" class="streak-tickets" title="7日続けるごとに1枚（最大2枚）。休んだ日に自動で使われ、継続日数を守ります。">
              <span aria-hidden="true">🎫</span><b id="studyStreakTicketCount">0</b><small id="studyStreakTicketHint">7日連続で保険チケット</small>
            </span>
            <p id="studyStreakCheer" class="hidden">先生や保護者の方に自慢しよう！</p>
          </div>
        </div>
      `);
    }

    const modeTitle = document.querySelector('#modeScreen h1');
    if (modeTitle && !document.querySelector('#modeRangeStrip')) {
      modeTitle.insertAdjacentHTML('afterend', `
        <button id="modeRangeStrip" class="mode-range-strip" type="button">
          <span id="modeRangeKicker">選択中</span><strong id="modeRangeName">読み込み中…</strong><small>変更</small>
        </button>
      `);
    }

    if (!document.querySelector('#rangeLayer')) {
      document.body.insertAdjacentHTML('beforeend', `
        <div id="rangeLayer" class="modal-layer hidden" role="dialog" aria-modal="true" aria-labelledby="rangeTitle">
          <div class="modal wide range-modal">
            <div class="range-head">
              <div>
                <p class="plus-kicker">TEST RANGE SELECT</p>
                <h2 id="rangeTitle">テスト範囲を選ぶ</h2>
              </div>
              <button id="rangeCloseTop" class="icon-close" type="button" aria-label="閉じる">×</button>
            </div>
            <p class="range-lead">端末の日付から次のテスト範囲を自動で選びます。定期テストの前は「定期テスト」の範囲（単語テスト数回分）になります。手動で変えても、他の範囲で蓄積した苦手データは残ります。</p>
            <div id="rangeGrid" class="range-grid"></div>
            <p class="range-note">※ 「全範囲」1,450語は10分では終わらないため、通常は第1〜9回か定期テストのカードをおすすめします。</p>
            <div class="modal-actions">
              <button id="rangeAuto" class="ghost-btn" type="button">今日の日付に合わせる</button>
              <button id="rangeClose" class="ghost-btn" type="button">閉じる</button>
            </div>
          </div>
        </div>
        <div id="plusToast" class="plus-toast hidden" role="status" aria-live="polite"></div>
      `);
    }

    const resetActions = document.querySelector('#resetLayer .modal-actions');
    if (resetActions && !document.querySelector('#resetStreak')) {
      resetActions.insertAdjacentHTML('beforebegin', `
        <label class="toggle plus-reset-option">
          <input id="resetStreak" type="checkbox"> 学習継続日数もリセットする
        </label>
      `);
    }

    const badge = document.querySelector('#startScreen .boss-variant-badge');
    if (badge) badge.textContent = 'STUDY PLUS · 1,450 WORDS';
    if (tagline) tagline.textContent = 'テスト範囲を選び、一周学習→1分暗記→苦手ボス2周へ。学習継続日数もこの端末に記録します。';
  }

  function initializePlus() {
    renderRangeList();
    renderRangeSummary();
    renderStreak();
    wirePlusEvents();
    streak?.subscribe(renderStreak);
    document.documentElement.dataset.studyPlusVersion = PLUS_VERSION;
  }

  function wirePlusEvents() {
    document.querySelector('#rangeSummaryButton')?.addEventListener('click', openRangeLayer);
    document.querySelector('#modeRangeStrip')?.addEventListener('click', openRangeLayer);
    document.querySelector('#rangeClose')?.addEventListener('click', closeRangeLayer);
    document.querySelector('#rangeCloseTop')?.addEventListener('click', closeRangeLayer);
    document.querySelector('#rangeAuto')?.addEventListener('click', useAutomaticRange);
    document.querySelector('#rangeLayer')?.addEventListener('click', event => {
      if (event.target === event.currentTarget) closeRangeLayer();
    });
    document.querySelector('#rangeGrid')?.addEventListener('click', event => {
      const button = event.target.closest('[data-range-id]');
      if (button) selectRange(button.dataset.rangeId);
    });
    document.querySelector('#termNoticeSwitch')?.addEventListener('click', () => {
      const notice = termNotice();
      if (notice) selectRange(notice.today.id, 'auto');
    });
    document.querySelector('#termNoticeClose')?.addEventListener('click', () => {
      const notice = termNotice();
      if (!notice || !save) return;
      save.termNoticeDismissed = [...dismissedNoticeKeys().filter(key => key !== notice.key), notice.key].slice(-NOTICE_DISMISS_KEEP);
      saveProgress();
      renderTermNotice();
    });
    document.addEventListener('visibilitychange', handlePageReturn);

    const logo = document.querySelector('#startScreen .logo');
    if (logo) {
      logo.tabIndex = 0;
      logo.setAttribute('role', 'button');
      logo.setAttribute('aria-label', 'WORD FRONTLINE');
      logo.addEventListener('click', handleSecretLogoTap);
      logo.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          handleSecretLogoTap();
        }
      });
    }

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !document.querySelector('#rangeLayer')?.classList.contains('hidden')) {
        closeRangeLayer();
        return;
      }
      const tag = event.target?.tagName?.toLowerCase();
      if (['input', 'textarea', 'select'].includes(tag) || event.target?.isContentEditable) return;
      if (event.key.length === 1 && /[a-z]/i.test(event.key)) {
        secretKeyBuffer = `${secretKeyBuffer}${event.key.toLowerCase()}`.slice(-6);
        if (secretKeyBuffer === 'listen') openListeningLab();
      }
    });
  }

  function renderRangeList() {
    const grid = document.querySelector('#rangeGrid');
    if (!grid) return;
    grid.textContent = '';
    const now = new Date();
    const terms = data.ranges.filter(isTermRange);
    const others = data.ranges.filter(range => !isTermRange(range));
    if (terms.length) {
      grid.appendChild(sectionTitle('📝 定期テスト', '単語テスト数回分をまとめて復習'));
      for (const range of terms) grid.appendChild(rangeCard(range, now));
      grid.appendChild(sectionTitle('単語テスト（各回）', ''));
    }
    for (const range of others) grid.appendChild(rangeCard(range, now));
    syncSelectedRangeCard();
  }

  function sectionTitle(title, note) {
    const heading = document.createElement('p');
    heading.className = 'range-section-title';
    const strong = document.createElement('strong');
    strong.textContent = title;
    heading.appendChild(strong);
    if (note) {
      const small = document.createElement('small');
      small.textContent = note;
      heading.appendChild(small);
    }
    return heading;
  }

  // A finished vocabulary test is still worth studying while a term exam
  // that includes it is coming up.
  function upcomingTermIncluding(range, now) {
    return data.ranges.find(term =>
      isTermRange(term)
      && Array.isArray(term.rounds)
      && term.rounds.includes(range.id)
      && ['before', 'during'].includes(rangeStatus(term, now).phase)
    ) || null;
  }

  function rangeCard(range, now) {
    let status = rangeStatus(range, now);
    const partOf = status.phase === 'after' ? upcomingTermIncluding(range, now) : null;
    if (partOf) status = { ...status, phase: 'term-part', short: `${termName(partOf)}の範囲` };
    const button = document.createElement('button');
    button.type = 'button';
    button.className = [
      'range-card',
      range.id === 'all' ? 'all-range' : '',
      isTermRange(range) ? 'term-range' : '',
      status.phase === 'after' ? 'past-range' : ''
    ].filter(Boolean).join(' ');
    button.dataset.rangeId = range.id;

    const heading = document.createElement('span');
    heading.className = 'range-card-heading';
    const name = document.createElement('strong');
    name.textContent = range.label;
    const date = document.createElement('em');
    date.textContent = range.date;
    heading.append(name, date);
    // No "あと○日" (test days can move): only "終了" and "期末試験の範囲".
    if (status.short && ['after', 'term-part'].includes(status.phase)) {
      const chip = document.createElement('span');
      chip.className = `range-status ${status.phase}`;
      chip.textContent = status.short;
      heading.appendChild(chip);
    }

    const lessons = document.createElement('b');
    lessons.textContent = `Lesson ${range.lessonStart}–${range.lessonEnd}`;
    const topics = document.createElement('span');
    topics.className = 'range-topics';
    const rounds = roundsOf(range);
    topics.textContent = rounds.length
      ? rounds.map(round => `${roundName(round)} L${round.lessonStart}–${round.lessonEnd}（${round.wordCount}語）`).join(' ＋ ')
      : (Array.isArray(range.topics) ? range.topics : []).join(' ／ ');
    const footer = document.createElement('span');
    footer.className = 'range-card-footer';
    const count = document.createElement('span');
    count.textContent = `${Number(range.wordCount || 0).toLocaleString()}語`;
    const minutes = document.createElement('span');
    minutes.textContent = `一周目安 ${estimatedMinutes(range.wordCount)}`;
    footer.append(count, minutes);
    button.append(heading, lessons, topics, footer);
    return button;
  }

  function estimatedMinutes(count) {
    const minutes = Math.max(2, Math.ceil(Number(count || 0) * 2.55 / 60));
    return `約${minutes}分`;
  }

  function renderRangeSummary() {
    if (!save) return;
    const range = selectedRange();
    const custom = !isOfficialSource();
    const term = !custom && isTermRange(range);
    const autoNote = save.rangeSelectionMode === 'auto' ? ' · 日付から自動' : '';
    setTextSafe('#selectedRangeKicker', term ? '📝 定期テストモード' : '今回のテスト範囲');
    setTextSafe('#selectedRangeName', custom ? 'カスタム単語リスト' : range.label);
    setTextSafe(
      '#selectedRangeMeta',
      custom
        ? `${senseList.length}語・この端末のみ`
        : `Lesson ${range.lessonStart}–${range.lessonEnd} · ${range.wordCount.toLocaleString()}語 · ${estimatedMinutes(range.wordCount)}${autoNote}`
    );
    document.querySelector('#rangeSummaryButton')?.classList.toggle('term-mode', term);
    setTextSafe('#modeRangeKicker', term ? '定期テスト' : '選択中');
    setTextSafe(
      '#modeRangeName',
      custom ? `カスタム ${senseList.length}語` : `${range.label} · Lesson ${range.lessonStart}–${range.lessonEnd} · ${range.wordCount}語`
    );
    document.querySelector('#modeRangeStrip')?.classList.toggle('term-mode', term);
    syncSelectedRangeCard();
    renderTermNotice();
  }

  // During a term exam window, students who picked another range (or a
  // custom list) get one tap back to the term range. After a term exam they
  // picked by hand is over, the notice points to today's range instead.
  function termNoticeFor(current, now = new Date()) {
    const today = automaticRangeForDate(now);
    if (current?.id === today.id) return null;
    let kind = '';
    if (isTermRange(today)) kind = 'term-now';
    else if (isTermRange(current) && rangeStatus(current, now).phase === 'after') kind = 'term-over';
    if (!kind) return null;
    return { kind, today, current, key: `${schoolYearOf(now)}:${today.id}|${current?.id || 'custom'}` };
  }

  // Closed notices are remembered per school year and per pair of
  // "today's range | the range in use", so closing one never hides another.
  function dismissedNoticeKeys() {
    const value = save?.termNoticeDismissed;
    return Array.isArray(value) ? value.filter(key => typeof key === 'string') : [];
  }

  function termNotice(now = new Date()) {
    if (!save) return null;
    const notice = termNoticeFor(isOfficialSource() ? selectedRange() : null, now);
    if (!notice || dismissedNoticeKeys().includes(notice.key)) return null;
    return notice;
  }

  // A page left open overnight: back on the start or mode screen, a range
  // chosen by date follows the new date. A game in progress keeps its words.
  function refreshAutomaticRange() {
    if (!save || save.rangeSelectionMode !== 'auto' || !isOfficialSource()) return false;
    if (save.selectedRangeId === defaultRange().id) return false;
    initializeWords();
    renderRangeList();
    if (!document.querySelector('#modeScreen')?.classList.contains('hidden')) renderModeGrid();
    return true;
  }

  let lastSeenDay = new Date().toDateString();

  // Back to the tab on a new day: refresh the start or mode screen. While a
  // dialog is open or a game is running, the day stays "unseen" so the next
  // return retries; showScreen, startGame and the range picker check too.
  function handlePageReturn() {
    if (document.visibilityState !== 'visible') return;
    const today = new Date().toDateString();
    if (today === lastSeenDay) return;
    if (document.querySelector('.modal-layer:not(.hidden)')) return;
    const onStart = !document.querySelector('#startScreen')?.classList.contains('hidden');
    const onModes = !document.querySelector('#modeScreen')?.classList.contains('hidden');
    if (!onStart && !onModes) return;
    lastSeenDay = today;
    showScreen(onStart ? 'start' : 'modes');
  }

  function renderTermNotice() {
    const box = document.querySelector('#termNotice');
    if (!box) return;
    const notice = termNotice();
    box.classList.toggle('hidden', !notice);
    box.classList.toggle('term-over', notice?.kind === 'term-over');
    if (!notice) return;
    const { today, current } = notice;
    if (notice.kind === 'term-now') {
      setTextSafe('#termNoticeTitle', `定期テストモード：${termName(today)}`);
      setTextSafe('#termNoticeBody', `範囲は ${roundsOf(today).map(roundName).join('＋')}（Lesson ${today.lessonStart}–${today.lessonEnd}・${today.wordCount}語）。いまは「${current ? current.label : 'カスタム単語リスト'}」を学習中です。`);
      setTextSafe('#termNoticeSwitch', '定期テストの範囲にする');
    } else {
      setTextSafe('#termNoticeTitle', `${termName(current)}は終わりました`);
      setTextSafe('#termNoticeBody', `今日のおすすめは「${today.label}」（Lesson ${today.lessonStart}–${today.lessonEnd}・${today.wordCount}語）です。`);
      setTextSafe('#termNoticeSwitch', `${roundName(today) || today.label}にする`);
    }
  }

  function syncSelectedRangeCard() {
    const activeId = selectedRange().id;
    for (const card of document.querySelectorAll('[data-range-id]')) {
      const active = isOfficialSource() && card.dataset.rangeId === activeId;
      card.classList.toggle('selected', active);
      card.setAttribute('aria-pressed', String(active));
    }
  }

  function selectRange(rangeId, selectionMode = 'manual') {
    const next = data.ranges.find(range => range.id === rangeId);
    if (!next || !save) return;
    // Picking today's automatic range keeps following the calendar, so the
    // range still moves on after the test instead of staying pinned.
    const followsCalendar = selectionMode === 'auto' || next.id === defaultRange().id;
    save.selectedRangeId = next.id;
    save.rangeSelectionMode = followsCalendar ? 'auto' : 'manual';
    save.activeWordSource = 'official';
    save.coverageQueue = [];
    save.coverageActiveSenseId = '';
    save.coverageSignature = '';
    saveProgress();
    initializeWords();
    renderModeGrid();
    renderRangeList();
    // The start-screen notice also switches ranges; closing a layer that is
    // not open would restore an old modal state (for example the pause menu).
    if (!document.querySelector('#rangeLayer')?.classList.contains('hidden')) closeRangeLayer();
    const prefix = followsCalendar ? '今日の日付に合わせて' : '';
    showToast(`${prefix}${next.label}（Lesson ${next.lessonStart}–${next.lessonEnd}）に切り替えました。`);
  }

  function useAutomaticRange() {
    selectRange(defaultRange().id, 'auto');
  }

  function openRangeLayer() {
    refreshAutomaticRange();
    renderRangeList();
    openModal('#rangeLayer');
  }

  function closeRangeLayer() {
    closeLayer('#rangeLayer');
  }

  function renderStreak() {
    const state = streak?.status() || { currentStreakDays: 0, longestStreakDays: 0, today: { attempts: 0 } };
    setTextSafe('#studyStreakDays', state.currentStreakDays);
    const meta = state.today?.attempts > 0
      ? `今日 ${state.today.attempts}問学習 · 最長${state.longestStreakDays}日`
      : state.currentStreakDays > 0
        ? `今日も1問答えて継続 · 最長${state.longestStreakDays}日`
        : '今日1問で、継続1日目スタート';
    setTextSafe('#studyStreakMeta', meta);
    const tickets = Math.max(0, Number(state.freezeTickets) || 0);
    const maxTickets = streak?.MAX_TICKETS || 2;
    const every = streak?.TICKET_EVERY_DAYS || 7;
    const untilNext = every - (state.currentStreakDays % every);
    setTextSafe('#studyStreakTicketCount', tickets);
    setTextSafe(
      '#studyStreakTicketHint',
      tickets >= maxTickets
        ? `保険チケット 最大${maxTickets}枚 所持中`
        : tickets > 0
          ? `保険チケット所持 · あと${untilNext}日で+1`
          : `あと${untilNext}日で保険チケット`
    );
    document.querySelector('#studyStreakTickets')?.classList.toggle('has-ticket', tickets > 0);
    document.querySelector('#studyStreakCheer')?.classList.toggle('hidden', state.currentStreakDays <= 21);
  }

  function handleSecretLogoTap() {
    logoTapCount += 1;
    clearTimeout(logoTapTimer);
    logoTapTimer = setTimeout(() => { logoTapCount = 0; }, 2600);
    if (logoTapCount < 5) return;
    logoTapCount = 0;
    openListeningLab();
  }

  function openListeningLab() {
    speechSynthesisSafeCancel?.();
    location.href = 'listening.html';
  }

  function showToast(message) {
    const toast = document.querySelector('#plusToast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.remove('hidden');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.add('hidden'), 3200);
  }

  function setTextSafe(selector, value) {
    const element = document.querySelector(selector);
    if (element) element.textContent = String(value);
  }

  function datasetSignature() {
    return `study-plus:${data.version}:${data.words.length}`;
  }

  window.WordFrontlinePlus = Object.freeze({
    version: PLUS_VERSION,
    dataVersion: data.version,
    buildEditorTSV,
    selectedRange: () => ({ ...selectedRange() }),
    automaticRangeForDate: date => ({ ...automaticRangeForDate(date) }),
    wordsForSelectedRange: () => [...wordsForRange()],
    isTermRange: range => isTermRange(range === undefined ? selectedRange() : range),
    roundsForRange: range => roundsOf(range === undefined ? selectedRange() : range).map(round => ({ ...round })),
    rangeStatus: (range, date) => ({ ...rangeStatus(range === undefined ? selectedRange() : range, date) }),
    rangeSchedule: (range, date) => {
      const schedule = rangeSchedule(range === undefined ? selectedRange() : range, date);
      return schedule ? { ...schedule } : null;
    },
    datasetSignature
  });
})();

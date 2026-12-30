/* A-share LHB & Short-Term Review Terminal - Main Application Controller */
(function () {
  'use strict';

  const E = window.LhbEngine;
  const C = window.LhbCharts;

  const LS_KEYS = {
    CUSTOM_SEATS: 'lhb_custom_seats_v1',
    PLANBOOK: 'lhb_planbook_v1',
    TRADER_NOTES: 'lhb_trader_notes_v1',
    DRILL_STATS: 'lhb_drill_stats_v1',
    AI_CONFIG: 'lhb_ai_config_v1',
  };

  const STATE = {
    manifest: null,
    profiles: null,
    compiledPatterns: [],
    tradersStats: null,
    drillData: null,
    dailyCache: {},
    currentDate: '',
    activeTab: 'lhb',
    sectorSub: 'wall',
    lhbFilter: 'all',
    lhbSort: 'score_desc',
    lhbSearch: '',
    traderCat: 'all',
    traderSort: 'verified_desc',
    traderSearch: '',
    drillCat: 'all',
    drillCurrent: null,
    drillPredBucket: '',
    drillPredAction: '',
    drillRevealed: false,
    drillSeenIds: new Set(),
    activeStockCode: null,
    activeStockListType: '1d',
    customSeats: {},
    planbook: [],
    traderNotes: {},
    drillStats: { total: 0, bucketOk: 0, actionOk: 0, streak: 0, bestStreak: 0, byCat: {} },
    aiConfig: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: '' },
    deferredPrompt: null,
  };

  const DRILL_CAT_LABELS = {
    all: '全部随机',
    youzi_synergy: '游资合力',
    inst_resonance: '机构共振',
    quant_led: '量化博弈',
    lasa_trap: '拉萨避坑',
    streak_relay: '连板接力',
  };

  const BUCKET_OPTIONS = [
    { key: 'strong_up', label: '大幅溢价 / 连板', desc: '封板晋级或收盘 ≥ +6%' },
    { key: 'mild_up', label: '温和溢价 / 偏强', desc: '高开震荡或收盘小涨' },
    { key: 'weak', label: '分歧走弱 / 小亏', desc: '冲高回落或小幅收绿' },
    { key: 'big_down', label: '低开核按钮 / 大亏', desc: '开盘或收盘 ≤ -4.5%' },
  ];

  const ACTION_OPTIONS = [
    { key: 'buy_relay', label: '竞价 / 弱转强接力', desc: '看好主升溢价' },
    { key: 'dip_buy', label: '分歧低吸', desc: '等承接确认再上' },
    { key: 'watch_skip', label: '观望放弃', desc: '盈亏比一般不动' },
    { key: 'avoid_sell', label: '先手兑现 / 严防核', desc: '规避抢跑与踩踏' },
  ];

  /* -------------------- STORAGE & TOAST -------------------- */
  function readLS(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function writeLS(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* ignore quota */ }
  }

  function loadPersisted() {
    STATE.customSeats = readLS(LS_KEYS.CUSTOM_SEATS, {});
    STATE.planbook = readLS(LS_KEYS.PLANBOOK, []);
    STATE.traderNotes = readLS(LS_KEYS.TRADER_NOTES, {});
    STATE.drillStats = Object.assign(
      { total: 0, bucketOk: 0, actionOk: 0, streak: 0, bestStreak: 0, byCat: {} },
      readLS(LS_KEYS.DRILL_STATS, {})
    );
    STATE.aiConfig = Object.assign(
      { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: '' },
      readLS(LS_KEYS.AI_CONFIG, {})
    );
    updatePlanBadge();
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function updatePlanBadge() {
    const el = document.getElementById('plan-badge');
    if (!el) return;
    const n = STATE.planbook.length;
    el.textContent = String(n);
    el.classList.toggle('empty', n === 0);
  }

  /* -------------------- DATA LOADING -------------------- */
  async function fetchJsonNoCache(url) {
    const sep = url.includes('?') ? '&' : '?';
    const resp = await fetch(`${url}${sep}_t=${Date.now()}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${url}`);
    return resp.json();
  }

  async function initData(forceReload = false) {
    try {
      if (forceReload) STATE.dailyCache = {};
      const [manifest, profiles, tradersStats, drillData] = await Promise.all([
        fetchJsonNoCache('./data/manifest.json'),
        fetchJsonNoCache('./data/youzi_profiles.json'),
        fetchJsonNoCache('./data/traders_stats.json'),
        fetchJsonNoCache('./data/drill_cases.json'),
      ]);
      STATE.manifest = manifest;
      STATE.profiles = profiles;
      STATE.compiledPatterns = E.compilePatterns(profiles);
      STATE.tradersStats = tradersStats;
      STATE.drillData = drillData;

      const days = manifest.days || [];
      if (!days.length) {
        document.getElementById('lhb-list').innerHTML = '<div class="empty-state">暂无历史数据，请先运行盘后抓取管线。</div>';
        return;
      }
      if (!STATE.currentDate || !days.some((d) => d.date === STATE.currentDate)) {
        const latestWithLhb = [...days].reverse().find((d) => (d.lhb_count || 0) > 0);
        STATE.currentDate = (latestWithLhb && latestWithLhb.date) || manifest.latest_date || days[days.length - 1].date;
      }
      renderDateSelector();
      await loadDaily(STATE.currentDate);
      renderAllActive();
      if (!STATE.drillCurrent) pickNextDrillCase();
      syncPlanbookVerification();
    } catch (err) {
      console.error(err);
      showToast('数据加载失败：' + (err.message || err));
      document.getElementById('lhb-list').innerHTML =
        `<div class="empty-state">数据加载失败，请确认已部署 <code>data/</code> 目录或点击右上角刷新重试。<br/><span class="c-muted" style="font-size:11px;">${E.escHtml(err.message)}</span></div>`;
    }
  }

  async function loadDaily(dateStr) {
    if (!dateStr) return null;
    if (STATE.dailyCache[dateStr]) return STATE.dailyCache[dateStr];
    const doc = await fetchJsonNoCache(`./data/daily/${dateStr}.json`);
    applyCustomOverridesToDay(doc);
    STATE.dailyCache[dateStr] = doc;
    return doc;
  }

  function applyCustomOverridesToDay(doc) {
    if (!doc) return;
    const secMap = {};
    (doc.sectors || []).forEach((s) => { secMap[s.name] = s; });
    (doc.lhb || []).forEach((item) => {
      E.applyOverridesAndAnalyze(item, doc.market, secMap, STATE.compiledPatterns, STATE.customSeats);
    });
  }

  function reapplyAllOverrides() {
    Object.values(STATE.dailyCache).forEach((doc) => applyCustomOverridesToDay(doc));
  }

  async function syncPlanbookVerification() {
    if (!STATE.planbook.length || !STATE.manifest) return;
    let changed = false;
    for (const p of STATE.planbook) {
      if (p.verified_next) continue;
      if (!STATE.manifest.days.some((d) => d.date === p.date)) continue;
      try {
        const doc = await loadDaily(p.date);
        const found = (doc.lhb || []).find((x) => x.code === p.code);
        if (found && found.next_day) {
          p.verified_next = found.next_day;
          changed = true;
        }
      } catch (e) { /* skip */ }
    }
    if (changed) writeLS(LS_KEYS.PLANBOOK, STATE.planbook);
  }

  /* -------------------- DATE & TAB NAV -------------------- */
  function renderDateSelector() {
    const sel = document.getElementById('date-select');
    const days = (STATE.manifest && STATE.manifest.days) || [];
    sel.innerHTML = [...days].reverse().map((d) => {
      const suffix = d.lhb_count === 0 ? ' · 待榜' : (d.has_pools ? '' : ' · 榜');
      const label = `${d.date.slice(5)} ${d.weekday || ''}${suffix}`;
      return `<option value="${d.date}" ${d.date === STATE.currentDate ? 'selected' : ''}>${label}</option>`;
    }).join('');
    const idx = days.findIndex((d) => d.date === STATE.currentDate);
    document.getElementById('btn-prev-date').disabled = idx <= 0;
    document.getElementById('btn-next-date').disabled = idx < 0 || idx >= days.length - 1;
  }

  async function switchDate(newDate) {
    if (!newDate || newDate === STATE.currentDate) return;
    STATE.currentDate = newDate;
    renderDateSelector();
    try {
      await loadDaily(newDate);
      renderAllActive();
    } catch (e) {
      showToast('切换日期失败：' + e.message);
    }
  }

  function switchTab(tab) {
    STATE.activeTab = tab;
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
    document.querySelectorAll('.dtab-btn, .bnav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    if (tab === 'sectors') {
      requestAnimationFrame(() => renderSectorsTab());
    } else if (tab === 'drill') {
      if (!STATE.drillCurrent) pickNextDrillCase();
      requestAnimationFrame(() => renderDrillTab());
    } else if (tab === 'traders') {
      renderTradersTab();
    } else {
      renderLhbTab();
    }
  }

  function renderAllActive() {
    renderLhbTab();
    if (STATE.activeTab === 'sectors') renderSectorsTab();
    if (STATE.activeTab === 'traders') renderTradersTab();
    if (STATE.activeTab === 'drill') renderDrillTab();
  }

  /* -------------------- TAB 1: LHB -------------------- */
  function isInPlanbook(dateStr, code) {
    return STATE.planbook.some((p) => p.date === dateStr && p.code === code);
  }

  function renderLhbTab() {
    const doc = STATE.dailyCache[STATE.currentDate];
    if (!doc) return;
    const sum = doc.lhb_summary || {};
    const mkt = doc.market || {};
    const items = doc.lhb || [];

    // Summary strip
    const strip = document.getElementById('lhb-summary-strip');
    strip.innerHTML = `
      <div class="metric-tile">
        <span class="metric-lead-meta">
          <span class="metric-k">两市成交额</span>
          <span class="metric-sub ${E.pctClass(mkt.delta_pct)}">较前日 ${E.fmtPct(mkt.delta_pct)}</span>
        </span>
        <span class="metric-v c-gold">${E.fmtYi(mkt.total_amt)}</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">上榜 / 封板</span>
        <span class="metric-v">${sum.total || 0}<span class="c-muted" style="font-size:12px;"> / ${sum.zt_count || 0}</span></span>
        <span class="metric-sub">${doc.has_pools ? `炸板${doc.sentiment?.zb_count || 0} · 跌停${doc.sentiment?.dt_count || 0}` : '历史归档日'}</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">活跃游资</span>
        <span class="metric-v c-up">${sum.youzi_count || 0}<span class="c-muted" style="font-size:11px;"> 席</span></span>
        <span class="metric-sub">${doc.sentiment?.cycle ? '周期：' + doc.sentiment.cycle : '龙虎榜数据'}</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">机构净额</span>
        <span class="metric-v ${E.pctClass(sum.inst_net_yi)}">${E.fmtYi(sum.inst_net_yi, true)}</span>
        <span class="metric-sub">买榜-卖榜汇总</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">北向净额</span>
        <span class="metric-v ${E.pctClass(sum.north_net_yi)}">${E.fmtYi(sum.north_net_yi, true)}</span>
        <span class="metric-sub">沪深股通合计</span>
      </div>
    `;

    // Filter counts
    const fCounts = {
      all: items.length,
      bull: items.filter((x) => (x.analysis?.score || 0) >= 65).length,
      synergy: items.filter((x) => (x.analysis?.tags || []).includes('游资合力')).length,
      inst: items.filter((x) => (x.analysis?.tags || []).some((t) => t === '机构共振' || t === '机构主买')).length,
      quant: items.filter((x) => (x.analysis?.tags || []).includes('量化主导')).length,
      lasa: items.filter((x) => (x.analysis?.tags || []).includes('拉萨预警')).length,
      zt: items.filter((x) => x.is_zt).length,
      plan: items.filter((x) => isInPlanbook(doc.date, x.code)).length,
    };

    const chipsDef = [
      ['all', '全部'],
      ['bull', '偏多溢价'],
      ['synergy', '游资合力'],
      ['inst', '机构共振'],
      ['quant', '量化主导'],
      ['lasa', '拉萨预警'],
      ['zt', '封板'],
      ['plan', '已加预案'],
    ];
    document.getElementById('lhb-filter-chips').innerHTML = chipsDef.map(([k, lbl]) => `
      <button class="chip ${STATE.lhbFilter === k ? 'active' : ''}" data-lhb-filter="${k}">
        ${lbl}<span class="cnt">${fCounts[k]}</span>
      </button>
    `).join('');

    // Apply filters
    const q = STATE.lhbSearch.trim().toLowerCase();
    let list = items.filter((it) => {
      const tags = it.analysis?.tags || [];
      if (STATE.lhbFilter === 'bull' && (it.analysis?.score || 0) < 65) return false;
      if (STATE.lhbFilter === 'synergy' && !tags.includes('游资合力')) return false;
      if (STATE.lhbFilter === 'inst' && !tags.some((t) => t === '机构共振' || t === '机构主买')) return false;
      if (STATE.lhbFilter === 'quant' && !tags.includes('量化主导')) return false;
      if (STATE.lhbFilter === 'lasa' && !tags.includes('拉萨预警')) return false;
      if (STATE.lhbFilter === 'zt' && !it.is_zt) return false;
      if (STATE.lhbFilter === 'plan' && !isInPlanbook(doc.date, it.code)) return false;
      if (q) {
        const pl = (it.lists || {})[it.primary_list] || {};
        const seatTxt = [...(pl.buys || []), ...(pl.sells || [])].map((s) => `${s.name} ${s.trader_name}`).join(' ');
        const hay = `${it.name} ${it.code} ${it.industry} ${tags.join(' ')} ${seatTxt}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Sort
    list.sort((a, b) => {
      if (STATE.lhbSort === 'score_desc') return (b.analysis?.score || 0) - (a.analysis?.score || 0);
      if (STATE.lhbSort === 'score_asc') return (a.analysis?.score || 0) - (b.analysis?.score || 0);
      if (STATE.lhbSort === 'net_desc') return (b.net_amt_wan || 0) - (a.net_amt_wan || 0);
      if (STATE.lhbSort === 'net_asc') return (a.net_amt_wan || 0) - (b.net_amt_wan || 0);
      if (STATE.lhbSort === 'pct_desc') return (b.pct || 0) - (a.pct || 0);
      return 0;
    });

    const container = document.getElementById('lhb-list');
    if (!items.length) {
      const prevLhbDay = [...(STATE.manifest?.days || [])].reverse().find((d) => (d.lhb_count || 0) > 0);
      container.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">${doc.date} 盘后龙虎榜尚未发布（通常于北京时间 16:40–17:30 更新）。<br/>可切换到「板块量能」查看今日涨停梯队与量能，${prevLhbDay ? `<button class="btn btn-sm btn-gold" style="margin-top:10px;" data-switch-date="${prevLhbDay.date}">查看 ${prevLhbDay.date.slice(5)} 龙虎榜</button>` : ''}</div>`;
      return;
    }
    if (!list.length) {
      container.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">当前筛选条件下暂无龙虎榜个股</div>';
      return;
    }

    container.innerHTML = list.map((it) => {
      const a = it.analysis || {};
      const pl = (it.lists || {})[it.primary_list] || {};
      const notableSeats = (pl.buys || []).filter((s) => s.category !== 'normal').slice(0, 4);
      const seatChips = (notableSeats.length ? notableSeats : (pl.buys || []).slice(0, 2)).map((s) => {
        const nm = s.trader_name || s.short_name;
        const cls = E.categoryTagClass(s.category);
        return `<span class="seat-chip"><span class="tag ${cls}" style="padding:0 4px;">${E.categoryShort(s.category, STATE.profiles)}</span><span>${E.escHtml(nm)}</span><span class="mono ${E.pctClass(s.net)}">${E.fmtWan(s.net)}</span></span>`;
      }).join('');

      const boardBadge = it.is_zt
        ? `<span class="tag tag-up">${it.is_yizi ? '一字·' : ''}${it.lbc > 1 ? it.lbc + '板' : '首板'}</span>`
        : (it.is_zb ? `<span class="tag tag-orange">炸板</span>` : '');
      const listBadge = it.has_3d ? `<span class="tag tag-sky">${it.primary_list === '3d' ? '三日' : '+3日'}</span>` : '';
      const planBadge = isInPlanbook(doc.date, it.code) ? `<span class="tag tag-gold">★预案</span>` : '';
      const tagsHtml = (a.tags || []).slice(0, 3).map((t) => {
        const cls = t.includes('合力') || t.includes('共振') || t.includes('锁仓') || t === '机构主买'
          ? 'tag-up'
          : (t.includes('预警') || t.includes('量化') || t.includes('一日游') || t.includes('派发') || t.includes('兑现') ? 'tag-down' : 'tag-muted');
        return `<span class="tag ${cls}">${E.escHtml(t)}</span>`;
      }).join('');

      let nextHtml = `<span class="c-muted">预期开盘 ${E.escHtml(a.open_range || '--')}</span>`;
      if (it.next_day) {
        const nd = it.next_day;
        nextHtml = `<span class="next-pill ${E.pctClass(nd.close_pct)}">次日 开${E.fmtPct(nd.open_pct)} / 收${E.fmtPct(nd.close_pct)}${nd.sealed_zt ? ' 涨停' : ''}</span>`;
      }

      return `
        <article class="lhb-card" data-open-stock="${it.code}">
          <div class="lhb-card-head">
            <div style="min-width:0;">
              <div class="stock-title-row">
                <span class="stock-name">${E.escHtml(it.name)}</span>
                <span class="stock-code">${it.code}</span>
                ${boardBadge}${listBadge}${planBadge}
              </div>
              <div class="lhb-tags-row" style="margin-top:5px;">
                <span class="score-pill ${E.biasPillClass(a.score)}">${a.score}分 · ${E.escHtml(a.bias_label)}</span>
                ${it.industry && it.industry !== '其他' ? `<span class="tag">${E.escHtml(it.industry)}</span>` : ''}
                ${tagsHtml}
              </div>
            </div>
            <div class="stock-meta-right">
              <div class="pct-big ${E.pctClass(it.pct)}">${E.fmtPct(it.pct)}</div>
              <div class="net-sub ${E.pctClass(it.net_amt_wan)}">净 ${E.fmtWan(it.net_amt_wan)}</div>
            </div>
          </div>
          <div class="seat-preview-row">${seatChips || '<span class="c-muted" style="font-size:11px;">普通营业部席位博弈</span>'}</div>
          <div class="lhb-card-foot">
            <span>成交 ${E.fmtYi(it.amount_yi)} · 换手 ${it.turnover}% · 买一占比 ${a.buy1_ratio || 0}%</span>
            ${nextHtml}
          </div>
        </article>
      `;
    }).join('');
  }

  /* -------------------- STOCK DETAIL DRAWER -------------------- */
  function openStockDrawer(code, preferListType = null) {
    const doc = STATE.dailyCache[STATE.currentDate];
    if (!doc) return;
    const item = (doc.lhb || []).find((x) => x.code === code);
    if (!item) {
      showToast('该股票当日未上龙虎榜');
      return;
    }
    STATE.activeStockCode = code;
    STATE.activeStockListType = preferListType && item.lists[preferListType] ? preferListType : item.primary_list;
    renderStockDrawerContent(item, doc);
    document.getElementById('stock-drawer').classList.add('open');
    requestAnimationFrame(() => {
      const cv = document.getElementById('sd-kline-cv');
      if (cv && item.kline && item.kline.bars?.length) {
        C.drawMiniKline(cv, item.kline, { blind: false });
      }
    });
  }

  function renderStockDrawerContent(item, doc) {
    const a = item.analysis || {};
    const lst = item.lists[STATE.activeStockListType] || item.lists[item.primary_list];
    const saved = isInPlanbook(doc.date, item.code);
    const kpUrl = `https://www.kanpanba.com/stock/${item.code}?date=${doc.date}`;

    document.getElementById('sd-title').innerHTML = `
      <span>${E.escHtml(item.name)}</span>
      <span class="stock-code">${item.code}</span>
      <span class="tag ${E.pctClass(item.pct) === 'c-up' ? 'tag-up' : 'tag-down'}">${E.fmtPct(item.pct)}</span>
      ${item.is_zt ? `<span class="tag tag-gold">${item.lbc > 1 ? item.lbc + '连板' : '首板'}</span>` : ''}
    `;

    const listTabs = (item.has_1d && item.has_3d)
      ? `<div class="seg">
          <button class="seg-btn ${STATE.activeStockListType === '1d' ? 'active' : ''}" data-sd-list="1d">单日榜</button>
          <button class="seg-btn ${STATE.activeStockListType === '3d' ? 'active' : ''}" data-sd-list="3d">三日榜</button>
        </div>`
      : `<span class="tag tag-sky">${STATE.activeStockListType === '3d' ? '三日榜' : '单日榜'}</span>`;

    const prevSum = item.prev_lhb_summary;
    const prevBlock = prevSum ? `
      <div class="script-row" style="font-size:11.5px;">
        <b class="c-gold">昨日席位连续性</b>
        ${prevSum.added?.length ? `<span class="c-up">加仓：${E.escHtml(prevSum.added.join('、'))}</span> · ` : ''}
        ${prevSum.locked?.length ? `<span class="c-sec">锁仓/未上卖榜：${E.escHtml(prevSum.locked.join('、'))}</span> · ` : ''}
        ${prevSum.exited?.length ? `<span class="c-down">兑现出榜：${E.escHtml(prevSum.exited.join('、'))}</span>` : ''}
      </div>
    ` : '';

    const nextBanner = item.next_day ? `
      <div class="script-row" style="border:1px solid var(--border-strong); display:flex; flex-wrap:wrap; justify-content:space-between; gap:6px; align-items:center;">
        <b class="c-gold">次日实盘验证 (${item.next_day.date.slice(5)})</b>
        <span class="mono">
          开盘 <b class="${E.pctClass(item.next_day.open_pct)}">${E.fmtPct(item.next_day.open_pct)}</b> ·
          最高 <b class="${E.pctClass(item.next_day.high_pct)}">${E.fmtPct(item.next_day.high_pct)}</b> ·
          最低 <b class="${E.pctClass(item.next_day.low_pct)}">${E.fmtPct(item.next_day.low_pct)}</b> ·
          收盘 <b class="${E.pctClass(item.next_day.close_pct)}">${E.fmtPct(item.next_day.close_pct)}</b>
          ${item.next_day.sealed_zt ? ' <span class="tag tag-up">涨停</span>' : ''}
          ${item.next_day.he_button ? ' <span class="tag tag-down">核按钮</span>' : ''}
        </span>
      </div>
    ` : '';

    const buildSeatRows = (seats, side) => {
      if (!seats || !seats.length) return `<tr><td colspan="4" class="c-muted" style="text-align:center;">无明细</td></tr>`;
      return seats.map((s) => {
        const badgeCls = E.categoryTagClass(s.category);
        const tagLabel = s.trader_name ? `${E.categoryShort(s.category, STATE.profiles)}·${s.trader_name}` : E.categoryShort(s.category, STATE.profiles);
        const prevTag = s.prev_tag ? `<span class="tag tag-gold">${E.escHtml(s.prev_tag)}</span>` : '';
        const customMark = s.is_custom ? `<span class="tag tag-teal">自定义</span>` : '';
        const styleTip = (s.style_tags || []).slice(0, 2).join('/');
        const buyTxt = s.buy > 0 ? E.fmtWanAbs(s.buy) : '-';
        const sellTxt = s.sell > 0 ? E.fmtWanAbs(s.sell) : '-';
        return `
          <tr>
            <td class="seat-name-cell" data-edit-seat="${E.escHtml(s.name)}" title="点击修改游资标签（立即重算博弈分）">
              <span class="seat-full">${E.escHtml(s.short_name)}</span>
              <span class="seat-badges">
                <span class="tag ${badgeCls}">${E.escHtml(tagLabel)}</span>
                ${prevTag}${customMark}
                ${styleTip ? `<span class="c-muted" style="font-size:10px;">${E.escHtml(styleTip)}</span>` : ''}
              </span>
            </td>
            <td class="num c-up col-buy">${buyTxt}</td>
            <td class="num c-down col-sell">${sellTxt}</td>
            <td class="num ${E.pctClass(s.net)}">
              <div>${E.fmtWan(s.net)}</div>
              <div class="m-amt-detail">买${buyTxt} / 卖${sellTxt}</div>
            </td>
          </tr>
        `;
      }).join('');
    };

    document.getElementById('sd-body').innerHTML = `
      <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px;">
        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
          ${listTabs}
          <span class="c-muted" style="font-size:11.5px;">${E.escHtml((lst.reasons || [])[0] || '')}</span>
        </div>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-sm ${saved ? 'btn-gold' : ''}" id="btn-sd-plan">${saved ? '★ 已在预案本' : '☆ 加入预案本'}</button>
          <a class="btn btn-sm" href="${kpUrl}" target="_blank" rel="noopener noreferrer">↗ 看盘吧核对</a>
        </div>
      </div>

      ${nextBanner}

      <div>
        <div class="drawer-section-title">
          <span>筹码博弈诊断</span>
          <span class="score-pill ${E.biasPillClass(a.score)}">${a.score} 分 · ${E.escHtml(a.bias_label)} · 锚定 ${E.escHtml(a.open_range)}</span>
        </div>
        <div class="diag-grid">
          <div class="diag-cell"><div class="diag-k">买一集中度</div><div class="diag-v">${a.buy1_ratio || 0}%</div></div>
          <div class="diag-cell"><div class="diag-k">净买/总成交</div><div class="diag-v ${E.pctClass(a.net_to_turnover)}">${E.fmtPct(a.net_to_turnover)}</div></div>
          <div class="diag-cell"><div class="diag-k">量化成交占比</div><div class="diag-v ${(a.quant_share || 0) >= 28 ? 'c-sky' : ''}">${a.quant_share || 0}%</div></div>
          <div class="diag-cell"><div class="diag-k">拉萨买榜数</div><div class="diag-v ${(a.lasa_buy_cnt || 0) >= 2 ? 'c-down' : ''}">${a.lasa_buy_cnt || 0} 家</div></div>
          <div class="diag-cell"><div class="diag-k">游资净额</div><div class="diag-v ${E.pctClass(a.youzi_net)}">${E.fmtWan(a.youzi_net)}</div></div>
          <div class="diag-cell"><div class="diag-k">机构净额</div><div class="diag-v ${E.pctClass(a.inst_net)}">${E.fmtWan(a.inst_net)}</div></div>
          <div class="diag-cell"><div class="diag-k">北向净额</div><div class="diag-v ${E.pctClass(a.north_net)}">${E.fmtWan(a.north_net)}</div></div>
          <div class="diag-cell"><div class="diag-k">拉萨净额</div><div class="diag-v ${E.pctClass(a.lasa_net)}">${E.fmtWan(a.lasa_net)}</div></div>
        </div>
        <div class="lhb-tags-row" style="margin-top:8px;">
          ${(a.tags || []).map((t) => `<span class="tag tag-gold">${E.escHtml(t)}</span>`).join('')}
        </div>
        ${prevBlock ? `<div style="margin-top:8px;">${prevBlock}</div>` : ''}
      </div>

      <div>
        <div class="drawer-section-title">次日三档条件剧本</div>
        <div class="script-grid">
          <div class="script-row"><b class="c-up">超预期</b>${E.escHtml(a.scripts?.super || '')}</div>
          <div class="script-row"><b class="c-gold">符合预期</b>${E.escHtml(a.scripts?.inline || '')}</div>
          <div class="script-row"><b class="c-down">不及预期</b>${E.escHtml(a.scripts?.below || '')}</div>
        </div>
      </div>

      ${item.kline && item.kline.bars?.length ? `
        <div>
          <div class="drawer-section-title"><span>近期 K 线与上榜位置</span><span class="c-muted" style="font-size:11px;">黄金「榜」标记为当前交易日</span></div>
          <div class="canvas-wrap sm"><canvas id="sd-kline-cv"></canvas></div>
        </div>
      ` : ''}

      <div>
        <div class="drawer-section-title">
          <span>买入前五（净买 ${E.fmtWan(lst.net_amt_wan)}）</span>
          <span class="c-muted" style="font-size:10.5px;">点击营业部改标签</span>
        </div>
        <div class="data-table-wrap">
          <table class="data-table seat-table">
            <thead><tr><th>席位 / 游资风格</th><th class="num col-buy">买入</th><th class="num col-sell">卖出</th><th class="num">净额 / 明细</th></tr></thead>
            <tbody>${buildSeatRows(lst.buys, 'buy')}</tbody>
          </table>
        </div>
      </div>

      <div>
        <div class="drawer-section-title"><span>卖出前五</span></div>
        <div class="data-table-wrap">
          <table class="data-table seat-table">
            <thead><tr><th>席位 / 游资风格</th><th class="num col-buy">买入</th><th class="num col-sell">卖出</th><th class="num">净额 / 明细</th></tr></thead>
            <tbody>${buildSeatRows(lst.sells, 'sell')}</tbody>
          </table>
        </div>
      </div>

      <div>
        <div class="drawer-section-title">
          <span>AI 深度复盘（可选）</span>
          <button class="btn btn-sm" id="btn-sd-ai">🤖 生成 AI 点评</button>
        </div>
        <div id="sd-ai-box" class="c-muted" style="font-size:11.5px;">
          ${STATE.aiConfig.apiKey ? '已配置 API Key，点击按钮生成结合游资风格与量能环境的交易员点评。' : '未配置 API Key 时不影响全部核心功能；如需使用可在右上角「设置」中填写。'}
        </div>
      </div>
    `;
  }

  function promptEditSeatTag(seatFullName) {
    const existing = STATE.customSeats[seatFullName] || {};
    const label = window.prompt(`为营业部设置自定义游资名称（留空删除自定义映射）：\n${seatFullName}`, existing.trader_name || '');
    if (label === null) return;
    if (!label.trim()) {
      delete STATE.customSeats[seatFullName];
      writeLS(LS_KEYS.CUSTOM_SEATS, STATE.customSeats);
      reapplyAllOverrides();
      showToast('已恢复默认席位识别');
    } else {
      const catInput = window.prompt(
        '输入分类代码：\n1 = 一线游资 (top_youzi)\n2 = 活跃游资 (active_youzi)\n3 = 一日游套利 (oneday_youzi)\n4 = 量化席位 (quant)\n5 = 机构专用 (institution)\n6 = 拉萨/散户 (retail_lasa)',
        '2'
      );
      const map = { '1': 'top_youzi', '2': 'active_youzi', '3': 'oneday_youzi', '4': 'quant', '5': 'institution', '6': 'retail_lasa' };
      const cat = map[(catInput || '').trim()] || (Object.values(map).includes((catInput || '').trim()) ? catInput.trim() : 'active_youzi');
      STATE.customSeats[seatFullName] = {
        trader_name: label.trim(),
        category: cat,
        style_tags: ['自定义映射'],
        overnight_bias: E.defaultBiasForCategory(cat),
      };
      writeLS(LS_KEYS.CUSTOM_SEATS, STATE.customSeats);
      reapplyAllOverrides();
      showToast(`已标注「${label.trim()}」，并重算博弈分`);
    }
    const doc = STATE.dailyCache[STATE.currentDate];
    const item = doc && (doc.lhb || []).find((x) => x.code === STATE.activeStockCode);
    if (item) {
      renderStockDrawerContent(item, doc);
      requestAnimationFrame(() => {
        const cv = document.getElementById('sd-kline-cv');
        if (cv && item.kline && item.kline.bars?.length) C.drawMiniKline(cv, item.kline, { blind: false });
      });
    }
    renderLhbTab();
  }

  /* -------------------- TAB 2: SECTORS & VOLUME -------------------- */
  function renderSectorsTab() {
    const doc = STATE.dailyCache[STATE.currentDate];
    if (!doc) return;
    const mkt = doc.market || {};
    const sent = doc.sentiment || {};
    const pzt = doc.prev_zt_stats;

    document.getElementById('mkt-metrics-strip').innerHTML = `
      <div class="metric-tile">
        <span class="metric-lead-meta">
          <span class="metric-k">两市成交额</span>
          <span class="metric-sub ${E.pctClass(mkt.delta_pct)}">${mkt.delta_amt >= 0 ? '放量+' : '缩量'}${E.fmtYi(mkt.delta_amt)} (${E.fmtPct(mkt.delta_pct)})</span>
        </span>
        <span class="metric-v c-gold">${E.fmtYi(mkt.total_amt)}</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">上证 / 深成</span>
        <span class="metric-v ${E.pctClass(mkt.sh_pct)}" style="font-size:14px;">${E.fmtPct(mkt.sh_pct)} / ${E.fmtPct(mkt.sz_pct)}</span>
        <span class="metric-sub">沪指 ${mkt.sh_close || '--'}</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">涨停 / 炸板</span>
        <span class="metric-v">${doc.has_pools ? `${sent.zt_count} <span class="c-muted" style="font-size:12px;">/ ${sent.zb_count}</span>` : '--'}</span>
        <span class="metric-sub">${doc.has_pools ? `封板率 ${sent.seal_rate}% · 一字${sent.yizi_count}` : '超出涨停池回溯窗口'}</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">跌停家数</span>
        <span class="metric-v ${sent.dt_count >= 15 ? 'c-down' : ''}">${doc.has_pools ? sent.dt_count : '--'}</span>
        <span class="metric-sub">${doc.has_pools ? `连板 ${sent.streak_count} 家` : '仅保留龙虎榜'}</span>
      </div>
      <div class="metric-tile">
        <span class="metric-k">最高板 / 昨板今</span>
        <span class="metric-v c-up">${doc.has_pools ? `${sent.max_board}板` : '--'}</span>
        <span class="metric-sub ${pzt ? E.pctClass(pzt.avg_pct) : ''}">${pzt ? `${E.fmtPct(pzt.avg_pct)} · 红盘${Math.round(pzt.red_rate)}%` : '待对比前日'}</span>
      </div>
    `;

    // Cycle card
    const cStyle = E.cycleBadgeStyle(sent.cycle);
    document.getElementById('cycle-card').innerHTML = `
      <div class="cycle-head">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="cycle-badge" style="background:${cStyle.bg}; color:${cStyle.color};">${E.escHtml(sent.cycle || '--')}</span>
          <span class="tag tag-gold">${E.escHtml(sent.vol_regime || '')}</span>
        </div>
        <span class="mono c-sec" style="font-size:12px;">情绪分 <b>${sent.score || 50}</b></span>
      </div>
      <div style="font-size:12.5px; font-weight:700; color:var(--gold-soft);">${E.escHtml(sent.position_hint || '')}</div>
      <p class="advice-text">${E.escHtml(sent.advice || '')}</p>
      <ul class="watch-list">
        ${(sent.watch_points || []).map((w) => `<li>${E.escHtml(w)}</li>`).join('')}
      </ul>
    `;

    // Draw dual axis chart
    const trendCv = document.getElementById('market-trend-cv');
    if (trendCv && STATE.manifest?.days?.length) {
      C.drawMarketTrendChart(trendCv, STATE.manifest.days, STATE.currentDate, (pickedDate) => {
        switchDate(pickedDate);
      });
    }

    // Sub-view buttons
    document.querySelectorAll('#sector-sub-seg .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.sub === STATE.sectorSub);
    });

    const content = document.getElementById('sector-content');
    const hint = document.getElementById('sector-meta-hint');
    if (!doc.has_pools) {
      hint.textContent = '历史日期无涨停池快照';
      content.innerHTML = `<div class="empty-state">该交易日（${doc.date}）超出东财涨停池公开接口保留窗口（约近 10~15 日），但保留了两市量能与完整龙虎榜数据。<br/>每日盘后自动归档后，未来所有日期均可永久回看完整梯队。</div>`;
      return;
    }

    const sectors = doc.sectors || [];
    if (STATE.sectorSub === 'wall') {
      hint.textContent = `共 ${sectors.length} 个活跃细分板块（按强度排序）`;
      content.innerHTML = `<div class="sector-grid">${sectors.map((sec) => {
        const ladderPills = [];
        const maxL = sec.max_board || 0;
        for (let lv = maxL; lv >= 1; lv--) {
          const cnt = (sec.ladder || {})[String(lv)] || 0;
          if (cnt > 0) ladderPills.push(`<span class="ladder-lvl">${lv}板×${cnt}</span>`);
          else if (maxL >= 2) ladderPills.push(`<span class="ladder-lvl gap">${lv}板缺</span>`);
        }
        const rows = (sec.stocks || []).slice(0, 8).map((s) => `
          <div class="sec-stock-row ${s.has_lhb ? 'clickable' : ''}" ${s.has_lhb ? `data-open-stock="${s.code}"` : ''}>
            <div style="display:flex; align-items:center; gap:5px; min-width:0;">
              <b style="white-space:nowrap;">${E.escHtml(s.name)}</b>
              <span class="tag ${s.lbc >= 2 ? 'tag-up' : 'tag-muted'}">${s.is_yizi ? '一字·' : ''}${s.lbc}板</span>
              ${s.has_lhb ? '<span class="tag tag-gold">榜</span>' : ''}
            </div>
            <span class="mono c-sec" style="font-size:11px; white-space:nowrap;">${s.fbt || '--'} · ${E.fmtYi(s.amount_yi)}</span>
          </div>
        `).join('');
        return `
          <article class="sector-card">
            <div class="sector-head">
              <div class="sector-name">
                <span>${E.escHtml(sec.name)}</span>
                <span class="tag ${E.tierTagClass(sec.tier)}">${E.escHtml(sec.tier)}</span>
                ${sec.has_big_core ? `<span class="tag tag-emerald">中军:${E.escHtml(sec.big_core_name)}</span>` : ''}
              </div>
              <span class="mono c-sec" style="font-size:11.5px;">${sec.zt_count}封/${sec.zb_count}炸 · ${Math.round(sec.seal_rate)}%</span>
            </div>
            <div class="sector-scores">
              <div class="meter">
                <div class="meter-top"><span>梯队完整度</span><b class="mono">${sec.integrity_score}</b></div>
                <div class="meter-track"><div class="meter-fill" style="width:${sec.integrity_score}%; background:${sec.integrity_score >= 65 ? '#f59e0b' : '#38bdf8'};"></div></div>
              </div>
              <div class="meter">
                <div class="meter-top"><span>板块强度</span><b class="mono">${sec.strength_score}</b></div>
                <div class="meter-track"><div class="meter-fill" style="width:${sec.strength_score}%; background:${sec.strength_score >= 66 ? '#ef4444' : '#f59e0b'};"></div></div>
              </div>
            </div>
            <div class="ladder-pills">${ladderPills.join('') || '<span class="c-muted" style="font-size:11px;">仅炸板异动</span>'}</div>
            <div class="c-sec" style="font-size:11.5px;">${E.escHtml(sec.summary || '')}</div>
            ${rows ? `<div class="sector-stock-list">${rows}</div>` : ''}
          </article>
        `;
      }).join('')}</div>`;
    } else if (STATE.sectorSub === 'ladder') {
      const zts = doc.zt_pool || [];
      const lhbSet = new Set((doc.lhb || []).map((x) => x.code));
      const groups = {};
      zts.forEach((s) => {
        const k = s.lbc || 1;
        if (!groups[k]) groups[k] = [];
        groups[k].push(s);
      });
      const levels = Object.keys(groups).map(Number).sort((a, b) => b - a);
      hint.textContent = `最高 ${levels[0] || 0} 板 · 共 ${zts.length} 家涨停`;
      content.innerHTML = `<div class="streak-cols">${levels.map((lv) => {
        const arr = groups[lv].sort((a, b) => (a.fbt || '').localeCompare(b.fbt || ''));
        return `
          <div class="streak-tier">
            <div class="streak-tier-head">
              <span class="${lv >= 3 ? 'c-up' : (lv === 2 ? 'c-gold' : 'c-sec')}">${lv === 1 ? '首板' : lv + ' 连板'} <span class="mono c-muted">(${arr.length}只)</span></span>
              ${lv === 2 && doc.prev_zt_stats ? `<span class="c-sec" style="font-size:11.5px;">今日1进2：${doc.prev_zt_stats.promo_1to2_ok}/${doc.prev_zt_stats.promo_1to2_total}</span>` : ''}
              ${lv === 3 && doc.prev_zt_stats ? `<span class="c-sec" style="font-size:11.5px;">今日2进3：${doc.prev_zt_stats.promo_2to3_ok}/${doc.prev_zt_stats.promo_2to3_total}</span>` : ''}
            </div>
            <div class="streak-cards">
              ${arr.map((s) => {
                const hasLhb = lhbSet.has(s.code);
                return `
                  <div class="mini-stock-card ${hasLhb ? 'clickable' : ''}" ${hasLhb ? `data-open-stock="${s.code}"` : ''}>
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:4px;">
                      <b style="font-size:13px;">${E.escHtml(s.name)}</b>
                      ${hasLhb ? '<span class="tag tag-gold">榜</span>' : ''}
                    </div>
                    <div style="display:flex; justify-content:space-between; font-size:11px; color:var(--text-secondary);">
                      <span>${E.escHtml(s.industry || '')}</span>
                      <span class="mono">${s.fbt}${s.is_yizi ? ' 一字' : ''}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; font-size:10.5px; color:var(--text-muted);" class="mono">
                      <span>额 ${E.fmtYi(s.amount_yi)}</span>
                      <span>封单 ${E.fmtYi(s.seal_amt_yi)}</span>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        `;
      }).join('')}</div>`;
    } else {
      const zbs = doc.zb_pool || [];
      const dts = doc.dt_pool || [];
      hint.textContent = `炸板 ${zbs.length} 家 · 跌停 ${dts.length} 家`;
      content.innerHTML = `
        <div class="section-panel">
          <div class="drawer-section-title"><span>炸板池 (${zbs.length})</span><span class="c-muted" style="font-size:11px;">高炸板率反映承接不足</span></div>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>股票</th><th>板块</th><th class="num">现幅</th><th class="num">首封</th><th class="num">炸板次</th><th class="num">成交额</th></tr></thead>
              <tbody>
                ${zbs.length ? zbs.map((s) => `
                  <tr>
                    <td><b>${E.escHtml(s.name)}</b> <span class="stock-code">${s.code}</span></td>
                    <td>${E.escHtml(s.industry || '')}</td>
                    <td class="num ${E.pctClass(s.pct)}">${E.fmtPct(s.pct)}</td>
                    <td class="num">${s.fbt || '--'}</td>
                    <td class="num">${s.zbc}</td>
                    <td class="num">${E.fmtYi(s.amount_yi)}</td>
                  </tr>
                `).join('') : '<tr><td colspan="6" class="c-muted" style="text-align:center;">今日无炸板</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
        <div class="section-panel">
          <div class="drawer-section-title"><span>跌停池 (${dts.length})</span><span class="c-muted" style="font-size:11px;">监控退潮负反馈</span></div>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>股票</th><th>板块</th><th class="num">跌幅</th><th class="num">连跌</th><th class="num">封单额</th><th class="num">成交额</th></tr></thead>
              <tbody>
                ${dts.length ? dts.map((s) => `
                  <tr>
                    <td><b>${E.escHtml(s.name)}</b> <span class="stock-code">${s.code}</span></td>
                    <td>${E.escHtml(s.industry || '')}</td>
                    <td class="num c-down">${E.fmtPct(s.pct)}</td>
                    <td class="num">${s.days || 1}天</td>
                    <td class="num">${E.fmtYi(s.seal_amt_yi)}</td>
                    <td class="num">${E.fmtYi(s.amount_yi)}</td>
                  </tr>
                `).join('') : '<tr><td colspan="6" class="c-muted" style="text-align:center;">今日无跌停</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
  }

  /* -------------------- TAB 3: TRADERS -------------------- */
  function renderTradersTab() {
    if (!STATE.tradersStats) return;
    document.getElementById('traders-window-note').textContent =
      `基于近 ${STATE.tradersStats.window_days || 25} 个交易日主买净额 ≥ 500万 的次日真实表现统计（更新于 ${STATE.tradersStats.updated_at || '--'}）`;

    const cats = [
      ['all', '全部'],
      ['top_youzi', '一线游资'],
      ['active_youzi', '活跃游资'],
      ['oneday_youzi', '一日游'],
      ['quant', '量化席位'],
      ['institution', '机构专用'],
      ['northbound', '北向资金'],
      ['retail_lasa', '拉萨/散户'],
    ];
    document.getElementById('trader-cat-chips').innerHTML = cats.map(([k, lbl]) => `
      <button class="chip ${STATE.traderCat === k ? 'active' : ''}" data-trader-cat="${k}">${lbl}</button>
    `).join('');

    const q = STATE.traderSearch.trim().toLowerCase();
    let list = (STATE.tradersStats.traders || []).filter((t) => {
      if (STATE.traderCat !== 'all' && t.category !== STATE.traderCat) return false;
      if (q) {
        const hay = `${t.name} ${(t.style_tags || []).join(' ')} ${(t.patterns || []).join(' ')} ${t.summary || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sortKey = STATE.traderSort;
    list.sort((a, b) => {
      const av = (k) => (a[k] == null ? -999 : a[k]);
      const bv = (k) => (b[k] == null ? -999 : b[k]);
      if (sortKey === 'verified_desc') return (b.verified - a.verified) || (b.appearances - a.appearances);
      if (sortKey === 'high_open_desc') return bv('high_open_rate') - av('high_open_rate');
      if (sortKey === 'avg_open_desc') return bv('avg_next_open_pct') - av('avg_next_open_pct');
      if (sortKey === 'red_close_desc') return bv('red_close_rate') - av('red_close_rate');
      if (sortKey === 'zt_rate_desc') return bv('zt_rate') - av('zt_rate');
      if (sortKey === 'he_btn_desc') return bv('he_button_rate') - av('he_button_rate');
      return 0;
    });

    const grid = document.getElementById('trader-grid');
    if (!list.length) {
      grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">没有匹配的游资席位</div>';
      return;
    }

    grid.innerHTML = list.map((t) => {
      const hasNote = !!STATE.traderNotes[t.id];
      return `
        <article class="trader-card" data-open-trader="${t.id}">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
            <div>
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                <b style="font-size:14.5px;">${E.escHtml(t.name)}</b>
                <span class="tag ${E.categoryTagClass(t.category)}">${E.categoryShort(t.category, STATE.profiles)}</span>
                ${hasNote ? '<span class="tag tag-gold">笔记</span>' : ''}
              </div>
              <div class="lhb-tags-row" style="margin-top:4px;">
                ${(t.style_tags || []).slice(0, 3).map((s) => `<span class="tag">${E.escHtml(s)}</span>`).join('')}
              </div>
            </div>
            <div style="text-align:right; flex-shrink:0;">
              <div class="mono" style="font-size:12px; font-weight:700;">${t.verified} 次验证</div>
              <div class="c-muted mono" style="font-size:10.5px;">累计 ${E.fmtYi(t.total_net_yi)}</div>
            </div>
          </div>
          <div class="c-sec" style="font-size:11.5px; line-height:1.45;">${E.escHtml(t.next_day_tendency || t.summary || '')}</div>
          <div class="trader-stats-row">
            <div class="tstat"><span class="tstat-k">次日高开</span><span class="tstat-v ${t.high_open_rate >= 55 ? 'c-up' : (t.high_open_rate != null && t.high_open_rate < 40 ? 'c-down' : '')}">${t.high_open_rate != null ? Math.round(t.high_open_rate) + '%' : '--'}</span></div>
            <div class="tstat"><span class="tstat-k">均开溢价</span><span class="tstat-v ${t.avg_next_open_pct != null ? E.pctClass(t.avg_next_open_pct) : ''}">${t.avg_next_open_pct != null ? E.fmtPct(t.avg_next_open_pct) : '--'}</span></div>
            <div class="tstat"><span class="tstat-k">收盘红盘</span><span class="tstat-v ${t.red_close_rate >= 55 ? 'c-up' : ''}">${t.red_close_rate != null ? Math.round(t.red_close_rate) + '%' : '--'}</span></div>
            <div class="tstat"><span class="tstat-k">核按钮率</span><span class="tstat-v ${t.he_button_rate >= 20 ? 'c-down' : ''}">${t.he_button_rate != null ? Math.round(t.he_button_rate) + '%' : '--'}</span></div>
          </div>
        </article>
      `;
    }).join('');
  }

  function openTraderDrawer(tid) {
    const t = (STATE.tradersStats?.traders || []).find((x) => x.id === tid);
    if (!t) return;
    document.getElementById('td-title').innerHTML = `
      <span>${E.escHtml(t.name)}</span>
      <span class="tag ${E.categoryTagClass(t.category)}">${E.categoryShort(t.category, STATE.profiles)}</span>
    `;
    const note = STATE.traderNotes[tid] || '';
    const tradesRows = (t.trades || []).map((tr) => `
      <tr style="cursor:pointer;" data-jump-trade="${tr.date}|${tr.code}">
        <td>
          <b>${E.escHtml(tr.name)}</b> <span class="stock-code">${tr.date.slice(5)}</span>
          ${tr.is_zt ? `<span class="tag tag-up" style="padding:0 4px;">${tr.lbc > 1 ? tr.lbc + '板' : '首'}</span>` : ''}
        </td>
        <td class="num c-up">${E.fmtWan(tr.net_wan)}</td>
        <td class="num ${tr.next_open_pct != null ? E.pctClass(tr.next_open_pct) : 'c-muted'}">${tr.next_open_pct != null ? E.fmtPct(tr.next_open_pct) : '待验证'}</td>
        <td class="num ${tr.next_close_pct != null ? E.pctClass(tr.next_close_pct) : 'c-muted'}">${tr.next_close_pct != null ? E.fmtPct(tr.next_close_pct) : '--'}${tr.next_zt ? ' 板' : ''}</td>
      </tr>
    `).join('');

    document.getElementById('td-body').innerHTML = `
      <div class="section-panel" style="margin:0;">
        <div class="lhb-tags-row" style="margin-bottom:6px;">${(t.style_tags || []).map((s) => `<span class="tag tag-gold">${E.escHtml(s)}</span>`).join('')}</div>
        <p class="advice-text" style="margin-bottom:6px;">${E.escHtml(t.summary || '')}</p>
        <p style="font-size:12px; color:var(--gold-soft);"><b>次日习性：</b>${E.escHtml(t.next_day_tendency || '')}</p>
      </div>

      <div class="diag-grid">
        <div class="diag-cell"><div class="diag-k">验证样本</div><div class="diag-v">${t.verified} 次</div></div>
        <div class="diag-cell"><div class="diag-k">次日高开率</div><div class="diag-v ${t.high_open_rate >= 55 ? 'c-up' : ''}">${t.high_open_rate != null ? t.high_open_rate + '%' : '--'}</div></div>
        <div class="diag-cell"><div class="diag-k">平均开盘</div><div class="diag-v ${t.avg_next_open_pct != null ? E.pctClass(t.avg_next_open_pct) : ''}">${t.avg_next_open_pct != null ? E.fmtPct(t.avg_next_open_pct) : '--'}</div></div>
        <div class="diag-cell"><div class="diag-k">平均最高</div><div class="diag-v ${t.avg_next_high_pct != null ? E.pctClass(t.avg_next_high_pct) : ''}">${t.avg_next_high_pct != null ? E.fmtPct(t.avg_next_high_pct) : '--'}</div></div>
        <div class="diag-cell"><div class="diag-k">平均收盘</div><div class="diag-v ${t.avg_next_close_pct != null ? E.pctClass(t.avg_next_close_pct) : ''}">${t.avg_next_close_pct != null ? E.fmtPct(t.avg_next_close_pct) : '--'}</div></div>
        <div class="diag-cell"><div class="diag-k">收盘红盘率</div><div class="diag-v">${t.red_close_rate != null ? t.red_close_rate + '%' : '--'}</div></div>
        <div class="diag-cell"><div class="diag-k">次日封板率</div><div class="diag-v c-up">${t.zt_rate != null ? t.zt_rate + '%' : '--'}</div></div>
        <div class="diag-cell"><div class="diag-k">核按钮率(≤-4%)</div><div class="diag-v c-down">${t.he_button_rate != null ? t.he_button_rate + '%' : '--'}</div></div>
      </div>

      <div>
        <div class="drawer-section-title">个人认知笔记</div>
        <textarea class="textarea-ctrl" id="td-note-input" placeholder="记录你观察到的该游资/量化最新手法、近期胜率变化或避坑心得…">${E.escHtml(note)}</textarea>
        <div style="margin-top:6px; text-align:right;">
          <button class="btn btn-sm btn-gold" id="btn-save-trader-note" data-tid="${tid}">保存笔记</button>
        </div>
      </div>

      <div>
        <div class="drawer-section-title"><span>近期主买记录（点击直达榜单复盘）</span><span class="c-muted" style="font-size:11px;">近 ${(t.trades || []).length} 笔</span></div>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>股票 / 日期</th><th class="num">净买额</th><th class="num">次日开盘</th><th class="num">次日收盘</th></tr></thead>
            <tbody>${tradesRows || '<tr><td colspan="4" class="c-muted" style="text-align:center;">近期暂无符合条件的主买记录</td></tr>'}</tbody>
          </table>
        </div>
      </div>

      <div class="c-muted" style="font-size:11px; word-break:break-all;">
        匹配规则：${(t.patterns || []).map((p) => `<code>${E.escHtml(p)}</code>`).join(' · ')}
      </div>
    `;
    document.getElementById('trader-drawer').classList.add('open');
  }

  /* -------------------- TAB 4: BLIND DRILL -------------------- */
  function pickNextDrillCase() {
    const cases = (STATE.drillData && STATE.drillData.cases) || [];
    if (!cases.length) {
      STATE.drillCurrent = null;
      return;
    }
    let pool = STATE.drillCat === 'all' ? cases : cases.filter((c) => c.category === STATE.drillCat);
    if (!pool.length) pool = cases;
    let unseen = pool.filter((c) => !STATE.drillSeenIds.has(c.id));
    if (!unseen.length) {
      STATE.drillSeenIds.clear();
      unseen = pool;
    }
    const pick = unseen[Math.floor(Math.random() * unseen.length)];
    STATE.drillSeenIds.add(pick.id);
    STATE.drillCurrent = pick;
    STATE.drillPredBucket = '';
    STATE.drillPredAction = '';
    STATE.drillRevealed = false;
  }

  function renderDrillTab() {
    const ds = STATE.drillStats;
    const bAcc = ds.total ? Math.round((ds.bucketOk / ds.total) * 100) + '%' : '--';
    const aAcc = ds.total ? Math.round((ds.actionOk / ds.total) * 100) + '%' : '--';
    document.getElementById('drill-stats-bar').innerHTML = `
      <div class="metric-tile"><span class="metric-k">已刷题数</span><span class="metric-v c-gold">${ds.total}</span></div>
      <div class="metric-tile"><span class="metric-k">溢价判断命中</span><span class="metric-v c-up">${bAcc}</span></div>
      <div class="metric-tile"><span class="metric-k">操作策略命中</span><span class="metric-v c-sky">${aAcc}</span></div>
      <div class="metric-tile"><span class="metric-k">当前 / 最高连对</span><span class="metric-v">${ds.streak} <span class="c-muted" style="font-size:12px;">/ ${ds.bestStreak}</span></span></div>
    `;

    const counts = (STATE.drillData && STATE.drillData.counts) || {};
    document.getElementById('drill-cat-chips').innerHTML = Object.keys(DRILL_CAT_LABELS).map((k) => {
      const cnt = k === 'all' ? (STATE.drillData?.total || 0) : (counts[k] || 0);
      const st = (ds.byCat && ds.byCat[k]) || null;
      const rateTxt = st && st.t ? ` · ${Math.round((st.ok / st.t) * 100)}%` : '';
      return `<button class="chip ${STATE.drillCat === k ? 'active' : ''}" data-drill-cat="${k}">${DRILL_CAT_LABELS[k]}<span class="cnt">${cnt}${rateTxt}</span></button>`;
    }).join('');

    const stage = document.getElementById('drill-stage');
    const c = STATE.drillCurrent;
    if (!c) {
      stage.innerHTML = '<div class="empty-state">暂无可用的盲测题目</div>';
      return;
    }

    const seatRows = (arr) => (arr || []).map((s) => {
      const buyTxt = s.buy > 0 ? E.fmtWanAbs(s.buy) : '-';
      const sellTxt = s.sell > 0 ? E.fmtWanAbs(s.sell) : '-';
      return `
      <tr>
        <td class="seat-name-cell">
          <span class="seat-full">${E.escHtml(s.trader_name || (s.category === 'normal' ? '普通营业部' : s.short_name))}</span>
          <div class="seat-badges">
            <span class="tag ${E.categoryTagClass(s.category)}">${E.categoryShort(s.category, STATE.profiles)}</span>
            ${(s.style_tags || []).slice(0, 2).map((t) => `<span class="c-muted" style="font-size:10px;">${E.escHtml(t)}</span>`).join('')}
            ${s.prev_tag ? `<span class="tag tag-gold">${E.escHtml(s.prev_tag)}</span>` : ''}
          </div>
        </td>
        <td class="num c-up col-buy">${buyTxt}</td>
        <td class="num c-down col-sell">${sellTxt}</td>
        <td class="num ${E.pctClass(s.net)}">
          <div>${E.fmtWan(s.net)}</div>
          <div class="m-amt-detail">买${buyTxt} / 卖${sellTxt}</div>
        </td>
      </tr>
    `;
    }).join('');

    const reveal = STATE.drillRevealed;
    const nd = c.next_day;
    const bucketCorrect = reveal && STATE.drillPredBucket === c.outcome_bucket;
    const actionCorrect = reveal && STATE.drillPredAction === c.best_action;

    const revealHtml = reveal ? `
      <div class="reveal-box" id="drill-reveal-anchor">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:6px;">
          <b style="font-size:15px; color:var(--gold-soft);">${E.escHtml(c.name)} (${c.code}) · ${c.date}</b>
          <span class="tag ${bucketCorrect ? 'tag-emerald' : 'tag-up'}">${bucketCorrect ? '✓ 溢价命中' : '✗ 溢价偏差'} / ${actionCorrect ? '✓ 操作正确' : '操作待打磨'}</span>
        </div>
        <div class="mono" style="font-size:12.5px; margin-bottom:7px;">
          次日实盘：开 <b class="${E.pctClass(nd.open_pct)}">${E.fmtPct(nd.open_pct)}</b> ·
          高 <b class="${E.pctClass(nd.high_pct)}">${E.fmtPct(nd.high_pct)}</b> ·
          低 <b class="${E.pctClass(nd.low_pct)}">${E.fmtPct(nd.low_pct)}</b> ·
          收 <b class="${E.pctClass(nd.close_pct)}">${E.fmtPct(nd.close_pct)}</b>
          ${nd.sealed_zt ? ' <span class="tag tag-up">涨停</span>' : ''}
          ${nd.he_button ? ' <span class="tag tag-down">核按钮</span>' : ''}
        </div>
        <p class="advice-text" style="color:var(--text-primary);">${E.escHtml(c.review || '')}</p>
        <div style="display:flex; gap:8px; margin-top:10px; flex-wrap:wrap;">
          <button class="btn btn-gold" id="btn-drill-next">下一题 →</button>
          <a class="btn" href="https://www.kanpanba.com/stock/${c.code}?date=${c.date}" target="_blank" rel="noopener noreferrer">↗ 去盘吧看原图</a>
        </div>
      </div>
    ` : `
      <button class="btn btn-gold" id="btn-drill-submit" style="width:100%; height:40px;" ${(!STATE.drillPredBucket || !STATE.drillPredAction) ? 'disabled' : ''}>
        揭晓真实标的与次日走势
      </button>
    `;

    stage.innerHTML = `
      <div class="drill-layout">
        <div class="section-panel" style="margin:0;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:9px;">
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <b style="font-size:15px;">${reveal ? E.escHtml(c.name) : '盲测标的 · ██████'}</b>
              <span class="tag tag-gold">${DRILL_CAT_LABELS[c.category] || '综合'}</span>
              <span class="tag ${c.is_zt ? 'tag-up' : 'tag-muted'}">${c.is_zt ? (c.lbc > 1 ? c.lbc + '连板' : '首板') : E.fmtPct(c.pct)}</span>
            </div>
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="c-muted mono" style="font-size:11.5px;">${reveal ? c.date : '日期已隐藏'} · ${c.list_type === '3d' ? '三日榜' : '单日榜'}</span>
              ${!reveal ? '<button class="btn btn-sm drill-jump-btn" id="btn-drill-jump">↓ 去作答</button>' : ''}
            </div>
          </div>

          <div class="drill-context-strip">
            <div class="ctx-item"><div class="ctx-k">两市量能</div><div class="ctx-v">${E.fmtYi(c.market.total_amt)} <span class="${E.pctClass(c.market.delta_pct)}" style="font-size:10.5px;">${E.fmtPct(c.market.delta_pct)}</span></div></div>
            <div class="ctx-item"><div class="ctx-k">情绪 / 涨停</div><div class="ctx-v">${E.escHtml(c.market.cycle || '--')} · ${c.market.zt_count}家</div></div>
            <div class="ctx-item"><div class="ctx-k">板块强度</div><div class="ctx-v">${E.escHtml(c.sector.tier || '--')} (${c.sector.zt_count}板)</div></div>
            <div class="ctx-item"><div class="ctx-k">成交 / 换手</div><div class="ctx-v">${E.fmtYi(c.amount_yi)} · ${c.turnover}%</div></div>
            <div class="ctx-item"><div class="ctx-k">流通市值</div><div class="ctx-v">${E.fmtYi(c.float_mv_yi)}</div></div>
            <div class="ctx-item"><div class="ctx-k">封板时间 / 炸</div><div class="ctx-v">${c.fbt || '--'} / ${c.zbc || 0}次</div></div>
          </div>

          <div class="canvas-wrap sm" style="margin-bottom:10px;"><canvas id="drill-kline-cv"></canvas></div>

          <div class="drawer-section-title"><span>买入前五（净买 ${E.fmtWan(c.net_amt_wan)}）</span><span class="c-muted" style="font-size:10.5px;">买一占比 ${c.analysis.buy1_ratio}% · 量化 ${c.analysis.quant_share}%</span></div>
          <div class="data-table-wrap" style="margin-bottom:10px;">
            <table class="data-table seat-table">
              <thead><tr><th>游资 / 席位风格</th><th class="num col-buy">买</th><th class="num col-sell">卖</th><th class="num">净额 / 明细</th></tr></thead>
              <tbody>${seatRows(c.buys)}</tbody>
            </table>
          </div>

          <div class="drawer-section-title"><span>卖出前五</span></div>
          <div class="data-table-wrap">
            <table class="data-table seat-table">
              <thead><tr><th>游资 / 席位风格</th><th class="num col-buy">买</th><th class="num col-sell">卖</th><th class="num">净额 / 明细</th></tr></thead>
              <tbody>${seatRows(c.sells)}</tbody>
            </table>
          </div>
        </div>

        <div class="section-panel" id="drill-answer-panel" style="margin:0;">
          <b style="font-size:14px;">第一步：预判次日溢价档位</b>
          <div class="choice-grid">
            ${BUCKET_OPTIONS.map((o) => {
              let cls = 'choice-btn';
              if (reveal) {
                if (o.key === c.outcome_bucket) cls += ' correct';
                else if (o.key === STATE.drillPredBucket) cls += ' wrong';
              } else if (o.key === STATE.drillPredBucket) cls += ' selected';
              return `<button class="${cls}" data-pred-bucket="${o.key}" ${reveal ? 'disabled' : ''}>
                <div class="choice-title">${o.label}</div>
                <div class="choice-desc">${o.desc}</div>
              </button>`;
            }).join('')}
          </div>

          <b style="font-size:14px;">第二步：选择次日模拟操作</b>
          <div class="choice-grid">
            ${ACTION_OPTIONS.map((o) => {
              let cls = 'choice-btn';
              if (reveal) {
                if (o.key === c.best_action) cls += ' correct';
                else if (o.key === STATE.drillPredAction) cls += ' wrong';
              } else if (o.key === STATE.drillPredAction) cls += ' selected';
              return `<button class="${cls}" data-pred-action="${o.key}" ${reveal ? 'disabled' : ''}>
                <div class="choice-title">${o.label}</div>
                <div class="choice-desc">${o.desc}</div>
              </button>`;
            }).join('')}
          </div>

          ${revealHtml}
        </div>
      </div>
    `;

    requestAnimationFrame(() => {
      const cv = document.getElementById('drill-kline-cv');
      if (cv && c.kline && c.kline.bars?.length) {
        C.drawMiniKline(cv, c.kline, { blind: !reveal });
      }
    });
  }

  function submitDrillAnswer() {
    const c = STATE.drillCurrent;
    if (!c || !STATE.drillPredBucket || !STATE.drillPredAction || STATE.drillRevealed) return;
    STATE.drillRevealed = true;
    const ds = STATE.drillStats;
    ds.total += 1;
    const bOk = STATE.drillPredBucket === c.outcome_bucket;
    const aOk = STATE.drillPredAction === c.best_action;
    if (bOk) ds.bucketOk += 1;
    if (aOk) {
      ds.actionOk += 1;
      ds.streak += 1;
      ds.bestStreak = Math.max(ds.bestStreak, ds.streak);
    } else {
      ds.streak = 0;
    }
    if (!ds.byCat) ds.byCat = {};
    if (!ds.byCat[c.category]) ds.byCat[c.category] = { t: 0, ok: 0 };
    ds.byCat[c.category].t += 1;
    if (bOk) ds.byCat[c.category].ok += 1;
    writeLS(LS_KEYS.DRILL_STATS, ds);
    renderDrillTab();
    if (window.innerWidth <= 820) {
      setTimeout(() => {
        document.getElementById('drill-reveal-anchor')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 60);
    }
  }

  /* -------------------- PLANBOOK DRAWER -------------------- */
  function togglePlanbook(code, doc) {
    const idx = STATE.planbook.findIndex((p) => p.date === doc.date && p.code === code);
    if (idx >= 0) {
      STATE.planbook.splice(idx, 1);
      showToast('已从预案本移除');
    } else {
      const item = (doc.lhb || []).find((x) => x.code === code);
      if (!item) return;
      STATE.planbook.unshift({
        date: doc.date,
        code: item.code,
        name: item.name,
        industry: item.industry || '',
        score: item.analysis?.score || 50,
        bias_label: item.analysis?.bias_label || '',
        open_range: item.analysis?.open_range || '',
        tags: (item.analysis?.tags || []).slice(0, 3),
        note: '',
        verified_next: item.next_day || null,
      });
      showToast(`已加入次日预案本：${item.name}`);
    }
    writeLS(LS_KEYS.PLANBOOK, STATE.planbook);
    updatePlanBadge();
  }

  function openPlanDrawer() {
    renderPlanDrawer();
    document.getElementById('plan-drawer').classList.add('open');
  }

  function renderPlanDrawer() {
    const body = document.getElementById('plan-body');
    const verifiedList = STATE.planbook.filter((p) => p.verified_next);
    const redCnt = verifiedList.filter((p) => (p.verified_next.close_pct || 0) > 0).length;
    const avgOpen = verifiedList.length
      ? (verifiedList.reduce((acc, p) => acc + (p.verified_next.open_pct || 0), 0) / verifiedList.length).toFixed(2)
      : null;

    const headHtml = `
      <div class="diag-grid" style="grid-template-columns:repeat(3,1fr);">
        <div class="diag-cell"><div class="diag-k">预案总数</div><div class="diag-v">${STATE.planbook.length}</div></div>
        <div class="diag-cell"><div class="diag-k">已验证红盘</div><div class="diag-v c-up">${verifiedList.length ? `${redCnt}/${verifiedList.length}` : '--'}</div></div>
        <div class="diag-cell"><div class="diag-k">平均次日开盘</div><div class="diag-v ${avgOpen != null ? E.pctClass(avgOpen) : ''}">${avgOpen != null ? E.fmtPct(avgOpen) : '--'}</div></div>
      </div>
    `;

    if (!STATE.planbook.length) {
      body.innerHTML = headHtml + '<div class="empty-state">预案本为空。在「龙虎榜博弈」抽屉中点击「☆ 加入预案本」，次日数据更新后会自动对照真实开盘与收盘结果。</div>';
      return;
    }

    body.innerHTML = headHtml + STATE.planbook.map((p, idx) => {
      const nd = p.verified_next;
      return `
        <div class="plan-card">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <div style="cursor:pointer;" data-jump-trade="${p.date}|${p.code}">
              <b style="font-size:14px;">${E.escHtml(p.name)}</b> <span class="stock-code">${p.code}</span>
              <span class="tag">${p.date.slice(5)}</span>
              <span class="tag ${E.biasPillClass(p.score)}">${p.score}分</span>
            </div>
            <button class="btn btn-sm" data-del-plan="${idx}">移除</button>
          </div>
          <div class="c-sec" style="font-size:11.5px;">预判锚定：${E.escHtml(p.open_range)} · ${E.escHtml((p.tags || []).join('、'))}</div>
          ${nd ? `
            <div class="mono" style="font-size:12px;">
              实盘结果：开 <b class="${E.pctClass(nd.open_pct)}">${E.fmtPct(nd.open_pct)}</b> / 高 <b class="${E.pctClass(nd.high_pct)}">${E.fmtPct(nd.high_pct)}</b> / 收 <b class="${E.pctClass(nd.close_pct)}">${E.fmtPct(nd.close_pct)}</b>${nd.sealed_zt ? ' <span class="tag tag-up">涨停</span>' : ''}
            </div>
          ` : '<div class="c-muted" style="font-size:11.5px;">待次日收盘数据更新后自动回验</div>'}
          <input type="text" class="search-input" style="height:30px; font-size:12px;" placeholder="写下你的次日应对预案（自动保存）" value="${E.escHtml(p.note || '')}" data-plan-note="${idx}" />
        </div>
      `;
    }).join('');
  }

  /* -------------------- SETTINGS DRAWER -------------------- */
  function openSettingsDrawer() {
    renderSettingsDrawer();
    document.getElementById('settings-drawer').classList.add('open');
  }

  function renderSettingsDrawer() {
    const customEntries = Object.entries(STATE.customSeats);
    const customHtml = customEntries.length
      ? customEntries.map(([k, v]) => `
        <div class="sec-stock-row">
          <div style="min-width:0; overflow:hidden; text-overflow:ellipsis;">
            <span class="tag ${E.categoryTagClass(v.category)}">${E.categoryShort(v.category, STATE.profiles)}</span>
            <b>${E.escHtml(v.trader_name)}</b>
            <span class="c-muted" style="font-size:11px;">${E.escHtml(k)}</span>
          </div>
          <button class="btn btn-sm" data-del-custom="${E.escHtml(k)}">删</button>
        </div>
      `).join('')
      : '<div class="c-muted" style="font-size:12px;">暂无自定义席位规则。在龙虎榜个股抽屉中点击任意营业部即可快速标注。</div>';

    document.getElementById('settings-body').innerHTML = `
      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">手机安装与跨设备互通</div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-gold" id="btn-set-open-install">📲 手机安装与口令同步</button>
          <a class="btn" href="https://hanbinzhu743-wq.github.io/a-share-sim/" target="_blank" rel="noopener noreferrer">🎯 10万模拟盘</a>
          <a class="btn" href="https://www.kanpanba.com/" target="_blank" rel="noopener noreferrer">↗ 看盘吧</a>
        </div>
      </div>

      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">
          <span>自定义席位映射 (${customEntries.length})</span>
          <button class="btn btn-sm" id="btn-set-add-seat">+ 新增</button>
        </div>
        <div style="display:flex; flex-direction:column; gap:5px;">${customHtml}</div>
      </div>

      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">可选 AI 深度复盘配置</div>
        <div class="c-muted" style="font-size:11.5px; margin-bottom:8px;">仅保存在本机浏览器 localStorage。支持 OpenAI 兼容接口或 Gemini REST（填写 generativelanguage.googleapis.com）。不填也可 100% 使用全部规则引擎功能。</div>
        <div class="field"><label>API Base URL</label><input class="search-input" id="ai-base-url" value="${E.escHtml(STATE.aiConfig.baseUrl)}" placeholder="https://api.openai.com/v1" /></div>
        <div class="field"><label>Model 名称</label><input class="search-input" id="ai-model" value="${E.escHtml(STATE.aiConfig.model)}" placeholder="gpt-4o-mini" /></div>
        <div class="field"><label>API Key</label><input class="search-input" type="password" id="ai-api-key" value="${E.escHtml(STATE.aiConfig.apiKey)}" placeholder="sk-..." /></div>
        <button class="btn btn-gold btn-sm" id="btn-save-ai">保存 AI 配置</button>
      </div>

      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">本地数据备份（预案本 / 自定义席位 / 盲测战绩 / 笔记）</div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-sm" id="btn-export-backup">📤 导出 JSON 备份</button>
          <label class="btn btn-sm" style="cursor:pointer;">📥 导入备份<input type="file" id="input-import-backup" accept=".json" style="display:none;" /></label>
          <button class="btn btn-sm btn-up" id="btn-reset-drill">重置盲测战绩</button>
        </div>
      </div>
    `;
  }

  /* -------------------- MOBILE INSTALL & SYNC CODE -------------------- */
  const APP_LIVE_URL = 'https://hanbinzhu743-wq.github.io/a-share-lhb/';

  async function copyText(text, successMsg = '已复制到剪贴板') {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        showToast(successMsg);
        return true;
      }
    } catch (e) { /* fall back */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    showToast(ok ? successMsg : '自动复制受限，请长按手动复制');
    return ok;
  }

  function encodeSyncCode() {
    const payload = {
      v: 1,
      t: new Date().toISOString().slice(0, 10),
      customSeats: STATE.customSeats,
      planbook: STATE.planbook,
      traderNotes: STATE.traderNotes,
      drillStats: STATE.drillStats,
    };
    const json = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'LHB-SYNC:' + btoa(bin);
  }

  function importSyncCode(raw) {
    const text = String(raw || '').trim();
    if (!text) {
      showToast('请先粘贴同步口令或 JSON 内容');
      return false;
    }
    let obj;
    try {
      if (text.startsWith('LHB-SYNC:')) {
        const b64 = text.slice('LHB-SYNC:'.length).replace(/\s+/g, '');
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        obj = JSON.parse(new TextDecoder().decode(bytes));
      } else {
        obj = JSON.parse(text);
      }
    } catch (e) {
      showToast('口令格式无法识别，请确认复制完整');
      return false;
    }
    if (!obj || typeof obj !== 'object') {
      showToast('口令内容无效');
      return false;
    }

    let planCnt = 0;
    let seatCnt = 0;
    let noteCnt = 0;
    if (obj.customSeats && typeof obj.customSeats === 'object') {
      STATE.customSeats = Object.assign({}, STATE.customSeats, obj.customSeats);
      seatCnt = Object.keys(obj.customSeats).length;
      writeLS(LS_KEYS.CUSTOM_SEATS, STATE.customSeats);
    }
    if (Array.isArray(obj.planbook)) {
      const merged = [...obj.planbook];
      const seen = new Set(merged.map((p) => `${p.date}|${p.code}`));
      STATE.planbook.forEach((p) => {
        const key = `${p.date}|${p.code}`;
        if (!seen.has(key)) merged.push(p);
      });
      STATE.planbook = merged;
      planCnt = obj.planbook.length;
      writeLS(LS_KEYS.PLANBOOK, STATE.planbook);
    }
    if (obj.traderNotes && typeof obj.traderNotes === 'object') {
      STATE.traderNotes = Object.assign({}, STATE.traderNotes, obj.traderNotes);
      noteCnt = Object.keys(obj.traderNotes).length;
      writeLS(LS_KEYS.TRADER_NOTES, STATE.traderNotes);
    }
    if (obj.drillStats && typeof obj.drillStats === 'object') {
      STATE.drillStats = Object.assign(
        { total: 0, bucketOk: 0, actionOk: 0, streak: 0, bestStreak: 0, byCat: {} },
        obj.drillStats
      );
      writeLS(LS_KEYS.DRILL_STATS, STATE.drillStats);
    }
    reapplyAllOverrides();
    updatePlanBadge();
    renderAllActive();
    syncPlanbookVerification();
    showToast(`导入成功：预案 ${planCnt} 条、自定义席位 ${seatCnt} 条、笔记 ${noteCnt} 条`);
    return true;
  }

  function isStandaloneMode() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
      || window.navigator.standalone === true;
  }

  function openInstallDrawer() {
    renderInstallDrawer();
    document.getElementById('install-drawer').classList.add('open');
  }

  function renderInstallDrawer() {
    const standalone = isStandaloneMode();
    const canPrompt = !!STATE.deferredPrompt;
    const planN = STATE.planbook.length;
    const seatN = Object.keys(STATE.customSeats).length;
    const noteN = Object.keys(STATE.traderNotes).length;

    document.getElementById('install-body').innerHTML = `
      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">
          <span>📱 手机访问地址</span>
          ${standalone ? '<span class="tag tag-emerald">已作为桌面 App 运行</span>' : '<span class="tag tag-gold">免审核 · 免费直连</span>'}
        </div>
        <div class="url-copy-row">
          <span class="url-copy-text" id="install-url-txt">${APP_LIVE_URL}</span>
          <button class="btn btn-sm btn-gold" id="btn-copy-app-url">复制网址</button>
        </div>
        ${canPrompt ? '<button class="btn btn-gold" id="btn-native-install" style="width:100%; height:40px; margin-top:10px;">📲 一键安装到手机桌面</button>' : ''}
      </div>

      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">方式一：iPhone / iPad 添加到主屏幕（Safari）</div>
        <div class="install-step-list">
          <div class="install-step"><span class="step-num">1</span><div class="install-step-body">在 <b>Safari 浏览器</b>打开上方网址（请勿在微信内直接添加）。</div></div>
          <div class="install-step"><span class="step-num">2</span><div class="install-step-body">点击底部栏中间的 <b>分享按钮（方框带向上箭头 ⬆️）</b>。</div></div>
          <div class="install-step"><span class="step-num">3</span><div class="install-step-body">向下滑动找到 <b>「添加到主屏幕」</b> → 点击右上角 <b>「添加」</b>，桌面即生成独立图标。</div></div>
        </div>
      </div>

      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">方式二：安卓 / 鸿蒙手机安装</div>
        <div class="install-step-list">
          <div class="install-step"><span class="step-num">1</span><div class="install-step-body">使用 <b>Chrome / Edge / 华为 / 小米自带浏览器</b>打开上方网址。</div></div>
          <div class="install-step"><span class="step-num">2</span><div class="install-step-body">点击浏览器右上角 <b>「⋮」菜单</b>（或底部工具栏图标）。</div></div>
          <div class="install-step"><span class="step-num">3</span><div class="install-step-body">选择 <b>「安装应用」</b> 或 <b>「添加到主屏幕 / 桌面快捷方式」</b> 即可全屏使用。</div></div>
        </div>
      </div>

      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">方式三：微信打开 & 模拟盘联动</div>
        <div class="c-sec" style="font-size:12px; line-height:1.6;">
          • <b>发给微信自己（文件传输助手）</b>：在手机微信点开网址后，点右上角 <b>「···」→「在默认浏览器打开」</b>，再按上方步骤添加到桌面。<br/>
          • <b>已装「主力模拟盘」</b>：直接打开模拟盘右上角「⚙ 菜单」→ 点击 <b>「打开复盘 ↗」</b> 即可直达。
        </div>
      </div>

      <div class="section-panel" style="margin:0;">
        <div class="drawer-section-title">
          <span>🔄 跨设备数据导入（免文件口令同步）</span>
          <span class="c-muted" style="font-size:11px;">当前 ${planN}预案 / ${seatN}席位 / ${noteN}笔记</span>
        </div>
        <div class="c-muted" style="font-size:11.5px; margin-bottom:8px;">
          电脑和手机浏览器数据各自独立。用下面的同步口令，发到微信/备忘录即可一键把预案本、自定义席位、认知笔记和盲测战绩导入手机。
        </div>
        <div class="sync-box">
          <button class="btn btn-gold" id="btn-gen-sync-code">📤 生成并复制同步口令</button>
          <textarea class="sync-textarea" id="sync-code-input" placeholder="把其他设备生成的 LHB-SYNC:... 口令（或备份 JSON）粘贴到这里…"></textarea>
          <button class="btn" id="btn-import-sync-code">📥 导入同步口令</button>
        </div>
      </div>
    `;
  }

  function addCustomSeatDialog() {
    const pattern = window.prompt('输入营业部完整名称，或关键字（若用正则请加前缀 re:）：\n例如：国泰海通证券股份有限公司上海某路证券营业部');
    if (!pattern || !pattern.trim()) return;
    const name = window.prompt('显示名称（如：新游资某路 / 量化马甲）：');
    if (!name || !name.trim()) return;
    const catIn = window.prompt('分类：1=一线游资, 2=活跃游资, 3=一日游, 4=量化, 5=机构, 6=拉萨散户', '2');
    const cmap = { '1': 'top_youzi', '2': 'active_youzi', '3': 'oneday_youzi', '4': 'quant', '5': 'institution', '6': 'retail_lasa' };
    const cat = cmap[(catIn || '').trim()] || 'active_youzi';
    STATE.customSeats[pattern.trim()] = {
      trader_name: name.trim(),
      category: cat,
      style_tags: ['自定义映射'],
      overnight_bias: E.defaultBiasForCategory(cat),
    };
    writeLS(LS_KEYS.CUSTOM_SEATS, STATE.customSeats);
    reapplyAllOverrides();
    renderAllActive();
    renderSettingsDrawer();
    showToast('已保存自定义映射并重算');
  }

  /* -------------------- EVENT DELEGATION -------------------- */
  function bindEvents() {
    // WeChat banner close
    document.getElementById('btn-close-wx')?.addEventListener('click', () => {
      document.getElementById('wx-banner')?.classList.remove('show');
    });

    // Tabs
    document.querySelectorAll('.dtab-btn, .bnav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Date navigation
    document.getElementById('date-select').addEventListener('change', (e) => switchDate(e.target.value));
    document.getElementById('btn-prev-date').addEventListener('click', () => {
      const days = STATE.manifest?.days || [];
      const idx = days.findIndex((d) => d.date === STATE.currentDate);
      if (idx > 0) switchDate(days[idx - 1].date);
    });
    document.getElementById('btn-next-date').addEventListener('click', () => {
      const days = STATE.manifest?.days || [];
      const idx = days.findIndex((d) => d.date === STATE.currentDate);
      if (idx >= 0 && idx < days.length - 1) switchDate(days[idx + 1].date);
    });

    // Top bar actions
    document.getElementById('btn-open-plan').addEventListener('click', openPlanDrawer);
    document.getElementById('btn-open-install')?.addEventListener('click', openInstallDrawer);
    document.getElementById('btn-open-settings').addEventListener('click', openSettingsDrawer);
    document.getElementById('btn-refresh').addEventListener('click', async () => {
      showToast('正在刷新最新数据快照…');
      await initData(true);
      try {
        const probe = await E.probeRealtimeMarket();
        showToast(`已刷新至最新数据（今日实时涨停参考 ${probe.ztCount} 家）`);
      } catch (e) {
        showToast('已刷新仓库最新盘后数据');
      }
    });

    // Close drawers + swipe down on header/handle to dismiss on mobile
    document.querySelectorAll('.drawer-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) bd.classList.remove('open');
      });
      const panel = bd.querySelector('.drawer-panel');
      const handle = bd.querySelector('.sheet-handle');
      const head = bd.querySelector('.drawer-head');
      [handle, head].forEach((zone) => {
        if (!zone || !panel) return;
        let startY = null;
        zone.addEventListener('touchstart', (e) => {
          if (window.innerWidth > 640 || !e.touches || !e.touches.length) return;
          startY = e.touches[0].clientY;
        }, { passive: true });
        zone.addEventListener('touchend', (e) => {
          if (startY == null || !e.changedTouches || !e.changedTouches.length) return;
          const dy = e.changedTouches[0].clientY - startY;
          startY = null;
          if (dy > 60) bd.classList.remove('open');
        }, { passive: true });
      });
    });
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById(btn.dataset.close)?.classList.remove('open');
      });
    });

    // Tab 1 controls
    document.getElementById('lhb-search').addEventListener('input', (e) => {
      STATE.lhbSearch = e.target.value;
      renderLhbTab();
    });
    document.getElementById('lhb-sort').addEventListener('change', (e) => {
      STATE.lhbSort = e.target.value;
      renderLhbTab();
    });

    // Tab 2 controls
    document.getElementById('sector-sub-seg').addEventListener('click', (e) => {
      const b = e.target.closest('[data-sub]');
      if (!b) return;
      STATE.sectorSub = b.dataset.sub;
      renderSectorsTab();
    });

    // Tab 3 controls
    document.getElementById('trader-search').addEventListener('input', (e) => {
      STATE.traderSearch = e.target.value;
      renderTradersTab();
    });
    document.getElementById('trader-sort').addEventListener('change', (e) => {
      STATE.traderSort = e.target.value;
      renderTradersTab();
    });
    document.getElementById('btn-add-custom-seat').addEventListener('click', addCustomSeatDialog);

    // Global delegated clicks
    document.body.addEventListener('click', async (e) => {
      const swDate = e.target.closest('[data-switch-date]');
      if (swDate) {
        switchDate(swDate.dataset.switchDate);
        return;
      }
      if (e.target.closest('#btn-drill-jump')) {
        document.getElementById('drill-answer-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      if (e.target.closest('#btn-set-open-install')) {
        document.getElementById('settings-drawer')?.classList.remove('open');
        openInstallDrawer();
        return;
      }
      if (e.target.closest('#btn-copy-app-url')) {
        await copyText(APP_LIVE_URL, '已复制手机访问网址');
        return;
      }
      if (e.target.closest('#btn-native-install')) {
        if (!STATE.deferredPrompt) {
          showToast('请按下方步骤通过浏览器菜单添加');
          return;
        }
        STATE.deferredPrompt.prompt();
        const choice = await STATE.deferredPrompt.userChoice;
        STATE.deferredPrompt = null;
        if (choice && choice.outcome === 'accepted') {
          showToast('已发起安装到手机桌面');
          document.getElementById('btn-open-install')?.style.setProperty('display', 'none');
        }
        renderInstallDrawer();
        return;
      }
      if (e.target.closest('#btn-gen-sync-code')) {
        const code = encodeSyncCode();
        const ta = document.getElementById('sync-code-input');
        if (ta) ta.value = code;
        await copyText(code, '已生成并复制同步口令，发到另一台设备导入即可');
        return;
      }
      if (e.target.closest('#btn-import-sync-code')) {
        const ta = document.getElementById('sync-code-input');
        if (importSyncCode(ta ? ta.value : '')) {
          renderInstallDrawer();
        }
        return;
      }
      const fChip = e.target.closest('[data-lhb-filter]');
      if (fChip) {
        STATE.lhbFilter = fChip.dataset.lhbFilter;
        renderLhbTab();
        return;
      }
      const tChip = e.target.closest('[data-trader-cat]');
      if (tChip) {
        STATE.traderCat = tChip.dataset.traderCat;
        renderTradersTab();
        return;
      }
      const dChip = e.target.closest('[data-drill-cat]');
      if (dChip) {
        STATE.drillCat = dChip.dataset.drillCat;
        pickNextDrillCase();
        renderDrillTab();
        return;
      }
      const pb = e.target.closest('[data-pred-bucket]');
      if (pb && !STATE.drillRevealed) {
        STATE.drillPredBucket = pb.dataset.predBucket;
        renderDrillTab();
        return;
      }
      const pa = e.target.closest('[data-pred-action]');
      if (pa && !STATE.drillRevealed) {
        STATE.drillPredAction = pa.dataset.predAction;
        renderDrillTab();
        return;
      }
      if (e.target.closest('#btn-drill-submit')) {
        submitDrillAnswer();
        return;
      }
      if (e.target.closest('#btn-drill-next')) {
        pickNextDrillCase();
        renderDrillTab();
        return;
      }
      const stockCard = e.target.closest('[data-open-stock]');
      if (stockCard) {
        openStockDrawer(stockCard.dataset.openStock);
        return;
      }
      const traderCard = e.target.closest('[data-open-trader]');
      if (traderCard) {
        openTraderDrawer(traderCard.dataset.openTrader);
        return;
      }
      const sdListBtn = e.target.closest('[data-sd-list]');
      if (sdListBtn) {
        const doc = STATE.dailyCache[STATE.currentDate];
        const item = doc && (doc.lhb || []).find((x) => x.code === STATE.activeStockCode);
        if (item) {
          STATE.activeStockListType = sdListBtn.dataset.sdList;
          renderStockDrawerContent(item, doc);
          requestAnimationFrame(() => {
            const cv = document.getElementById('sd-kline-cv');
            if (cv && item.kline && item.kline.bars?.length) C.drawMiniKline(cv, item.kline, { blind: false });
          });
        }
        return;
      }
      const editSeat = e.target.closest('[data-edit-seat]');
      if (editSeat) {
        promptEditSeatTag(editSeat.dataset.editSeat);
        return;
      }
      if (e.target.closest('#btn-sd-plan')) {
        const doc = STATE.dailyCache[STATE.currentDate];
        if (doc && STATE.activeStockCode) {
          togglePlanbook(STATE.activeStockCode, doc);
          const item = (doc.lhb || []).find((x) => x.code === STATE.activeStockCode);
          if (item) renderStockDrawerContent(item, doc);
          renderLhbTab();
        }
        return;
      }
      if (e.target.closest('#btn-sd-ai')) {
        const box = document.getElementById('sd-ai-box');
        const doc = STATE.dailyCache[STATE.currentDate];
        const item = doc && (doc.lhb || []).find((x) => x.code === STATE.activeStockCode);
        if (!box || !item) return;
        box.className = 'ai-output';
        box.textContent = '正在请求 AI 生成深度复盘…';
        try {
          const text = await E.callAiReview(item, doc, STATE.aiConfig);
          box.textContent = text;
        } catch (err) {
          box.textContent = '调用失败：' + (err.message || err);
        }
        return;
      }
      const saveNote = e.target.closest('#btn-save-trader-note');
      if (saveNote) {
        const tid = saveNote.dataset.tid;
        const val = document.getElementById('td-note-input')?.value || '';
        if (val.trim()) STATE.traderNotes[tid] = val.trim();
        else delete STATE.traderNotes[tid];
        writeLS(LS_KEYS.TRADER_NOTES, STATE.traderNotes);
        showToast('已保存游资认知笔记');
        renderTradersTab();
        return;
      }
      const jumpTrade = e.target.closest('[data-jump-trade]');
      if (jumpTrade) {
        const [dt, code] = jumpTrade.dataset.jumpTrade.split('|');
        document.getElementById('trader-drawer').classList.remove('open');
        document.getElementById('plan-drawer').classList.remove('open');
        await switchDate(dt);
        switchTab('lhb');
        openStockDrawer(code);
        return;
      }
      const delPlan = e.target.closest('[data-del-plan]');
      if (delPlan) {
        STATE.planbook.splice(Number(delPlan.dataset.delPlan), 1);
        writeLS(LS_KEYS.PLANBOOK, STATE.planbook);
        updatePlanBadge();
        renderPlanDrawer();
        renderLhbTab();
        return;
      }
      if (e.target.closest('#btn-set-add-seat')) {
        addCustomSeatDialog();
        return;
      }
      const delCustom = e.target.closest('[data-del-custom]');
      if (delCustom) {
        delete STATE.customSeats[delCustom.dataset.delCustom];
        writeLS(LS_KEYS.CUSTOM_SEATS, STATE.customSeats);
        reapplyAllOverrides();
        renderSettingsDrawer();
        renderAllActive();
        showToast('已删除自定义规则');
        return;
      }
      if (e.target.closest('#btn-save-ai')) {
        STATE.aiConfig = {
          baseUrl: document.getElementById('ai-base-url').value.trim() || 'https://api.openai.com/v1',
          model: document.getElementById('ai-model').value.trim() || 'gpt-4o-mini',
          apiKey: document.getElementById('ai-api-key').value.trim(),
        };
        writeLS(LS_KEYS.AI_CONFIG, STATE.aiConfig);
        showToast('已保存 AI 接口配置');
        return;
      }
      if (e.target.closest('#btn-export-backup')) {
        const payload = {
          exported_at: new Date().toISOString(),
          customSeats: STATE.customSeats,
          planbook: STATE.planbook,
          traderNotes: STATE.traderNotes,
          drillStats: STATE.drillStats,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `lhb-backup-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
        showToast('已导出 JSON 备份');
        return;
      }
      if (e.target.closest('#btn-reset-drill')) {
        if (!window.confirm('确定清空盲测训练战绩统计？')) return;
        STATE.drillStats = { total: 0, bucketOk: 0, actionOk: 0, streak: 0, bestStreak: 0, byCat: {} };
        writeLS(LS_KEYS.DRILL_STATS, STATE.drillStats);
        renderDrillTab();
        showToast('已重置盲测战绩');
      }
    });

    // Planbook note auto-save & backup import
    document.body.addEventListener('change', (e) => {
      if (e.target.dataset && e.target.dataset.planNote != null) {
        const idx = Number(e.target.dataset.planNote);
        if (STATE.planbook[idx]) {
          STATE.planbook[idx].note = e.target.value;
          writeLS(LS_KEYS.PLANBOOK, STATE.planbook);
        }
        return;
      }
      if (e.target.id === 'input-import-backup') {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const obj = JSON.parse(String(reader.result));
            if (obj.customSeats) { STATE.customSeats = obj.customSeats; writeLS(LS_KEYS.CUSTOM_SEATS, obj.customSeats); }
            if (obj.planbook) { STATE.planbook = obj.planbook; writeLS(LS_KEYS.PLANBOOK, obj.planbook); }
            if (obj.traderNotes) { STATE.traderNotes = obj.traderNotes; writeLS(LS_KEYS.TRADER_NOTES, obj.traderNotes); }
            if (obj.drillStats) { STATE.drillStats = obj.drillStats; writeLS(LS_KEYS.DRILL_STATS, obj.drillStats); }
            reapplyAllOverrides();
            updatePlanBadge();
            renderSettingsDrawer();
            renderAllActive();
            showToast('备份导入成功');
          } catch (err) {
            showToast('备份文件格式有误');
          }
        };
        reader.readAsText(file);
      }
    });

    // Re-render responsive canvas charts on resize
    let rTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(rTimer);
      rTimer = setTimeout(() => {
        if (STATE.activeTab === 'sectors') {
          const cv = document.getElementById('market-trend-cv');
          if (cv && STATE.manifest?.days?.length) C.drawMarketTrendChart(cv, STATE.manifest.days, STATE.currentDate, (d) => switchDate(d));
        }
        if (STATE.activeTab === 'drill' && STATE.drillCurrent) {
          const cv = document.getElementById('drill-kline-cv');
          if (cv) C.drawMiniKline(cv, STATE.drillCurrent.kline, { blind: !STATE.drillRevealed });
        }
        if (document.getElementById('stock-drawer').classList.contains('open') && STATE.activeStockCode) {
          const doc = STATE.dailyCache[STATE.currentDate];
          const item = doc && (doc.lhb || []).find((x) => x.code === STATE.activeStockCode);
          const cv = document.getElementById('sd-kline-cv');
          if (cv && item?.kline) C.drawMiniKline(cv, item.kline, { blind: false });
        }
      }, 150);
    });
  }

  /* -------------------- BOOT -------------------- */
  document.addEventListener('DOMContentLoaded', () => {
    loadPersisted();
    bindEvents();

    // Detect standalone PWA mode & hide redundant install button
    if (isStandaloneMode()) {
      document.getElementById('btn-open-install')?.style.setProperty('display', 'none');
    }
    // Show subtle guidance banner inside WeChat in-app browser
    if (/MicroMessenger/i.test(navigator.userAgent)) {
      document.getElementById('wx-banner')?.classList.add('show');
    }
    // Capture native Android/Chrome install prompt
    window.addEventListener('beforeinstallprompt', (ev) => {
      ev.preventDefault();
      STATE.deferredPrompt = ev;
      if (document.getElementById('install-drawer')?.classList.contains('open')) {
        renderInstallDrawer();
      }
    });
    window.addEventListener('appinstalled', () => {
      STATE.deferredPrompt = null;
      document.getElementById('btn-open-install')?.style.setProperty('display', 'none');
      showToast('已成功添加到手机桌面');
    });

    initData(false);
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  });
})();

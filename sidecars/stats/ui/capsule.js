// Composer footer capsule + upward popover running inside CDP Isolated World + Shadow DOM.
// Level 1 (compact inline pill beside "Local permissions"): Avg Speed + Cache Hit Rate.
// Level 2 (click to expand upward): Full 7-metric dashboard, per-model table, SVG trends,
//         request log with peak-call jump, API pricing editor, and upgrade-resilient anchor settings.
(() => {
  if (window.__agyRequestStatsMounted) return;
  window.__agyRequestStatsMounted = true;

  const HOST_ID = 'agy-request-stats-capsule-host';
  const POPOVER_ID = 'agy-request-stats-popover-host';

  let state = null;
  let isOpen = false;
  let activeTab = 'models';
  let highlightKey = null;
  let currentFilter = { conversationScope: 'current', range: 'all', scope: 'all', model: 'all', sort: 'time_desc' };
  let requestSeq = 1;
  let mountMode = 'none'; // 'inline' | 'fallback_float' | 'none'
  let anchorHost = null;
  let anchorShadow = null;
  let popoverHost = null;
  let popoverShadow = null;
  let observer = null;
  let recheckTimer = null;

  const esc = str => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  function fmtInt(n) {
    if (n == null || !Number.isFinite(n)) return '—';
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
    return Math.round(n).toLocaleString();
  }

  function fmtPct(r) {
    if (r == null || !Number.isFinite(r)) return '—';
    return (r * 100).toFixed(1) + '%';
  }

  function fmtUsd(v) {
    if (v == null || !Number.isFinite(v)) return '$0.00';
    if (v === 0) return '$0.00';
    if (v < 0.01) return '$' + v.toFixed(4);
    if (v < 1) return '$' + v.toFixed(3);
    return '$' + v.toFixed(2);
  }

  function fmtSec(s) {
    if (s == null || !Number.isFinite(s)) return '—';
    return s < 10 ? s.toFixed(2) + 's' : s.toFixed(1) + 's';
  }

  function fmtSpeed(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    return v >= 100 ? Math.round(v) + ' tok/s' : v.toFixed(1) + ' tok/s';
  }

  function fmtTime(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function detectDarkTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
      const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      return lum < 0.5;
    } catch {
      return true;
    }
  }

  function sendToSidecar(msg) {
    try {
      if (typeof window.__agyRequestStatsSend === 'function') {
        window.__agyRequestStatsSend(JSON.stringify({ requestId: requestSeq++, ...msg }));
      }
    } catch { /* ignore */ }
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // Upgrade-resilient 3-level anchor finder:
  //   L1: Custom CSS selector (if set) or button matching "Local permissions" / keywords in bottom half
  //   L2: Toolbar row directly beneath / inside the visible composer input container
  //   L3: Gentle floating pill at bottom-right corner (if enabled)
  function findAnchorTarget() {
    const cfg = state?.settings || {};
    if (cfg.capsuleCustomSelector) {
      try {
        const customEl = document.querySelector(cfg.capsuleCustomSelector);
        if (customEl && isVisible(customEl)) {
          return { mode: 'after', ref: customEl };
        }
      } catch { /* invalid selector */ }
    }

    const keywords = (cfg.capsuleAnchorKeywords && cfg.capsuleAnchorKeywords.length
      ? cfg.capsuleAnchorKeywords
      : ['Local permissions', '本地权限', 'Permissions']
    ).map(k => k.toLowerCase());

    const vh = window.innerHeight || 800;
    const candidates = document.querySelectorAll('button, [role="button"], [role="combobox"], a');
    let bestBtn = null;
    let bestBottom = -1;

    for (const el of candidates) {
      if (el.id === HOST_ID || el.closest(`#${HOST_ID}`)) continue;
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top < vh * 0.45) continue; // composer footer lives in lower half
      const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
      if (!text || text.length > 64) continue;
      if (keywords.some(kw => text.includes(kw))) {
        if (rect.bottom > bestBottom) {
          bestBottom = rect.bottom;
          bestBtn = el;
        }
      }
    }

    if (bestBtn && bestBtn.parentElement) {
      return { mode: 'after', ref: bestBtn };
    }

    // L2: Locate visible composer input near bottom and find a nearby flex action bar.
    const inputs = document.querySelectorAll('textarea, [contenteditable="true"]');
    let composerInput = null;
    let inputBottom = -1;
    for (const inp of inputs) {
      if (!isVisible(inp)) continue;
      const rect = inp.getBoundingClientRect();
      if (rect.width >= 180 && rect.bottom > vh * 0.5 && rect.bottom > inputBottom) {
        inputBottom = rect.bottom;
        composerInput = inp;
      }
    }

    if (composerInput) {
      let box = composerInput.parentElement;
      for (let depth = 0; depth < 6 && box; depth += 1) {
        const btns = [...box.querySelectorAll('button, [role="button"]')].filter(b => isVisible(b) && b.getBoundingClientRect().top >= composerInput.getBoundingClientRect().top);
        if (btns.length >= 2) {
          const leftMost = btns.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0];
          if (leftMost?.parentElement) {
            return { mode: 'after', ref: leftMost };
          }
        }
        box = box.parentElement;
      }
    }

    if (cfg.capsuleFallbackFloat !== false) {
      return { mode: 'float', ref: document.body };
    }
    return null;
  }

  function ensureHosts() {
    if (!anchorHost) {
      anchorHost = document.createElement('span');
      anchorHost.id = HOST_ID;
      anchorHost.style.cssText = 'display:inline-flex;align-items:center;vertical-align:middle;';
      anchorShadow = anchorHost.attachShadow({ mode: 'open' });
    }
    if (!popoverHost) {
      popoverHost = document.createElement('div');
      popoverHost.id = POPOVER_ID;
      popoverHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
      popoverShadow = popoverHost.attachShadow({ mode: 'open' });
    }
    if (!document.body.contains(popoverHost)) {
      document.body.appendChild(popoverHost);
    }

    const target = findAnchorTarget();
    if (!target) {
      if (anchorHost.isConnected) anchorHost.remove();
      mountMode = 'none';
      return;
    }

    const prevMode = mountMode;
    if (target.mode === 'after' && target.ref?.parentElement) {
      if (anchorHost.previousSibling !== target.ref || anchorHost.parentElement !== target.ref.parentElement) {
        anchorHost.style.cssText = 'display:inline-flex;align-items:center;margin-left:6px;vertical-align:middle;flex-shrink:0;';
        target.ref.parentElement.insertBefore(anchorHost, target.ref.nextSibling);
      }
      mountMode = 'inline';
    } else if (target.mode === 'float') {
      if (anchorHost.parentElement !== document.body || mountMode !== 'fallback_float') {
        anchorHost.style.cssText = 'position:fixed;right:18px;bottom:14px;z-index:2147483644;display:inline-flex;align-items:center;';
        document.body.appendChild(anchorHost);
      }
      mountMode = 'fallback_float';
    }
    if (mountMode !== prevMode && mountMode !== 'none') {
      sendToSidecar({ type: 'mounted', mountMode });
    }
  }

  function renderPill() {
    if (!anchorShadow) return;
    const dark = detectDarkTheme();
    const s = state?.summary;
    const speedText = fmtSpeed(s?.speed?.avgTokPerSec);
    const cacheText = fmtPct(s?.cache?.hitRate);
    const rangeTag = state?.effectiveConversationScope === 'all' && state?.conversationScope === 'current'
      ? '全部今日'
      : '';
    const tooltip = s
      ? `点击向上展开完整统计 | 请求 ${s.requests.total} | 费用 ${fmtUsd(s.cost.totalUsd)} | 首字 ${fmtSec(s.ttft.avgSec)} | 峰值 ${fmtSpeed(s.peakSpeed.tokPerSec)}`
      : 'AGY 模型请求统计（点击展开）';

    anchorShadow.innerHTML = `
      <style>
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          height: 24px;
          padding: 0 9px;
          border-radius: 999px;
          border: 1px solid ${dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.14)'};
          background: ${dark ? 'rgba(255,255,255,0.05)' : 'rgba(15,23,42,0.04)'};
          color: ${dark ? '#d4d8e2' : '#334155'};
          font: 500 11.5px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
          cursor: pointer;
          user-select: none;
          white-space: nowrap;
          transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
        }
        .pill:hover, .pill.open {
          background: ${dark ? 'rgba(56,189,248,0.14)' : 'rgba(37,99,235,0.10)'};
          border-color: ${dark ? 'rgba(56,189,248,0.45)' : 'rgba(37,99,235,0.38)'};
          color: ${dark ? '#f8fafc' : '#0f172a'};
        }
        .dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: ${s?.requests?.total ? '#10b981' : '#94a3b8'};
          flex-shrink: 0;
        }
        .val { font-variant-numeric: tabular-nums; font-weight: 600; }
        .sep { opacity: 0.4; }
        .tag {
          font-size: 10px;
          padding: 1px 4px;
          border-radius: 4px;
          background: ${dark ? 'rgba(255,255,255,0.1)' : 'rgba(15,23,42,0.08)'};
          opacity: 0.85;
        }
        .chev { font-size: 9px; opacity: 0.7; transform: ${isOpen ? 'rotate(180deg)' : 'none'}; transition: transform 0.15s ease; }
      </style>
      <button class="pill ${isOpen ? 'open' : ''}" type="button" title="${esc(tooltip)}">
        <span class="dot"></span>
        <span>均速 <span class="val">${esc(speedText)}</span></span>
        <span class="sep">·</span>
        <span>缓存 <span class="val">${esc(cacheText)}</span></span>
        ${rangeTag ? `<span class="tag">${esc(rangeTag)}</span>` : ''}
        <span class="chev">▲</span>
      </button>
    `;

    const btn = anchorShadow.querySelector('.pill');
    if (btn) {
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        isOpen = !isOpen;
        if (isOpen) {
          sendToSidecar({ type: 'query', ...currentFilter });
        }
        renderPill();
        renderPopover();
      });
    }
  }

  function getLocalDayKey(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }

  function fmtMonthDay(ms) {
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  const MODEL_PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#a855f7', '#ec4899', '#06b6d4', '#f97316', '#84cc16'];
  const OTHER_MODEL_COLOR = '#64748b';
  const OTHER_MODEL_ID = '__other__';

  function buildCapsuleModelMeta(series, maxNamed = 5) {
    const totals = new Map();
    for (const bucket of series || []) {
      const byModel = bucket?.byModel;
      if (!byModel || typeof byModel !== 'object') continue;
      for (const [name, st] of Object.entries(byModel)) {
        const tok = (st.inputTokens || 0) + (st.cacheReadTokens || 0) + (st.outputTokens || 0);
        let agg = totals.get(name);
        if (!agg) {
          agg = { name, tokens: 0, requests: 0 };
          totals.set(name, agg);
        }
        agg.tokens += tok;
        agg.requests += st.requests || 0;
      }
    }
    const ranked = [...totals.values()].sort(
      (a, b) => b.tokens - a.tokens || b.requests - a.requests || a.name.localeCompare(b.name),
    );
    const colorMap = new Map();
    ranked.forEach((entry, idx) => {
      colorMap.set(entry.name, idx < maxNamed ? MODEL_PALETTE[idx % MODEL_PALETTE.length] : OTHER_MODEL_COLOR);
    });
    const named = ranked.slice(0, maxNamed);
    const rest = ranked.slice(maxNamed);
    const items = named.map(entry => ({
      id: entry.name,
      label: entry.name,
      color: colorMap.get(entry.name) || MODEL_PALETTE[0],
      members: [entry.name],
    }));
    if (rest.length) {
      items.push({
        id: OTHER_MODEL_ID,
        label: '其他',
        color: OTHER_MODEL_COLOR,
        members: rest.map(r => r.name),
      });
    }
    const colorOf = name => colorMap.get(name) || OTHER_MODEL_COLOR;
    const tokensForItem = (bucket, item) => {
      const byModel = bucket?.byModel || {};
      let sum = 0;
      for (const member of item.members) {
        const st = byModel[member];
        if (!st) continue;
        sum += (st.inputTokens || 0) + (st.cacheReadTokens || 0) + (st.outputTokens || 0);
      }
      return sum;
    };
    return { items, colorOf, tokensForItem };
  }

  function formatTrendTooltipHtml(d, isHour, opts = {}) {
    const dt = new Date(d.bucketMs);
    const title = isHour
      ? `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:00`
      : `${dt.getMonth() + 1}/${dt.getDate()}`;
    if (opts.useModelMode) {
      const modelMeta = opts.modelMeta || buildCapsuleModelMeta([d], 5);
      const rawEntries = Object.entries(d.byModel || {})
        .map(([name, st]) => ({
          name,
          val: (st.inputTokens || 0) + (st.cacheReadTokens || 0) + (st.outputTokens || 0),
        }))
        .filter(e => e.val > 0)
        .sort((a, b) => b.val - a.val || a.name.localeCompare(b.name));
      const totalTok = rawEntries.reduce((sum, e) => sum + e.val, 0);
      const topEntries = rawEntries.slice(0, 3);
      const restEntries = rawEntries.slice(3);
      const rows = topEntries.map(e => ({ label: e.name, color: modelMeta.colorOf(e.name), val: e.val }));
      if (restEntries.length) {
        rows.push({
          label: `其他 ${restEntries.length} 个模型`,
          color: OTHER_MODEL_COLOR,
          val: restEntries.reduce((sum, e) => sum + e.val, 0),
        });
      }
      const rowsHtml = rows.length
        ? rows.map(r => {
            const pct = totalTok > 0 ? Math.round((r.val / totalTok) * 100) : 0;
            return `
              <div class="trend-tip-row">
                <span class="trend-tip-lbl">
                  <i class="trend-tip-dot" style="background:${r.color}"></i>
                  <span class="trend-tip-name">${esc(r.label)}</span>
                </span>
                <span class="trend-tip-val">${esc(fmtInt(r.val))}<span class="trend-tip-pct">${pct}%</span></span>
              </div>
            `;
          }).join('')
        : '<div class="trend-tip-row"><span class="trend-tip-lbl">该时段无请求</span></div>';
      return `
        <div class="trend-tip-title">${esc(title)}</div>
        <div class="trend-tip-row"><span class="trend-tip-lbl">总 Tokens</span><span class="trend-tip-val">${esc(fmtInt(totalTok))}</span></div>
        <div class="trend-tip-sep"></div>
        ${rowsHtml}
        <div class="trend-tip-sep"></div>
        <div class="trend-tip-row"><span class="trend-tip-lbl">费用</span><span class="trend-tip-val">${esc(fmtUsd(d.costUsd))}</span></div>
      `;
    }
    return `
      <div class="trend-tip-title">${esc(title)}</div>
      <div class="trend-tip-row"><span class="trend-tip-lbl">请求</span><span class="trend-tip-val">${esc(d.requests)}</span></div>
      <div class="trend-tip-row"><span class="trend-tip-lbl"><i class="trend-tip-dot" style="background:#3b82f6"></i>未缓存输入</span><span class="trend-tip-val">${esc(fmtInt(d.inputTokens))}</span></div>
      <div class="trend-tip-row"><span class="trend-tip-lbl"><i class="trend-tip-dot" style="background:#10b981"></i>缓存读取</span><span class="trend-tip-val">${esc(fmtInt(d.cacheReadTokens))}</span></div>
      <div class="trend-tip-row"><span class="trend-tip-lbl"><i class="trend-tip-dot" style="background:#f59e0b"></i>输出 Tokens</span><span class="trend-tip-val">${esc(fmtInt(d.outputTokens))}</span></div>
      <div class="trend-tip-sep"></div>
      <div class="trend-tip-row"><span class="trend-tip-lbl">费用 (API)</span><span class="trend-tip-val">${esc(fmtUsd(d.costUsd))}</span></div>
      <div class="trend-tip-row"><span class="trend-tip-lbl">平均速度</span><span class="trend-tip-val">${esc(fmtSpeed(d.avgSpeed))}</span></div>
    `;
  }

  function bindTrendTooltip(container, series, tipOpts = {}) {
    const wrap = container?.querySelector('.trend-wrap');
    const tip = container?.querySelector('.trend-tip');
    if (!wrap || !tip || !series?.length) return;
    const isHour = (series[0]?.granularity || 'day') === 'hour';
    let activeIdx = -1;
    let activeSlot = null;

    const hide = () => {
      tip.classList.remove('visible');
      if (activeSlot) {
        activeSlot.classList.remove('is-hover');
        activeSlot = null;
      }
      activeIdx = -1;
    };

    wrap.addEventListener('mousemove', e => {
      const slot = e.target?.closest?.('[data-slot-idx]');
      if (!slot || !wrap.contains(slot)) {
        hide();
        return;
      }
      const idx = Number(slot.getAttribute('data-slot-idx'));
      const item = series[idx];
      if (!Number.isInteger(idx) || !item) {
        hide();
        return;
      }
      if (idx !== activeIdx) {
        if (activeSlot) activeSlot.classList.remove('is-hover');
        activeSlot = slot;
        activeSlot.classList.add('is-hover');
        activeIdx = idx;
        tip.innerHTML = formatTrendTooltipHtml(item, isHour, tipOpts);
      }
      tip.classList.add('visible');

      const wrapRect = wrap.getBoundingClientRect();
      const tipW = tip.offsetWidth;
      const tipH = tip.offsetHeight;
      const mx = e.clientX - wrapRect.left;
      const my = e.clientY - wrapRect.top;

      let left = mx + 12;
      if (left + tipW > wrapRect.width - 6) left = mx - tipW - 12;
      left = Math.max(6, Math.min(Math.max(6, wrapRect.width - tipW - 6), left));

      let top = my - tipH / 2;
      top = Math.max(4, Math.min(Math.max(4, wrapRect.height - tipH - 4), top));

      tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    });

    wrap.addEventListener('mouseleave', hide);
  }

  function renderTrendSvg(series, dark, trendOpts = {}) {
    if (!series || !series.length) {
      return '<div class="empty">当前时间范围暂无趋势样本</div>';
    }
    const useModelMode = Boolean(trendOpts.useModelMode);
    const modelMeta = trendOpts.modelMeta || buildCapsuleModelMeta(series, 5);
    const stackItems = [...modelMeta.items].reverse();
    const granularity = series[0]?.granularity || 'day';
    const isHour = granularity === 'hour';
    const dayBoundaries = [];
    if (isHour && series.length > 1) {
      let prevKey = getLocalDayKey(series[0].bucketMs);
      for (let i = 1; i < series.length; i += 1) {
        const curKey = getLocalDayKey(series[i].bucketMs);
        if (curKey !== prevKey) {
          dayBoundaries.push({
            index: i,
            prevDate: fmtMonthDay(series[i - 1].bucketMs),
            nextDate: fmtMonthDay(series[i].bucketMs),
          });
          prevKey = curKey;
        }
      }
    }
    const hasDaySplit = dayBoundaries.length > 0;
    const boundarySet = new Set(dayBoundaries.map(b => b.index));

    const w = 460;
    const h = hasDaySplit ? 158 : 148;
    const padL = 38;
    const padR = hasDaySplit ? 26 : 12;
    const padT = hasDaySplit ? 24 : 14;
    const padB = 24;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const maxTok = Math.max(1, ...series.map(d => d.inputTokens + d.cacheReadTokens + d.outputTokens));
    const barGap = 4;
    const barW = Math.max(6, Math.min(28, (plotW / series.length) - barGap));
    const step = plotW / series.length;
    const mutedColor = dark ? '#94a3b8' : '#64748b';
    const dateColor = dark ? '#cbd5e1' : '#334155';

    const labelW = isHour ? 22 : 28;
    const getTickSpan = idx => {
      const cx = idx === 0 ? padL : idx === series.length - 1 ? w - padR : padL + (idx + 0.5) * step;
      if (idx === 0) return { left: cx, right: cx + labelW };
      if (idx === series.length - 1) return { left: cx - labelW, right: cx };
      return { left: cx - labelW / 2, right: cx + labelW / 2 };
    };
    const tickSet = new Set([0, series.length - 1]);
    const tryAddTick = (idx, minGap) => {
      if (tickSet.has(idx)) return true;
      const span = getTickSpan(idx);
      for (const existing of tickSet) {
        const ex = getTickSpan(existing);
        if (!(span.right + minGap <= ex.left || ex.right + minGap <= span.left)) return false;
      }
      tickSet.add(idx);
      return true;
    };
    for (const b of dayBoundaries) {
      tryAddTick(b.index, 4);
    }
    const targetXTicks = isHour ? 6 : Math.min(series.length - 1, 5);
    if (series.length > 2) {
      for (let k = 1; k < targetXTicks; k += 1) {
        tryAddTick(Math.round((k * (series.length - 1)) / targetXTicks), 10);
      }
    }

    const daySplitMarks = dayBoundaries.map((b, bIdx) => {
      const bx = padL + b.index * step;
      return `
        <g class="day-boundary">
          <line x1="${bx.toFixed(1)}" y1="5" x2="${bx.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" stroke="${mutedColor}" stroke-width="1" stroke-dasharray="3 3" opacity="0.45"/>
          ${bIdx === 0 ? `<text x="${(bx - 5).toFixed(1)}" y="13" text-anchor="end" font-size="9" font-weight="600" fill="${dateColor}">${esc(b.prevDate)}</text>` : ''}
          <text x="${(bx + 5).toFixed(1)}" y="13" text-anchor="start" font-size="9" font-weight="600" fill="${dateColor}">${esc(b.nextDate)}</text>
        </g>
      `;
    }).join('');

    const bars = series.map((d, idx) => {
      const x = padL + idx * step + (step - barW) / 2;
      let barShapes = '';
      if (useModelMode && stackItems.length) {
        let cursorY = padT + plotH;
        const segs = [];
        for (const item of stackItems) {
          const val = modelMeta.tokensForItem(d, item);
          if (val <= 0) continue;
          const segH = Math.max(1.5, (val / maxTok) * plotH);
          const y = cursorY - segH;
          segs.push({ y, h: segH, color: item.color });
          cursorY = y;
        }
        barShapes = segs.map((s, si) =>
          `<rect class="trend-bar" x="${x.toFixed(1)}" y="${s.y.toFixed(1)}" width="${barW.toFixed(1)}" height="${s.h.toFixed(1)}" fill="${s.color}" rx="${si === segs.length - 1 ? 1.5 : 0.5}"/>`,
        ).join('');
      } else {
        const hIn = (d.inputTokens / maxTok) * plotH;
        const hCache = (d.cacheReadTokens / maxTok) * plotH;
        const hOut = (d.outputTokens / maxTok) * plotH;
        const yOut = padT + plotH - hOut;
        const yCache = yOut - hCache;
        const yIn = yCache - hIn;
        barShapes = `
          <rect class="trend-bar" x="${x.toFixed(1)}" y="${yIn.toFixed(1)}" width="${barW.toFixed(1)}" height="${hIn.toFixed(1)}" fill="#3b82f6" rx="1"/>
          <rect class="trend-bar" x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCache.toFixed(1)}" fill="#10b981" rx="1"/>
          <rect class="trend-bar" x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${hOut.toFixed(1)}" fill="#f59e0b" rx="1"/>
        `;
      }
      const label = new Date(d.bucketMs);
      const xLabel = isHour
        ? `${String(label.getHours()).padStart(2, '0')}h`
        : `${label.getMonth() + 1}/${label.getDate()}`;
      const anchor = idx === 0 ? 'start' : idx === series.length - 1 ? 'end' : 'middle';
      const textX = idx === 0 ? padL : idx === series.length - 1 ? w - padR : x + barW / 2;
      const isMidnightTick = boundarySet.has(idx);
      return `
        <g class="trend-slot" data-slot-idx="${idx}">
          <rect class="trend-hover-bg" x="${(padL + idx * step + 1).toFixed(1)}" y="${padT}" width="${Math.max(2, step - 2).toFixed(1)}" height="${plotH}" rx="3" fill="${dark ? '#e2e8f0' : '#0f172a'}" opacity="0"/>
          ${barShapes}
          ${tickSet.has(idx) ? `<text x="${textX.toFixed(1)}" y="${h - 6}" text-anchor="${anchor}" font-size="9" ${isMidnightTick ? `font-weight="600" fill="${dateColor}"` : `fill="${mutedColor}"`}>${esc(xLabel)}</text>` : ''}
          <rect class="trend-hit" x="${(padL + idx * step).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${plotH}" fill="transparent"/>
        </g>
      `;
    }).join('');

    const legendHtml = useModelMode
      ? modelMeta.items.map(m => `<span class="legend-item" title="${esc(m.label)}"><i style="background:${m.color}"></i><span>${esc(m.label)}</span></span>`).join('')
      : `
        <span><i style="background:#3b82f6"></i>未缓存输入</span>
        <span><i style="background:#10b981"></i>缓存读取</span>
        <span><i style="background:#f59e0b"></i>输出 Tokens</span>
      `;

    return `
      <div class="legend">
        ${legendHtml}
      </div>
      <div class="trend-wrap">
        <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" style="display:block;">
          <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="${dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.12)'}"/>
          <text x="${padL - 4}" y="${padT + 8}" text-anchor="end" font-size="9" fill="${mutedColor}">${esc(fmtInt(maxTok))}</text>
          <text x="${padL - 4}" y="${padT + plotH}" text-anchor="end" font-size="9" fill="${mutedColor}">0</text>
          ${daySplitMarks}
          ${bars}
        </svg>
        <div class="trend-tip" role="tooltip"></div>
      </div>
    `;
  }

  function renderPopover() {
    if (!popoverShadow) return;
    if (!isOpen) {
      popoverShadow.innerHTML = '';
      return;
    }

    const dark = detectDarkTheme();
    const pillRect = anchorHost?.getBoundingClientRect() || {
      left: window.innerWidth - 520,
      top: window.innerHeight - 40,
      width: 180,
      height: 24,
    };
    const popWidth = Math.min(540, window.innerWidth - 24);
    const left = Math.max(12, Math.min(window.innerWidth - popWidth - 12, pillRect.left));
    const bottom = Math.max(12, window.innerHeight - pillRect.top + 8);
    const maxHeight = Math.max(260, Math.min(640, window.innerHeight - bottom - 16));

    const s = state?.summary;
    const byModel = state?.byModel || [];
    const calls = state?.recentCalls || [];
    const pricing = state?.pricing;
    const cfg = state?.settings || {};
    const status = state?.status || {};
    const peakCall = s?.peakSpeed?.peakCall;

    const capsuleSeries = state?.timeSeries || [];
    const capsuleModelMeta = buildCapsuleModelMeta(capsuleSeries, 5);
    const capsuleUseModelMode = currentFilter.model === 'all' && capsuleModelMeta.items.length > 0;
    const capsuleTrendOpts = { useModelMode: capsuleUseModelMode, modelMeta: capsuleModelMeta };

    const tabContent = (() => {
      if (activeTab === 'models') {
        if (!byModel.length) return '<div class="empty">当前筛选条件下暂无模型请求记录</div>';
        return `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>模型</th>
                  <th>次数</th>
                  <th>Tokens</th>
                  <th>缓存命中</th>
                  <th>费用</th>
                  <th>均首字</th>
                  <th>均速</th>
                  <th>峰值</th>
                </tr>
              </thead>
              <tbody>
                ${byModel.map(r => `
                  <tr>
                    <td class="model-cell" title="${esc(r.modelRaw || r.model)}">
                      ${esc(r.model)}
                      ${r.pricingSource === 'unpriced' ? '<span class="badge warn">未定价</span>' : ''}
                    </td>
                    <td>${r.requests}</td>
                    <td title="输入 ${fmtInt(r.inputTokens)} + 缓存 ${fmtInt(r.cacheReadTokens)} + 输出 ${fmtInt(r.outputTokens)}">${fmtInt(r.totalTokens)}</td>
                    <td>${fmtPct(r.cacheHitRate)}</td>
                    <td>${fmtUsd(r.costUsd)}</td>
                    <td>${fmtSec(r.avgTtftSec)}</td>
                    <td>${fmtSpeed(r.avgSpeed)}</td>
                    <td>${fmtSpeed(r.peakSpeed)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `;
      }

      if (activeTab === 'trends') {
        return renderTrendSvg(capsuleSeries, dark, capsuleTrendOpts);
      }

      if (activeTab === 'calls') {
        if (!calls.length) return '<div class="empty">当前筛选条件下暂无请求明细</div>';
        return `
          <div class="subbar">
            <span>共 ${state?.totalMatchedCalls || calls.length} 条（展示前 ${calls.length} 条）</span>
            <select class="mini-sel" data-action="sort">
              <option value="time_desc" ${currentFilter.sort === 'time_desc' ? 'selected' : ''}>按时间最新</option>
              <option value="speed_desc" ${currentFilter.sort === 'speed_desc' ? 'selected' : ''}>按速度最高</option>
              <option value="ttft_desc" ${currentFilter.sort === 'ttft_desc' ? 'selected' : ''}>按首字最慢</option>
              <option value="cost_desc" ${currentFilter.sort === 'cost_desc' ? 'selected' : ''}>按费用最高</option>
              <option value="tokens_desc" ${currentFilter.sort === 'tokens_desc' ? 'selected' : ''}>按 Tokens 最多</option>
            </select>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>模型</th>
                  <th>输入/缓存/输出</th>
                  <th>命中</th>
                  <th>费用</th>
                  <th>首字</th>
                  <th>速度</th>
                </tr>
              </thead>
              <tbody>
                ${calls.map(c => {
                  const key = `${c.cascadeId}:${c.callIndex}`;
                  const isHi = highlightKey && highlightKey === key;
                  const speedCell = c.speedFiltered
                    ? `<span class="badge" title="${esc(`流式耗时 ${fmtSec(c.streamSec)} / 输出 ${fmtInt(c.outputTokens)} tok 未达有效流式阈值（整包或工具调用突发），已排除出均速与峰值；原始值 ${fmtSpeed(c.rawSpeed)}`)}">突发(已过滤)</span>`
                    : fmtSpeed(c.speed);
                  return `
                    <tr class="${isHi ? 'hi-row' : ''}" data-call-key="${esc(key)}">
                      <td class="nowrap">${esc(fmtTime(c.timestampMs))}</td>
                      <td class="model-cell" title="${esc(c.conversationTitle || c.cascadeId)}">${esc(c.modelDisplay)}${c.isSubagent ? ' <span class="badge">子</span>' : ''}</td>
                      <td class="nowrap">${fmtInt(c.inputTokens)} / ${fmtInt(c.cacheReadTokens)} / ${fmtInt(c.outputTokens)}</td>
                      <td>${fmtPct(c.cacheHitRate)}</td>
                      <td>${fmtUsd(c.costUsd)}</td>
                      <td>${fmtSec(c.ttftSec)}</td>
                      <td>${speedCell}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `;
      }

      // Pricing & Compatibility Settings Tab
      const unpriced = pricing?.unpricedObserved || [];
      const entries = pricing?.entries || [];
      return `
        <div class="settings-sec">
          ${unpriced.length ? `
            <div class="notice warn">
              发现 ${unpriced.length} 个未定价模型：${unpriced.map(u => `<code>${esc(u.model)}</code>`).join(' ')}，请在下方填写单价（USD / 1M tokens）。
            </div>
          ` : ''}
          <div class="sec-title">自定义 / 覆盖 API 单价（USD / 1M tokens）</div>
          <form class="price-form" data-action="save-pricing">
            <input name="modelKey" placeholder="模型 ID（如 gemini-4-neon）" list="agy-model-datalist" required/>
            <datalist id="agy-model-datalist">
              ${entries.map(e => `<option value="${esc(e.id)}">${esc(e.label)}</option>`).join('')}
              ${unpriced.map(u => `<option value="${esc(u.normalizedKey)}">${esc(u.model)} (未定价)</option>`).join('')}
            </datalist>
            <input name="inputPer1M" type="number" step="0.001" min="0" placeholder="输入" required/>
            <input name="cacheReadPer1M" type="number" step="0.001" min="0" placeholder="缓存读" required/>
            <input name="outputPer1M" type="number" step="0.001" min="0" placeholder="输出" required/>
            <button type="submit" class="btn primary">保存</button>
          </form>
          <div class="table-wrap compact">
            <table>
              <thead><tr><th>模型</th><th>输入</th><th>缓存读</th><th>输出</th><th>来源</th><th></th></tr></thead>
              <tbody>
                ${entries.map(e => `
                  <tr>
                    <td>${esc(e.label)}<div class="muted">${esc(e.id)}</div></td>
                    <td>$${e.inputPer1M}</td>
                    <td>$${e.cacheReadPer1M}${e.cacheReadEstimated ? '*' : ''}</td>
                    <td>$${e.outputPer1M}</td>
                    <td><span class="badge ${e.hasOverride ? 'ok' : ''}">${e.hasOverride ? '自定义' : '官方'}</span></td>
                    <td>${e.hasOverride ? `<button type="button" class="link-btn" data-reset-price="${esc(e.id)}">重置</button>` : ''}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          <div class="sec-title" style="margin-top:10px;">速度防失真阈值 & 升级锚点兼容</div>
          <form class="cfg-form" data-action="save-settings">
            <label><input type="checkbox" name="filterShortBursts" ${cfg.filterShortBursts !== false ? 'checked' : ''}/> 过滤极短工具突发样本</label>
            <div class="row-2">
              <label>最小时长(s)<input name="minStreamSec" type="number" step="0.1" min="0.05" value="${esc(cfg.minStreamSec ?? 1)}"/></label>
              <label>峰值最小输出(tok)<input name="minPeakOutputTokens" type="number" min="1" value="${esc(cfg.minPeakOutputTokens ?? 50)}"/></label>
            </div>
            <label>底部锚点关键字（逗号分隔，防改版）<input name="capsuleAnchorKeywords" value="${esc((cfg.capsuleAnchorKeywords || []).join(', '))}"/></label>
            <label>自定义 CSS 选择器（可选覆写）<input name="capsuleCustomSelector" value="${esc(cfg.capsuleCustomSelector || '')}" placeholder="留空自动匹配 Local permissions"/></label>
            <button type="submit" class="btn primary">保存设置</button>
          </form>
        </div>
      `;
    })();

    popoverShadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .backdrop { position: fixed; inset: 0; pointer-events: auto; background: transparent; }
        .pop {
          position: fixed;
          left: ${left}px;
          bottom: ${bottom}px;
          width: ${popWidth}px;
          max-height: ${maxHeight}px;
          pointer-events: auto;
          display: flex;
          flex-direction: column;
          border-radius: 12px;
          border: 1px solid ${dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.14)'};
          background: ${dark ? '#151821' : '#ffffff'};
          color: ${dark ? '#e5e7eb' : '#0f172a'};
          box-shadow: 0 18px 48px rgba(0,0,0,${dark ? '0.55' : '0.18'});
          font: 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
          overflow: hidden;
          animation: popUp 0.14s ease-out;
        }
        @keyframes popUp {
          from { opacity: 0; transform: translateY(8px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .head {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          padding: 10px 12px;
          border-bottom: 1px solid ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)'};
          background: ${dark ? 'rgba(255,255,255,0.02)' : '#f8fafc'};
        }
        .title { font-weight: 700; font-size: 13px; display: flex; align-items: center; gap: 6px; }
        .controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .seg { display: inline-flex; background: ${dark ? 'rgba(255,255,255,0.06)' : '#e2e8f0'}; padding: 2px; border-radius: 7px; gap: 2px; }
        .seg button {
          border: 0; background: transparent; color: inherit; font: 500 11px/1 inherit;
          padding: 4px 7px; border-radius: 5px; cursor: pointer; opacity: 0.78;
        }
        .seg button.active { background: ${dark ? '#2563eb' : '#ffffff'}; color: ${dark ? '#fff' : '#0f172a'}; opacity: 1; box-shadow: 0 1px 2px rgba(0,0,0,0.12); }
        .mini-sel {
          height: 24px; padding: 0 6px; border-radius: 6px; font-size: 11px;
          border: 1px solid ${dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.16)'};
          background: ${dark ? '#1e2230' : '#fff'}; color: inherit;
        }
        .icon-btn {
          border: 1px solid ${dark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.14)'};
          background: transparent; color: inherit; border-radius: 6px; height: 24px; padding: 0 7px; cursor: pointer; font-size: 11px;
        }
        .icon-btn:hover { background: ${dark ? 'rgba(255,255,255,0.08)' : '#e2e8f0'}; }
        .body { overflow-y: auto; padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 10px; }
        .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
        .kpi {
          padding: 8px 9px; border-radius: 8px;
          border: 1px solid ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)'};
          background: ${dark ? 'rgba(255,255,255,0.03)' : '#f8fafc'};
        }
        .kpi.clickable { cursor: pointer; }
        .kpi.clickable:hover { border-color: #38bdf8; }
        .kpi-lbl { font-size: 10.5px; color: ${dark ? '#94a3b8' : '#64748b'}; display: flex; justify-content: space-between; }
        .kpi-val { font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
        .kpi-sub { font-size: 10px; color: ${dark ? '#94a3b8' : '#64748b'}; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .tabs { display: flex; gap: 4px; border-bottom: 1px solid ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)'}; }
        .tabs button {
          border: 0; background: transparent; color: ${dark ? '#94a3b8' : '#64748b'};
          padding: 6px 10px; font: 600 11.5px/1 inherit; cursor: pointer; border-bottom: 2px solid transparent;
        }
        .tabs button.active { color: ${dark ? '#38bdf8' : '#2563eb'}; border-bottom-color: currentColor; }
        .table-wrap { overflow-x: auto; max-height: 230px; overflow-y: auto; }
        .table-wrap.compact { max-height: 145px; }
        table { width: 100%; border-collapse: collapse; font-size: 11px; font-variant-numeric: tabular-nums; }
        th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid ${dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)'}; }
        th { position: sticky; top: 0; background: ${dark ? '#151821' : '#fff'}; color: ${dark ? '#94a3b8' : '#64748b'}; font-weight: 600; }
        .model-cell { max-width: 145px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .nowrap { white-space: nowrap; }
        .hi-row { background: ${dark ? 'rgba(56,189,248,0.18)' : 'rgba(37,99,235,0.12)'}; }
        .badge { display: inline-block; font-size: 9.5px; padding: 1px 4px; border-radius: 4px; background: ${dark ? 'rgba(255,255,255,0.1)' : '#e2e8f0'}; margin-left: 3px; }
        .badge.warn { background: rgba(245,158,11,0.22); color: #f59e0b; }
        .badge.ok { background: rgba(16,185,129,0.2); color: #10b981; }
        .empty { text-align: center; padding: 20px; color: ${dark ? '#94a3b8' : '#64748b'}; }
        .subbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-size: 11px; color: ${dark ? '#94a3b8' : '#64748b'}; }
        .legend { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 10.5px; color: ${dark ? '#94a3b8' : '#64748b'}; margin-bottom: 4px; }
        .legend i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 4px; flex-shrink: 0; }
        .legend-item { display: inline-flex; align-items: center; max-width: 120px; }
        .legend-item span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .trend-wrap { position: relative; }
        .trend-slot .trend-hover-bg { transition: opacity 0.1s ease; pointer-events: none; }
        .trend-slot.is-hover .trend-hover-bg { opacity: 0.08; }
        .trend-slot .trend-bar { pointer-events: none; }
        .trend-slot .trend-hit { cursor: default; }
        .trend-tip {
          position: absolute; top: 0; left: 0; z-index: 20; pointer-events: none;
          min-width: 148px; padding: 6px 8px; border-radius: 7px;
          background: ${dark ? '#1c2230' : '#ffffff'};
          color: ${dark ? '#e5e7eb' : '#0f172a'};
          border: 1px solid ${dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)'};
          box-shadow: 0 8px 22px rgba(0,0,0,${dark ? '0.50' : '0.18'});
          font-size: 10.5px; line-height: 1.35; font-variant-numeric: tabular-nums;
          opacity: 0; visibility: hidden; transition: opacity 0.1s ease;
        }
        .trend-tip.visible { opacity: 1; visibility: visible; }
        .trend-tip-title {
          font-weight: 700; padding-bottom: 3px; margin-bottom: 3px;
          border-bottom: 1px solid ${dark ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.10)'};
        }
        .trend-tip-row {
          display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 1px 0;
        }
        .trend-tip-lbl {
          display: inline-flex; align-items: center; gap: 4px; color: ${dark ? '#94a3b8' : '#64748b'}; white-space: nowrap; min-width: 0;
        }
        .trend-tip-name { max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .trend-tip-dot { width: 6px; height: 6px; border-radius: 2px; flex-shrink: 0; }
        .trend-tip-val { font-weight: 600; white-space: nowrap; }
        .trend-tip-pct { color: ${dark ? '#94a3b8' : '#64748b'}; font-weight: 400; margin-left: 3px; }
        .trend-tip-sep { height: 1px; background: ${dark ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.10)'}; margin: 3px 0; }
        .notice { padding: 7px 9px; border-radius: 7px; font-size: 11px; margin-bottom: 8px; }
        .notice.warn { background: rgba(245,158,11,0.14); border: 1px solid rgba(245,158,11,0.35); color: ${dark ? '#fcd34d' : '#92400e'}; }
        .sec-title { font-weight: 600; font-size: 11.5px; margin-bottom: 6px; }
        .price-form { display: grid; grid-template-columns: 1.8fr 0.8fr 0.8fr 0.8fr auto; gap: 5px; margin-bottom: 8px; }
        .cfg-form { display: flex; flex-direction: column; gap: 6px; font-size: 11px; }
        .cfg-form label { display: flex; flex-direction: column; gap: 3px; }
        .cfg-form label:has(input[type="checkbox"]) { flex-direction: row; align-items: center; gap: 6px; }
        .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        input {
          padding: 4px 7px; border-radius: 6px; font-size: 11px;
          border: 1px solid ${dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.16)'};
          background: ${dark ? '#1e2230' : '#fff'}; color: inherit;
        }
        .btn { padding: 5px 10px; border-radius: 6px; border: 0; cursor: pointer; font: 600 11px/1 inherit; }
        .btn.primary { background: #2563eb; color: #fff; }
        .link-btn { background: none; border: 0; color: #38bdf8; cursor: pointer; font-size: 11px; padding: 0; }
        .muted { font-size: 9.5px; opacity: 0.65; }
        .foot {
          display: flex; justify-content: space-between; align-items: center; padding: 6px 12px;
          font-size: 10.5px; color: ${dark ? '#94a3b8' : '#64748b'};
          border-top: 1px solid ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)'};
        }
      </style>
      <div class="backdrop" data-action="close"></div>
      <div class="pop" role="dialog" aria-label="AGY Request Stats">
        <div class="head">
          <div class="title">
            <span>AGY 请求统计</span>
            ${status.collectorMode === 'transcript_fallback' ? '<span class="badge warn" title="LS RPC 不可用，已降级读取 transcript.jsonl">降级模式</span>' : ''}
          </div>
          <div class="controls">
            <div class="seg" title="会话范围">
              <button type="button" data-conv-scope="current" class="${currentFilter.conversationScope === 'current' ? 'active' : ''}">当前会话</button>
              <button type="button" data-conv-scope="all" class="${currentFilter.conversationScope === 'all' ? 'active' : ''}">全部会话</button>
            </div>
            <div class="seg" title="时间范围">
              ${[['today', '今日'], ['24h', '24h'], ['7d', '7天'], ['30d', '30天'], ['all', '全部']].map(([k, lbl]) => `
                <button type="button" data-range="${k}" class="${currentFilter.range === k ? 'active' : ''}">${lbl}</button>
              `).join('')}
            </div>
            <select class="mini-sel" data-action="scope">
              <option value="all" ${currentFilter.scope === 'all' ? 'selected' : ''}>全部代理</option>
              <option value="main" ${currentFilter.scope === 'main' ? 'selected' : ''}>仅主会话</option>
              <option value="subagent" ${currentFilter.scope === 'subagent' ? 'selected' : ''}>仅子智能体</option>
            </select>
            <button type="button" class="icon-btn" data-action="sync" title="立即同步">刷新</button>
            <button type="button" class="icon-btn" data-action="close" title="收起">✕</button>
          </div>
        </div>
        <div class="body">
          <div class="kpis">
            <div class="kpi">
              <div class="kpi-lbl">请求次数</div>
              <div class="kpi-val">${s ? s.requests.total : '—'}</div>
              <div class="kpi-sub">主 ${s?.requests.main ?? 0} · 子 ${s?.requests.subagent ?? 0}</div>
            </div>
            <div class="kpi" title="未缓存输入 ${fmtInt(s?.tokens.input)} | 缓存读 ${fmtInt(s?.tokens.cacheRead)} | 输出 ${fmtInt(s?.tokens.output)}">
              <div class="kpi-lbl">总 Tokens</div>
              <div class="kpi-val">${fmtInt(s?.tokens.total)}</div>
              <div class="kpi-sub">入 ${fmtInt(s?.tokens.input)} · 出 ${fmtInt(s?.tokens.output)}</div>
            </div>
            <div class="kpi">
              <div class="kpi-lbl">缓存命中</div>
              <div class="kpi-val">${fmtPct(s?.cache.hitRate)}</div>
              <div class="kpi-sub">${fmtInt(s?.cache.readTokens)} · 省 ${fmtUsd(s?.cache.savingsUsd)}</div>
            </div>
            <div class="kpi ${s?.cost.unpricedRequests ? 'clickable' : ''}" data-action="${s?.cost.unpricedRequests ? 'goto-pricing' : ''}">
              <div class="kpi-lbl">API 费用 ${s?.cost.unpricedRequests ? '<span class="badge warn">缺价</span>' : ''}</div>
              <div class="kpi-val">${fmtUsd(s?.cost.totalUsd)}</div>
              <div class="kpi-sub">入 ${fmtUsd((s?.cost.inputUsd || 0) + (s?.cost.cacheReadUsd || 0))} · 出 ${fmtUsd(s?.cost.outputUsd)}</div>
            </div>
            <div class="kpi">
              <div class="kpi-lbl">平均首字 (TTFT)</div>
              <div class="kpi-val">${fmtSec(s?.ttft.avgSec)}</div>
              <div class="kpi-sub">P50 ${fmtSec(s?.ttft.p50Sec)} · P95 ${fmtSec(s?.ttft.p95Sec)}</div>
            </div>
            <div class="kpi">
              <div class="kpi-lbl">平均速度</div>
              <div class="kpi-val">${fmtSpeed(s?.speed.avgTokPerSec)}</div>
              <div class="kpi-sub">${s?.speed.sampleCount ?? 0} 个有效流式样本</div>
            </div>
            <div class="kpi ${peakCall ? 'clickable' : ''}" style="grid-column: span 2;" data-action="${peakCall ? 'jump-peak' : ''}" title="${peakCall ? '点击定位到产生峰值速度的那次请求' : ''}">
              <div class="kpi-lbl"><span>峰值速度 ${peakCall ? '↗ 点击溯源' : ''}</span><span>P95 ${fmtSpeed(s?.peakSpeed.p95TokPerSec)}</span></div>
              <div class="kpi-val">${fmtSpeed(s?.peakSpeed.tokPerSec)}</div>
              <div class="kpi-sub">${peakCall ? `${esc(peakCall.modelDisplay)} · ${fmtInt(peakCall.outputTokens)} tok / ${fmtSec(peakCall.streamSec)}` : '尚无满足阈值的流式请求'}</div>
            </div>
          </div>

          <div class="tabs">
            ${[['models', '按模型'], ['trends', '趋势图'], ['calls', '请求明细'], ['settings', '定价与设置']].map(([k, lbl]) => `
              <button type="button" data-tab="${k}" class="${activeTab === k ? 'active' : ''}">${lbl}</button>
            `).join('')}
          </div>

          <div class="tab-panel">${tabContent}</div>
        </div>
        <div class="foot">
          <span>锚点：${mountMode === 'inline' ? '输入框底部（已挂载）' : '右下角兜底模式'} · 累计 ${status.totalCalls ?? 0} 次调用</span>
          <span>最近同步：${status.lastSyncMs ? fmtTime(status.lastSyncMs) : '同步中'}</span>
        </div>
      </div>
    `;

    popoverShadow.querySelectorAll('[data-action="close"]').forEach(el => {
      el.addEventListener('click', () => {
        isOpen = false;
        renderPill();
        renderPopover();
      });
    });

    popoverShadow.querySelectorAll('[data-conv-scope]').forEach(btn => {
      btn.addEventListener('click', () => {
        currentFilter.conversationScope = btn.getAttribute('data-conv-scope');
        sendToSidecar({ type: 'query', ...currentFilter });
      });
    });

    popoverShadow.querySelectorAll('[data-range]').forEach(btn => {
      btn.addEventListener('click', () => {
        currentFilter.range = btn.getAttribute('data-range');
        sendToSidecar({ type: 'query', ...currentFilter });
      });
    });

    popoverShadow.querySelector('[data-action="scope"]')?.addEventListener('change', ev => {
      currentFilter.scope = ev.target.value;
      sendToSidecar({ type: 'query', ...currentFilter });
    });

    popoverShadow.querySelector('[data-action="sort"]')?.addEventListener('change', ev => {
      currentFilter.sort = ev.target.value;
      sendToSidecar({ type: 'query', ...currentFilter });
    });

    popoverShadow.querySelector('[data-action="sync"]')?.addEventListener('click', () => {
      sendToSidecar({ type: 'sync' });
    });

    popoverShadow.querySelectorAll('[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeTab = btn.getAttribute('data-tab');
        renderPopover();
      });
    });

    if (activeTab === 'trends') bindTrendTooltip(popoverShadow, capsuleSeries, capsuleTrendOpts);

    popoverShadow.querySelector('[data-action="goto-pricing"]')?.addEventListener('click', () => {
      activeTab = 'settings';
      renderPopover();
    });

    popoverShadow.querySelector('[data-action="jump-peak"]')?.addEventListener('click', () => {
      if (!peakCall) return;
      highlightKey = `${peakCall.cascadeId}:${peakCall.callIndex}`;
      activeTab = 'calls';
      currentFilter.sort = 'speed_desc';
      sendToSidecar({ type: 'query', ...currentFilter });
      renderPopover();
    });

    popoverShadow.querySelector('[data-action="save-pricing"]')?.addEventListener('submit', ev => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      sendToSidecar({
        type: 'save_pricing',
        modelKey: String(fd.get('modelKey') || '').trim(),
        rateSpec: {
          inputPer1M: Number(fd.get('inputPer1M')),
          cacheReadPer1M: Number(fd.get('cacheReadPer1M')),
          cacheWritePer1M: 0,
          outputPer1M: Number(fd.get('outputPer1M')),
        },
      });
    });

    popoverShadow.querySelectorAll('[data-reset-price]').forEach(btn => {
      btn.addEventListener('click', () => {
        sendToSidecar({ type: 'save_pricing', modelKey: btn.getAttribute('data-reset-price'), reset: true });
      });
    });

    popoverShadow.querySelector('[data-action="save-settings"]')?.addEventListener('submit', ev => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const keywords = String(fd.get('capsuleAnchorKeywords') || '')
        .split(/[,，]/)
        .map(s => s.trim())
        .filter(Boolean);
      sendToSidecar({
        type: 'save_settings',
        patch: {
          filterShortBursts: fd.get('filterShortBursts') === 'on',
          minStreamSec: Number(fd.get('minStreamSec')),
          minPeakOutputTokens: Number(fd.get('minPeakOutputTokens')),
          capsuleAnchorKeywords: keywords,
          capsuleCustomSelector: String(fd.get('capsuleCustomSelector') || '').trim(),
        },
      });
    });
  }

  function scheduleRecheck() {
    if (recheckTimer) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      ensureHosts();
      renderPill();
    }, 350);
  }

  const onKeyDown = ev => {
    if (ev.key === 'Escape' && isOpen) {
      isOpen = false;
      renderPill();
      renderPopover();
    }
  };
  window.addEventListener('keydown', onKeyDown, true);

  observer = new MutationObserver(() => {
    if (!anchorHost?.isConnected) scheduleRecheck();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  window.__agyRequestStatsReceive = msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'overview' && msg.payload) {
      state = msg.payload;
      if (state.conversationScope) currentFilter.conversationScope = state.conversationScope;
      if (state.range) currentFilter.range = state.range;
      ensureHosts();
      renderPill();
      if (isOpen) renderPopover();
    }
  };

  window.__agyRequestStatsUnmount = () => {
    window.__agyRequestStatsMounted = false;
    try { observer?.disconnect(); } catch { /* ignore */ }
    if (recheckTimer) clearTimeout(recheckTimer);
    window.removeEventListener('keydown', onKeyDown, true);
    anchorHost?.remove();
    popoverHost?.remove();
    delete window.__agyRequestStatsReceive;
    delete window.__agyRequestStatsUnmount;
  };

  ensureHosts();
  renderPill();
})();

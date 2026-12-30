/* Crisp HiDPI Canvas charts: Market Volume x Limit-Up Dual-Axis Chart & Mini K-line */
(function (global) {
  'use strict';

  function setupCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(120, Math.round(rect.width || canvas.parentElement?.clientWidth || 320));
    const h = Math.max(90, Math.round(rect.height || canvas.parentElement?.clientHeight || 160));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function drawMarketTrendChart(canvas, daysMeta, activeDate, onPickDate) {
    if (!canvas || !daysMeta || !daysMeta.length) return;
    const { ctx, w, h } = setupCanvas(canvas);
    ctx.clearRect(0, 0, w, h);

    // Show recent 18 trading days
    const slice = daysMeta.slice(-18);
    const padL = 44, padR = 32, padT = 16, padB = 24;
    const plotW = Math.max(60, w - padL - padR);
    const plotH = Math.max(40, h - padT - padB);

    const amts = slice.map((d) => Number(d.total_amt) || 0);
    const maxAmt = Math.max(...amts, 12000) * 1.12;
    const minAmt = Math.max(0, Math.min(...amts.filter((x) => x > 0), 8000) * 0.65);

    const zts = slice.filter((d) => d.has_pools).map((d) => Number(d.zt_count) || 0);
    const maxZt = Math.max(...zts, 60) * 1.18;

    // Horizontal grid lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = '#64748b';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 3; i++) {
      const y = padT + (plotH * i) / 3;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      const val = maxAmt - ((maxAmt - minAmt) * i) / 3;
      const lbl = val >= 10000 ? (val / 10000).toFixed(1) + 'w' : Math.round(val / 1000) + 'k';
      ctx.fillText(lbl, padL - 6, y);
    }

    // Right axis labels (ZT count)
    if (zts.length) {
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(248, 113, 113, 0.78)';
      ctx.fillText(Math.round(maxZt), padL + plotW + 5, padT);
      ctx.fillText(Math.round(maxZt / 2), padL + plotW + 5, padT + plotH / 2);
      ctx.fillText('0', padL + plotW + 5, padT + plotH);
    }

    const step = plotW / slice.length;
    const barW = Math.max(4, Math.min(20, step * 0.62));
    const centers = [];

    // Volume bars
    slice.forEach((d, idx) => {
      const cx = padL + step * idx + step / 2;
      centers.push({ cx, date: d.date, hasPools: d.has_pools });
      const amt = Number(d.total_amt) || 0;
      const norm = Math.max(0.05, (amt - minAmt) / Math.max(1, maxAmt - minAmt));
      const bh = norm * plotH;
      const y = padT + plotH - bh;
      const isSelected = d.date === activeDate;
      ctx.fillStyle = isSelected
        ? '#f59e0b'
        : (d.delta_pct >= 0 ? 'rgba(245, 158, 11, 0.34)' : 'rgba(56, 189, 248, 0.25)');
      const r = Math.min(3, barW / 2);
      ctx.beginPath();
      ctx.roundRect(cx - barW / 2, y, barW, bh, [r, r, 0, 0]);
      ctx.fill();
    });

    // Draw X-axis date labels without overlap (selected date has priority)
    const labelIdxSet = new Set();
    const selIdx = slice.findIndex((d) => d.date === activeDate);
    if (selIdx >= 0) labelIdxSet.add(selIdx);
    [0, slice.length - 1, Math.floor(slice.length / 2)].forEach((cand) => {
      if (cand < 0 || cand >= slice.length) return;
      const cx = centers[cand].cx;
      const tooClose = [...labelIdxSet].some((existing) => Math.abs(centers[existing].cx - cx) < 42);
      if (!tooClose) labelIdxSet.add(cand);
    });
    labelIdxSet.forEach((idx) => {
      const d = slice[idx];
      const cx = centers[idx].cx;
      const isSelected = idx === selIdx;
      ctx.fillStyle = isSelected ? '#fbbf24' : '#64748b';
      ctx.font = isSelected ? 'bold 10px ui-monospace, monospace' : '10px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(d.date.slice(5), cx, padT + plotH + 6);
    });

    // ZT count line (only where has_pools)
    const pts = [];
    slice.forEach((d, idx) => {
      if (!d.has_pools) return;
      const cx = centers[idx].cx;
      const zt = Number(d.zt_count) || 0;
      const y = padT + plotH - (zt / Math.max(1, maxZt)) * plotH;
      pts.push({ cx, y, zt, isSelected: d.date === activeDate });
    });

    if (pts.length >= 2) {
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2;
      ctx.beginPath();
      pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.cx, p.y) : ctx.lineTo(p.cx, p.y)));
      ctx.stroke();
    }
    pts.forEach((p) => {
      ctx.fillStyle = p.isSelected ? '#fde047' : '#f87171';
      ctx.beginPath();
      ctx.arc(p.cx, p.y, p.isSelected ? 4 : 2.6, 0, Math.PI * 2);
      ctx.fill();
      if (p.isSelected) {
        ctx.font = 'bold 10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(String(p.zt), p.cx, p.y - 6);
      }
    });

    // Click handler to switch date
    if (onPickDate) {
      canvas.style.cursor = 'pointer';
      canvas.onclick = (ev) => {
        const rect = canvas.getBoundingClientRect();
        const x = ev.clientX - rect.left;
        let nearest = null, best = Infinity;
        centers.forEach((c) => {
          const dist = Math.abs(c.cx - x);
          if (dist < best) { best = dist; nearest = c; }
        });
        if (nearest && nearest.date) onPickDate(nearest.date);
      };
    }
  }

  function drawMiniKline(canvas, klinePack, opts = {}) {
    if (!canvas || !klinePack || !Array.isArray(klinePack.bars) || !klinePack.bars.length) return;
    const { ctx, w, h } = setupCanvas(canvas);
    ctx.clearRect(0, 0, w, h);

    const blind = !!opts.blind;
    const tIdx = Number(klinePack.t_idx);
    const allBars = klinePack.bars;
    const bars = blind ? allBars.slice(0, tIdx + 1) : allBars;
    if (!bars.length) return;

    const padL = 42, padR = 12, padT = 18, padB = 22;
    const volH = Math.round((h - padT - padB) * 0.24);
    const gap = 8;
    const priceH = Math.max(40, h - padT - padB - volH - gap);
    const plotW = Math.max(60, w - padL - padR);

    let lo = Infinity, hi = -Infinity, maxVol = 0;
    bars.forEach((b) => {
      lo = Math.min(lo, Number(b.l) || Number(b.c));
      hi = Math.max(hi, Number(b.h) || Number(b.c));
      maxVol = Math.max(maxVol, Number(b.v) || 0);
    });
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
      hi = lo + 1;
    }
    const padP = (hi - lo) * 0.1;
    lo -= padP;
    hi += padP;

    const yOf = (p) => padT + (1 - (p - lo) / (hi - lo)) * priceH;
    const step = plotW / Math.max(bars.length, blind ? bars.length : bars.length);
    const candleW = Math.max(4, Math.min(18, step * 0.62));

    // Reveal shaded background for T+1..T+3 when revealed
    if (!blind && tIdx >= 0 && tIdx < bars.length - 1) {
      const rx = padL + step * (tIdx + 1);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.08)';
      ctx.fillRect(rx, padT, padL + plotW - rx, priceH + gap + volH);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(rx, padT);
      ctx.lineTo(rx, padT + priceH + gap + volH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Horizontal grid lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = '#64748b';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 2; i++) {
      const py = padT + (priceH * i) / 2;
      ctx.beginPath();
      ctx.moveTo(padL, py);
      ctx.lineTo(padL + plotW, py);
      ctx.stroke();
      const pv = hi - ((hi - lo) * i) / 2;
      ctx.fillText(pv.toFixed(pv >= 100 ? 0 : 2), padL - 5, py);
    }

    // Candlesticks + Volume
    const volBaseY = padT + priceH + gap + volH;
    bars.forEach((b, i) => {
      const cx = padL + step * i + step / 2;
      const op = Number(b.o), cl = Number(b.c), bHi = Number(b.h), bLo = Number(b.l);
      const isUp = cl >= op;
      const col = isUp ? '#ef4444' : '#22c55e';
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1.4;

      // Wick
      ctx.beginPath();
      ctx.moveTo(cx, yOf(bHi));
      ctx.lineTo(cx, yOf(bLo));
      ctx.stroke();

      // Body
      const y1 = yOf(Math.max(op, cl));
      const y2 = yOf(Math.min(op, cl));
      const bh = Math.max(2, y2 - y1);
      ctx.fillRect(cx - candleW / 2, y1, candleW, bh);

      // Volume
      if (maxVol > 0) {
        const vh = Math.max(2, ((Number(b.v) || 0) / maxVol) * volH);
        ctx.fillStyle = isUp ? 'rgba(239,68,68,0.45)' : 'rgba(34,197,94,0.45)';
        ctx.fillRect(cx - candleW / 2, volBaseY - vh, candleW, vh);
      }

      // Mark LHB day T
      if (i === tIdx) {
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.roundRect(cx - 8, Math.max(2, yOf(bHi) - 16), 16, 13, 3);
        ctx.fill();
        ctx.fillStyle = '#0a0e16';
        ctx.font = 'bold 9.5px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('榜', cx, Math.max(2, yOf(bHi) - 16) + 7);
      }

      // Bottom date / relative label
      if (blind) {
        if (i === 0 || i === tIdx || i === Math.floor(tIdx / 2)) {
          ctx.fillStyle = i === tIdx ? '#fbbf24' : '#64748b';
          ctx.font = '9.5px ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(i === tIdx ? 'T(上榜)' : `T-${tIdx - i}`, cx, volBaseY + 4);
        }
      } else {
        if (i === 0 || i === tIdx || i === bars.length - 1) {
          ctx.fillStyle = i === tIdx ? '#fbbf24' : '#64748b';
          ctx.font = '9.5px ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText((b.d || '').slice(5), cx, volBaseY + 4);
        }
      }
    });
  }

  global.LhbCharts = {
    drawMarketTrendChart,
    drawMiniKline
  };
})(window);

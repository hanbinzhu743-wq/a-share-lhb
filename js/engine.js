/* Isomorphic seat matching, game-theory rule engine, AI review, and realtime fallback */
(function (global) {
  'use strict';

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtWan(wan) {
    const v = Number(wan) || 0;
    const abs = Math.abs(v);
    const sign = v > 0 ? '+' : v < 0 ? '-' : '';
    if (abs >= 10000) return sign + (abs / 10000).toFixed(2) + '亿';
    if (abs >= 100) return sign + Math.round(abs) + '万';
    return sign + abs.toFixed(0) + '万';
  }

  function fmtWanAbs(wan) {
    const abs = Math.abs(Number(wan) || 0);
    if (abs >= 10000) return (abs / 10000).toFixed(2) + '亿';
    if (abs >= 100) return Math.round(abs) + '万';
    return abs.toFixed(0) + '万';
  }

  function fmtYi(yi, signed = false) {
    const v = Number(yi) || 0;
    const sign = signed ? (v > 0 ? '+' : v < 0 ? '-' : '') : (v < 0 ? '-' : '');
    const abs = Math.abs(v);
    if (abs >= 10000) return sign + (abs / 10000).toFixed(2) + '万亿';
    if (abs >= 100) return sign + Math.round(abs) + '亿';
    return sign + abs.toFixed(abs >= 10 ? 1 : 2) + '亿';
  }

  function fmtPct(val, signed = true) {
    if (val == null || Number.isNaN(Number(val))) return '--';
    const v = Number(val);
    const sign = signed && v > 0 ? '+' : '';
    return sign + v.toFixed(2) + '%';
  }

  function pctClass(val) {
    const v = Number(val) || 0;
    if (v > 0) return 'c-up';
    if (v < 0) return 'c-down';
    return 'c-sec';
  }

  function categoryTagClass(cat) {
    switch (cat) {
      case 'top_youzi': return 'tag-gold';
      case 'active_youzi': return 'tag-up';
      case 'oneday_youzi': return 'tag-orange';
      case 'quant': return 'tag-sky';
      case 'institution': return 'tag-emerald';
      case 'northbound': return 'tag-teal';
      case 'retail_lasa': return 'tag-muted';
      default: return '';
    }
  }

  function categoryShort(cat, profiles) {
    const map = (profiles && profiles.categories) || {};
    if (map[cat] && map[cat].short) return map[cat].short;
    const fallback = {
      top_youzi: '一线',
      active_youzi: '活跃',
      oneday_youzi: '一日游',
      quant: '量化',
      institution: '机构',
      northbound: '北向',
      retail_lasa: '拉萨',
      normal: '其他'
    };
    return fallback[cat] || '其他';
  }

  function biasPillClass(score) {
    if (score >= 68) return 'tag-up';
    if (score >= 52) return 'tag-gold';
    if (score >= 38) return 'tag-orange';
    return 'tag-down';
  }

  function cycleBadgeStyle(cycle) {
    switch (cycle) {
      case '高潮': return { bg: 'rgba(239,68,68,0.2)', color: '#fca5a5' };
      case '发酵': return { bg: 'rgba(245,158,11,0.2)', color: '#fcd34d' };
      case '启动': return { bg: 'rgba(56,189,248,0.18)', color: '#7dd3fc' };
      case '分歧': return { bg: 'rgba(251,146,60,0.18)', color: '#fdba74' };
      case '退潮':
      case '冰点': return { bg: 'rgba(34,197,94,0.18)', color: '#86efac' };
      default: return { bg: 'rgba(148,163,184,0.16)', color: '#cbd5e1' };
    }
  }

  function tierTagClass(tier) {
    switch (tier) {
      case '主线强化': return 'tag-up';
      case '主线分歧': return 'tag-gold';
      case '支线轮动': return 'tag-sky';
      default: return 'tag-muted';
    }
  }

  function defaultBiasForCategory(cat) {
    const map = {
      top_youzi: 8,
      active_youzi: 3,
      oneday_youzi: -8,
      quant: -6,
      institution: 8,
      northbound: 3,
      retail_lasa: -7,
      normal: 0
    };
    return map[cat] != null ? map[cat] : 0;
  }

  function compilePatterns(profiles) {
    const traders = (profiles && profiles.traders) || [];
    return traders.map((t) => ({
      trader: t,
      regs: (t.patterns || []).map((p) => {
        try { return new RegExp(p); } catch (e) { return null; }
      }).filter(Boolean)
    }));
  }

  function matchSeat(seatName, compiled, customOverrides) {
    const name = String(seatName || '').trim();
    if (customOverrides && customOverrides[name]) {
      const ov = customOverrides[name];
      return {
        trader_id: ov.trader_id || 'custom_' + name.slice(0, 6),
        trader_name: ov.trader_name || ov.label || name,
        category: ov.category || 'active_youzi',
        style_tags: ov.style_tags || ['自定义'],
        overnight_bias: ov.overnight_bias != null ? Number(ov.overnight_bias) : defaultBiasForCategory(ov.category),
        is_custom: true
      };
    }
    // Check regex custom rules stored as key prefix "re:"
    if (customOverrides) {
      for (const k of Object.keys(customOverrides)) {
        if (!k.startsWith('re:')) continue;
        try {
          const reg = new RegExp(k.slice(3));
          if (reg.test(name)) {
            const ov = customOverrides[k];
            return {
              trader_id: ov.trader_id || 'custom_re',
              trader_name: ov.trader_name || ov.label || '自定义',
              category: ov.category || 'active_youzi',
              style_tags: ov.style_tags || ['自定义'],
              overnight_bias: ov.overnight_bias != null ? Number(ov.overnight_bias) : defaultBiasForCategory(ov.category),
              is_custom: true
            };
          }
        } catch (e) { /* ignore invalid regex */ }
      }
    }
    for (const entry of compiled || []) {
      for (const reg of entry.regs) {
        if (reg.test(name)) {
          return {
            trader_id: entry.trader.id,
            trader_name: entry.trader.name,
            category: entry.trader.category,
            style_tags: (entry.trader.style_tags || []).slice(0, 3),
            overnight_bias: entry.trader.overnight_bias || 0,
            is_custom: false
          };
        }
      }
    }
    return {
      trader_id: 'normal',
      trader_name: '',
      category: 'normal',
      style_tags: [],
      overnight_bias: 0,
      is_custom: false
    };
  }

  function applyOverridesAndAnalyze(item, market, sectorMap, compiled, customOverrides) {
    // Update seat labels on both 1d and 3d lists without mutating original raw amounts
    Object.values(item.lists || {}).forEach((lst) => {
      (lst.buys || []).forEach((s) => {
        const m = matchSeat(s.name, compiled, customOverrides);
        s.trader_id = m.trader_id;
        s.trader_name = m.trader_name;
        s.category = m.category;
        s.style_tags = m.style_tags;
        s.overnight_bias = m.overnight_bias;
        s.is_custom = m.is_custom;
      });
      (lst.sells || []).forEach((s) => {
        const m = matchSeat(s.name, compiled, customOverrides);
        s.trader_id = m.trader_id;
        s.trader_name = m.trader_name;
        s.category = m.category;
        s.style_tags = m.style_tags;
        s.overnight_bias = m.overnight_bias;
        s.is_custom = m.is_custom;
      });
    });

    const lobj = (item.lists || {})[item.primary_list || '1d'] || {};
    const buys = lobj.buys || [];
    const sells = lobj.sells || [];
    const sumBuy = buys.reduce((acc, s) => acc + Math.max(0, Number(s.buy) || 0), 0);
    const totalSeatDeal = [...buys, ...sells].reduce((acc, s) => acc + (Number(s.buy) || 0) + (Number(s.sell) || 0), 0);
    const buy1Ratio = buys.length && sumBuy > 0 ? +(buys[0].buy / sumBuy * 100).toFixed(2) : 0;
    const netAmt = Number(lobj.net_amt_wan) || 0;
    const amountWan = (Number(item.amount_yi) || 0) * 10000;
    const netToTurnover = amountWan > 0 ? +(netAmt / amountWan * 100).toFixed(2) : (Number(lobj.net_ratio) || 0);

    const catNet = { top_youzi: 0, active_youzi: 0, oneday_youzi: 0, quant: 0, institution: 0, northbound: 0, retail_lasa: 0, normal: 0 };
    let quantDeal = 0, lasaBuyCnt = 0, instBuyCnt = 0, instSellCnt = 0;
    const topBuyers = [], activeBuyers = [], onedayBuyers = [], quantBuyers = [];

    buys.forEach((s) => {
      catNet[s.category] = (catNet[s.category] || 0) + (Number(s.net) || 0);
      const label = s.trader_name || s.short_name;
      if (s.category === 'quant') {
        quantDeal += (s.buy || 0) + (s.sell || 0);
        quantBuyers.push(label);
      } else if (s.category === 'retail_lasa') {
        lasaBuyCnt += 1;
      } else if (s.category === 'institution') {
        instBuyCnt += 1;
      } else if (s.category === 'top_youzi') {
        topBuyers.push(label);
      } else if (s.category === 'active_youzi') {
        activeBuyers.push(label);
      } else if (s.category === 'oneday_youzi') {
        onedayBuyers.push(label);
      }
    });

    sells.forEach((s) => {
      catNet[s.category] = (catNet[s.category] || 0) + (Number(s.net) || 0);
      if (s.category === 'quant') quantDeal += (s.buy || 0) + (s.sell || 0);
      if (s.category === 'institution') instSellCnt += 1;
    });

    const quantShare = totalSeatDeal > 0 ? +(quantDeal / totalSeatDeal * 100).toFixed(2) : 0;
    const youziNet = +(catNet.top_youzi + catNet.active_youzi + catNet.oneday_youzi).toFixed(2);
    const instNet = +catNet.institution.toFixed(2);
    const northNet = +catNet.northbound.toFixed(2);
    const quantNet = +catNet.quant.toFixed(2);
    const lasaNet = +catNet.retail_lasa.toFixed(2);

    const uniqueTop = [...new Set(topBuyers)];
    const uniqueAllYz = [...new Set([...topBuyers, ...activeBuyers])];
    const tags = [];
    if (uniqueTop.length >= 2 && buy1Ratio < 52) tags.push('游资合力');
    else if (uniqueAllYz.length >= 2 && buy1Ratio < 46 && netAmt > 1500) tags.push('游资合力');
    if (instBuyCnt >= 1 && instNet > 800 && (uniqueAllYz.length || item.is_zt)) tags.push('机构共振');
    else if (instBuyCnt >= 2 && instNet > 1500) tags.push('机构主买');
    if (buy1Ratio >= 48 && buys.length && buys[0].buy >= 2500) tags.push('买一独大');
    if (quantShare >= 28 || quantBuyers.length >= 2) tags.push('量化主导');
    if (lasaBuyCnt >= 2) tags.push('拉萨预警');
    if (onedayBuyers.length) tags.push('一日游介入');

    const prevSum = item.prev_lhb_summary;
    if (prevSum) {
      if ((prevSum.added && prevSum.added.length) || ((prevSum.locked || []).length >= 2 && !(prevSum.exited || []).length)) {
        tags.push('先手锁仓');
      }
      if ((prevSum.exited || []).length >= 2) tags.push('先手兑现');
    }
    if (netAmt < -3000 && (item.pct || 0) >= 0) tags.push('高位派发');
    if (!tags.length) tags.push('常规博弈');

    let score = 50;
    if (netToTurnover >= 8) score += 10;
    else if (netToTurnover >= 3) score += 6;
    else if (netToTurnover <= -6) score -= 12;
    else if (netToTurnover <= -2) score -= 6;

    if (sumBuy > 0) {
      const biasSum = buys.reduce((acc, s) => acc + (Number(s.overnight_bias) || 0) * (s.buy / sumBuy), 0);
      score += biasSum * 1.4;
    }

    if (tags.includes('游资合力')) score += 8;
    if (tags.includes('机构共振')) score += 9;
    else if (tags.includes('机构主买')) score += 6;
    if (tags.includes('先手锁仓')) score += 6;
    if (tags.includes('买一独大')) score -= 4;
    if (tags.includes('量化主导')) score -= 7;
    if (tags.includes('拉萨预警')) score -= 9;
    if (tags.includes('一日游介入')) score -= 8;
    if (tags.includes('先手兑现')) score -= 6;
    if (tags.includes('高位派发')) score -= 10;

    if (item.is_zt) {
      score += 6;
      if (item.is_yizi) score += 4;
      else if ((item.zbc || 0) >= 3) score -= 4;
    } else if ((item.pct || 0) < -5) {
      score -= 8;
    }

    const sec = sectorMap && sectorMap[item.industry];
    if (sec) {
      if (sec.tier === '主线强化') score += 6;
      else if (sec.tier === '一日游脉冲') score -= 4;
    }
    const deltaPct = (market && market.delta_pct) || 0;
    if (deltaPct >= 8) score += 4;
    else if (deltaPct <= -10) score -= 5;

    score = Math.max(5, Math.min(95, Math.round(score)));
    let biasLabel = '分歧博弈', openRange = '-1% ~ +3%';
    if (score >= 68) {
      biasLabel = '偏多看溢价';
      openRange = item.is_zt ? '+2% ~ +6%' : '+1% ~ +4%';
    } else if (score >= 52) {
      biasLabel = '分歧博弈';
      openRange = '-1% ~ +3%';
    } else if (score >= 38) {
      biasLabel = '谨慎防兑现';
      openRange = '-3% ~ +1%';
    } else {
      biasLabel = '高危防核';
      openRange = '-6% ~ -1%';
    }

    const leadBuyer = buys.length ? (buys[0].trader_name || buys[0].short_name) : '买方主力';
    const leadTag = tags.slice(0, 2).join(' / ');
    let superTxt, inlineTxt, belowTxt;
    if (score >= 65) {
      superTxt = `竞价高开超预期（> +4%且量比放大），${leadTag}共识强化，板块前排同步高开，观察弱转强秒板或换手承接。`;
      inlineTxt = `高开 +1%~+4% 后分歧换手，留意 ${leadBuyer} 是否锁仓及分时均线承接；回踩不破均线再评估低吸。`;
      belowTxt = `若平开或低开且板块后排掉队，警惕${tags.includes('量化主导') || tags.includes('一日游介入') ? '量化/一日游' : '先手资金'}抢跑兑现，放弃追高等待止跌。`;
    } else if (score >= 45) {
      superTxt = `竞价主动高开 > +2.5% 且封单/买盘持续增强，化解筹码分歧（${leadTag}），才具备弱转强跟随价值。`;
      inlineTxt = `震荡开盘（-1%~+3%），预计日内分歧加大，多看少动，重点观察早盘 30 分钟换手后的方向选择。`;
      belowTxt = `低开低于 -2% 且反弹无力，说明买榜资金缺乏格局（${leadTag}），严格规避接飞刀。`;
    } else {
      superTxt = `需板块出现强力反包催化且竞价高开翻红、放量消化抛压，否则不轻易推翻弱势预期。`;
      inlineTxt = `低开冲高回落概率较高，${leadTag}结构下先手资金兑现意愿强，有仓位宜逢高减仓。`;
      belowTxt = `竞价大幅低开（< -4%）核按钮，防连锁负反馈补跌，严禁盲目抄底。`;
    }

    item.analysis = {
      score,
      bias_label: biasLabel,
      open_range: openRange,
      tags,
      buy1_ratio: buy1Ratio,
      net_to_turnover: netToTurnover,
      quant_share: quantShare,
      lasa_buy_cnt: lasaBuyCnt,
      inst_buy_cnt: instBuyCnt,
      inst_sell_cnt: instSellCnt,
      youzi_net: youziNet,
      inst_net: instNet,
      north_net: northNet,
      quant_net: quantNet,
      lasa_net: lasaNet,
      scripts: { super: superTxt, inline: inlineTxt, below: belowTxt }
    };
    return item.analysis;
  }

  function buildAiPrompt(item, dayData) {
    const mkt = dayData.market || {};
    const sent = dayData.sentiment || {};
    const lst = (item.lists || {})[item.primary_list || '1d'] || {};
    const a = item.analysis || {};
    const buysTxt = (lst.buys || []).map((s, i) => `买${i + 1}: ${s.short_name}${s.trader_name ? '【' + s.trader_name + '】' : ''} 买${fmtWanAbs(s.buy)} 卖${fmtWanAbs(s.sell)} 净${fmtWan(s.net)}${s.prev_tag ? ' (' + s.prev_tag + ')' : ''}`).join('\n');
    const sellsTxt = (lst.sells || []).map((s, i) => `卖${i + 1}: ${s.short_name}${s.trader_name ? '【' + s.trader_name + '】' : ''} 买${fmtWanAbs(s.buy)} 卖${fmtWanAbs(s.sell)} 净${fmtWan(s.net)}${s.prev_tag ? ' (' + s.prev_tag + ')' : ''}`).join('\n');
    return `你是一名严谨的A股超短线复盘顾问，请基于以下客观盘后数据，用简洁、直白、重盈亏比的口吻输出不超过280字的次日博弈复盘参考（分：核心席位定性、筹码隐患、次日竞价锚点与应对）：

【市场环境】${dayData.date} 两市成交${fmtYi(mkt.total_amt)}（较前日${fmtPct(mkt.delta_pct)}），情绪周期：${sent.cycle || '--'}，涨停${sent.zt_count || 0}/炸板${sent.zb_count || 0}/跌停${sent.dt_count || 0}，封板率${sent.seal_rate || 0}%。
【个股】${item.name}(${item.code}) 板块:${item.industry} 涨跌:${fmtPct(item.pct)} ${item.is_zt ? item.lbc + '连板 封板' + item.fbt + ' 炸板' + item.zbc + '次' : '未封板'} 成交:${fmtYi(item.amount_yi)} 换手:${item.turnover}% 流通:${fmtYi(item.float_mv_yi)}
【榜单(${item.primary_list === '3d' ? '三日榜' : '单日榜'})】净额${fmtWan(lst.net_amt_wan)}（占成交${a.net_to_turnover}%），规则标签：${(a.tags || []).join('、')}，系统参考分：${a.score}分(${a.bias_label})
${buysTxt}
---
${sellsTxt}

提示：不要给出绝对涨跌承诺，重点强调不同游资/量化/拉萨席位的真实次日习性差异。`;
  }

  async function callAiReview(item, dayData, aiCfg) {
    if (!aiCfg || !aiCfg.apiKey) {
      throw new Error('请先在右上角「设置」中填入 AI API Key。');
    }
    const prompt = buildAiPrompt(item, dayData);
    const baseUrl = (aiCfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = aiCfg.model || 'gpt-4o-mini';

    // Support Gemini REST format if user specifies generativelanguage.googleapis.com
    if (baseUrl.includes('generativelanguage.googleapis.com')) {
      const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(aiCfg.apiKey)}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      });
      if (!resp.ok) throw new Error(`AI 接口返回 HTTP ${resp.status}`);
      const json = await resp.json();
      return (((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '未返回内容';
    }

    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${aiCfg.apiKey}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: '你是A股超短线龙虎榜复盘分析师，语言简练客观。' },
          { role: 'user', content: prompt }
        ],
        temperature: 0.4,
        max_tokens: 600
      })
    });
    if (!resp.ok) throw new Error(`AI 接口返回 HTTP ${resp.status}`);
    const json = await resp.json();
    return json.choices?.[0]?.message?.content || '未返回内容';
  }

  function jsonp(url, cbParam = 'cb', timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const cbName = '_lhbCb_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
      const script = document.createElement('script');
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('实时接口超时'));
      }, timeoutMs);
      function cleanup() {
        clearTimeout(timer);
        if (script.parentNode) script.parentNode.removeChild(script);
        try { delete global[cbName]; } catch (e) { global[cbName] = undefined; }
      }
      global[cbName] = (data) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(data);
      };
      script.onerror = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('实时接口网络拦截或跨域'));
      };
      const sep = url.includes('?') ? '&' : '?';
      script.src = `${url}${sep}${cbParam}=${cbName}`;
      document.head.appendChild(script);
    });
  }

  async function probeRealtimeMarket() {
    // Lightweight check using Eastmoney ZT pool count + Tencent quote fallback check
    const today = new Date();
    const d8 = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const url = `https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=5&sort=fbt:asc&date=${d8}`;
    const data = await jsonp(url, 'cb', 7000);
    const tc = (data && data.data && data.data.tc) || 0;
    return { qdate: (data && data.data && data.data.qdate) || d8, ztCount: tc };
  }

  global.LhbEngine = {
    escHtml,
    fmtWan,
    fmtWanAbs,
    fmtYi,
    fmtPct,
    pctClass,
    categoryTagClass,
    categoryShort,
    biasPillClass,
    cycleBadgeStyle,
    tierTagClass,
    defaultBiasForCategory,
    compilePatterns,
    matchSeat,
    applyOverridesAndAnalyze,
    buildAiPrompt,
    callAiReview,
    probeRealtimeMarket
  };
})(window);

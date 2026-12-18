"use strict";
// Display only. signal_boundary=not_a_trading_signal.
(() => {
  const BOUNDARY = "not_a_trading_signal";
  let lastStocksData = []; // L4: latest stocks for export
  // T is today. Legacy filter names are URL aliases, never data-classification rules.
  // Future/past cohorts are derived from target trading dates using LifecycleModel.
  let phaseFilter = (typeof window !== "undefined" && window.PHASE_FILTER) ||
    (typeof location !== "undefined" && new URLSearchParams(location.search).get("phase")) || "T-1_POSTMARKET";
  const LIFECYCLE_PHASE_RE = /^T[+-]/;
  const hasLifecyclePhases = feed => Array.isArray(feed?.stocks) && feed.stocks.some(st => LIFECYCLE_PHASE_RE.test(st?.phase || ""));
  // Page aliases are retained for old bookmarks; only target trading dates group rows.
  let middayWatchDoc = null;
  function phaseFilteredStocks(feed, filter, asOf = window.LifecycleModel.today()) {
    if (filter === "MIDDAY_WATCH") {
      return Array.isArray(middayWatchDoc?.stocks) ? middayWatchDoc.stocks : [];
    }
    const stocks = Array.isArray(feed?.stocks) ? feed.stocks : [];
    const view = filter === "T-1_PM_WATCH" ? "before" : filter === "T+1_EXIT_DONE" ? "after" : "today";
    const rows = window.LifecycleModel.recordsForView(stocks, view, asOf, feed.handoff?.target_trade_date);
    // 2026-11-13 用户授权解冻改动：今日(T) 只显示正式推出记录（目标日=今天的 T-1 阶段票）；
    // T-2/T-3 候选即使目标日轮转到今天也不再进入今日页，仍留在候选观察页（lifecycle-feed）。
    // 2026-11-18: 首板线 T_FIRST_BOARD（目标日=今天）并入今日页展示，仍为观察票非进场信号；T-2/T-3 候选仍不进今日页。
    if (view === "today" && hasLifecyclePhases(feed)) return rows.filter(st => /^T-1/.test(st?.phase || "") || st?.phase === "T_FIRST_BOARD");
    // 2026-11-13 用户授权：T−/T+ 页卡片按与 T 日距离排序，近的在前（|cohort| 升序，稳定排序保持同组内原顺序）。
    if (view === "before" || view === "after") {
      const fb = feed.handoff?.target_trade_date;
      return rows.slice().sort((a, b) => Math.abs(window.LifecycleModel.cohort(a, asOf, fb)) - Math.abs(window.LifecycleModel.cohort(b, asOf, fb)));
    }
    return rows;
  }
  let audioAlarmEnabled = true;
  const lastAlarmTimeByCode = new Map(); // code -> timestamp

  function playLethalDefenseAlarm(code) {
    if (!audioAlarmEnabled) return;
    const nowMs = Date.now();
    const last = lastAlarmTimeByCode.get(code) || 0;
    if (nowMs - last < 45000) return; // 45 秒内节流，防止一直刺耳轰炸
    lastAlarmTimeByCode.set(code, nowMs);

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      if (ctx.state === "suspended") ctx.resume();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = "sawtooth";
      // 警笛交替双频：880Hz -> 587Hz -> 880Hz -> 587Hz (刺耳警笛)
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.setValueAtTime(587, now + 0.12);
      osc.frequency.setValueAtTime(880, now + 0.24);
      osc.frequency.setValueAtTime(587, now + 0.36);
      gain.gain.setValueAtTime(0.35, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.5);
      osc.start(now);
      osc.stop(now + 0.5);
    } catch(e) {}
  }
  const EVENT_LABELS = {
    AUCTION_ENTRY_CONFIRMED: "竞价条件满足", WASH_STANDBY: "等待开盘观察",
    AUCTION_VETOED: "竞价条件未满足", BOOK_BID1_VOLUME_DROP: "买一量回落",
    REVERSAL_TRIGGERED: "VWAP 上穿", VWAP_DEFENSE_TRIGGERED: "触及 VWAP 防守线"
  };
  const PHASE_LABELS = {
    WAITING: "盘前等待 · 09:15 开始观察", PHASE_1_VIRTUAL: "竞价申报观察中",
    PHASE_1_DROP_CHECK: "观察盘口买一量变化", PHASE_2_REAL_AUCTION: "竞价锁定期",
    PHASE_3_FINAL_VERDICT: "观察集合竞价结果", PHASE_4_OPENING_REVERSAL: "开盘 VWAP 观察中",
    INTRADAY: "盘中观察", INTRADAY_AM: "上午盘中观察", LUNCH_BREAK: "午休 · 暂停行情采样",
    INTRADAY_PM: "下午盘中观察", CLOSING_AUCTION: "收盘竞价观察", POSTMARKET_REVIEW: "已收盘 · 盘后复核",
    CLOSED: "本次观察已结束 · 保留当日记录", FINISHED: "本次监控任务已结束"
  };
  const PHASE_STEPS = {
    PHASE_1_VIRTUAL:0, PHASE_1_DROP_CHECK:0, PHASE_2_REAL_AUCTION:1,
    PHASE_3_FINAL_VERDICT:2, PHASE_4_OPENING_REVERSAL:3, INTRADAY_AM:4,
    LUNCH_BREAK:5, INTRADAY_PM:6, CLOSING_AUCTION:7, POSTMARKET_REVIEW:8, CLOSED:9
  };
  const numeric = value => typeof value === "number" && Number.isFinite(value);
  const numberText = (value, digits = 2) => numeric(value) ? value.toFixed(digits) : "—";
  const percent = value => numeric(value) ? `${value > 0 ? "+" : ""}${value.toFixed(2)}%` : "—";
  const tone = value => numeric(value) ? value > 0 ? "positive" : value < 0 ? "negative" : "" : "";
  const cycleClass = (label, rec) => {
    if (rec === "avoid") return "cycle-avoid";
    if (rec === "observe_only" || rec === "watch_only") return "cycle-observe";
    if (label === "T" || /^T[-−][123]$/.test(label)) return "cycle-pre";
    if (label === "T+1") return "cycle-t1";
    return "cycle-high";
  };
  const timeValue = value => typeof value === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
  const clock = value => timeValue(value) === null ? "—" : new Intl.DateTimeFormat("zh-CN", {timeZone:"Asia/Shanghai",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(new Date(value));
  const eventLabel = event => EVENT_LABELS[event?.type] || (typeof event?.label === "string" ? event.label : "观察记录");
  const deadlineText = value => timeValue(value) === null ? "见原条件" : new Intl.DateTimeFormat("zh-CN", {timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(value));
  const HANDOFF_LABELS = {
    pending: ["等待 QA 交接", "QA 完成后，观察名单会自动显示在这里。"],
    rejected: ["本批次 QA 未放行", "本批次审核结果暂未进入监控，等待后续研究更新。"],
    error: ["QA 交接读取异常", "正在重试读取本批次交接，研究结果未按零只处理。"],
    stopped: ["本批次监控已停止", "已有研究条件继续保留供查看。"]
  };
  const REVIEW_LABELS = {
    pending:"等待盘中复核", running:"盘中 AI 复核中", qa_pending:"等待独立 QA",
    accepted:"盘中复核已审", rejected:"盘中复核未放行", error:"盘中复核异常", uncertain:"盘中复核结果未确认",
    budget_exhausted:"盘中复核额度已用尽", waiting:"等待盘中复核", paused:"盘中复核暂停",
    stopped:"盘中复核已停止", withdrawn:"该股已撤回监控", closed:"本次复核已结束", unsupported:"盘中复核暂不可用"
  };
  const CONDITION_LABELS = {
    support_conditions:"支持条件", invalidation_conditions:"失效条件", deadline_at:"复核截止",
    trade_date:"计划观察日", status:"原计划状态", phase_semantics:"各时段含义",
    stage_observations:"分阶段观察", reference_prices:"原价格参照", decision_at_deadline:"截止时处理",
    on_support_absent:"支持未出现时", on_reliable_invalidation:"可靠反证出现时",
    on_unobserved_by_deadline:"截止仍未观测时", observable:"可观察条件", comparison_basis:"比较依据",
    condition_id:"条件编号", Friday_close_CNY:"周五收盘价 / 元", previous_session_close_CNY:"前次收盘价 / 元",
    summary:"盘中复核结论", reviewed_at:"盘中复核时点", qa_completed_at:"独立 QA 完成",
    original_outcome:"原竞价判断结果", hypothesis_id:"盘中判断编号", relation_to_original:"与原判断的关系",
    risks:"盘中风险", gaps:"未核实范围"
  };
  const observationEligible = stock => typeof stock.observation_eligible === "boolean" ? stock.observation_eligible : stock.monitoring_eligible;
  const AUCTION_STATUS_LABELS = {pass:"竞价条件满足",fail:"竞价未达标",missing:"待核验",pending:"待竞价结束"};
  const AUCTION_ROW_LABELS = {pass:"达标",fail:"未达标",missing:"缺数据",pending:"待观察"};
  const AUCTION_REASON_LABELS = {
    value_missing:"缺少实际数据",value_invalid:"实际数据格式待核实",unit_mismatch:"数据单位与规则不一致",
    trade_date_mismatch:"数据交易日与观察日不一致",source_missing:"缺少数据来源",source_time_missing:"缺少数据时点",
    source_time_invalid:"数据时点待核实",source_date_mismatch:"数据日期与观察日不一致",source_time_future:"数据时点晚于核验时点",
    observed_time_missing:"缺少读取时点",observed_time_invalid:"读取时点待核实",observed_time_future:"读取时点晚于核验时点",
    observed_before_source:"读取时点早于数据时点",semantics_mismatch:"数据口径与规则不一致",fact_unverified:"数据尚未核实",
    original_conditions_missing:"缺少原竞价条件",target_trade_date_missing:"缺少观察交易日",evaluation_time_invalid:"核验时点待核实",
    rule_unparsed:"原条件尚未完成逐项核验",auction_not_final:"竞价尚未结束，等待最终数据",
    invalidation_not_hit:"未触发失效条件",invalidation_hit:"已触发失效条件",condition_met:"符合原条件",condition_not_met:"未符合原条件",
    all_original_conditions_met:"原竞价条件逐项满足",original_condition_failed:"存在未满足或已失效的原条件",evidence_missing:"逐项证据尚未补齐"
  };
  const evidenceText = (value, fallback = "—") => typeof value === "string" && value.trim() ? value : fallback;
  const auctionReasonText = (value, fallback) => AUCTION_REASON_LABELS[value] || (/^[a-z]+(?:_[a-z]+)+$/.test(value || "")
    ? "核验依据待补充" : evidenceText(value, fallback));
  function auctionEvaluation(stock) {
    const value = stock?.auction_evaluation;
    if (value?.schema === "auction-rule-evaluation/v1" && Object.hasOwn(AUCTION_STATUS_LABELS, value.status) && Array.isArray(value.rows)) return value;
    return {status:"missing",status_label:"待核验",reason:"缺少逐项竞价数据",rows:[],counts:{}};
  }
  const auctionConfirmed = (stock, mode) => mode === "live" ? auctionEvaluation(stock).status === "pass"
    : Boolean(stock.auction_confirmed || stock.events?.some(event => (event?.type || event) === "AUCTION_ENTRY_CONFIRMED"));
  function auctionCounts(evaluation) {
    return Object.fromEntries(Object.keys(AUCTION_ROW_LABELS).map(status => [status,
      Number.isInteger(evaluation.counts?.[status]) && evaluation.counts[status] >= 0 ? evaluation.counts[status]
        : evaluation.rows.filter(row => row?.status === status).length]));
  }
  const auctionCountText = evaluation => Object.entries(auctionCounts(evaluation))
    .map(([status, count]) => `${AUCTION_ROW_LABELS[status]} ${count}`).join(" · ");

  function validFeed(feed, mode) {
    return feed && feed.schema === "live-sniper-web/v1" && feed.signal_boundary === BOUNDARY
      && feed.mode === mode && Array.isArray(feed.stocks)
      && feed.stocks.every(row => row && typeof row.code === "string")
      && new Set(feed.stocks.map(row => row.code)).size === feed.stocks.length;
  }

  function chartModel(points) {
    const original = Array.isArray(points) ? points : [];
    const accepted = original.filter(point => point && timeValue(point.at) !== null);
    const pricePoints = accepted.filter(p => numeric(p.price) && p.price > 0);
    const values = accepted.flatMap(point => [point.price, point.vwap].filter(value => numeric(value) && value > 0));
    if (!values.length || !pricePoints.length) return null;
    const times = accepted.map(point => timeValue(point.at));
    const start = Math.min(...times), end = Math.max(...times);
    let low = Math.min(...values), high = Math.max(...values);
    const pad = Math.max((high - low) * .18, high * .001, .01);
    low -= pad; high += pad;
    const x = at => end === start ? 200 : 8 + (timeValue(at) - start) / (end - start) * 390;
    const y = value => 12 + (high - value) / (high - low) * 88;
    const segments = key => {
      const result = []; let current = [];
      // 采样点可能因亚秒级时间戳抖动而乱序，先按时间排序再连线，避免线段被打碎成孤立点；
      // 时间缺失/无效的点按原始序号留在原位，作为断点参与分段
      const ordered = original
        .map((point, index) => ({point, index, at: point && timeValue(point.at)}))
        .sort((a, b) => a.at === null || b.at === null ? a.index - b.index : a.at - b.at || a.index - b.index);
      for (const {point, at} of ordered) {
        // 无效或缺失的数据点必须断开曲线，不得跨过去连线
        if (at === null || !numeric(point[key]) || point[key] <= 0) {
          if (current.length) result.push(current);
          current = [];
          continue;
        }
        current.push([x(point.at), y(point[key])]);
      }
      if (current.length) result.push(current);
      return result;
    };
    const maxP = Math.max(...pricePoints.map(p => p.price));
    const minP = Math.min(...pricePoints.map(p => p.price));
    const lastP = pricePoints[pricePoints.length - 1].price;
    const firstP = pricePoints[0].price;
    const midP = (maxP + minP) / 2;
    return {
      price: segments("price"),
      vwap: segments("vwap"),
      start: accepted[0].at,
      end: accepted[accepted.length - 1].at,
      count: pricePoints.length,
      maxPrice: maxP,
      minPrice: minP,
      midPrice: midP,
      lastPrice: lastP,
      firstPrice: firstP,
      maxY: y(maxP),
      minY: y(minP),
      midY: y(midP),
      lastX: x(pricePoints[pricePoints.length - 1].at),
      lastY: y(lastP),
    };
  }

  function createController({fetcher, draw, connection, schedule = setTimeout, cancel = clearTimeout}) {
    const refreshMs = 1000;
    let mode = "live", generation = 0, timer = null, reviewTimer = null, demo = null, lastFeed = null;
    let expiryTimer = null;
    let lastQuotes = null, reviewCandidate = null, matchedReview = null, currentScope = null, manualState = null;
    let quoteError = false, reviewError = null;
    const requests = new Set();
    function stop() {
      generation += 1;
      if (timer !== null) cancel(timer);
      if (reviewTimer !== null) cancel(reviewTimer);
      if (expiryTimer !== null) cancel(expiryTimer);
      timer = null;
      reviewTimer = null;
      expiryTimer = null;
      for (const requestController of requests) requestController.abort();
    }
    async function request(path, expectedGeneration) {
      const requestController = new AbortController();
      requests.add(requestController);
      const timeout = schedule(() => requestController.abort(), 8000);
      try {
        const cacheBustUrl = path + (path.includes("?") ? "&" : "?") + "_t=" + Date.now();
        const response = await fetcher(cacheBustUrl, {cache:"no-store", signal:requestController.signal});
        if (!response.ok) throw Error("feed_unavailable");
        const data = await response.json();
        return expectedGeneration === generation ? data : null;
      } finally { cancel(timeout); requests.delete(requestController); }
    }
    function scope(value, review = false) {
      const batch = review ? value?.batch_id : value?.handoff?.batch_id;
      const date = review ? value?.trade_date : value?.handoff?.target_trade_date;
      return typeof value?.workspace_id === "string" && value.workspace_id && typeof batch === "string" && batch
        && typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? JSON.stringify([value.workspace_id,batch,date]) : null;
    }
    function acceptReview(fresh = false) {
      if (!currentScope || !reviewCandidate) return;
      if (scope(reviewCandidate,true) !== currentScope) {reviewError="identity_mismatch";return;}
      if (matchedReview && timeValue(reviewCandidate.generated_at) < timeValue(matchedReview.generated_at)) {reviewError="older_result";return;}
      matchedReview=reviewCandidate;if(fresh)reviewError=null;
    }
    function publish() {
      if (!lastQuotes) return;
      if(expiryTimer !== null)cancel(expiryTimer);
      expiryTimer=null;
      const now=Date.now();let nextDeadline=null;
      if(manualState && lastQuotes.manual_watch_revision >= manualState.revision)manualState=null;
      const manualRows = new Map((manualState?.stocks || []).map(row=>[row.code,row]));
      const reviews = new Map((matchedReview?.stocks || []).map(row=>[row.code,row]));
      const stocks = lastQuotes.stocks.filter(stock=>(manualRows.get(stock.code)?.manual_label || stock.manual_label) !== "sold").map(stock=>{
        const quote={...stock};delete quote.review_status;delete quote.intraday_review;
        const manual=manualRows.get(stock.code);
        if(manual){quote.manual_label=manual.manual_label;quote.manual_revision=manual.manual_revision;}
        const currentStatus=lastQuotes.handoff?.status === "stopped" ? "stopped"
          : lastQuotes.handoff?.status === "withdrawn" ? "withdrawn"
          : (stock.observation_status ?? stock.monitoring_status);
        if(["stopped","withdrawn","invalidated","withdrawn_due_to_data_or_method_error"].includes(currentStatus))
          return {...quote,review_status:currentStatus === "stopped" ? "stopped" : "withdrawn"};
        const review=reviews.get(stock.code);
        const deadline=timeValue(review?.intraday_review?.deadline_at);
        if(review?.review_status === "accepted" && review.intraday_review?.status === "accepted" && deadline !== null){
          if(now >= deadline)return {...quote,review_status:"expired",intraday_review:{...review.intraday_review,
            status:"expired",qa_status:"accepted",reviewed_alert_direction:review.intraday_review.alert_direction,alert_direction:"none"}};
          nextDeadline=nextDeadline === null ? deadline : Math.min(nextDeadline,deadline);
        }
        return review ? {...quote,review_status:review.review_status,intraday_review:review.intraday_review} : quote;
      });
      lastFeed={...lastQuotes,stocks,manual_watch_revision:manualState?.revision ?? lastQuotes.manual_watch_revision,review_feed_error:currentScope ? reviewError : null};
      draw(lastFeed);
      if(nextDeadline !== null)expiryTimer=schedule(publish,nextDeadline-now);
      if(quoteError)connection("error","行情连接中断 · 保留上次画面");
      else if(currentScope && reviewError)connection("error","行情正常更新 · 盘中复核连接异常（保留上次匹配结果）");
      else connection("connected",`每 ${refreshMs / 1000} 秒自动更新`);
    }
    async function live(expectedGeneration) {
      try {
        let feed = await request("./sniper-feed.json", expectedGeneration);
        if (expectedGeneration !== generation) return;
        if (!validFeed(feed, "live")) throw Error("feed_invalid");
        // 本地 8765 会把 /sniper-feed.json 拦截为运行时时钟快照(无生命周期 phase, 分页会滤空);
        // 战役分页页优先读取静态盘后导出: 百分号编码路径绕过该拦截路由, 静态托管站点解码后仍是同一文件
        if (LIFECYCLE_PHASE_RE.test(phaseFilter || "") && !hasLifecyclePhases(feed)) {
          try {
            const staticFeed = await request("./%73niper-feed.json", expectedGeneration);
            if (expectedGeneration !== generation) return;
            if (validFeed(staticFeed, "live")) feed = staticFeed;
          } catch (aliasError) { /* 静态别名不可用时保留运行时快照 */ }
        }
        if (lastQuotes?.run_id === feed.run_id
          && timeValue(feed.generated_at) !== null && timeValue(lastQuotes.generated_at) !== null
          && timeValue(feed.generated_at) < timeValue(lastQuotes.generated_at)) throw Error("feed_older");
        if(Number.isInteger(lastQuotes?.manual_watch_revision) && Number.isInteger(feed.manual_watch_revision)
          && feed.manual_watch_revision < lastQuotes.manual_watch_revision)throw Error("manual_revision_older");
        const nextScope=scope(feed);
        if(nextScope !== currentScope){matchedReview=null;reviewError=null;currentScope=nextScope;}
        try {
          const mw = await request("./midday-watch.json", expectedGeneration);
          if (expectedGeneration === generation && mw && Array.isArray(mw.stocks) && mw.signal_boundary === BOUNDARY) {
            middayWatchDoc = mw;
          }
        } catch (_mwErr) { /* 午盘临时观察独立容错，不影响正式池 */ }
        lastQuotes=feed;quoteError=false;acceptReview();publish();
      } catch (error) {
        if (expectedGeneration !== generation) return;
        quoteError=true;
        if(lastQuotes)publish();
        else connection("error","暂时无法连接 · 正在重试");
      }
      if (expectedGeneration === generation) timer = schedule(() => live(expectedGeneration), refreshMs);
    }
    async function reviews(expectedGeneration) {
      try {
        const data=await request("./intraday-review-feed.json",expectedGeneration);
        if(expectedGeneration !== generation)return;
        if(!data || data.schema !== "intraday-review-web/v1" || data.signal_boundary !== BOUNDARY
          || data.mode !== "live" || !scope(data,true) || timeValue(data.generated_at) === null
          || typeof data.status !== "string" || data.status === "error"
          || !Array.isArray(data.stocks) || !data.stocks.every(row=>row && typeof row.code === "string" && typeof row.review_status === "string")
          || new Set(data.stocks.map(row=>row.code)).size !== data.stocks.length)throw Error("review_feed_invalid");
        reviewCandidate=data;acceptReview(true);publish();
      } catch(error) {
        if(expectedGeneration !== generation)return;
        reviewError="unavailable";publish();
      }
      if(expectedGeneration === generation)reviewTimer=schedule(()=>reviews(expectedGeneration),refreshMs);
    }
    function play(frames, index, expectedGeneration) {
      if (expectedGeneration !== generation) return;
      lastFeed = frames[index]; draw(lastFeed);
      connection("demo", index === frames.length - 1 ? "演练完成 · 可重新播放" : `演练预览 · ${index + 1} / ${frames.length}`);
      if (index + 1 < frames.length) timer = schedule(() => play(frames, index + 1, expectedGeneration), 1000);
    }
    async function select(nextMode) {
      stop(); mode = nextMode; lastFeed = null; lastQuotes=null;reviewCandidate=null;matchedReview=null;currentScope=null;
      quoteError=false;reviewError=null;
      const expectedGeneration = generation;
      connection(mode === "demo" ? "demo" : "loading", mode === "demo" ? "正在准备演练" : "正在连接");
      draw(null, mode);
      if (mode === "live") return Promise.all([live(expectedGeneration),reviews(expectedGeneration)]);
      try {
        if (!demo) {
          const data = await request("./sniper-demo.json", expectedGeneration);
          if (expectedGeneration !== generation) return;
          if (!data || data.schema !== "live-sniper-demo/v1" || data.signal_boundary !== BOUNDARY
            || !Array.isArray(data.frames) || !data.frames.length || !data.frames.every(frame => validFeed(frame, "demo"))) throw Error("demo_invalid");
          demo = data.frames;
        }
        play(demo, 0, expectedGeneration);
      } catch (error) {
        if (expectedGeneration === generation) connection("error", "演练暂时不可用 · 点击刷新重试");
      }
    }
    function refresh() {
      if (mode === "demo") return select(mode);
      stop(); connection("loading", "正在刷新"); return Promise.all([live(generation),reviews(generation)]);
    }
    function applyManualState(state) {
      if(!state || state.schema !== "manual-watch-state/v1" || state.signal_boundary !== BOUNDARY
        || !Number.isInteger(state.revision) || state.revision < 0 || !Array.isArray(state.stocks)
        || !state.stocks.every(row=>row && typeof row.code === "string" && ["bought","sold"].includes(row.manual_label))
        || new Set(state.stocks.map(row=>row.code)).size !== state.stocks.length
        || state.revision < (manualState?.revision ?? lastQuotes?.manual_watch_revision ?? 0))return false;
      manualState=state;if(mode === "live")publish();return true;
    }
    return {select, refresh, stop, applyManualState, getMode:() => mode};
  }

  const api = {validFeed, chartModel, createController, numberText, percent, clock, auctionEvaluation};
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof document === "undefined") return;
  window.sniperFrontend = api;
  const byId = id => document.getElementById(id);
  const el = (tag, className, text) => {const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node;};
  const svgEl = (tag, attributes) => {const node = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [key,value] of Object.entries(attributes || {})) node.setAttribute(key,String(value)); return node;};
  const cards = new Map();
  let displayedMode = "live", lastRun = null;

  function setConnection(kind, message) {
    const dot = byId("connection-dot");
    if (dot) dot.className = `connection-dot ${kind}`;
    const txt = byId("connection-text");
    if (txt) txt.textContent = message;
    const footer = byId("footer-status");
    if (footer) footer.textContent = message;
  }

  function renderKlineAndEnergy(container, stock) {
    if (!container) return;
    if (!stock || !numeric(stock.price)) {
      const placeholder = el("div", "chart-placeholder");
      const icon = svgEl("svg", {viewBox:"0 0 56 25", "aria-hidden":"true"});
      icon.append(svgEl("path", {d:"M1 20h54M6 15l10-7 10 6 12-10 12 5"}));
      placeholder.append(icon, el("span", "", "等待首个行情采样")); container.replaceChildren(placeholder); return;
    }

    const price = numeric(stock.price) && stock.price > 0 ? stock.price : 10;
    const prevClose = numeric(stock.prevClose) && stock.prevClose > 0 ? stock.prevClose : price;
    const openP = numeric(stock.open) && stock.open > 0 ? stock.open : price;
    const highP = numeric(stock.high) && stock.high > 0 ? Math.max(stock.high, price, openP) : Math.max(price, openP);
    const lowP = numeric(stock.low) && stock.low > 0 ? Math.min(stock.low, price, openP) : Math.min(price, openP);

    const isStarBoard = /^(?:sh\.?)?68/i.test(String(stock.code || "").trim());
    const hasOuterInner = numeric(stock.outerHand) && numeric(stock.innerHand) && (stock.outerHand + stock.innerHand) > 0;
    const outerHands = hasOuterInner ? (isStarBoard ? (stock.outerHand / 100) : stock.outerHand) : null;
    const innerHands = hasOuterInner ? (isStarBoard ? (stock.innerHand / 100) : stock.innerHand) : null;
    const totalHand = hasOuterInner ? (stock.outerHand + stock.innerHand) : 0;
    const buyPct = totalHand > 0 ? Math.min(95, Math.max(5, Math.round((stock.outerHand / totalHand) * 100))) : null;
    const sellPct = buyPct !== null ? (100 - buyPct) : null;

    const b1Hands = numeric(stock.b1Vol) ? (isStarBoard ? (stock.b1Vol / 100) : stock.b1Vol) : null;
    const a1Hands = numeric(stock.a1Vol) ? (isStarBoard ? (stock.a1Vol / 100) : stock.a1Vol) : null;
    const fmtHands = (h) => h === null ? "—" : (h >= 10000 ? `${(h / 10000).toFixed(2)}万手` : `${Math.round(h)}手`);

    const b1P = numeric(stock.b1Price) && stock.b1Price > 0 ? `¥${stock.b1Price.toFixed(2)}` : "—";
    const b1V = b1Hands !== null ? fmtHands(b1Hands) : "—";
    const a1P = numeric(stock.a1Price) && stock.a1Price > 0 ? `¥${stock.a1Price.toFixed(2)}` : "—";
    const a1V = a1Hands !== null ? fmtHands(a1Hands) : "—";

    // 烛台几何计算 (viewBox 0 0 130 80)
    const minP = Math.min(lowP, prevClose) * 0.998;
    const maxP = Math.max(highP, prevClose) * 1.002;
    const pRange = maxP > minP ? maxP - minP : 0.01;
    const toY = (p) => Math.round(72 - ((p - minP) / pRange) * 56);

    const highY = toY(highP);
    const lowY = toY(lowP);
    const openY = toY(openP);
    const closeY = toY(price);
    const prevY = toY(prevClose);

    const isUp = price >= openP;
    const candleColor = isUp ? "#ff334b" : "#00d072";
    const bodyTop = Math.min(openY, closeY);
    const bodyHeight = Math.max(Math.abs(openY - closeY), 3.0);

    const widget = el("div", "kline-energy-widget");

    // 左侧：日内 K 线柱
    const miniCol = el("div", "kline-mini-col");
    const svg = svgEl("svg", { viewBox: "0 0 130 80", class: "mini-kline-svg" });
    
    // 昨收水平虚线
    const refLine = svgEl("line", { x1: 0, x2: 130, y1: prevY, y2: prevY, stroke: "#495b70", "stroke-dasharray": "2 2", "stroke-width": "1" });
    const refText = svgEl("text", { x: 92, y: Math.min(74, Math.max(10, prevY - 2)), fill: "#7e93ab", "font-size": "9", "font-family": "sans-serif" });
    refText.textContent = "昨 " + prevClose.toFixed(2);

    // 影线
    const wick = svgEl("line", { x1: 65, x2: 65, y1: highY, y2: lowY, stroke: candleColor, "stroke-width": "2" });
    // 实体柱
    const body = svgEl("rect", { x: 48, y: bodyTop, width: 34, height: bodyHeight, fill: candleColor, rx: "2" });

    // 极值刻度
    const highText = svgEl("text", { x: 4, y: Math.max(11, highY), fill: "#ff334b", "font-size": "9.5", "font-family": "sans-serif" });
    highText.textContent = "高 " + highP.toFixed(2);
    const lowText = svgEl("text", { x: 4, y: Math.min(76, lowY + 8), fill: "#00d072", "font-size": "9.5", "font-family": "sans-serif" });
    lowText.textContent = "低 " + lowP.toFixed(2);

    svg.append(refLine, refText, wick, body, highText, lowText);
    miniCol.append(svg);

    const isLimitUpSealed = b1Hands !== null && b1Hands > 0 && (!numeric(stock.a1Vol) || stock.a1Vol === 0) && (!numeric(stock.a1Price) || stock.a1Price === 0);
    const isLimitDownSealed = a1Hands !== null && a1Hands > 0 && (!numeric(stock.b1Vol) || stock.b1Vol === 0) && (!numeric(stock.b1Price) || stock.b1Price === 0);
    const outerWanStr = outerHands !== null ? `${(outerHands / 10000).toFixed(1)}万手` : "—";
    const innerWanStr = innerHands !== null ? `${(innerHands / 10000).toFixed(1)}万手` : "—";
    const pctPairStr = buyPct !== null ? `成交外盘 ${buyPct}% / 内盘 ${sellPct}%` : "成交外内盘 —";

    // 右侧：买卖动态红绿粗条（识别涨停/跌停封死盘口，避免一字板散户砸买一被反直觉画成满绿条）
    const barCol = el("div", "energy-bar-col");
    const header = el("div", "energy-bar-header");
    const track = el("div", "energy-bar-track");
    const footer = el("div", "energy-bar-footer");

    if (isLimitUpSealed) {
      header.innerHTML = `<span class="buy-label">🔥 涨停封死 · 买一封单 ${fmtHands(b1Hands)}</span><span class="sell-label">${pctPairStr}</span>`;
      track.innerHTML = `<div class="energy-bar-buy" style="width: 100%;"></div>`;
      footer.innerHTML = `<span>外${outerWanStr}</span><span class="quote-b1a1">买一 ${b1P} (${b1V}) · 卖一 封死(0)</span><span>内${innerWanStr}</span>`;
    } else if (isLimitDownSealed) {
      header.innerHTML = `<span class="buy-label">${pctPairStr}</span><span class="sell-label">跌停封死 · 卖一封单 ${fmtHands(a1Hands)} 💧</span>`;
      track.innerHTML = `<div class="energy-bar-sell" style="width: 100%;"></div>`;
      footer.innerHTML = `<span>外${outerWanStr}</span><span class="quote-b1a1">买一 封死(0) · 卖一 ${a1P} (${a1V})</span><span>内${innerWanStr}</span>`;
    } else if (buyPct !== null) {
      header.innerHTML = `<span class="buy-label">🔥 外盘买 ${buyPct}%</span><span class="sell-label">内盘卖 ${sellPct}% 💧</span>`;
      track.innerHTML = `<div class="energy-bar-buy" style="width: ${buyPct}%;"></div><div class="energy-bar-divider"></div><div class="energy-bar-sell" style="width: ${sellPct}%;"></div>`;
      footer.innerHTML = `<span>${outerWanStr}</span><span class="quote-b1a1">买一 ${b1P} (${b1V}) · 卖一 ${a1P} (${a1V})</span><span>${innerWanStr}</span>`;
    } else {
      header.innerHTML = `<span class="buy-label">外盘买 —</span><span class="sell-label">内盘卖 —</span>`;
      track.innerHTML = `<div class="energy-bar-buy" style="width: 0%;"></div><div class="energy-bar-sell" style="width: 0%;"></div>`;
      footer.innerHTML = `<span>—</span><span class="quote-b1a1">买一 ${b1P} (${b1V}) · 卖一 ${a1P} (${a1V})</span><span>—</span>`;
    }

    barCol.append(header, track, footer);
    widget.append(miniCol, barCol);

    container.replaceChildren(widget);
  }

  function drawChart(container, points, emptyText = "等待首个行情采样") {
    const model = chartModel(points);
    if (!model) {
      const placeholder = el("div", "chart-placeholder");
      const icon = svgEl("svg", {viewBox:"0 0 56 25", "aria-hidden":"true"});
      icon.append(svgEl("path", {d:"M1 20h54M6 15l10-7 10 6 12-10 12 5"}));
      placeholder.append(icon, el("span", "", emptyText)); container.replaceChildren(placeholder); return;
    }
    const svg = svgEl("svg", {viewBox:"0 0 480 136", class:"stock-chart", role:"img", "aria-label":`${model.count} 个行情采样点，实线为价格，虚线为 VWAP`});
    
    // 3 条水平价格标尺线与刻度标签 (最高/中间/最低)
    const ticks = [
      [model.maxY, `高 ¥${model.maxPrice.toFixed(2)}`, "#ff334b"],
      [model.midY, `中 ¥${model.midPrice.toFixed(2)}`, "#8ba2be"],
      [model.minY, `低 ¥${model.minPrice.toFixed(2)}`, "#00d072"]
    ];
    for (const [yPos, label, color] of ticks) {
      const line = svgEl("line", {x1:8, x2:400, y1:yPos, y2:yPos, class:"chart-grid"});
      line.setAttribute("stroke-dasharray", "3 3");
      const text = svgEl("text", {x:406, y:Math.min(108, Math.max(16, yPos + 4)), class:"chart-scale-label"});
      text.textContent = label;
      text.setAttribute("fill", color);
      svg.append(line, text);
    }

    // 绘制 VWAP 虚线与分时价格实线
    for (const [key,cls] of [["vwap","vwap-path"],["price","price-path"]]) {
      for (const segment of model[key]) {
        if (segment.length === 1) svg.append(svgEl("circle", {cx:segment[0][0],cy:segment[0][1],r:key === "price" ? 3.2 : 2, class:key === "price" ? "chart-point" : "vwap-path"}));
        else svg.append(svgEl("path", {d:segment.map((point,index) => `${index ? "L" : "M"}${point[0].toFixed(2)},${point[1].toFixed(2)}`).join(" "),class:cls}));
      }
    }

    // 最新成交点光标 (发光脉冲)
    if (numeric(model.lastX) && numeric(model.lastY)) {
      const pulseBg = svgEl("circle", {cx:model.lastX, cy:model.lastY, r:6, class:"chart-last-pulse"});
      const pulse = svgEl("circle", {cx:model.lastX, cy:model.lastY, r:3.5, class:"chart-last-point"});
      const pColor = model.lastPrice >= model.firstPrice ? "#ff334b" : "#00d072";
      pulseBg.setAttribute("fill", pColor);
      pulseBg.setAttribute("opacity", "0.4");
      pulse.setAttribute("fill", pColor);
      svg.append(pulseBg, pulse);
    }

    // 底部时间刻度
    const start = svgEl("text", {x:8, y:128, class:"chart-label"});
    start.textContent = clock(model.start);
    const midTime = timeValue(model.start) + (timeValue(model.end) - timeValue(model.start)) / 2;
    const mid = svgEl("text", {x:204, y:128, class:"chart-label", "text-anchor":"middle"});
    mid.textContent = clock(midTime);
    const end = svgEl("text", {x:400, y:128, class:"chart-label", "text-anchor":"end"});
    end.textContent = clock(model.end);
    
    svg.append(start, mid, end);
    container.replaceChildren(svg);
  }

  function createCard() {
    const card = el("article", "stock-card");
    const heading = el("div", "card-heading"), identity = el("div", "stock-identity");
    const name = el("h3", "stock-name"), code = el("div", "stock-code"), status = el("span", "stock-status");
    const auctionBadge = el("span", "auction-confirmed-badge", "竞价达标"); auctionBadge.hidden = true;
    const cycleBadge = el("span", "cycle-badge"); cycleBadge.hidden = true;
    identity.append(name, auctionBadge, code, cycleBadge); heading.append(identity, status);

    // 一体化固定高度监控状态栏 (槽位锁定 28px，绝不参差)
    const unifiedBanner = el("div", "unified-status-banner");
    const radarDot = el("span", "live-radar-dot");
    const bannerTitle = el("strong", "banner-title");
    const bannerScore = el("span", "banner-score-badge");
    const bannerDesc = el("span", "banner-desc");
    const bannerPulse = el("span", "banner-pulse-clock");
    unifiedBanner.append(radarDot, bannerTitle, bannerScore, bannerDesc, bannerPulse);

    const priceRow = el("div", "price-row"), price = el("strong", "stock-price"), change = el("span", "stock-change");
    priceRow.append(price,change,el("span", "price-label", "最新价 / 元"));
    const metrics = el("div", "metric-grid");
    const metricRefs = ["累计成交", "分时 VWAP", "偏离 VWAP"].map(label => {
      const box = el("div", "metric"), value = el("strong"); box.append(el("span","",label),value); metrics.append(box); return value;
    });
    const chart = el("div", "chart-area"), legend = el("div", "chart-legend"), keys = el("div", "chart-legend-items");
    for (const [label,cls] of [["价格",""],["VWAP","vwap-key"]]) {const key = el("span");key.append(el("i",cls),document.createTextNode(label));keys.append(key);}
    const quoteAt = el("span"); legend.append(keys,quoteAt);
    const conditions = el("section", "conditions"), chips = el("div", "condition-list");conditions.append(el("h3","","观察条件"),chips);
    const auctionBox = el("section", "auction-box"); auctionBox.hidden = true;
    const hypothesis = el("p", "hypothesis-preview"), latest = el("div", "latest-event");
    const reviewState = el("div", "review-state"), reviewStatus = el("span", "review-status"), reviewSummary = el("p", "review-summary"), reviewAlert = el("span", "review-alert");
    reviewState.append(reviewStatus,reviewAlert,reviewSummary);
    const manualControls=el("div","manual-controls"), manualLabel=el("span","manual-label","进出场标记");
    manualControls.setAttribute("aria-label","进出场标记");
    const pnlEl=el("span","pnl-indicator"), exitSignalEl=el("span","exit-signal");
    pnlEl.hidden=true; exitSignalEl.hidden=true;
    // L3: 价格提醒徽章
    const alertBadge=el("button","price-alert-badge");
    alertBadge.type="button"; alertBadge.hidden=true;
    alertBadge.title="点击设置价格提醒阈值（相对进场价）";
    const entryButton=el("button","mark-entry entry-button","进场"), exitButton=el("button","mark-exit exit-button","出场"), manualMessage=el("p","manual-message");
    entryButton.type=exitButton.type="button";manualMessage.hidden=true;manualMessage.setAttribute("role","status");
    manualControls.append(manualLabel,pnlEl,exitSignalEl,alertBadge,entryButton,exitButton,manualMessage);
    const details = el("details", "card-details"), summary = el("summary", "", "观察要点与记录"), content = el("div", "detail-content");
    details.open = false;
    const description = el("p"), original = el("div", "source-conditions"), intraday = el("div", "intraday-conditions"), eventList = el("ol", "event-list"); content.append(description,original,intraday,eventList);details.append(summary,content);
    card.append(heading,unifiedBanner,priceRow,metrics,chart,legend,conditions,auctionBox,hypothesis,reviewState,manualControls,latest,details);
    const ref={card,unifiedBanner,radarDot,bannerTitle,bannerScore,bannerDesc,bannerPulse,name,code,status,auctionBadge,cycleBadge,price,change,metricRefs,chart,quoteAt,chips,auctionBox,hypothesis,reviewState,reviewStatus,reviewSummary,reviewAlert,manualControls,manualLabel,pnlEl,exitSignalEl,alertBadge,entryButton,exitButton,manualMessage,latest,details,summary,description,original,intraday,eventList,chartSignature:null,auctionSignature:null,eventSignature:null,conditionSignature:null,reviewSignature:null,manualBusy:false,prevPrice:null,priceAlertPct:null,priceAlertTriggered:false};
    entryButton.addEventListener("click",()=>markManual(ref,"mark_bought"));
    exitButton.addEventListener("click",()=>markManual(ref,"mark_sold"));
    // L3: 价格提醒 — 点击循环切换阈值: 无 → +3% → +5% → +10% → -3% → -5% → 无
    alertBadge.addEventListener("click",()=>{
      const thresholds=[null,3,5,10,-3,-5];
      const cur=ref.priceAlertPct;
      const idx=thresholds.indexOf(cur);
      ref.priceAlertPct=thresholds[(idx+1)%thresholds.length];
      ref.priceAlertTriggered=false;
      // Persist to localStorage
      try{
        const key="priceAlert_"+ref.code.textContent;
        if(ref.priceAlertPct===null) localStorage.removeItem(key);
        else localStorage.setItem(key,String(ref.priceAlertPct));
      }catch(e){}
      updatePriceAlertBadge(ref);
    });
    // Load persisted alert on card creation
    try{
      const saved=localStorage.getItem("priceAlert_"+ref.code.textContent);
      if(saved!==null){const v=parseFloat(saved);if(!isNaN(v))ref.priceAlertPct=v;}
    }catch(e){}
    return ref;
  }

  function manualButtons(ref) {
    const unavailable=ref.manualBusy || ref.manualMode !== "live" || !Number.isInteger(ref.manualRevision);
    ref.entryButton.disabled=unavailable || ref.manualValue === "bought";
    ref.exitButton.disabled=unavailable || ref.manualValue !== "bought";
  }

  async function markManual(ref,action) {
    if(ref.manualBusy || ref.manualMode !== "live" || controller.getMode() !== "live")return;
    if(!Number.isInteger(ref.manualRevision)){
      ref.manualMessage.hidden=false;ref.manualMessage.textContent="本地标记尚未就绪，请刷新后重试。";return;
    }
    ref.manualBusy=true;manualButtons(ref);ref.manualMessage.hidden=false;ref.manualMessage.textContent="正在保存本地观察标签…";
    const requestController=new AbortController(), timeout=setTimeout(()=>requestController.abort(),8000);
    try {
      const response=await fetch("./manual-watch.json",{method:"POST",cache:"no-store",signal:requestController.signal,
        headers:{"Content-Type":"application/json"},body:JSON.stringify({code:ref.manualCode,action,request_id:crypto.randomUUID(),expected_revision:ref.manualRevision})});
      if(response.status === 409)throw Error("conflict");
      if(!response.ok)throw Error("unconfirmed");
      const state=await response.json(), expected=action === "mark_bought" ? "bought" : "sold";
      if(!Array.isArray(state?.stocks) || !state.stocks.some(row=>row.code === ref.manualCode && row.manual_label === expected)
        || !controller.applyManualState(state))throw Error("unconfirmed");
      ref.manualMessage.textContent=expected === "bought" ? "已标记进场，持续监控至出场。" : "已标记出场，停止监控，记录已保留。";
      if(controller.getMode() === "live")void controller.refresh();
    } catch(error) {
      ref.manualMessage.textContent=error.message === "conflict" ? "记录已更新，请刷新核对后再操作。" : "标记结果未确认，请刷新核对后再操作。";
    } finally {clearTimeout(timeout);ref.manualBusy=false;manualButtons(ref);}
  }

  function originalConditionNodes(value) {
    if (Array.isArray(value)) {
      const list=el("ul", "original-condition-list");
      for(const entry of value){const item=el("li");item.append(originalConditionNodes(entry));list.append(item);}
      return list;
    }
    if (value && typeof value === "object") {
      const group=el("dl", "original-condition-fields");
      for(const [key,item] of Object.entries(value)){
        if(key === "calendar_ref") continue;
        const row=el("div");const content=el("dd");content.append(originalConditionNodes(item));
        row.append(el("dt","",CONDITION_LABELS[key] || key),content);group.append(row);
      }
      return group;
    }
    return el("span","",value === null ? "未提供" : String(value));
  }

  function renderAuctionEvidence(container, evaluation, tradeDate) {
    const heading = el("div", "auction-evidence-heading");
    heading.append(el("h3", "", "竞价逐项核验"), el("span", `auction-result status-${evaluation.status}`,
      evidenceText(evaluation.status_label, AUCTION_STATUS_LABELS[evaluation.status])));
    const date = evidenceText(evaluation.target_trade_date, evidenceText(tradeDate));
    const meta = el("p", "auction-evidence-meta", `观察日 ${date} · 核验时点 ${evidenceText(evaluation.evaluated_at)}`);
    const connection = evaluation.source_connection;
    const sourceLine = el("p", "auction-source-connection auction-evidence-meta");
    sourceLine.hidden = !connection || typeof connection !== "object";
    if (!sourceLine.hidden) {
      const connected = connection.source === "TDX_NATIVE_REAL" && ["available", "partial"].includes(connection.status);
      const parts = [connected ? "通达信已接通" : "通达信尚未确认连接"];
      if (connected && Number.isInteger(connection.book_depth) && connection.book_depth > 0) parts.push(`${connection.book_depth} 档盘口`);
      const fieldCount = Array.isArray(connection.l2_fields) ? new Set(connection.l2_fields.filter(value => typeof value === "string")).size : 0;
      if (connected && fieldCount) parts.push(`${fieldCount} 项 L2 汇总`);
      parts.push(connection.source_time_precision === "day"
        ? `行情日期 ${evidenceText(connection.source_data_at)}（源未提供秒级时点） · 读取于 ${evidenceText(connection.observed_at)}`
        : `数据时点 ${evidenceText(connection.source_data_at)}`);
      if (connection.reason) {
        const reason = {native_capabilities_partial:"已取得部分数据，其余项目待核实",
          official_sdk_connected_partial_capabilities:"已取得真实数据；其余竞价指标按下方证据核验",
          native_request_timeout:"通达信读取超时，本次数据尚不可核验",
          native_request_in_progress:"正在等待通达信返回本次数据",
          tdx_snapshot_response_missing:"本次通达信行情回包为空",
          native_client_not_checked:"等待读取通达信数据",client_not_logged_in:"通达信尚未登录",
          native_snapshot_unavailable:"暂未取得通达信数据"}[connection.reason];
        parts.push(reason || (/^[a-zA-Z0-9_:.-]+$/.test(connection.reason)
          ? AUCTION_REASON_LABELS[connection.reason] || "连接或数据完整性待核实" : evidenceText(connection.reason)));
      }
      sourceLine.textContent = parts.join(" · ");
    }
    const counts = el("p", "auction-evidence-counts", auctionCountText(evaluation));
    const reason = el("p", "auction-evidence-reason", evidenceText(evaluation.reason_label, auctionReasonText(evaluation.reason, "逐项结果如下")));
    const note = el("p", "auction-evidence-note", "阈值沿用已存规则；本股比较依据逐项列示。原文保留在详情中。");
    // 2026-11-11 起卡片不再展开竞价逐项明细：只保留汇总(状态徽章/计数/原因)，
    // 逐项 rows 仍完整保留在 sniper-feed.json 的 auction_evaluation.rows 中，不丢数据
    container.replaceChildren(heading,sourceLine,meta,counts,reason,note);
  }

  function updateCard(ref, stock, feed, asOf = window.LifecycleModel.today()) {
    const events = Array.isArray(stock.events) ? stock.events.filter(event => event && typeof event.type === "string") : [];
    const latest = events[events.length - 1];
    const gaps = Array.isArray(stock.gaps) ? stock.gaps.filter(gap => typeof gap === "string") : [];
    const benchmark = stock.benchmark && typeof stock.benchmark === "object" ? stock.benchmark : {};
    const original = feed.mode === "live" && stock.original_conditions && typeof stock.original_conditions === "object" ? stock.original_conditions : null;
    const evaluation = feed.mode === "live" ? auctionEvaluation(stock) : null;
    const eligible = observationEligible(stock);
    const monitoringStatus = feed.handoff?.status === "stopped" ? "stopped" : stock.observation_status || stock.monitoring_status;
    const monitorLabel = {waiting:"等待观察",eligible:"等待观察",active:"行情观察中",paused:"午休 · 暂停采样",closed:"已收盘",expired:"期限已到 · 已停采",expired_unverified:"期限已到 · 已停采",stopped:"监控已停止",withdrawn:"原判断已撤回",unverifiable:"暂停观察",invalidated:"原条件已失效",withdrawn_due_to_data_or_method_error:"原判断已撤回"}[monitoringStatus];
    const statusText = original ? monitorLabel || (eligible === false ? "当前未采样" : "等待行情") : latest ? eventLabel(latest) : gaps.length ? "数据待补" : !numeric(stock.price) ? "等待行情" : feed.status === "finished" ? "观察结束" : "动态观察";
    const statusTone = latest?.type === "REVERSAL_TRIGGERED" ? "purple" : latest?.type === "AUCTION_ENTRY_CONFIRMED" ? "positive" : latest?.type === "VWAP_DEFENSE_TRIGGERED" ? "negative" : gaps.length || latest?.type === "BOOK_BID1_VOLUME_DROP" ? "warning" : "";
    ref.card.className = `stock-card ${original ? "conditional" : ""} ${tone(stock.change_pct)}`;
    ref.name.textContent = stock.name || stock.code; ref.code.textContent = stock.code;
    const relativeDay = window.LifecycleModel.cohort(stock,asOf,feed.handoff?.target_trade_date);
    const rec = typeof stock.recommendation === "string" ? stock.recommendation : "";
    const badgeLabel = window.LifecycleModel.cohortLabel(relativeDay);
    if (badgeLabel) {
      ref.cycleBadge.hidden = false;
      const suffix = rec === "avoid" ? " · 回避" : rec === "exit" ? " · 出场" : rec === "observe_only" ? " · 仅观察" : rec === "watch_only" ? " · 仅看" : rec === "watch_cautious" ? " · 谨慎" : "";
      let label = badgeLabel;
      ref.cycleBadge.textContent = `${label}${suffix}`;
      ref.cycleBadge.title = `目标交易日：${window.LifecycleModel.targetDate(stock,feed.handoff?.target_trade_date) || "待核对"} · 以 ${asOf} 为今日`;
      ref.cycleBadge.className = `cycle-badge ${cycleClass(label, rec)}`;
    } else {
      ref.cycleBadge.hidden = true;
      ref.cycleBadge.textContent = "";
      ref.cycleBadge.className = "cycle-badge";
    }
    const isAuctionConfirmed = auctionConfirmed(stock, feed.mode);
    ref.auctionBadge.hidden = !isAuctionConfirmed;

    // 一体化固定高度状态横幅与变色机制 (永不参差，槽位严格固定)
    const isDefenseAlarm = Boolean(stock.defense_alarm);
    const cTier = evaluation && !isAuctionConfirmed && stock.conviction_tier === "auction_lead" ? "observing" : stock.conviction_tier || "observing";
    const cScore = stock.conviction_score;
    const cPulseAt = stock.live_pulse_at || stock.source_data_at;

    ref.card.classList.remove("conviction-surge", "conviction-strengthening", "conviction-weakening", "conviction-auction", "defense-alarm-active", "auction-confirmed");
    if (isDefenseAlarm) {
      ref.card.classList.add("defense-alarm-active");
      playLethalDefenseAlarm(stock.code);
    } else if (cTier === "surge") {
      ref.card.classList.add("conviction-surge");
    } else if (cTier === "strengthening") {
      ref.card.classList.add("conviction-strengthening");
    } else if (isAuctionConfirmed) {
      ref.card.classList.add("conviction-auction");
    } else if (cTier === "weakening") {
      ref.card.classList.add("conviction-weakening");
    }

    const verdict = stock.auction_verdict;
    const isCriticRejected = (stock.critic_verdict === "REJECTED_BY_CRITIC");
    const isVetoed = evaluation ? evaluation.status === "fail" : (verdict === "AUCTION_VETOED" || isCriticRejected);
    const isGold = evaluation ? isAuctionConfirmed : (verdict === "AUCTION_ENTRY_CONFIRMED" || isAuctionConfirmed) && !isCriticRejected;

    const criticDesc = (stock.critic_flaws && stock.critic_flaws.length > 0) ? stock.critic_flaws[0] : (stock.auction_reason || "竞价低开/缩量不及预期");

    if (evaluation) {
      const tier = isAuctionConfirmed ? "auction_lead" : isVetoed ? "weakening" : "observing";
      ref.unifiedBanner.className = `unified-status-banner tier-${tier} ${isDefenseAlarm ? "alarm" : ""}`;
      ref.bannerTitle.textContent = evidenceText(evaluation.status_label, AUCTION_STATUS_LABELS[evaluation.status]);
      ref.bannerScore.textContent = `${auctionCounts(evaluation).pass}/${evaluation.rows.length} 项达标`;
      ref.bannerScore.className = `banner-score-badge score-${tier}`;
      ref.bannerDesc.textContent = evidenceText(evaluation.reason_label, auctionReasonText(evaluation.reason, "逐项证据见下方"));
      ref.bannerDesc.title = ref.bannerDesc.textContent;
    } else if (isVetoed) {
      ref.card.classList.add("auction-vetoed-card");
      if (ref.entryButton) {
        ref.entryButton.disabled = true;
        ref.entryButton.title = `挑刺官一票否决 (${stock.critic_score || 0}分): ${criticDesc}`;
      }
      ref.unifiedBanner.className = "unified-status-banner tier-weakening alarm";
      ref.bannerTitle.textContent = isCriticRejected ? "🚫 挑刺官否决" : "🚫 竞价否决";
      ref.bannerScore.textContent = `${stock.critic_score ? Math.round(stock.critic_score) : 0}分`;
      ref.bannerScore.className = "banner-score-badge score-weakening";
      ref.bannerDesc.textContent = criticDesc;
    } else {
      ref.card.classList.remove("auction-vetoed-card");
      if (ref.entryButton) {
        ref.entryButton.disabled = false;
        ref.entryButton.title = "";
      }
      ref.unifiedBanner.className = `unified-status-banner tier-${cTier} ${isDefenseAlarm ? "alarm" : ""}`;
      
      if (isDefenseAlarm) {
        ref.bannerTitle.textContent = "🚨 弱势防守";
        ref.bannerScore.textContent = `${cScore || 5}分`;
        ref.bannerScore.className = "banner-score-badge score-weakening";
        ref.bannerDesc.textContent = `偏离均线 ${percent(stock.vwap_bias_pct)}，警惕诱多！`;
      } else if (isGold && cTier === "surge") {
        ref.bannerTitle.textContent = "👑 金标 · 🔥 极度确立";
        ref.bannerScore.textContent = `${cScore || 100}分`;
        ref.bannerScore.className = "banner-score-badge score-surge";
        ref.bannerDesc.textContent = `主力强力封板 (${percent(stock.change_pct)})`;
      } else if (isGold) {
        ref.bannerTitle.textContent = "👑 竞价金标";
        ref.bannerScore.textContent = `${cScore || 85}分`;
        ref.bannerScore.className = "banner-score-badge score-auction_lead";
        ref.bannerDesc.textContent = `真金白银超预期抢筹，均线上方蓄势`;
      } else if (verdict === "WASH_STANDBY") {
        ref.bannerTitle.textContent = "⏳ 反抽观察";
        ref.bannerScore.textContent = `${cScore || 60}分`;
        ref.bannerScore.className = "banner-score-badge score-auction_lead";
        ref.bannerDesc.textContent = stock.auction_reason || "高开量能稍逊，观察09:30-10:00回踩承接";
      } else if (cTier === "surge") {
        ref.bannerTitle.textContent = "🔥 盘中爆发";
        ref.bannerScore.textContent = `${cScore || 90}分`;
        ref.bannerScore.className = "banner-score-badge score-surge";
        ref.bannerDesc.textContent = `放量突破，主力买盘强劲 (${percent(stock.change_pct)})`;
      } else if (cTier === "strengthening") {
        ref.bannerTitle.textContent = "⚡ 持续走强";
        ref.bannerScore.textContent = `${cScore || 75}分`;
        ref.bannerScore.className = "banner-score-badge score-strengthening";
        ref.bannerDesc.textContent = `均线共振良好，分时稳步抬升`;
      } else if (cTier === "weakening") {
        ref.bannerTitle.textContent = "🛡️ 偏弱防守";
        ref.bannerScore.textContent = `${cScore || 30}分`;
        ref.bannerScore.className = "banner-score-badge score-weakening";
        ref.bannerDesc.textContent = `反抽乏力，注意防守回踩`;
      } else {
        ref.bannerTitle.textContent = "👀 假说蓄势";
        ref.bannerScore.textContent = `${cScore || 50}分`;
        ref.bannerScore.className = "banner-score-badge score-observing";
        ref.bannerDesc.textContent = `分时震荡整固，等待放量确认`;
      }
    }
    ref.bannerPulse.textContent = evaluation ? clock(evaluation.evaluated_at) : cPulseAt ? clock(cPulseAt) : "";

    if (evaluation) {
      ref.status.textContent = evidenceText(evaluation.status_label, AUCTION_STATUS_LABELS[evaluation.status]);
      ref.status.className = `stock-status ${isAuctionConfirmed ? "positive" : "warning"}`;
    } else if (isAuctionConfirmed) {
      ref.status.textContent = cTier === "surge" ? "🔥 极度确立 · 涨停加速" : "⚡ 竞价达标 · 确定性高";
      ref.status.className = `stock-status positive ${cTier === "surge" ? "surge-status" : "gold-status"}`;
    } else {
      ref.status.textContent = cTier === "strengthening" ? "⚡ 盘中走强 · 均线共振" : statusText;
      ref.status.className = `stock-status ${cTier === "strengthening" ? "purple" : statusTone}`;
    }
    // J5: 价格闪烁 — 价格上涨闪红，下跌闪绿
    const curPrice = numeric(stock.price) ? stock.price : null;
    ref.price.textContent = numberText(stock.price);ref.price.className = `stock-price ${numeric(stock.price) ? tone(stock.change_pct) : "missing"}`;
    if (curPrice !== null && ref.prevPrice !== null && curPrice !== ref.prevPrice) {
      void ref.price.offsetWidth;
      ref.price.classList.add(curPrice > ref.prevPrice ? "price-tick-up" : "price-tick-down");
      setTimeout(()=>ref.price.classList.remove("price-tick-up","price-tick-down"),500);
    }
    ref.prevPrice = curPrice;
    ref.change.textContent = percent(stock.change_pct);ref.change.className = `stock-change ${tone(stock.change_pct)}`;
    ref.metricRefs[0].replaceChildren(document.createTextNode(numberText(stock.turnover_yi)),el("small","","亿"));
    ref.metricRefs[1].textContent = numberText(stock.vwap);ref.metricRefs[2].textContent = percent(stock.vwap_deviation_pct);
    ref.quoteAt.textContent = timeValue(stock.source_data_at) === null ? "行情时点 —" : `行情 ${clock(stock.source_data_at)}`;
    const signature = JSON.stringify([stock.points || [],original && eligible]);
    if (signature !== ref.chartSignature) {renderKlineAndEnergy(ref.chart, stock);ref.chartSignature = signature;}
    const target = Array.isArray(benchmark.target_open_pct) && benchmark.target_open_pct.length === 2 && benchmark.target_open_pct.every(numeric)
      ? `${benchmark.target_open_pct[0] > 0 ? "+" : ""}${benchmark.target_open_pct[0]}% ~ ${benchmark.target_open_pct[1] > 0 ? "+" : ""}${benchmark.target_open_pct[1]}%` : "—";
    const reviewed = ["accepted", "approved", "corrected", "accepted_bounded_research_only", "supported_as_conditional_research_hypothesis"].includes(stock.qa_verdict);
    const chipData = original ? [["原研究审核",reviewed ? "QA 已审" : "QA · " + (stock.qa_verdict || "待确认")],["对抗审查",stock.adversarial_verdict || "—"],["原复核截止",deadlineText(original.deadline_at)]]
      : [["高开",target],["成交",numeric(benchmark.min_turnover_yi) ? `≥ ${numberText(benchmark.min_turnover_yi)} 亿` : "—"],["防守",numeric(benchmark.max_vwap_pullback_pct) ? `${benchmark.max_vwap_pullback_pct}%` : "未配置"]];
    ref.chips.className = `condition-list ${original ? "reviewed-conditions" : ""}`;
    ref.chips.replaceChildren(...chipData.map(([label,value]) => {const chip=el("div","condition-chip");chip.append(el("span","",label),el("strong","",value));return chip;}));
    // Frozen rules remain in details; current evidence and the shared verdict stay visible.
    const auctionSig = JSON.stringify([evaluation,original?.trade_date]);
    if (auctionSig !== ref.auctionSignature) {
      ref.auctionSignature = auctionSig;
      if (evaluation) {
        renderAuctionEvidence(ref.auctionBox, evaluation, original?.trade_date);
        ref.auctionBox.hidden = false;
      } else {
        ref.auctionBox.replaceChildren();
        ref.auctionBox.hidden = true;
      }
    }
    ref.hypothesis.hidden = !original;
    const hText = original && typeof stock.hypothesis === "string" ? stock.hypothesis : "";
    ref.hypothesis.textContent = hText;
    ref.hypothesis.title = hText;
    const intraday = feed.mode === "live" && ["accepted","expired"].includes(stock.review_status) && stock.intraday_review?.status === stock.review_status ? stock.intraday_review : null;
    const originalStatus = {expired_unverified:"原竞价已到期 · 未核实",expired:"原竞价已到期",invalidated:"原竞价条件已失效",withdrawn:"原竞价判断已撤回"}[stock.original_condition_status];
    const reviewLabel = feed.mode === "live" ? (stock.review_status === "expired" ? "盘中复核已到期 · QA 已审历史" : stock.review_status === "accepted" && !intraday ? "盘中复核结果待同步" : REVIEW_LABELS[stock.review_status]) : null;
    ref.reviewState.hidden = !originalStatus && !reviewLabel;
    ref.reviewState.className = `review-state ${["error","uncertain","budget_exhausted"].includes(stock.review_status) ? "warning" : ""}`;
    ref.reviewStatus.textContent = [originalStatus,reviewLabel].filter(Boolean).join(" · ");
    ref.reviewSummary.textContent = intraday && typeof intraday.summary === "string" ? intraday.summary : "";
    ref.reviewSummary.hidden = !ref.reviewSummary.textContent;
    const alertLabel = intraday?.status === "accepted" && {buy:"买入预警",sell:"卖出预警",none:"无方向预警"}[intraday.alert_direction];
    ref.reviewAlert.hidden=!alertLabel;ref.reviewAlert.textContent=alertLabel || "";
    ref.reviewAlert.className=`review-alert ${alertLabel ? intraday.alert_direction : ""}`;
    ref.manualMode=feed.mode;ref.manualCode=stock.code;ref.manualRevision=feed.manual_watch_revision;ref.manualValue=stock.manual_label;
    ref.manualControls.hidden=feed.mode !== "live";
    const entryTime=stock.manual_recorded_at || (stock.manual_buy_event_ref && stock.manual_buy_event_ref.recorded_at);
    const entryPrice=stock.entry_price;
    const priceText=numeric(entryPrice) ? `¥${entryPrice.toFixed(2)}` : "--";
    ref.manualLabel.textContent=stock.manual_label === "bought" ? `持仓中 · 进场 ${priceText} ${entryTime ? clock(entryTime) : "--:--"}` : stock.manual_label === "sold" ? "已出场 · 停止监控" : "进出场标记";
    ref.manualLabel.className=`manual-label ${stock.manual_label === "bought" ? "holding" : stock.manual_label === "sold" ? "exited" : ""}`;

    // H1: 浮动盈亏显示 + H2: 出场信号建议
    updatePnlAndExitSignal(ref, stock);

    ref.entryButton.setAttribute("aria-label",`${stock.name || stock.code}：标记进场（本地观察标签）`);
    ref.exitButton.setAttribute("aria-label",`${stock.name || stock.code}：标记出场并停止监控（本地观察标签）`);
    manualButtons(ref);
    const reviewSignature = JSON.stringify(intraday);
    if(reviewSignature !== ref.reviewSignature){
      const fields = {};
      if(intraday)for(const key of ["summary","reviewed_at","qa_completed_at","original_outcome","hypothesis_id","relation_to_original","support_conditions","invalidation_conditions","deadline_at","risks","gaps"]){
        if(intraday[key] !== undefined)fields[key] = ["reviewed_at","qa_completed_at","deadline_at"].includes(key) ? deadlineText(intraday[key]) : intraday[key];
      }
      ref.intraday.replaceChildren(...(intraday ? [el("h4","","盘中复核 · QA 已审"),originalConditionNodes(fields)] : []));
      ref.reviewSignature=reviewSignature;
    }
    ref.summary.textContent = original ? "原始条件、盘中复核与记录" : "观察要点与记录";
    ref.latest.className = `latest-event ${gaps.length ? "warning" : ""}`;
    ref.latest.textContent = original && eligible === false ? "本股已停采，原条件与已有记录保留。" : gaps.length ? "部分数据待补，查看观察记录了解详情。" : latest ? `${evaluation && latest.type.startsWith("AUCTION_") ? "历史记录 · " : ""}${clock(latest.at)}  ${eventLabel(latest)}` : !numeric(stock.price) ? "等待有效行情采样。" : "持续观察价格、成交额与 VWAP 变化。";
    ref.description.textContent = original ? stock.hypothesis || "" : typeof benchmark.desc === "string" && benchmark.desc.trim() ? benchmark.desc : "按卡片中的竞价与 VWAP 条件跟踪。";
    const conditionSignature = JSON.stringify([original,stock.risk_reason]);
    if(conditionSignature !== ref.conditionSignature){
      const nodes=[];
      if(original){
        if(typeof stock.risk_reason === "string" && stock.risk_reason.trim())nodes.push(el("h4","","原研究风险"),el("p","",stock.risk_reason));
        nodes.push(originalConditionNodes(original));
      }
      ref.original.replaceChildren(...nodes);ref.conditionSignature=conditionSignature;
    }
    const eventSignature = JSON.stringify([events,gaps]);
    if (eventSignature !== ref.eventSignature) {
      const items = [...events].reverse().map(event => {const item=el("li");const time=el("time","",clock(event.at));if(timeValue(event.at)!==null)time.dateTime=event.at;item.append(time,el("span","",eventLabel(event)));return item;});
      for (const gap of gaps) {const item=el("li");item.append(el("span","",gap));items.push(item);}
      if (!items.length) items.push(el("li","event-empty","暂无条件触发记录"));
      ref.eventList.replaceChildren(...items);ref.eventSignature=eventSignature;
    }
  }

  // H1+H2: 浮动盈亏与出场信号建议（观察提示，非交易信号）
  function updatePnlAndExitSignal(ref, stock) {
    const pnlEl = ref.pnlEl, exitEl = ref.exitSignalEl;
    if (!pnlEl || !exitEl) return;

    const isHolding = stock.manual_label === "bought";
    const entryPrice = numeric(stock.entry_price) ? stock.entry_price : null;
    const currentPrice = numeric(stock.price) ? stock.price : null;

    if (!isHolding || entryPrice === null || currentPrice === null || entryPrice <= 0) {
      pnlEl.hidden = true;
      exitEl.hidden = true;
      return;
    }

    // H1: 浮动盈亏
    const pnlPct = ((currentPrice - entryPrice) / entryPrice) * 100;
    const pnlAmt = currentPrice - entryPrice;
    const pnlCls = pnlPct > 0 ? "pnl-profit" : pnlPct < 0 ? "pnl-loss" : "pnl-flat";
    pnlEl.hidden = false;
    pnlEl.className = "pnl-indicator " + pnlCls;
    pnlEl.textContent = `浮盈亏 ${pnlPct > 0 ? "+" : ""}${pnlPct.toFixed(2)}% (${pnlAmt > 0 ? "+" : ""}¥${pnlAmt.toFixed(2)})`;
    pnlEl.title = `进场价 ¥${entryPrice.toFixed(2)} → 现价 ¥${currentPrice.toFixed(2)}`;

    // H2: 出场信号建议（观察提示，非交易信号）
    const signals = [];
    if (pnlPct <= -3) signals.push("浮亏超3%");
    if (pnlPct <= -5) signals.push("浮亏超5%");
    if (numeric(stock.change_pct) && stock.change_pct <= -5) signals.push("日跌超5%");
    if (pnlPct >= 10) signals.push("浮盈超10%");
    // T+1 出场规则：只看到 T+1 就出场，T+1 尾盘必须出（参考信号，非交易指令）
    const cpLabel = stock.cycle_position && typeof stock.cycle_position === "object" ? stock.cycle_position.label : null;
    if (cpLabel === "T+1") signals.push("T+1 尾盘必须出");

    if (signals.length > 0) {
      exitEl.hidden = false;
      const isWarning = signals.some(s => s.includes("亏") || s.includes("跌") || s.includes("流出") || s.includes("压力"));
      exitEl.className = "exit-signal " + (isWarning ? "exit-warning" : "exit-info");
      exitEl.textContent = "⚠ " + signals.join(" · ");
      exitEl.title = "观察提示：以上为数据观察信号，非交易建议。signal_boundary=not_a_trading_signal";
    } else {
      exitEl.hidden = true;
    }

    // L3: 价格提醒检查
    updatePriceAlertBadge(ref);
    checkPriceAlert(ref, stock);
  }

  // L3: 更新价格提醒徽章显示
  function updatePriceAlertBadge(ref) {
    const badge = ref.alertBadge;
    if (!badge) return;
    if (ref.priceAlertPct === null || ref.priceAlertPct === undefined) {
      badge.hidden = true;
      return;
    }
    badge.hidden = false;
    const pct = ref.priceAlertPct;
    badge.textContent = "🔔" + (pct > 0 ? "+" : "") + pct + "%";
    badge.className = "price-alert-badge " + (ref.priceAlertTriggered ? "alert-triggered" : "alert-armed");
    badge.title = "价格提醒: 相对进场价 " + (pct > 0 ? "+" : "") + pct + "%" + (ref.priceAlertTriggered ? " (已触发)" : " (点击切换/取消)");
  }

  // L3: 检查价格是否触发提醒
  function checkPriceAlert(ref, stock) {
    if (ref.priceAlertPct === null || ref.priceAlertPct === undefined) return;
    if (ref.priceAlertTriggered) return; // 已触发过，不再重复
    const entry = numeric(stock.entry_price) ? stock.entry_price : null;
    const cur = numeric(stock.price) ? stock.price : null;
    if (!entry || !cur || entry <= 0) return;
    const pnlPct = (cur - entry) / entry * 100;
    const target = ref.priceAlertPct;
    const triggered = target > 0 ? pnlPct >= target : pnlPct <= target;
    if (triggered) {
      ref.priceAlertTriggered = true;
      updatePriceAlertBadge(ref);
      // Flash card border
      ref.card.classList.add("price-alert-flash");
      setTimeout(() => ref.card.classList.remove("price-alert-flash"), 2000);
      // Play sound
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.frequency.value = 880; osc.type = "sine";
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
        osc.start(ctx.currentTime); osc.stop(ctx.currentTime + 0.5);
      } catch (e) {}
      // Browser notification
      if (window.Notification && Notification.permission === "granted") {
        new Notification("价格提醒触发", {
          body: (stock.name || stock.code) + " 相对进场价 " + (target > 0 ? "+" : "") + target + "%",
          tag: "price-alert-" + stock.code,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 方案 A: 实时行情直通引擎（权威缓存 + 单调时钟，防止旧静态快照反向冲刷）
  // ---------------------------------------------------------------------------
  let pulseTimer = null;
  let pulseInFlight = false;
  const realtimeQuoteCache = new Map(); // code -> latest quote data
  let maxSeenQuoteTimeMs = 0; // 单调递增时间戳，绝对禁止时间倒退跳动

  function toTencentSymbol(code) {
    if (!code) return "";
    const trimmed = code.trim();
    const upper = trimmed.toUpperCase();
    if (upper.endsWith(".SZ")) return "sz" + upper.split(".")[0];
    if (upper.endsWith(".SH")) return "sh" + upper.split(".")[0];
    if (upper.endsWith(".BJ")) return "bj" + upper.split(".")[0];
    if (upper.startsWith("SZ.")) return "sz" + upper.slice(3);
    if (upper.startsWith("SH.")) return "sh" + upper.slice(3);
    if (upper.startsWith("BJ.")) return "bj" + upper.slice(3);
    const clean = upper.replace(".", "").toLowerCase();
    if (clean.startsWith("sh") || clean.startsWith("sz") || clean.startsWith("bj")) return clean;
    if (upper.startsWith("60") || upper.startsWith("68")) return "sh" + upper.split(".")[0];
    if (upper.startsWith("00") || upper.startsWith("30")) return "sz" + upper.split(".")[0];
    return clean;
  }

  function parseTencentQuoteText(rawText) {
    const result = {};
    const lines = rawText.trim().split(';\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^v_([a-z0-9]+)="([^"]*)"/);
      if (!m) continue;
      const sym = m[1];
      const parts = m[2].split('~');
      if (parts.length < 35) continue;
      const price = parseFloat(parts[3]) || 0;
      const prevClose = parseFloat(parts[4]) || 0;
      const openP = parseFloat(parts[5]) || 0;
      const volHand = parseFloat(parts[6]) || 0;
      const turnoverWan = (parts.length > 37 && parts[37]) ? parseFloat(parts[37]) : 0;
      const turnoverYi = Math.round((turnoverWan / 10000) * 10000) / 10000;
      const changePct = parts[32] ? parseFloat(parts[32]) : 0;
      const timeStr = parts[30]; // YYYYMMDDHHMMSS
      let isoTime = null;
      if (timeStr && timeStr.length === 14) {
        isoTime = `${timeStr.slice(0,4)}-${timeStr.slice(4,6)}-${timeStr.slice(6,8)}T${timeStr.slice(8,10)}:${timeStr.slice(10,12)}:${timeStr.slice(12,14)}+08:00`;
      }

      const highP = parseFloat(parts[33]) || price;
      const lowP = parseFloat(parts[34]) || price;
      const outerHand = parseFloat(parts[7]) || 0; // 外盘 / 主动买
      const innerHand = parseFloat(parts[8]) || 0; // 内盘 / 主动卖
      const b1Price = parseFloat(parts[9]) || 0;
      const b1Vol = parseFloat(parts[10]) || 0;
      const a1Price = parseFloat(parts[19]) || 0;
      const a1Vol = parseFloat(parts[20]) || 0;
      const totalTradeHand = outerHand + innerHand;
      const buyPct = totalTradeHand > 0 ? Math.min(95, Math.max(5, Math.round((outerHand / totalTradeHand) * 100))) : 50;
      const sellPct = 100 - buyPct;

      // 实时分时均价 VWAP 计算（兼容 00/30/60 手数与 sh68 科创板股数口径 + 日内高低价物理边界校验）
      const isStar = /^sh68/i.test(sym);
      let vwap = null;
      let rawVol = volHand;
      let rawAmtYuan = turnoverWan > 0 ? turnoverWan * 10000 : 0;
      if (parts.length > 35 && parts[35] && parts[35].includes("/")) {
        const segs = parts[35].split("/");
        if (segs.length >= 3) {
          const p35Vol = parseFloat(segs[1]) || 0;
          const p35Amt = parseFloat(segs[2]) || 0;
          if (p35Vol > 0 && p35Amt > 0) {
            rawVol = p35Vol;
            rawAmtYuan = p35Amt;
          }
        }
      }
      if (rawVol > 0 && rawAmtYuan > 0 && lowP > 0 && highP > 0) {
        const loBound = Math.min(lowP, price) * 0.985;
        const hiBound = Math.max(highP, price) * 1.015;
        const candShares = isStar ? (rawAmtYuan / rawVol) : (rawAmtYuan / (rawVol * 100));
        const candAlt = isStar ? (rawAmtYuan / (rawVol * 100)) : (rawAmtYuan / rawVol);
        if (candShares >= loBound && candShares <= hiBound) {
          vwap = Math.round(candShares * 1000) / 1000;
        } else if (candAlt >= loBound && candAlt <= hiBound) {
          vwap = Math.round(candAlt * 1000) / 1000;
        }
      } else if (price > 0 && highP > 0 && highP === lowP) {
        vwap = price;
      }

      result[sym] = {
        price, prevClose, openP, volHand, turnoverYi, changePct,
        highP, lowP, outerHand, innerHand, b1Price, b1Vol, a1Price, a1Vol,
        buyPct, sellPct, vwap,
        sourceDataAt: isoTime
      };
    }
    return result;
  }

  async function directMarketPulse(stocks) {
    if (!Array.isArray(stocks) || stocks.length === 0 || pulseInFlight) return;
    const symbolMap = new Map();
    const symList = [];
    for (const stock of stocks) {
      if (!stock || !stock.code) continue;
      const sym = toTencentSymbol(stock.code);
      if (sym) {
        symList.push(sym);
        symbolMap.set(sym, stock);
      }
    }
    if (symList.length === 0) return;

    pulseInFlight = true;
    try {
      const url = "https://qt.gtimg.cn/q=" + symList.join(",") + "&_t=" + Date.now();
      const resp = await fetch(url, { cache: "no-store", mode: "cors" });
      if (!resp.ok) return;
      const buffer = await resp.arrayBuffer();
      const rawText = new TextDecoder("gbk").decode(buffer);
      const parsed = parseTencentQuoteText(rawText);

      let latestIso = null;
      for (const [sym, quote] of Object.entries(parsed)) {
        const stock = symbolMap.get(sym);
        if (!stock) continue;
        const ref = cards.get(stock.code);

        // 写入权威缓存
        realtimeQuoteCache.set(stock.code, quote);

        if (quote.sourceDataAt) {
          const qMs = timeValue(quote.sourceDataAt) || 0;
          if (qMs >= maxSeenQuoteTimeMs) {
            maxSeenQuoteTimeMs = qMs;
            latestIso = quote.sourceDataAt;
          }
          stock.source_data_at = quote.sourceDataAt;
        }

        if (quote.price > 0) {
          const oldPrice = stock.price;
          stock.price = quote.price;
          stock.change_pct = quote.changePct;
          stock.turnover_yi = quote.turnoverYi;
          if (numeric(quote.vwap) && quote.vwap > 0) {
            stock.vwap = quote.vwap;
          }
          stock.vwap_deviation_pct = numeric(stock.price) && stock.price > 0 && numeric(stock.vwap) && stock.vwap > 0
            ? (stock.price / stock.vwap - 1) * 100 : null;

          if (ref) {
            ref.price.textContent = numberText(quote.price);
            ref.price.className = `stock-price ${tone(quote.changePct)}`;
            ref.change.textContent = percent(quote.changePct);
            ref.change.className = `stock-change ${tone(quote.changePct)}`;
            if (ref.metricRefs && ref.metricRefs[0]) {
              ref.metricRefs[0].replaceChildren(document.createTextNode(numberText(quote.turnoverYi)), el("small", "", "亿"));
            }
            if (ref.metricRefs && ref.metricRefs[1]) {
              ref.metricRefs[1].textContent = numeric(stock.vwap) && stock.vwap > 0 ? numberText(stock.vwap) : "—";
            }
            if (ref.metricRefs && ref.metricRefs[2]) {
              ref.metricRefs[2].textContent = percent(stock.vwap_deviation_pct);
            }
            if (ref.quoteAt && quote.sourceDataAt) {
              ref.quoteAt.textContent = `行情 ${clock(quote.sourceDataAt)}`;
            }

            if (oldPrice !== null && oldPrice !== undefined && oldPrice !== quote.price) {
              void ref.price.offsetWidth;
              ref.price.classList.add(quote.price > oldPrice ? "price-tick-up" : "price-tick-down");
              setTimeout(() => ref.price.classList.remove("price-tick-up", "price-tick-down"), 500);
            }
            ref.prevPrice = quote.price;

            stock.high = quote.highP;
            stock.low = quote.lowP;
            stock.open = quote.openP;
            stock.prevClose = quote.prevClose;
            stock.outerHand = quote.outerHand;
            stock.innerHand = quote.innerHand;
            stock.b1Price = quote.b1Price;
            stock.b1Vol = quote.b1Vol;
            stock.a1Price = quote.a1Price;
            stock.a1Vol = quote.a1Vol;
            stock.buyPct = quote.buyPct;
            stock.sellPct = quote.sellPct;

            renderKlineAndEnergy(ref.chart, stock);

            updatePnlAndExitSignal(ref, stock);
          }
        }

      }

      if (latestIso) {
        const timeEl = byId("quote-time");
        if (timeEl) timeEl.textContent = clock(latestIso);
      }
    } catch (e) {
      // 容错降级
    } finally {
      pulseInFlight = false;
    }
  }

  function triggerDirectMarketPulse(stocks) {
    if (pulseTimer !== null) clearInterval(pulseTimer);
    if (!Array.isArray(stocks) || stocks.length === 0) return;
    directMarketPulse(stocks);
    pulseTimer = setInterval(() => directMarketPulse(stocks), 1500);
  }

  function draw(feed, requestedMode) {
    const mode = feed?.mode || requestedMode || displayedMode;
    displayedMode = mode;
    const liveBtn = byId("live-mode");
    const demoBtn = byId("demo-mode");
    if (liveBtn) { liveBtn.className = `mode-button ${mode === "live" ? "selected" : ""}`; liveBtn.setAttribute("aria-pressed",String(mode === "live")); }
    if (demoBtn) { demoBtn.className = `mode-button ${mode === "demo" ? "selected demo-selected" : ""}`; demoBtn.setAttribute("aria-pressed",String(mode === "demo")); }
    byId("mode-label").textContent = mode === "demo" ? "离线演练" : "当前监控";byId("mode-label").className = `mode-label ${mode === "demo" ? "demo" : ""}`;
    byId("refresh-button").title = mode === "demo" ? "重新播放演练" : "刷新当前监控";byId("refresh-button").setAttribute("aria-label",byId("refresh-button").title);
    if (!feed) {
      cards.clear();byId("stock-grid").replaceChildren();lastRun=null;
      byId("empty-state").hidden=false;byId("empty-state").querySelector("h3").textContent=mode === "demo" ? "正在准备演练卡片" : "正在载入观察名单";
      byId("stock-count").textContent="—";byId("event-count").textContent="—";byId("quote-time").textContent="—";
      byId("session-description").textContent=mode === "demo" ? "使用生成行情，依次预览竞价、盘中、午休与收盘。" : "正在读取观察名单与最新行情。";
      byId("source-label").textContent=mode === "demo" ? "生成的演练行情" : "行情来源待确认";
      byId("seed-date").textContent="";byId("feed-notice").hidden=true;
      for (const step of document.querySelectorAll(".phase-track li")) step.className="";
      return;
    }
    if (lastRun !== feed.run_id) {cards.clear();byId("stock-grid").replaceChildren();lastRun=feed.run_id;
    }
    const asOf = window.LifecycleModel.today();
    const stocks = mode === 'demo' ? feed.stocks : phaseFilteredStocks(feed, phaseFilter, asOf);
    // 权威保护：将最新的直通行情合并进 feed.stocks，绝对禁止旧文件倒退覆盖
    for (const stock of stocks) {
      const cached = realtimeQuoteCache.get(stock.code);
      if (cached) {
        const cTime = timeValue(cached.sourceDataAt) || 0;
        const sTime = timeValue(stock.source_data_at) || 0;
        if (cTime >= sTime) {
          if (numeric(cached.price) && cached.price > 0) stock.price = cached.price;
          if (numeric(cached.changePct)) stock.change_pct = cached.changePct;
          if (numeric(cached.turnoverYi)) stock.turnover_yi = cached.turnoverYi;
          if (cached.sourceDataAt) stock.source_data_at = cached.sourceDataAt;
          stock.vwap_deviation_pct = numeric(stock.price) && stock.price > 0 && numeric(stock.vwap) && stock.vwap > 0
            ? (stock.price / stock.vwap - 1) * 100 : null;
        }
      }
    }
    lastStocksData = stocks; // L4: store for export
    const handoff = mode === "live" ? feed.handoff : null;
    const handoffMessage = HANDOFF_LABELS[handoff?.status];
    byId("stock-count").textContent=!stocks.length && handoffMessage ? "—" : String(stocks.length);
    highlightPhaseTabs();
    for (const tab of document.querySelectorAll(".phase-tab")) {
      const f = tab.dataset.phaseFilter;
      const n = phaseFilteredStocks(feed, f, asOf).length;
      const label = f === "T-1_POSTMARKET" ? "今日(T)" : f === "T-1_PM_WATCH" ? "未来(T−)" : f === "MIDDAY_WATCH" ? "午盘临时观察" : "往日(T+)";
      tab.textContent = label + " " + n;
    }
    const holdingCount=feed.holding_summary?.holding_count ?? stocks.filter(s=>s.manual_label === "bought").length;
    const holdingEl=byId("holding-count");
    if(holdingEl)holdingEl.textContent=String(holdingCount);

    // H3: 持仓浮盈亏汇总
    const pnlSummaryEl=byId("pnl-summary");
    if(pnlSummaryEl){
      const holdingStocks=stocks.filter(s=>s.manual_label === "bought" && numeric(s.entry_price) && numeric(s.price) && s.entry_price > 0);
      if(holdingStocks.length === 0){
        pnlSummaryEl.textContent="—";
        pnlSummaryEl.className="";
      } else {
        const totalPnlPct=holdingStocks.reduce((sum,s)=>sum+((s.price - s.entry_price) / s.entry_price) * 100,0) / holdingStocks.length;
        const cls=totalPnlPct > 0 ? "pnl-up" : totalPnlPct < 0 ? "pnl-down" : "";
        pnlSummaryEl.textContent=(totalPnlPct > 0 ? "+" : "") + totalPnlPct.toFixed(2) + "%";
        pnlSummaryEl.className=cls;
        pnlSummaryEl.title=holdingStocks.map(s=>`${s.code || s.name}: ${(((s.price - s.entry_price) / s.entry_price) * 100).toFixed(2)}%`).join("\n");
      }
    }
    byId("event-count").textContent=String(stocks.reduce((count,stock)=>count+(Array.isArray(stock.events)?stock.events.length:0),0));
    const latest = stocks.map(stock=>stock.source_data_at).filter(value=>timeValue(value)!==null).sort((a,b)=>timeValue(a)-timeValue(b)).pop();
    const lMs = timeValue(latest) || 0;
    if (lMs >= maxSeenQuoteTimeMs) {
      maxSeenQuoteTimeMs = lMs;
      byId("quote-time").textContent = clock(latest);
    }
    byId("source-label").textContent=feed.source_label || (mode === "demo" ? "生成的演练行情" : "腾讯一级行情");
    byId("seed-date").textContent=handoff ? `研究 ${handoff.research_date || "—"} · 观察 ${handoff.target_trade_date || "—"}` : feed.seed_date ? `观察名单 · ${feed.seed_date}` : "";
    const phaseDescription = PHASE_LABELS[feed.phase] || (feed.status === "waiting" ? "等待观察窗口" : "跟踪价格、成交额与 VWAP 的变化。");
    const batchDescription = handoffMessage ? handoffMessage[0] : stocks.length && stocks.every(stock=>observationEligible(stock) === false) ? "本批次已停采，原条件与记录保留。" : "QA 已审条件研究";
    byId("session-description").textContent=mode === "demo" ? `演练预览 · ${phaseDescription}` : handoff ? `${phaseDescription} · ${batchDescription}` : phaseDescription;
    byId("list-caption").textContent=mode === "demo" ? "生成行情 · 有限时点演练" : handoff?.qa_completed_at ? `QA 完成 · ${deadlineText(handoff.qa_completed_at)}` : "一股一卡 · 独立跟踪";
    const phaseIndex = feed.phase === "INTRADAY" && timeValue(feed.generated_at) !== null
      ? (clock(feed.generated_at) >= "13:00:00" ? 6 : 4) : PHASE_STEPS[feed.phase] ?? -1;
    for (const step of document.querySelectorAll(".phase-track li")) {const index=Number(step.dataset.step);step.className=index === phaseIndex ? "active" : index < phaseIndex ? "complete" : "";}
    if (phaseFilter === "MIDDAY_WATCH") {
      const mwSecs = Array.isArray(middayWatchDoc?.top_sectors)
        ? middayWatchDoc.top_sectors.slice(0, 4).map(s => `${s.name}(${s.vol_surge}x/${s.mean_pct >= 0 ? "+" : ""}${s.mean_pct}%)`).join(" · ")
        : "";
      const mwNotice = (middayWatchDoc?.unaudited_notice || "盘中临时观察 · 未经独立QA · 不计入正式台账 · signal_boundary=not_a_trading_signal")
        + (mwSecs ? ` ｜ 上午强资金板块：${mwSecs}` : "");
      byId("feed-notice").hidden = false;
      byId("feed-notice").textContent = mwNotice;
      byId("list-caption").textContent = middayWatchDoc?.generated_at ? `午盘扫描 · ${deadlineText(middayWatchDoc.generated_at)}` : "盘中临时观察 · 未审";
    } else {
      byId("feed-notice").hidden=!feed.error && !handoffMessage;byId("feed-notice").textContent=handoffMessage ? handoffMessage.join(" · ") : feed.error ? "当前数据暂时不可用，页面会自动重试。" : "";
    }
    byId("empty-state").hidden=stocks.length>0;
    if (!stocks.length) {
      byId("empty-state").querySelector("h3").textContent=handoffMessage ? handoffMessage[0] : "当前日期组暂无观察标的";
      byId("empty-state").querySelector("p").textContent=handoffMessage ? handoffMessage[1] : "按目标交易日分组；旧票不会留在今天，日期不明确的票等待核对。";
    }
    byId("stock-grid").className=`stock-grid ${stocks.length === 2 ? "two-cards" : stocks.length === 3 || stocks.length === 6 ? "three-columns" : ""}`;
    const currentCodes=new Set(stocks.map(stock=>stock.code));
    for (const [code,ref] of cards) if(!currentCodes.has(code)){ref.card.remove();cards.delete(code);}
    // K1: 持仓优先排序 — 持仓中的股票排在前面，按浮动盈亏降序
    const sortedStocks = stocks.slice().sort((a, b) => {
      const aHolding = a.manual_label === "bought" ? 1 : 0;
      const bHolding = b.manual_label === "bought" ? 1 : 0;
      if (aHolding !== bHolding) return bHolding - aHolding;
      if (aHolding === 1) {
        const aPnl = numeric(a.entry_price) && numeric(a.price) && a.entry_price > 0
          ? (a.price - a.entry_price) / a.entry_price : -Infinity;
        const bPnl = numeric(b.entry_price) && numeric(b.price) && b.entry_price > 0
          ? (b.price - b.entry_price) / b.entry_price : -Infinity;
        return bPnl - aPnl;
      }
      // 按肯定度/走强综合评分动态降序（下午拉起即时动态跃升）
      const scoreA = numeric(a.conviction_score) ? a.conviction_score : ((auctionConfirmed(a, mode) ? 60 : 30) + (numeric(a.change_pct) ? a.change_pct : 0));
      const scoreB = numeric(b.conviction_score) ? b.conviction_score : ((auctionConfirmed(b, mode) ? 60 : 30) + (numeric(b.change_pct) ? b.change_pct : 0));
      if (scoreA !== scoreB) return scoreB - scoreA;
      const aConfirmed = auctionConfirmed(a, mode) ? 1 : 0;
      const bConfirmed = auctionConfirmed(b, mode) ? 1 : 0;
      if (aConfirmed !== bConfirmed) return bConfirmed - aConfirmed;
      return 0;
    });
    const confirmedCount = stocks.filter(stock => auctionConfirmed(stock, mode)).length;
    const auctionCountEl = byId("auction-confirmed-count");
    if (auctionCountEl) auctionCountEl.textContent = String(confirmedCount);
    const surgeCount = stocks.filter(s => s.conviction_tier === "surge" || s.conviction_tier === "strengthening").length;
    const surgeCountEl = byId("surge-confirmed-count");
    if (surgeCountEl) surgeCountEl.textContent = String(surgeCount);
    for (const stock of sortedStocks) {
      let ref=cards.get(stock.code);
      if(!ref){ref=createCard();cards.set(stock.code,ref);}
      updateCard(ref,stock,feed,asOf);
      byId("stock-grid").append(ref.card);
    }
    // 启动毫秒级实时行情引擎
    triggerDirectMarketPulse(stocks);
  }

  const controller=createController({fetcher:(...args)=>fetch(...args),draw,connection:setConnection});
  const liveBtnInit = byId("live-mode");
  if (liveBtnInit) liveBtnInit.addEventListener("click",()=>controller.select("live"));
  // 页签为页面导航链接(<a href>), 这里只做当前页高亮
  function highlightPhaseTabs() {
    for (const tab of document.querySelectorAll(".phase-tab")) {
      const on = tab.dataset.phaseFilter === phaseFilter;
      tab.classList.toggle("selected", on);
      tab.setAttribute("aria-pressed", String(on));
    }
  }
  const demoBtnInit = byId("demo-mode");
  if (demoBtnInit) demoBtnInit.addEventListener("click",()=>controller.select("demo"));
  byId("refresh-button").addEventListener("click",()=>controller.refresh());

  // K2: 一键展开/折叠全部详情
  const alarmSoundToggle = byId("alarm-sound-toggle");
  if (alarmSoundToggle) {
    alarmSoundToggle.addEventListener("click", () => {
      audioAlarmEnabled = !audioAlarmEnabled;
      alarmSoundToggle.className = `alarm-sound-btn ${audioAlarmEnabled ? "enabled" : ""}`;
      alarmSoundToggle.textContent = audioAlarmEnabled ? "🚨 破位声警: 开启" : "🔇 破位声警: 静音";
      alarmSoundToggle.title = audioAlarmEnabled ? "点击静音破位声效" : "点击开启破位声效";
      try { localStorage.setItem("defense_alarm_sound", audioAlarmEnabled ? "1" : "0"); } catch(e) {}
    });
    try {
      if (localStorage.getItem("defense_alarm_sound") === "0") {
        audioAlarmEnabled = false;
        alarmSoundToggle.className = "alarm-sound-btn";
        alarmSoundToggle.textContent = "🔇 破位声警: 静音";
      }
    } catch(e) {}
  }

  const toggleAllBtn = byId("toggle-all-details");
  if (toggleAllBtn) {
    toggleAllBtn.textContent = "展开全部";
    toggleAllBtn.addEventListener("click", () => {
      const details = document.querySelectorAll(".card-details");
      const anyClosed = Array.from(details).some(d => !d.open);
      details.forEach(d => { d.open = anyClosed; });
      toggleAllBtn.textContent = anyClosed ? "折叠全部" : "展开全部";
    });
  }

  // L4: 导出持仓报告 (JSON)
  const exportBtn = byId("export-holdings-btn");
  if (exportBtn) {
    exportBtn.addEventListener("click", () => {
      const holdings = lastStocksData
        .filter(s => s.manual_label === "bought")
        .map(s => {
          const entry = numeric(s.entry_price) ? s.entry_price : null;
          const cur = numeric(s.price) ? s.price : null;
          const pnlPct = entry && cur && entry > 0 ? ((cur - entry) / entry * 100) : null;
          return {
            code: s.code, name: s.name,
            entry_price: entry, current_price: cur,
            pnl_pct: pnlPct !== null ? Math.round(pnlPct * 100) / 100 : null,
            entry_at: s.entry_at || null,
            change_pct: numeric(s.change_pct) ? s.change_pct : null,
            turnover_yi: numeric(s.turnover_yi) ? s.turnover_yi : null,
            vwap: numeric(s.vwap) ? s.vwap : null,
          };
        });
      const report = {
        signal_boundary: "not_a_trading_signal",
        exported_at: new Date().toISOString(),
        holding_count: holdings.length,
        holdings: holdings,
      };
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "holdings-report-" + new Date().toISOString().slice(0, 10) + ".json";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  }

  window.addEventListener("pagehide",()=>{controller.stop();});

  // J2: 键盘快捷键
  // R = 刷新, M = 静音切换, B = 进场(第一条可进场), S = 出场(第一条持仓中)
  // ↑/↓ = 卡片间导航, Esc = 取消焦点
  document.addEventListener("keydown",(e)=>{
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable)) return;
    const key = e.key.toLowerCase();
    if (key === "r") { e.preventDefault(); controller.refresh(); return; }
    if (key === "b") {
      e.preventDefault();
      const firstEntry = document.querySelector(".stock-card:not(.exited) .entry-button:not(:disabled)");
      if (firstEntry) firstEntry.click();
      return;
    }
    if (key === "s") {
      e.preventDefault();
      const firstExit = document.querySelector(".stock-card .exit-button:not(:disabled)");
      if (firstExit) firstExit.click();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const cards = Array.from(document.querySelectorAll(".stock-card"));
      if (!cards.length) return;
      const active = document.activeElement ? cards.findIndex(c=>c.contains(document.activeElement)) : -1;
      const next = e.key === "ArrowDown"
        ? (active + 1) % cards.length
        : (active - 1 + cards.length) % cards.length;
      cards[next].scrollIntoView({behavior:"smooth",block:"center"});
      cards[next].classList.add("kbd-focus");
      setTimeout(()=>cards[next].classList.remove("kbd-focus"),1500);
      return;
    }
    if (e.key === "Escape") {
      document.activeElement && document.activeElement.blur();
      return;
    }
  });

  controller.select("live");
})();

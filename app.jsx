const { useState, useEffect, useRef, useMemo } = React;

// ---------- helpers ----------
function repairTruncatedJson(s) {
  // Walk the string and balance unclosed strings / brackets so a cut-off response
  // still parses. Imperfect but usually salvages the last partial entry.
  let out = "";
  let inStr = false;
  let esc = false;
  const stack = []; // '{' or '['
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    out += c;
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "{" || c === "[") stack.push(c);
    else if (c === "}" || c === "]") stack.pop();
  }
  if (inStr) out += '"';
  // strip a trailing partial token like `,\n  "foo": ` or dangling comma
  out = out.replace(/,\s*"[^"]*"\s*:\s*[^,{\[]*$/, "");
  out = out.replace(/,\s*"[^"]*"\s*:\s*$/, "");
  out = out.replace(/,\s*$/, "");
  // close any open brackets in reverse order
  while (stack.length) {
    const open = stack.pop();
    out += open === "{" ? "}" : "]";
  }
  return out;
}

function extractJson(text) {
  if (!text) return null;
  // try fenced code first
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  let candidate = fence ? fence[1] : text;
  // find first { and last }
  const a = candidate.indexOf("{");
  const b = candidate.lastIndexOf("}");
  if (a !== -1 && b !== -1 && b > a) {
    candidate = candidate.slice(a, b + 1);
  } else if (a !== -1) {
    candidate = candidate.slice(a);
  }
  const clean = (str) => str
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/,\s*([}\]])/g, "$1");

  try { return JSON.parse(clean(candidate)); } catch (e) {}
  // try repairing truncation
  try { return JSON.parse(clean(repairTruncatedJson(candidate))); } catch (e2) {
    console.warn("JSON parse failed even after repair:", e2);
    return null;
  }
}

// ---------- LLM backend config ----------
// Settings are stored in localStorage so they persist and are NEVER committed to source.
const LLM_STORE_KEY = "stockAnalyzer.llm";

const PROVIDERS = {
  anthropic: {
    label: "Anthropic (Claude)",
    endpoint: "https://api.anthropic.com/v1/messages",
    defaultModel: "claude-sonnet-4-20250514",
    keyHint: "sk-ant-…",
    keyUrl: "https://console.anthropic.com/settings/keys"
  },
  openai: {
    label: "OpenAI",
    endpoint: "https://api.openai.com/v1/chat/completions",
    defaultModel: "gpt-4o",
    keyHint: "sk-…",
    keyUrl: "https://platform.openai.com/api-keys"
  },
  openrouter: {
    label: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    defaultModel: "anthropic/claude-sonnet-4",
    keyHint: "sk-or-…",
    keyUrl: "https://openrouter.ai/keys"
  }
};

function loadLlmConfig() {
  try {
    const raw = localStorage.getItem(LLM_STORE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return { provider: "anthropic", apiKey: "", model: "" };
}
function saveLlmConfig(cfg) {
  try { localStorage.setItem(LLM_STORE_KEY, JSON.stringify(cfg)); } catch (e) {}
}

// Is the built-in preview AI available? (only inside the build environment)
function hasBuiltInAI() {
  return typeof window !== "undefined" && window.claude && typeof window.claude.complete === "function";
}

// Direct API call to whichever provider the user configured.
async function callProviderAPI(prompt, cfg) {
  const p = PROVIDERS[cfg.provider] || PROVIDERS.anthropic;
  const model = (cfg.model && cfg.model.trim()) || p.defaultModel;
  const maxTokens = 2000;

  let url = p.endpoint;
  let headers = { "Content-Type": "application/json" };
  let body;

  if (cfg.provider === "anthropic") {
    headers["x-api-key"] = cfg.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    // allow calling the API directly from a browser
    headers["anthropic-dangerous-direct-browser-access"] = "true";
    body = {
      model,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: prompt }]
    };
  } else {
    // OpenAI + OpenRouter share the chat-completions shape
    headers["Authorization"] = `Bearer ${cfg.apiKey}`;
    body = {
      model,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: prompt }]
    };
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json())?.error?.message || ""; } catch (e) {}
    throw new Error(`${p.label} API ${res.status}${detail ? " — " + detail : ""}`);
  }

  const data = await res.json();
  if (cfg.provider === "anthropic") {
    return (data.content || []).map(b => b.text || "").join("");
  }
  return data.choices?.[0]?.message?.content || "";
}

async function callClaude(prompt, retries = 1) {
  const cfg = loadLlmConfig();
  const useApi = cfg.apiKey && cfg.apiKey.trim().length > 0;

  try {
    // Prefer the user's own API key when set; otherwise use the built-in preview AI.
    if (useApi) {
      return await callProviderAPI(prompt, cfg);
    }
    if (hasBuiltInAI()) {
      return await window.claude.complete(prompt);
    }
    throw new Error("NO_BACKEND");
  } catch (e) {
    if (e.message === "NO_BACKEND") {
      throw new Error("No AI backend configured. Click the ⚙ Settings button and add your API key.");
    }
    if (retries > 0) {
      await new Promise(r => setTimeout(r, 600));
      return callClaude(prompt, retries - 1);
    }
    throw e;
  }
}

function fmtNum(v, suffix = "", digits = 1) {
  if (v === null || v === undefined || v === "" || v === "N/A") return "—";
  if (typeof v === "string") {
    const n = parseFloat(v.replace(/[^\d.\-]/g, ""));
    if (isNaN(n)) return v;
    return n.toFixed(digits) + suffix;
  }
  if (typeof v === "number") return v.toFixed(digits) + suffix;
  return String(v);
}

// ---------- prompts ----------
const TONE_DIRECTIVE = {
  balanced: "Stay neutral and balanced. Weigh bull and bear.",
  bull: "Lean bullish but stay honest about real risks.",
  bear: "Lean skeptical/bearish but acknowledge bull case."
};
const VOICE_DIRECTIVE = {
  plain: "Use plain English. Avoid jargon.",
  detached: "Use detached, precise sell-side analyst language.",
  punchy: "Be punchy and direct. Short sentences. No fluff."
};

function deepDivePrompt(ticker, { tone = "balanced", voice = "plain", horizonMonths = 12 } = {}) {
  return `You are an equity research analyst. Produce a concise Deep Research Report for ${ticker}.
${TONE_DIRECTIVE[tone] || ""} ${VOICE_DIRECTIVE[voice] || ""}
Keep every string TIGHT — prose fields are 1–2 short sentences, list items ≤1 short clause. Do not exceed the field length hints.

Return ONLY valid JSON (no prose, no markdown fences):

{
  "ticker": "${ticker}",
  "company": "<name>",
  "tagline": "<≤12 words>",
  "business_model": {
    "plain_english": "<1–2 sentences>",
    "revenue_streams": ["<stream + rough %, ≤8 words>", "<≤8 words>", "<≤8 words>"]
  },
  "moat": {
    "summary": "<1–2 sentences>",
    "competitors": [
      {"ticker":"<TICK>","name":"<name>","threat":"<≤12 words>"},
      {"ticker":"<TICK>","name":"<name>","threat":"<≤12 words>"},
      {"ticker":"<TICK>","name":"<name>","threat":"<≤12 words>"}
    ],
    "unique_advantage": "<1 sentence — patent, tech edge, network effect, or 'None'>"
  },
  "catalyst": {
    "summary": "<1 sentence about next ${horizonMonths} months>",
    "items": [
      {"when":"<Q + yr>","event":"<≤10 words>","impact":"bull"},
      {"when":"<Q + yr>","event":"<≤10 words>","impact":"bull"},
      {"when":"<Q + yr>","event":"<≤10 words>","impact":"bear"}
    ]
  },
  "asymmetry": {
    "floor": "<1–2 sentences on valuation floor>",
    "ceiling": "<1–2 sentences on growth ceiling>",
    "score": <integer 1-10, 10 = strongly asymmetric upside>,
    "verdict": "<≤8 words, e.g. 'Asymmetric upside'>"
  }
}

Use real competitor names and tickers. Be specific.`;
}

function peerPrompt(ticker, c1, c2) {
  return `You are a financial analyst. Build a peer-comparison valuation table for ${ticker} vs ${c1} and ${c2}, using your knowledge of public-market data approximating what would appear on Yahoo Finance and Macrotrends as of recent quarters.

Return ONLY valid JSON in this exact shape (no prose, no markdown fences):

{
  "as_of": "<approximate quarter/date this data reflects, e.g. 'Q3 2025'>",
  "rows": [
    {
      "ticker": "${ticker}",
      "name": "<company name>",
      "is_subject": true,
      "ps_ttm": <number, e.g. 12.4>,
      "ps_fwd": <number>,
      "ev_ebitda": <number>,
      "gross_margin_pct": <number, e.g. 72.5>,
      "rev_growth_yoy_pct": <number, e.g. 18.3>,
      "value_growth_score": <ps_ttm divided by rev_growth_yoy_pct, rounded to 2 decimals>
    },
    {
      "ticker": "${c1}",
      "name": "<company name>",
      "is_subject": false,
      "ps_ttm": <number>, "ps_fwd": <number>, "ev_ebitda": <number>,
      "gross_margin_pct": <number>, "rev_growth_yoy_pct": <number>,
      "value_growth_score": <number>
    },
    {
      "ticker": "${c2}",
      "name": "<company name>",
      "is_subject": false,
      "ps_ttm": <number>, "ps_fwd": <number>, "ev_ebitda": <number>,
      "gross_margin_pct": <number>, "rev_growth_yoy_pct": <number>,
      "value_growth_score": <number>
    }
  ],
  "takeaway": "<2-3 sentence interpretation: who looks cheapest per unit of growth, what the table tells you about ${ticker}'s relative positioning>"
}

If a company is unprofitable so EV/EBITDA is negative or N/A, use the number anyway (negative) and note in takeaway. value_growth_score is literally ps_ttm divided by rev_growth_yoy_pct — lower is better. Compute it. Round all numbers to 1-2 decimals.`;
}

function shortPrompt(ticker, { voice = "plain" } = {}) {
  return `You are a short-side analyst writing a skeptical risk assessment for ${ticker}. ${VOICE_DIRECTIVE[voice] || ""} Be specific and grounded — no generic hedging.
Keep every string TIGHT. "detail" is max 2 short sentences. "evidence" is one short clause.

Return ONLY valid JSON (no prose, no markdown fences):

{
  "ticker": "${ticker}",
  "thesis_one_liner": "<1 sentence bear thesis, ≤20 words>",
  "risks": [
    {
      "category": "Accounting Irregularities",
      "severity": "HIGH | MED | LOW",
      "headline": "<≤7 words>",
      "detail": "<2 sentences max. Cite real line items if possible.>",
      "evidence": "<one clause: 10-K footnote, cash flow gap, etc.>"
    },
    {
      "category": "Customer Concentration",
      "severity": "HIGH | MED | LOW",
      "headline": "<≤7 words>",
      "detail": "<2 sentences. Name real customers/geos if known.>",
      "evidence": "<one clause>"
    },
    {
      "category": "Competitive Threats",
      "severity": "HIGH | MED | LOW",
      "headline": "<≤7 words>",
      "detail": "<2 sentences. Name names.>",
      "evidence": "<one clause>"
    }
  ],
  "verdict": "<1 sentence — what must be true for bear case>"
}`;
}

function recommendationPrompt(ticker, { deepDive, peer, short, more, priceOutlook, priceAnchor = null, tone = "balanced", voice = "plain" } = {}) {
  // Build a compact context block from prior sections so the model synthesizes,
  // not regenerates. Strip noise and trim long fields.
  const ctx = {
    deep_dive: deepDive ? {
      tagline: deepDive.tagline,
      business: deepDive.business_model?.plain_english,
      moat_summary: deepDive.moat?.summary,
      unique_edge: deepDive.moat?.unique_advantage,
      catalysts: (deepDive.catalyst?.items || []).map(c => `${c.when}: ${c.event} (${c.impact})`),
      asymmetry_score: deepDive.asymmetry?.score,
      asymmetry_verdict: deepDive.asymmetry?.verdict,
      floor: deepDive.asymmetry?.floor,
      ceiling: deepDive.asymmetry?.ceiling
    } : null,
    peer_table: peer ? {
      as_of: peer.as_of,
      rows: (peer.rows || []).map(r => ({
        ticker: r.ticker,
        ps_ttm: r.ps_ttm,
        ev_ebitda: r.ev_ebitda,
        gm: r.gross_margin_pct,
        rev_growth: r.rev_growth_yoy_pct,
        vg_score: r.value_growth_score
      })),
      takeaway: peer.takeaway
    } : null,
    short_report: short ? {
      thesis: short.thesis_one_liner,
      risks: (short.risks || []).map(r => ({
        cat: r.category,
        sev: r.severity,
        headline: r.headline
      })),
      verdict_condition: short.verdict
    } : null,
    market_signals: more ? {
      insider_signal: more.insider_activity?.net_signal,
      insider_summary: more.insider_activity?.summary,
      earnings_streak: more.earnings_history?.streak,
      put_call_ratio: more.options_flow?.put_call_ratio,
      options_sentiment: more.options_flow?.sentiment,
      news_sentiment: more.news_sentiment?.score
    } : null,
    price_outlook: priceOutlook ? {
      current_price: priceOutlook.snapshot?.current_price,
      ytd_pct: priceOutlook.snapshot?.ytd_pct,
      consensus_rating: priceOutlook.consensus?.rating,
      consensus_target_avg: priceOutlook.consensus?.target_avg,
      consensus_target_high: priceOutlook.consensus?.target_high,
      consensus_target_low: priceOutlook.consensus?.target_low,
      trend: priceOutlook.technicals?.trend,
      rsi: priceOutlook.technicals?.rsi_14,
      vol_context: priceOutlook.volatility?.context,
      outlook_summary: priceOutlook.outlook_summary
    } : null
  };

  return `You are a senior PM making a final call on ${ticker}. You have FOUR prior analyst inputs to synthesize (deep dive, peer table, short report, market signals):

${JSON.stringify(ctx, null, 2)}

${TONE_DIRECTIVE[tone] || ""} ${VOICE_DIRECTIVE[voice] || ""}
Weigh bull (moat, catalysts, asymmetry, insider buying, beat streaks, bullish flow/news) against bear (risks, valuation, competition, insider selling, bearish flow/news). Be decisive.

Return ONLY valid JSON (no prose, no markdown fences):

{
  "ticker": "${ticker}",
  "verdict": "BUY" | "HOLD" | "SELL",
  "conviction": <integer 1-10>,
  "time_horizon": "<'3-6mo' | '12mo' | '3yr+'>",
  "position_size": "<'starter 1-2%' | 'standard 3-5%' | 'high conviction 6-10%' | 'avoid 0%'>",
  "headline": "<≤10 word punchy summary>",
  "thesis": "<2-3 sentences synthesizing the inputs>",
  "price_targets": {
    "current_approx": <number — your best estimate of current share price>,
    "bear": <number — downside target if bear case plays out>,
    "base": <number — base case 12mo target>,
    "bull": <number — bull case 12mo target>
  },
  "entry_point": "<1 sentence: 'Attractive below $X', 'Wait for pullback to $X', 'Avoid at any price', etc.>",
  "risk_score": {
    "overall": <integer 1-10, 10 = highest risk>,
    "execution": <integer 1-10>,
    "valuation": <integer 1-10>,
    "competition": <integer 1-10>,
    "macro": <integer 1-10>
  },
  "for": ["<bull point 1, ≤14 words>", "<bull point 2>", "<bull point 3>"],
  "against": ["<risk 1, ≤14 words>", "<risk 2>"],
  "trigger_to_change_mind": "<1 sentence — what would flip your view>"
}

Price targets must be in USD. If the stock trades in another currency, convert. Use realistic ranges grounded in the asymmetry floor/ceiling and the peer multiples. Bear < current < base ≤ bull (typically).${priceAnchor ? `\n\nIMPORTANT: The user has supplied the current price as $${priceAnchor}. Use this EXACT number as price_targets.current_approx. Make bull/base/bear targets sensible relative to it.` : ""}`;
}

// ---------- More Analysis (Section 4) prompt ----------
function moreAnalysisPrompt(ticker) {
  return `You are a market microstructure analyst. For ${ticker}, produce a compact "market signals" dashboard covering insider trading, earnings history, options flow, and news sentiment.
Use your best-effort estimates from training data. Mark anything uncertain as "approx". Keep every string TIGHT.

Return ONLY valid JSON (no prose, no markdown fences):

{
  "ticker": "${ticker}",
  "insider_activity": {
    "net_signal": "BUYING" | "SELLING" | "NEUTRAL",
    "summary": "<1 short sentence on overall pattern>",
    "items": [
      {"who":"<name, role>","action":"Bought" | "Sold","amount":"<$X.XM or X shares>","when":"<approx date>"},
      {"who":"<name, role>","action":"Bought" | "Sold","amount":"<...>","when":"<...>"},
      {"who":"<name, role>","action":"Bought" | "Sold","amount":"<...>","when":"<...>"}
    ]
  },
  "earnings_history": {
    "streak": "<e.g. '5 straight beats', '2 misses in a row', 'mixed'>",
    "summary": "<1 sentence on pattern — EPS surprise direction, magnitude, post-print drift>",
    "quarters": [
      {"q":"<Q + yr, most recent first>","eps_est":<number>,"eps_actual":<number>,"surprise_pct":<number>,"result":"beat" | "miss" | "inline"},
      {"q":"<...>","eps_est":<number>,"eps_actual":<number>,"surprise_pct":<number>,"result":"beat" | "miss" | "inline"},
      {"q":"<...>","eps_est":<number>,"eps_actual":<number>,"surprise_pct":<number>,"result":"beat" | "miss" | "inline"},
      {"q":"<...>","eps_est":<number>,"eps_actual":<number>,"surprise_pct":<number>,"result":"beat" | "miss" | "inline"}
    ]
  },
  "options_flow": {
    "put_call_ratio": <number, e.g. 0.62>,
    "sentiment": "BULLISH" | "BEARISH" | "NEUTRAL",
    "iv_rank": <integer 0-100, approximate>,
    "summary": "<1 short sentence on unusual activity>",
    "notable": [
      "<e.g. 'Large $150 calls bought, Jun expiry'>",
      "<≤14 words>",
      "<≤14 words>"
    ]
  },
  "news_sentiment": {
    "score": "BULLISH" | "BEARISH" | "MIXED",
    "summary": "<1 short sentence on news flow tone>",
    "headlines": [
      {"headline":"<≤12 words>","source":"<e.g. Bloomberg>","when":"<e.g. '2d ago'>","lean":"bull" | "bear" | "neutral"},
      {"headline":"<≤12 words>","source":"<...>","when":"<...>","lean":"bull" | "bear" | "neutral"},
      {"headline":"<≤12 words>","source":"<...>","when":"<...>","lean":"bull" | "bear" | "neutral"},
      {"headline":"<≤12 words>","source":"<...>","when":"<...>","lean":"bull" | "bear" | "neutral"}
    ]
  }
}`;
}

// ---------- Price Outlook (Section 5) prompt ----------
function priceOutlookPrompt(ticker, { priceAnchor = null } = {}) {
  const anchor = priceAnchor
    ? `\nTHE USER HAS SUPPLIED THE CURRENT PRICE: $${priceAnchor}. Use this EXACT number as snapshot.current_price. Calibrate the 52-week low/high, YTD%, and all targets so they make sense relative to $${priceAnchor}.`
    : `\nThe user has NOT supplied a current price. Estimate from training data and accept it may be stale. Calibrate everything else self-consistently relative to your estimate.`;
  return `You are a markets analyst building a Price Outlook dashboard for ${ticker}. Cover Wall Street analyst consensus, the recent trading range, key technical levels, and volatility context. Use best-effort estimates from training data. Mark uncertain numbers as approx. Keep strings tight.${anchor}

Return ONLY valid JSON (no prose, no markdown fences):

{
  "ticker": "${ticker}",
  "snapshot": {
    "current_price": <number, USD>,
    "week52_low": <number>,
    "week52_high": <number>,
    "ytd_pct": <number, e.g. 18.4 or -12.1>,
    "market_cap": "<e.g. '$3.2T', '$48B'>"
  },
  "consensus": {
    "rating": "Strong Buy" | "Buy" | "Hold" | "Sell" | "Strong Sell",
    "analyst_count": <integer>,
    "target_avg": <number, USD>,
    "target_high": <number>,
    "target_low": <number>,
    "breakdown": {
      "buy": <integer>,
      "hold": <integer>,
      "sell": <integer>
    },
    "summary": "<1 short sentence on sell-side stance>"
  },
  "technicals": {
    "trend": "Uptrend" | "Downtrend" | "Sideways",
    "rsi_14": <integer 0-100, approx>,
    "above_50dma": <true | false>,
    "above_200dma": <true | false>,
    "support": [
      {"level": <number>, "note": "<≤10 words, e.g. 'Prior breakout retest'>"},
      {"level": <number>, "note": "<≤10 words>"}
    ],
    "resistance": [
      {"level": <number>, "note": "<≤10 words>"},
      {"level": <number>, "note": "<≤10 words>"}
    ],
    "summary": "<1 short sentence on chart setup>"
  },
  "volatility": {
    "beta": <number, e.g. 1.32>,
    "implied_vol_pct": <number, e.g. 38>,
    "avg_daily_move_pct": <number, e.g. 2.1>,
    "context": "<one of: 'Low', 'Normal', 'Elevated', 'Extreme'>"
  },
  "outlook_summary": "<2-3 sentences synthesizing where the stock sits in its range and what the chart is signaling>"
}

Support levels must be below current price. Resistance levels must be above current price. Order both arrays from nearest to furthest from current.`;
}

// ---------- placeholder ----------
function Placeholder({ glyph, label, hint }) {
  return (
    <div className="placeholder">
      <div className="glyph">{glyph}</div>
      <div className="lbl">{label}</div>
      <div className="ex">{hint}</div>
    </div>
  );
}

// ---------- loading skeleton ----------
function Skeleton({ kind }) {
  if (kind === "table") {
    return (
      <div>
        <div className="skl skl-head" />
        <div className="skl skl-line w90" />
        <div className="skl skl-line w70" />
        <div className="skl skl-head" />
        <div className="skl skl-line w90" />
        <div className="skl skl-line w90" />
        <div className="skl skl-line w70" />
        <div className="skl skl-line w50" />
      </div>
    );
  }
  return (
    <div>
      <div className="skl skl-head" />
      <div className="skl skl-line w90" />
      <div className="skl skl-line w90" />
      <div className="skl skl-line w70" />
      <div className="skl skl-head" />
      <div className="skl skl-line w90" />
      <div className="skl skl-line w50" />
      <div className="skl skl-head" />
      <div className="skl skl-line w90" />
      <div className="skl skl-line w70" />
    </div>
  );
}

// ---------- Deep Dive panel ----------
function DeepDivePanel({ data }) {
  const d = data;
  return (
    <div>
      <p className="body-p">
        <b className="mono" style={{ color: "var(--accent)", letterSpacing: "0.06em" }}>{d.ticker}</b>
        {d.company ? <span style={{ color: "var(--ink-dim)" }}> · {d.company}</span> : null}
      </p>
      {d.tagline ? <p className="body-p dim serif" style={{ fontSize: 16, fontStyle: "italic", marginTop: -4 }}>{d.tagline}</p> : null}

      <div className="section-h"><span className="n">01</span><span className="t">Business Model</span></div>
      <p className="body-p">{d.business_model?.plain_english}</p>
      {Array.isArray(d.business_model?.revenue_streams) && d.business_model.revenue_streams.length > 0 && (
        <ul className="body-list">
          {d.business_model.revenue_streams.map((s, i) => <li key={i}>{s}</li>)}
        </ul>
      )}

      <div className="section-h"><span className="n">02</span><span className="t">Moat & Competition</span></div>
      <p className="body-p">{d.moat?.summary}</p>
      {Array.isArray(d.moat?.competitors) && (
        <ul className="body-list">
          {d.moat.competitors.map((c, i) => (
            <li key={i}>
              <b className="mono" style={{ letterSpacing: "0.04em" }}>{c.ticker}</b>
              {c.name ? <span style={{ color: "var(--ink-dim)" }}> · {c.name}</span> : null}
              {" — "}
              <span>{c.threat}</span>
            </li>
          ))}
        </ul>
      )}
      {d.moat?.unique_advantage && (
        <p className="body-p dim" style={{ fontSize: 13 }}>
          <span className="upper" style={{ fontSize: 10, color: "var(--accent)", letterSpacing: "0.18em", marginRight: 8 }}>Edge</span>
          {d.moat.unique_advantage}
        </p>
      )}

      <div className="section-h"><span className="n">03</span><span className="t">Catalysts · 12mo</span></div>
      {d.catalyst?.summary && <p className="body-p">{d.catalyst.summary}</p>}
      {Array.isArray(d.catalyst?.items) && (
        <ul className="body-list">
          {d.catalyst.items.map((c, i) => (
            <li key={i}>
              <b className="mono" style={{ fontSize: 12, letterSpacing: "0.04em" }}>{c.when}</b>
              {" · "}
              <span>{c.event}</span>
              {c.impact && (
                <span style={{
                  marginLeft: 8, fontSize: 10, padding: "1px 6px", borderRadius: 3,
                  fontFamily: "'JetBrains Mono', monospace", letterSpacing: "0.1em", textTransform: "uppercase",
                  background: /bull/i.test(c.impact) ? "rgba(120,200,140,0.15)" : /bear/i.test(c.impact) ? "rgba(220,80,70,0.15)" : "var(--bg-3)",
                  color: /bull/i.test(c.impact) ? "var(--good)" : /bear/i.test(c.impact) ? "var(--bad)" : "var(--ink-dim)"
                }}>{c.impact}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="section-h"><span className="n">04</span><span className="t">Asymmetry Check</span></div>
      <p className="body-p dim" style={{ fontSize: 13 }}><b style={{ color: "var(--ink)" }}>Floor.</b> {d.asymmetry?.floor}</p>
      <p className="body-p dim" style={{ fontSize: 13 }}><b style={{ color: "var(--ink)" }}>Ceiling.</b> {d.asymmetry?.ceiling}</p>
      {typeof d.asymmetry?.score === "number" && (
        <div className="meter">
          <div className="meter-track">
            <div className="meter-fill" style={{ width: `${Math.max(4, Math.min(100, d.asymmetry.score * 10))}%` }} />
          </div>
          <div className="meter-marks">
            <span>Symmetric</span>
            <span className="mono">{d.asymmetry.score}/10</span>
            <span>Asymmetric ↑</span>
          </div>
          <div className="meter-label">{d.asymmetry.verdict}</div>
        </div>
      )}
    </div>
  );
}

// ---------- Peer Table panel ----------
function PeerPanel({ data }) {
  const rows = data.rows || [];
  // find best/worst value/growth score
  const scores = rows.map(r => r.value_growth_score).filter(v => typeof v === "number" && isFinite(v) && v > 0);
  const best = scores.length ? Math.min(...scores) : null;
  const worst = scores.length ? Math.max(...scores) : null;

  return (
    <div>
      <p className="body-p dim" style={{ fontSize: 12, marginTop: -4 }}>
        <span className="upper" style={{ fontSize: 10, letterSpacing: "0.18em", color: "var(--ink-faint)" }}>As of</span>
        {" "}<span className="mono">{data.as_of || "recent"}</span>
        <span style={{ margin: "0 8px", color: "var(--line)" }}>|</span>
        <span className="upper" style={{ fontSize: 10, letterSpacing: "0.18em", color: "var(--ink-faint)" }}>Source</span>
        {" "}<span style={{ color: "var(--ink-dim)" }}>Yahoo Fin. · Macrotrends</span>
      </p>

      <table className="peer-table">
        <thead>
          <tr>
            <th>Co.</th>
            <th>P/S<br/><span style={{ opacity: 0.6 }}>ttm</span></th>
            <th>P/S<br/><span style={{ opacity: 0.6 }}>fwd</span></th>
            <th>EV/<br/>EBITDA</th>
            <th>GM<br/>%</th>
            <th>Rev<br/>YoY</th>
            <th>V/G<br/>Score</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const score = r.value_growth_score;
            const scoreClass = typeof score === "number" && isFinite(score)
              ? (score === best ? "vg-best" : score === worst ? "vg-worst" : "")
              : "";
            return (
              <tr key={i} className={r.is_subject ? "subject" : ""}>
                <td>{r.ticker}</td>
                <td>{fmtNum(r.ps_ttm, "", 1)}</td>
                <td>{fmtNum(r.ps_fwd, "", 1)}</td>
                <td>{fmtNum(r.ev_ebitda, "", 1)}</td>
                <td>{fmtNum(r.gross_margin_pct, "%", 0)}</td>
                <td style={{
                  color: typeof r.rev_growth_yoy_pct === "number"
                    ? (r.rev_growth_yoy_pct > 15 ? "var(--good)" : r.rev_growth_yoy_pct < 0 ? "var(--bad)" : "var(--ink-dim)")
                    : undefined
                }}>{fmtNum(r.rev_growth_yoy_pct, "%", 1)}</td>
                <td className={scoreClass}>{fmtNum(score, "", 2)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="peer-caption">
        <span style={{ color: "var(--good)" }}>■</span> lowest V/G score (most growth per valuation $)
        &nbsp; · &nbsp;
        <span style={{ color: "var(--bad)" }}>■</span> highest (priciest per unit growth)
      </div>

      {data.takeaway && (
        <div className="peer-takeaway">
          <span className="k">Takeaway</span>
          <span className="v">{data.takeaway}</span>
        </div>
      )}
    </div>
  );
}

// ---------- Short Report panel ----------
function ShortPanel({ data }) {
  const sevClass = (s) => {
    const u = (s || "").toUpperCase();
    if (u.includes("HIGH")) return "sev-high";
    if (u.includes("LOW")) return "sev-low";
    return "sev-med";
  };

  return (
    <div>
      {data.thesis_one_liner && (
        <p className="body-p serif" style={{ fontSize: 17, fontStyle: "italic", lineHeight: 1.4, color: "var(--ink)", marginBottom: 16 }}>
          “{data.thesis_one_liner}”
        </p>
      )}

      {Array.isArray(data.risks) && data.risks.map((r, i) => (
        <div className="risk-card" key={i}>
          <span className={`sev ${sevClass(r.severity)}`}>{r.category || "Risk"} · {r.severity || "MED"}</span>
          <h4>{r.headline}</h4>
          <p className="desc">{r.detail}</p>
          {r.evidence && <span className="tag">Look here → {r.evidence}</span>}
        </div>
      ))}

      {data.verdict && (
        <p className="body-p dim" style={{ fontSize: 13, marginTop: 14, paddingTop: 14, borderTop: "1px dashed var(--line-soft)" }}>
          <span className="upper" style={{ fontSize: 10, color: "var(--bad)", letterSpacing: "0.18em", marginRight: 8 }}>Bear Thesis Hinges On</span>
          {data.verdict}
        </p>
      )}
    </div>
  );
}

// ---------- More Analysis (Section 4) panel ----------
function MoreAnalysisPanel({ data }) {
  if (!data) return null;
  const ins = data.insider_activity || {};
  const earn = data.earnings_history || {};
  const opt = data.options_flow || {};
  const news = data.news_sentiment || {};

  const signalColor = (s) => {
    const u = (s || "").toUpperCase();
    if (u.includes("BULL") || u.includes("BUY")) return "var(--good)";
    if (u.includes("BEAR") || u.includes("SELL")) return "var(--bad)";
    return "var(--ink-dim)";
  };

  // earnings chart helpers
  const qs = Array.isArray(earn.quarters) ? earn.quarters : [];
  const maxAbs = Math.max(2, ...qs.map(q => Math.abs(q.surprise_pct || 0)));

  // P/C ratio gauge (typical range 0.4-1.4; <0.7 bullish, >1.0 bearish)
  const pcr = typeof opt.put_call_ratio === "number" ? opt.put_call_ratio : null;
  const pcrPct = pcr === null ? 0 : Math.max(0, Math.min(100, ((pcr - 0.4) / 1.0) * 100));

  return (
    <div className="ma-grid">
      {/* Insider Activity */}
      <div className="ma-card">
        <div className="ma-card-head">
          <span className="ma-card-num mono">A</span>
          <div>
            <div className="ma-card-tag">Insider Activity</div>
            <div className="ma-card-title">Recent Exec Trades</div>
          </div>
          {ins.net_signal && (
            <span className="ma-pill" style={{ color: signalColor(ins.net_signal), borderColor: signalColor(ins.net_signal) }}>
              NET {ins.net_signal}
            </span>
          )}
        </div>
        {ins.summary && <p className="ma-summary">{ins.summary}</p>}
        <ul className="ma-list">
          {(ins.items || []).map((it, i) => {
            const bought = (it.action || "").toLowerCase().includes("bought") || (it.action || "").toLowerCase().includes("buy");
            return (
              <li key={i} className="ma-insider-row">
                <span className={`ma-action ${bought ? "ma-buy" : "ma-sell"} mono`}>{bought ? "+" : "−"}</span>
                <span className="ma-who">{it.who}</span>
                <span className="ma-amount mono">{it.amount}</span>
                <span className="ma-when mono">{it.when}</span>
              </li>
            );
          })}
        </ul>
      </div>

      {/* Earnings History */}
      <div className="ma-card">
        <div className="ma-card-head">
          <span className="ma-card-num mono">B</span>
          <div>
            <div className="ma-card-tag">Earnings History</div>
            <div className="ma-card-title">Beat / Miss Streak</div>
          </div>
          {earn.streak && <span className="ma-pill" style={{ borderColor: "var(--line)" }}>{earn.streak}</span>}
        </div>
        {earn.summary && <p className="ma-summary">{earn.summary}</p>}
        <div className="ma-earn-chart">
          {qs.slice().reverse().map((q, i) => {
            const s = q.surprise_pct || 0;
            const beat = (q.result || "").toLowerCase() === "beat" || s > 0;
            const miss = (q.result || "").toLowerCase() === "miss" || s < 0;
            const h = (Math.abs(s) / maxAbs) * 56;
            return (
              <div key={i} className="ma-earn-col">
                <div className="ma-earn-bar-wrap">
                  <div
                    className="ma-earn-bar"
                    style={{
                      height: `${Math.max(2, h)}px`,
                      background: beat ? "var(--good)" : miss ? "var(--bad)" : "var(--ink-dim)",
                      marginTop: s >= 0 ? `${60 - Math.max(2, h)}px` : "60px"
                    }}
                  />
                </div>
                <div className="ma-earn-pct mono" style={{ color: beat ? "var(--good)" : miss ? "var(--bad)" : "var(--ink-dim)" }}>
                  {s > 0 ? "+" : ""}{typeof s === "number" ? s.toFixed(1) : "—"}%
                </div>
                <div className="ma-earn-q mono">{q.q}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Options Flow */}
      <div className="ma-card">
        <div className="ma-card-head">
          <span className="ma-card-num mono">C</span>
          <div>
            <div className="ma-card-tag">Options Flow</div>
            <div className="ma-card-title">Put/Call · Unusual</div>
          </div>
          {opt.sentiment && (
            <span className="ma-pill" style={{ color: signalColor(opt.sentiment), borderColor: signalColor(opt.sentiment) }}>
              {opt.sentiment}
            </span>
          )}
        </div>
        {opt.summary && <p className="ma-summary">{opt.summary}</p>}
        {pcr !== null && (
          <div className="ma-pcr">
            <div className="ma-pcr-head">
              <span className="ma-pcr-label">Put/Call Ratio</span>
              <span className="ma-pcr-val mono">{pcr.toFixed(2)}</span>
              {typeof opt.iv_rank === "number" && (
                <>
                  <span className="ma-pcr-label" style={{ marginLeft: 14 }}>IV Rank</span>
                  <span className="ma-pcr-val mono">{opt.iv_rank}</span>
                </>
              )}
            </div>
            <div className="ma-pcr-track">
              <div className="ma-pcr-zone ma-pcr-bull" />
              <div className="ma-pcr-zone ma-pcr-neut" />
              <div className="ma-pcr-zone ma-pcr-bear" />
              <div className="ma-pcr-marker" style={{ left: `${pcrPct}%` }} />
            </div>
            <div className="ma-pcr-marks mono">
              <span>0.4 bull</span>
              <span>1.0 neutral</span>
              <span>1.4+ bear</span>
            </div>
          </div>
        )}
        {Array.isArray(opt.notable) && opt.notable.length > 0 && (
          <ul className="ma-list">
            {opt.notable.map((n, i) => <li key={i} className="ma-notable">{n}</li>)}
          </ul>
        )}
      </div>

      {/* News Sentiment */}
      <div className="ma-card">
        <div className="ma-card-head">
          <span className="ma-card-num mono">D</span>
          <div>
            <div className="ma-card-tag">News Sentiment</div>
            <div className="ma-card-title">Recent Headlines</div>
          </div>
          {news.score && (
            <span className="ma-pill" style={{ color: signalColor(news.score), borderColor: signalColor(news.score) }}>
              {news.score}
            </span>
          )}
        </div>
        {news.summary && <p className="ma-summary">{news.summary}</p>}
        <ul className="ma-headlines">
          {(news.headlines || []).map((h, i) => {
            const lean = (h.lean || "").toLowerCase();
            const leanColor = lean === "bull" ? "var(--good)" : lean === "bear" ? "var(--bad)" : "var(--ink-faint)";
            return (
              <li key={i} className="ma-headline-row">
                <span className="ma-lean-dot" style={{ background: leanColor }} />
                <div className="ma-headline-body">
                  <div className="ma-headline-text">{h.headline}</div>
                  <div className="ma-headline-meta mono">
                    <span>{h.source}</span>
                    <span className="ma-meta-sep">·</span>
                    <span>{h.when}</span>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

// ---------- Price Outlook (Section 5) panel ----------
function PriceOutlookPanel({ data }) {
  if (!data) return null;
  const snap = data.snapshot || {};
  const con = data.consensus || {};
  const tech = data.technicals || {};
  const vol = data.volatility || {};

  const fmt$ = (v) => isFinite(v) ? "$" + Number(v).toLocaleString(undefined, { maximumFractionDigits: v >= 100 ? 0 : 2 }) : "—";
  const fmtPct = (v) => typeof v === "number" ? (v > 0 ? "+" : "") + v.toFixed(1) + "%" : "—";

  // 52-week range marker
  const lo = Number(snap.week52_low);
  const hi = Number(snap.week52_high);
  const cur = Number(snap.current_price);
  const rangePos = (isFinite(lo) && isFinite(hi) && isFinite(cur) && hi > lo)
    ? Math.max(0, Math.min(100, ((cur - lo) / (hi - lo)) * 100))
    : null;

  // consensus targets bar — anchored to current price
  const tHi = Number(con.target_high);
  const tLo = Number(con.target_low);
  const tAvg = Number(con.target_avg);
  const all = [tHi, tLo, tAvg, cur].filter(n => isFinite(n) && n > 0);
  const min = all.length ? Math.min(...all) : 0;
  const max = all.length ? Math.max(...all) : 1;
  const range = (max - min) || 1;
  const posOf = (v) => isFinite(v) ? ((v - min) / range) * 100 : null;

  // consensus rating color
  const ratingColor = (r) => {
    const u = (r || "").toUpperCase();
    if (u.includes("STRONG BUY")) return "var(--good)";
    if (u.includes("BUY")) return "var(--good)";
    if (u.includes("STRONG SELL")) return "var(--bad)";
    if (u.includes("SELL")) return "var(--bad)";
    return "var(--accent)";
  };

  // breakdown bars
  const bd = con.breakdown || {};
  const totalBd = (bd.buy || 0) + (bd.hold || 0) + (bd.sell || 0);

  // RSI gauge
  const rsi = typeof tech.rsi_14 === "number" ? Math.max(0, Math.min(100, tech.rsi_14)) : null;
  const rsiColor = rsi === null ? "var(--ink-dim)" : rsi > 70 ? "var(--bad)" : rsi < 30 ? "var(--good)" : "var(--ink)";
  const rsiLabel = rsi === null ? "—" : rsi > 70 ? "Overbought" : rsi < 30 ? "Oversold" : "Neutral";

  // volatility context color
  const volColor = (() => {
    const c = (vol.context || "").toLowerCase();
    if (c.includes("extreme")) return "var(--bad)";
    if (c.includes("elevated")) return "var(--accent)";
    if (c.includes("low")) return "var(--good)";
    return "var(--ink-dim)";
  })();

  return (
    <div className="po-grid">
      {/* TOP-LEFT: Snapshot + 52-week range */}
      <div className="po-card po-snapshot">
        <div className="po-card-head">
          <span className="ma-card-num mono">A</span>
          <div>
            <div className="ma-card-tag">Snapshot</div>
            <div className="ma-card-title">Price & Range</div>
          </div>
          {snap.market_cap && <span className="ma-pill" style={{ borderColor: "var(--line)" }}>{snap.market_cap}</span>}
        </div>

        <div className="po-snap-row">
          <div className="po-snap-cell">
            <div className="po-snap-k">
              Current
              {!data._user_anchored && <span className="po-approx" title="Model estimate — verify against live data">approx</span>}
            </div>
            <div className="po-snap-v mono">{fmt$(cur)}</div>
          </div>
          <div className="po-snap-cell">
            <div className="po-snap-k">YTD</div>
            <div className="po-snap-v mono" style={{ color: snap.ytd_pct > 0 ? "var(--good)" : snap.ytd_pct < 0 ? "var(--bad)" : undefined }}>
              {fmtPct(snap.ytd_pct)}
            </div>
          </div>
        </div>

        <div className="po-range">
          <div className="po-range-label">52-Week Range</div>
          <div className="po-range-bar">
            <div className="po-range-track" />
            {rangePos !== null && (
              <div className="po-range-marker" style={{ left: `${rangePos}%` }}>
                <span className="po-range-dot" />
                <span className="po-range-now mono">Now</span>
              </div>
            )}
          </div>
          <div className="po-range-ends mono">
            <span>{fmt$(lo)}<br/><span className="po-range-end-k">low</span></span>
            <span style={{ textAlign: "right" }}>{fmt$(hi)}<br/><span className="po-range-end-k">high</span></span>
          </div>
        </div>
      </div>

      {/* TOP-RIGHT: Wall Street Consensus */}
      <div className="po-card">
        <div className="po-card-head">
          <span className="ma-card-num mono">B</span>
          <div>
            <div className="ma-card-tag">Wall Street Consensus</div>
            <div className="ma-card-title">Analyst Targets</div>
          </div>
          {con.rating && (
            <span className="ma-pill" style={{ color: ratingColor(con.rating), borderColor: ratingColor(con.rating) }}>
              {con.rating}
            </span>
          )}
        </div>

        {/* Buy/Hold/Sell breakdown */}
        {totalBd > 0 && (
          <div className="po-bd">
            <div className="po-bd-row mono">
              <span style={{ color: "var(--good)" }}>Buy {bd.buy || 0}</span>
              <span style={{ color: "var(--accent)" }}>Hold {bd.hold || 0}</span>
              <span style={{ color: "var(--bad)" }}>Sell {bd.sell || 0}</span>
              <span style={{ color: "var(--ink-faint)", marginLeft: "auto" }}>{con.analyst_count || totalBd} analysts</span>
            </div>
            <div className="po-bd-bar">
              <div className="po-bd-seg" style={{ width: `${(bd.buy / totalBd) * 100}%`, background: "var(--good)" }} />
              <div className="po-bd-seg" style={{ width: `${(bd.hold / totalBd) * 100}%`, background: "var(--accent)" }} />
              <div className="po-bd-seg" style={{ width: `${(bd.sell / totalBd) * 100}%`, background: "var(--bad)" }} />
            </div>
          </div>
        )}

        {/* Targets bar */}
        <div className="po-targets">
          <div className="po-targets-label">12-Month Price Target</div>
          <div className="po-targets-bar">
            <div className="pt-track" />
            {isFinite(tLo) && (
              <div className="pt-marker" style={{ left: `${posOf(tLo)}%`, color: "var(--ink-dim)" }}>
                <span className="pt-tick" style={{ background: "var(--ink-dim)" }} />
                <span className="pt-lab mono">Low</span>
                <span className="pt-val mono">{fmt$(tLo)}</span>
              </div>
            )}
            {isFinite(tAvg) && (
              <div className="pt-marker" style={{ left: `${posOf(tAvg)}%`, color: "var(--accent)" }}>
                <span className="pt-tick" style={{ background: "var(--accent)" }} />
                <span className="pt-lab mono">Avg</span>
                <span className="pt-val mono">{fmt$(tAvg)}</span>
              </div>
            )}
            {isFinite(tHi) && (
              <div className="pt-marker" style={{ left: `${posOf(tHi)}%`, color: "var(--good)" }}>
                <span className="pt-tick" style={{ background: "var(--good)" }} />
                <span className="pt-lab mono">High</span>
                <span className="pt-val mono">{fmt$(tHi)}</span>
              </div>
            )}
            {isFinite(cur) && (
              <div className="pt-current" style={{ left: `${posOf(cur)}%` }}>
                <span className="pt-cur-dot" />
                <span className="pt-cur-lab mono">Now · {fmt$(cur)}</span>
              </div>
            )}
          </div>
        </div>

        {con.summary && <p className="ma-summary" style={{ margin: "12px 0 0" }}>{con.summary}</p>}
      </div>

      {/* BOTTOM-LEFT: Technicals */}
      <div className="po-card">
        <div className="po-card-head">
          <span className="ma-card-num mono">C</span>
          <div>
            <div className="ma-card-tag">Technicals</div>
            <div className="ma-card-title">Chart Levels</div>
          </div>
          {tech.trend && (
            <span className="ma-pill" style={{
              color: tech.trend === "Uptrend" ? "var(--good)" : tech.trend === "Downtrend" ? "var(--bad)" : "var(--ink-dim)",
              borderColor: tech.trend === "Uptrend" ? "var(--good)" : tech.trend === "Downtrend" ? "var(--bad)" : "var(--line)"
            }}>
              {tech.trend}
            </span>
          )}
        </div>

        <div className="po-tech-stats">
          <div className="po-tech-stat">
            <span className="po-tech-k">RSI(14)</span>
            <span className="po-tech-v mono" style={{ color: rsiColor }}>{rsi !== null ? rsi : "—"}</span>
            <span className="po-tech-sub">{rsiLabel}</span>
          </div>
          <div className="po-tech-stat">
            <span className="po-tech-k">50-DMA</span>
            <span className="po-tech-v mono" style={{ color: tech.above_50dma ? "var(--good)" : "var(--bad)" }}>
              {tech.above_50dma === true ? "Above" : tech.above_50dma === false ? "Below" : "—"}
            </span>
          </div>
          <div className="po-tech-stat">
            <span className="po-tech-k">200-DMA</span>
            <span className="po-tech-v mono" style={{ color: tech.above_200dma ? "var(--good)" : "var(--bad)" }}>
              {tech.above_200dma === true ? "Above" : tech.above_200dma === false ? "Below" : "—"}
            </span>
          </div>
        </div>

        <div className="po-levels">
          <div className="po-levels-col">
            <div className="po-levels-h" style={{ color: "var(--bad)" }}>Resistance ↑</div>
            <ul className="po-levels-list">
              {(tech.resistance || []).map((r, i) => (
                <li key={i}>
                  <span className="mono po-lvl-num">{fmt$(r.level)}</span>
                  <span className="po-lvl-note">{r.note}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="po-levels-col">
            <div className="po-levels-h" style={{ color: "var(--good)" }}>Support ↓</div>
            <ul className="po-levels-list">
              {(tech.support || []).map((r, i) => (
                <li key={i}>
                  <span className="mono po-lvl-num">{fmt$(r.level)}</span>
                  <span className="po-lvl-note">{r.note}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {tech.summary && <p className="ma-summary" style={{ margin: "12px 0 0", borderTop: "1px dashed var(--line-soft)", paddingTop: 10 }}>{tech.summary}</p>}
      </div>

      {/* BOTTOM-RIGHT: Volatility + outlook summary */}
      <div className="po-card">
        <div className="po-card-head">
          <span className="ma-card-num mono">D</span>
          <div>
            <div className="ma-card-tag">Volatility</div>
            <div className="ma-card-title">Movement Profile</div>
          </div>
          {vol.context && (
            <span className="ma-pill" style={{ color: volColor, borderColor: volColor }}>{vol.context}</span>
          )}
        </div>

        <div className="po-vol-grid">
          <div className="po-vol-cell">
            <div className="po-vol-k">Beta</div>
            <div className="po-vol-v mono">{typeof vol.beta === "number" ? vol.beta.toFixed(2) : "—"}</div>
            <div className="po-vol-sub">{typeof vol.beta === "number" ? (vol.beta > 1.2 ? "Higher vs market" : vol.beta < 0.8 ? "Lower vs market" : "In line") : ""}</div>
          </div>
          <div className="po-vol-cell">
            <div className="po-vol-k">Implied Vol</div>
            <div className="po-vol-v mono">{typeof vol.implied_vol_pct === "number" ? vol.implied_vol_pct + "%" : "—"}</div>
            <div className="po-vol-sub">option pricing</div>
          </div>
          <div className="po-vol-cell">
            <div className="po-vol-k">Avg Daily</div>
            <div className="po-vol-v mono">±{typeof vol.avg_daily_move_pct === "number" ? vol.avg_daily_move_pct.toFixed(1) + "%" : "—"}</div>
            <div className="po-vol-sub">realized move</div>
          </div>
        </div>

        {data.outlook_summary && (
          <div className="po-outlook">
            <span className="po-outlook-k">Outlook</span>
            <span className="po-outlook-v">{data.outlook_summary}</span>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- Recommendation panel ----------
function RecommendationPanel({ data }) {
  const v = (data.verdict || "HOLD").toUpperCase();
  const color = v === "BUY" ? "var(--good)" : v === "SELL" ? "var(--bad)" : "var(--accent)";
  const bgTint = v === "BUY" ? "rgba(120,200,140,0.06)"
              : v === "SELL" ? "rgba(220,80,70,0.06)"
              : "rgba(227,168,87,0.06)";
  const conviction = typeof data.conviction === "number" ? data.conviction : 5;

  return (
    <div className="rec-card" style={{ background: bgTint, borderColor: color }}>
      <div className="rec-grid">
        {/* Verdict badge */}
        <div className="rec-verdict">
          <div className="rec-verdict-badge" style={{ color, borderColor: color }}>
            <span className="rec-arrow-glyph">{v === "BUY" ? "▲" : v === "SELL" ? "▼" : "■"}</span>
            <span className="rec-verdict-word">{v}</span>
          </div>
          <div className="rec-conviction">
            <div className="rec-conv-label">Conviction</div>
            <div className="rec-conv-dots">
              {Array.from({ length: 10 }).map((_, i) => (
                <span
                  key={i}
                  className="rec-dot"
                  style={{ background: i < conviction ? color : "var(--line)" }}
                />
              ))}
              <span className="rec-conv-num mono">{conviction}/10</span>
            </div>
          </div>
        </div>

        {/* Headline + thesis */}
        <div className="rec-thesis">
          {data.headline && (
            <h3 className="rec-headline serif" style={{ color }}>
              {data.headline}
            </h3>
          )}
          {data.thesis && <p className="rec-thesis-body">{data.thesis}</p>}

          <div className="rec-stats">
            <div className="rec-stat">
              <span className="rec-stat-k">Horizon</span>
              <span className="rec-stat-v mono">{data.time_horizon || "—"}</span>
            </div>
            <div className="rec-stat">
              <span className="rec-stat-k">Position</span>
              <span className="rec-stat-v mono">{data.position_size || "—"}</span>
            </div>
          </div>
        </div>
      </div>

      {/* For / Against */}
      {(Array.isArray(data.for) || Array.isArray(data.against)) && (
        <div className="rec-balance">
          <div className="rec-balance-col">
            <div className="rec-balance-h" style={{ color: "var(--good)" }}>For ↑</div>
            <ul className="body-list">
              {(data.for || []).map((p, i) => <li key={i}>{p}</li>)}
            </ul>
          </div>
          <div className="rec-balance-divider" />
          <div className="rec-balance-col">
            <div className="rec-balance-h" style={{ color: "var(--bad)" }}>Against ↓</div>
            <ul className="body-list">
              {(data.against || []).map((p, i) => <li key={i}>{p}</li>)}
            </ul>
          </div>
        </div>
      )}

      {/* Price targets + Risk score */}
      <div className="rec-lower">
        {data.price_targets && <PriceTargets pt={data.price_targets} entry={data.entry_point || data.entry_signal} />}
        {data.risk_score && <RiskScore rs={data.risk_score} />}
      </div>

      {data.trigger_to_change_mind && (
        <div className="rec-trigger">
          <span className="rec-trigger-k">What would flip this call</span>
          <span className="rec-trigger-v">{data.trigger_to_change_mind}</span>
        </div>
      )}
    </div>
  );
}

function PriceTargets({ pt, entry }) {
  const cur = Number(pt.current_approx);
  const bull = Number(pt.bull);
  const base = Number(pt.base);
  const bear = Number(pt.bear);
  const all = [bull, base, bear, cur].filter(n => isFinite(n) && n > 0);
  if (!all.length) return null;
  const min = Math.min(...all);
  const max = Math.max(...all);
  const range = max - min || 1;
  const posOf = (v) => isFinite(v) ? ((v - min) / range) * 100 : null;
  const pct = (target, base) => {
    if (!isFinite(target) || !isFinite(base) || base === 0) return null;
    return ((target - base) / base) * 100;
  };
  const fmt$ = (v) => isFinite(v) ? "$" + v.toLocaleString(undefined, { maximumFractionDigits: v >= 100 ? 0 : 2 }) : "—";

  const targets = [
    { k: "bull", label: "Bull", v: bull, color: "var(--good)" },
    { k: "base", label: "Base", v: base, color: "var(--accent)" },
    { k: "bear", label: "Bear", v: bear, color: "var(--bad)" },
  ];

  return (
    <div className="rec-lower-card">
      <div className="rec-lower-h">Price Targets · 12mo</div>

      <div className="pt-bar">
        <div className="pt-track" />
        {targets.map(t => {
          const p = posOf(t.v);
          if (p === null) return null;
          return (
            <div key={t.k} className="pt-marker" style={{ left: `${p}%`, color: t.color }}>
              <span className="pt-tick" style={{ background: t.color }} />
              <span className="pt-lab mono">{t.label}</span>
              <span className="pt-val mono">{fmt$(t.v)}</span>
            </div>
          );
        })}
        {isFinite(cur) && (
          <div className="pt-current" style={{ left: `${posOf(cur)}%` }}>
            <span className="pt-cur-dot" />
            <span className="pt-cur-lab mono">Now · {fmt$(cur)}</span>
          </div>
        )}
      </div>

      <div className="pt-grid">
        {targets.map(t => {
          const upside = pct(t.v, cur);
          return (
            <div key={t.k} className="pt-cell">
              <span className="pt-cell-k" style={{ color: t.color }}>{t.label}</span>
              <span className="pt-cell-v mono">{fmt$(t.v)}</span>
              {upside !== null && (
                <span className="pt-cell-pct mono" style={{ color: upside > 0 ? "var(--good)" : upside < 0 ? "var(--bad)" : "var(--ink-dim)" }}>
                  {upside > 0 ? "+" : ""}{upside.toFixed(0)}%
                </span>
              )}
            </div>
          );
        })}
      </div>

      {entry && (
        <div className="pt-entry">
          <span className="pt-entry-k">Entry</span>
          <span className="pt-entry-v">{entry}</span>
        </div>
      )}
    </div>
  );
}

function RiskScore({ rs }) {
  const overall = typeof rs.overall === "number" ? rs.overall : null;
  const rows = [
    { k: "execution", label: "Execution" },
    { k: "valuation", label: "Valuation" },
    { k: "competition", label: "Competition" },
    { k: "macro", label: "Macro" },
  ];
  const colorFor = (v) => {
    if (v == null) return "var(--ink-dim)";
    if (v <= 3) return "var(--good)";
    if (v <= 6) return "var(--accent)";
    return "var(--bad)";
  };

  return (
    <div className="rec-lower-card">
      <div className="rec-lower-h">
        <span>Risk Score</span>
        {overall !== null && (
          <span className="rs-overall mono" style={{ color: colorFor(overall) }}>
            {overall}<span style={{ color: "var(--ink-faint)" }}>/10</span>
          </span>
        )}
      </div>
      <ul className="rs-list">
        {rows.map(r => {
          const v = typeof rs[r.k] === "number" ? rs[r.k] : null;
          const c = colorFor(v);
          return (
            <li key={r.k} className="rs-row">
              <span className="rs-label">{r.label}</span>
              <span className="rs-track">
                <span className="rs-fill" style={{ width: v != null ? `${v * 10}%` : 0, background: c }} />
              </span>
              <span className="rs-num mono" style={{ color: c }}>{v != null ? v : "—"}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------- Panel wrapper ----------
function Panel({ num, tag, title, state, error, children, emptyGlyph, emptyHint }) {
  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <div className="panel-tag">{tag}</div>
          <h2 className="panel-title">{title}</h2>
        </div>
        <span className="panel-num">{num}</span>
      </div>
      <div className="panel-body">
        {state === "idle" && <Placeholder glyph={emptyGlyph} label="Awaiting Ticker" hint={emptyHint} />}
        {state === "loading" && <Skeleton kind={num === "1.2" ? "table" : "text"} />}
        {state === "error" && <div className="err">{error || "Couldn't generate this section. Try again."}</div>}
        {state === "ready" && children}
      </div>
    </div>
  );
}

// ---------- App ----------
const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{
  "accent": "#e3a857",
  "density": "comfy",
  "tone": "balanced",
  "voice": "plain",
  "horizon": 12,
  "serifHeadings": true
}/*EDITMODE-END*/;

function applyTweakStyles(t) {
  const root = document.documentElement;
  // accent
  root.style.setProperty("--accent", t.accent || "#e3a857");
  // density
  const isCompact = t.density === "compact";
  root.style.setProperty("--panel-pad", isCompact ? "14px 16px 18px" : "18px 20px 22px");
  root.style.setProperty("--body-fs", isCompact ? "13px" : "14px");
  root.style.setProperty("--list-fs", isCompact ? "12.5px" : "13.5px");
  root.style.setProperty("--panel-min-h", isCompact ? "380px" : "480px");
  root.style.setProperty("--title-fs", isCompact ? "20px" : "24px");
  // headings family
  root.style.setProperty("--head-family", t.serifHeadings ? "'Newsreader', serif" : "'Inter', sans-serif");
}

// ---------- Settings modal (API backend config) ----------
function SettingsModal({ open, onClose, onSaved }) {
  const [cfg, setCfg] = useState(loadLlmConfig());
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (open) { setCfg(loadLlmConfig()); setSaved(false); }
  }, [open]);

  if (!open) return null;

  const p = PROVIDERS[cfg.provider] || PROVIDERS.anthropic;
  const builtIn = hasBuiltInAI();

  function update(patch) { setCfg(c => ({ ...c, ...patch })); setSaved(false); }
  function handleSave() {
    saveLlmConfig(cfg);
    setSaved(true);
    if (onSaved) onSaved(cfg);
    setTimeout(() => { onClose(); }, 500);
  }
  function handleClear() {
    const cleared = { ...cfg, apiKey: "" };
    setCfg(cleared);
    saveLlmConfig(cleared);
    setSaved(true);
  }

  return (
    <div className="settings-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="settings-modal">
        <div className="settings-head">
          <div>
            <div className="panel-tag">Configuration</div>
            <h2 className="settings-title">AI Backend</h2>
          </div>
          <button className="settings-x" onClick={onClose} aria-label="Close">×</button>
        </div>

        <div className="settings-body">
          {builtIn && !cfg.apiKey && (
            <div className="settings-note settings-note-ok">
              <b>Built-in AI active.</b> You're in the preview environment, so reports already work with no key.
              Add a key below only if you plan to run this file elsewhere (e.g. from GitHub).
            </div>
          )}
          {!builtIn && !cfg.apiKey && (
            <div className="settings-note settings-note-warn">
              <b>No backend configured.</b> This file isn't in the build environment, so you must add an API key for the analysis to run.
            </div>
          )}

          <label className="settings-label">Provider</label>
          <div className="settings-providers">
            {Object.entries(PROVIDERS).map(([key, prov]) => (
              <button
                key={key}
                className={`settings-prov ${cfg.provider === key ? "active" : ""}`}
                onClick={() => update({ provider: key })}
                type="button"
              >
                {prov.label}
              </button>
            ))}
          </div>

          <label className="settings-label">
            API Key
            <a href={p.keyUrl} target="_blank" rel="noopener noreferrer" className="settings-getkey">get a key ↗</a>
          </label>
          <input
            className="settings-input mono"
            type="password"
            value={cfg.apiKey}
            onChange={(e) => update({ apiKey: e.target.value })}
            placeholder={p.keyHint}
            spellCheck={false}
            autoComplete="off"
          />
          <div className="settings-hint">
            Stored only in your browser (localStorage) — never sent anywhere except {p.label} directly, never saved to the source code.
          </div>

          <label className="settings-label">Model <span className="settings-opt">(optional)</span></label>
          <input
            className="settings-input mono"
            value={cfg.model}
            onChange={(e) => update({ model: e.target.value })}
            placeholder={p.defaultModel}
            spellCheck={false}
          />
          <div className="settings-hint">Leave blank to use the default: <code>{p.defaultModel}</code></div>

          {cfg.provider === "anthropic" && (
            <div className="settings-note settings-note-warn" style={{ marginTop: 14 }}>
              <b>Heads up:</b> some browsers block direct calls to the Anthropic API (CORS). If reports fail with a network error, try the <b>OpenRouter</b> provider instead — it allows browser calls.
            </div>
          )}
        </div>

        <div className="settings-foot">
          <button className="settings-clear" onClick={handleClear} type="button">Clear key</button>
          <div className="settings-foot-right">
            <button className="settings-cancel" onClick={onClose} type="button">Cancel</button>
            <button className="settings-save" onClick={handleSave} type="button">
              {saved ? "Saved ✓" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function App() {
  const [t, setTweak] = useTweaks(TWEAK_DEFAULTS);
  useEffect(() => { applyTweakStyles(t); }, [t.accent, t.density, t.serifHeadings]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hasKey, setHasKey] = useState(() => {
    const c = loadLlmConfig();
    return !!(c.apiKey && c.apiKey.trim());
  });
  const builtIn = hasBuiltInAI();

  const [ticker, setTicker] = useState("");
  const [comp1, setComp1] = useState("");
  const [comp2, setComp2] = useState("");
  const [currentPrice, setCurrentPrice] = useState("");

  const [deepDive, setDeepDive] = useState({ state: "idle", data: null, error: null });
  const [peer, setPeer] = useState({ state: "idle", data: null, error: null });
  const [short, setShort] = useState({ state: "idle", data: null, error: null });
  const [more, setMore] = useState({ state: "idle", data: null, error: null });
  const [priceOutlook, setPriceOutlook] = useState({ state: "idle", data: null, error: null });
  const [rec, setRec] = useState({ state: "idle", data: null, error: null });

  const [busyCount, setBusyCount] = useState(0);
  const reqId = useRef(0);

  const examples = [
    { t: "NVDA", c1: "AMD", c2: "AVGO" },
    { t: "TSLA", c1: "F", c2: "RIVN" },
    { t: "CRWD", c1: "PANW", c2: "ZS" },
    { t: "SHOP", c1: "AMZN", c2: "ETSY" },
    { t: "PLTR", c1: "SNOW", c2: "DDOG" }
  ];

  function setExample(ex) {
    setTicker(ex.t);
    setComp1(ex.c1);
    setComp2(ex.c2);
  }

  async function runAll() {
    const T = ticker.trim().toUpperCase();
    const C1 = comp1.trim().toUpperCase();
    const C2 = comp2.trim().toUpperCase();
    const priceAnchor = (() => {
      const n = parseFloat(currentPrice.replace(/[$,\s]/g, ""));
      return isFinite(n) && n > 0 ? n : null;
    })();
    if (!T) return;

    const id = ++reqId.current;
    setDeepDive({ state: "loading", data: null, error: null });
    setShort({ state: "loading", data: null, error: null });
    setMore({ state: "loading", data: null, error: null });
    setPriceOutlook({ state: "loading", data: null, error: null });
    setRec({ state: "waiting", data: null, error: null });
    if (C1 && C2) {
      setPeer({ state: "loading", data: null, error: null });
    } else {
      setPeer({ state: "idle", data: null, error: null });
    }

    // 4 base (deep + short + more + price outlook) + optional peer + recommendation
    setBusyCount((C1 && C2 ? 5 : 4) + 1);

    // capture parsed results locally so the recommendation step can synthesize them
    const results = { deepDive: null, peer: null, short: null, more: null, priceOutlook: null };

    // fire in parallel
    const tasks = [];

    tasks.push((async () => {
      try {
        const raw = await callClaude(deepDivePrompt(T, { tone: t.tone, voice: t.voice, horizonMonths: t.horizon }));
        if (id !== reqId.current) return;
        const parsed = extractJson(raw);
        if (!parsed) throw new Error("Couldn't parse deep dive response.");
        results.deepDive = parsed;
        setDeepDive({ state: "ready", data: parsed, error: null });
      } catch (e) {
        if (id !== reqId.current) return;
        setDeepDive({ state: "error", data: null, error: e.message || String(e) });
      } finally {
        setBusyCount(b => b - 1);
      }
    })());

    if (C1 && C2) {
      tasks.push((async () => {
        try {
          const raw = await callClaude(peerPrompt(T, C1, C2));
          if (id !== reqId.current) return;
          const parsed = extractJson(raw);
          if (!parsed) throw new Error("Couldn't parse peer table response.");
          // recompute V/G score defensively
          if (Array.isArray(parsed.rows)) {
            parsed.rows.forEach(r => {
              if (typeof r.ps_ttm === "number" && typeof r.rev_growth_yoy_pct === "number" && r.rev_growth_yoy_pct !== 0) {
                r.value_growth_score = Math.round((r.ps_ttm / r.rev_growth_yoy_pct) * 100) / 100;
              }
            });
          }
          results.peer = parsed;
          setPeer({ state: "ready", data: parsed, error: null });
        } catch (e) {
          if (id !== reqId.current) return;
          setPeer({ state: "error", data: null, error: e.message || String(e) });
        } finally {
          setBusyCount(b => b - 1);
        }
      })());
    }

    tasks.push((async () => {
      try {
        const raw = await callClaude(shortPrompt(T, { voice: t.voice }));
        if (id !== reqId.current) return;
        const parsed = extractJson(raw);
        if (!parsed) throw new Error("Couldn't parse short report response.");
        results.short = parsed;
        setShort({ state: "ready", data: parsed, error: null });
      } catch (e) {
        if (id !== reqId.current) return;
        setShort({ state: "error", data: null, error: e.message || String(e) });
      } finally {
        setBusyCount(b => b - 1);
      }
    })());

    tasks.push((async () => {
      try {
        const raw = await callClaude(moreAnalysisPrompt(T));
        if (id !== reqId.current) return;
        const parsed = extractJson(raw);
        if (!parsed) throw new Error("Couldn't parse more-analysis response.");
        results.more = parsed;
        setMore({ state: "ready", data: parsed, error: null });
      } catch (e) {
        if (id !== reqId.current) return;
        setMore({ state: "error", data: null, error: e.message || String(e) });
      } finally {
        setBusyCount(b => b - 1);
      }
    })());

    tasks.push((async () => {
      try {
        const raw = await callClaude(priceOutlookPrompt(T, { priceAnchor }));
        if (id !== reqId.current) return;
        const parsed = extractJson(raw);
        if (!parsed) throw new Error("Couldn't parse price outlook response.");
        parsed._user_anchored = !!priceAnchor;
        results.priceOutlook = parsed;
        setPriceOutlook({ state: "ready", data: parsed, error: null });
      } catch (e) {
        if (id !== reqId.current) return;
        setPriceOutlook({ state: "error", data: null, error: e.message || String(e) });
      } finally {
        setBusyCount(b => b - 1);
      }
    })());

    await Promise.allSettled(tasks);

    // ---- Section 5: Recommendation (synthesizes the prior four) ----
    if (id !== reqId.current) return;
    if (!results.deepDive && !results.short && !results.peer && !results.more && !results.priceOutlook) {
      // nothing to synthesize
      setRec({ state: "error", data: null, error: "No sections completed — cannot generate recommendation." });
      setBusyCount(b => b - 1);
      return;
    }
    setRec({ state: "loading", data: null, error: null });
    try {
      const raw = await callClaude(recommendationPrompt(T, {
        deepDive: results.deepDive,
        peer: results.peer,
        short: results.short,
        more: results.more,
        priceOutlook: results.priceOutlook,
        priceAnchor,
        tone: t.tone,
        voice: t.voice
      }));
      if (id !== reqId.current) return;
      const parsed = extractJson(raw);
      if (!parsed) throw new Error("Couldn't parse recommendation response.");
      setRec({ state: "ready", data: parsed, error: null });
    } catch (e) {
      if (id !== reqId.current) return;
      setRec({ state: "error", data: null, error: e.message || String(e) });
    } finally {
      setBusyCount(b => b - 1);
    }
  }

  function onSubmit(e) {
    e.preventDefault();
    runAll();
  }

  const canRun = ticker.trim().length > 0 && busyCount === 0;
  const isBusy = busyCount > 0;

  return (
    <div>
      {/* Header */}
      <div className="top">
        <div className="top-inner">
          <div className="brand">
            <span className="brand-mark" />
            <span className="brand-name">Stock Analyzer</span>
            <span className="brand-sub">research terminal</span>
          </div>
          <div className="ticker-clock">
            <button
              className="settings-btn"
              onClick={() => setSettingsOpen(true)}
              title="Configure AI backend"
              type="button"
            >
              <span className="settings-gear">⚙</span>
              <span className="settings-btn-status">
                {hasKey
                  ? "API key set"
                  : builtIn
                    ? "Built-in AI"
                    : "No backend"}
                <span className={`settings-btn-dot ${hasKey || builtIn ? "ok" : "off"}`} />
              </span>
            </button>
            <span className="ticker-clock-date"><b>SESSION</b> · {new Date().toLocaleDateString(undefined, { year: "numeric", month: "short", day: "2-digit" })}</span>
          </div>
        </div>
      </div>

      {/* Input form */}
      <form className="control" onSubmit={onSubmit}>
        <div className="control-grid">
          <div className="field">
            <label>Ticker</label>
            <input
              value={ticker}
              onChange={e => setTicker(e.target.value)}
              placeholder="e.g. NVDA"
              spellCheck={false}
              autoFocus
            />
          </div>
          <div className="field">
            <label>Competitor 1</label>
            <input
              value={comp1}
              onChange={e => setComp1(e.target.value)}
              placeholder="e.g. AMD"
              spellCheck={false}
            />
          </div>
          <div className="field">
            <label>Competitor 2</label>
            <input
              value={comp2}
              onChange={e => setComp2(e.target.value)}
              placeholder="e.g. AVGO"
              spellCheck={false}
            />
          </div>
          <button type="submit" className="go" disabled={!canRun}>
            {isBusy ? "Analyzing…" : "Analyze"}
            {!isBusy && <span className="arr" />}
          </button>
        </div>

        <div className="anchor-row">
          <span className="anchor-lbl">Optional</span>
          <span className="anchor-text">Anchor analysis with today's price</span>
          <span className="anchor-dollar mono">$</span>
          <input
            className="anchor-input mono"
            value={currentPrice}
            onChange={e => setCurrentPrice(e.target.value.replace(/[^\d.]/g, ""))}
            placeholder="e.g. 138.50"
            spellCheck={false}
            inputMode="decimal"
          />
          <span className="anchor-help">improves accuracy — model price guesses are stale</span>
        </div>
      </form>

      {/* Suggestion pills */}
      <div className="suggest">
        <span className="lbl">Try</span>
        {examples.map((ex, i) => (
          <button key={i} type="button" className="pill" onClick={() => setExample(ex)} disabled={isBusy}>
            {ex.t}<span className="sep">vs</span>{ex.c1}<span className="sep">·</span>{ex.c2}
          </button>
        ))}
      </div>

      {/* Status */}
      <div className="status-line">
        <span>
          <span className={`dot ${isBusy ? "busy" : "live"}`} />
          {isBusy ? `${busyCount} REPORT${busyCount === 1 ? "" : "S"} RUNNING` : "READY"}
        </span>
        <span>·</span>
        <span>OUTPUTS ARE AI-GENERATED ANALYST DRAFTS — VERIFY ALL FIGURES BEFORE TRADING</span>
      </div>

      {/* Three panels */}
      <div className="main">
        <Panel
          num="1.1"
          tag="Section One"
          title="The Deep Dive"
          state={deepDive.state}
          error={deepDive.error}
          emptyGlyph="§"
          emptyHint="Business model, moat, catalysts and asymmetry will appear here once you analyze a ticker."
        >
          {deepDive.data && <DeepDivePanel data={deepDive.data} />}
        </Panel>

        <Panel
          num="1.2"
          tag="Section Two"
          title="Peer Comparison"
          state={peer.state}
          error={peer.error}
          emptyGlyph="⊞"
          emptyHint="Enter two competitor tickers to build a relative-valuation table with Value/Growth scoring."
        >
          {peer.data && <PeerPanel data={peer.data} />}
        </Panel>

        <Panel
          num="1.3"
          tag="Section Three"
          title="The Short Report"
          state={short.state}
          error={short.error}
          emptyGlyph="⚠"
          emptyHint="Three-point bear case covering accounting, customer concentration, and competitive threats."
        >
          {short.data && <ShortPanel data={short.data} />}
        </Panel>
      </div>

      {/* Section Four — More Analysis (market signals) */}
      <div className="ma-section">
        <div className="rec-head">
          <div>
            <div className="panel-tag">Section Four</div>
            <h2 className="panel-title">More Analysis</h2>
          </div>
          <span className="panel-num">1.4</span>
        </div>

        {more.state === "idle" && (
          <div className="ma-empty">
            <div className="placeholder">
              <div className="glyph">≋</div>
              <div className="lbl">Market Signals</div>
              <div className="ex">Insider trades, earnings surprises, options flow, and news sentiment will appear here.</div>
            </div>
          </div>
        )}
        {more.state === "loading" && (
          <div className="ma-grid">
            {[0,1,2,3].map(i => (
              <div className="ma-card" key={i}>
                <div className="skl skl-head" />
                <div className="skl skl-line w90" />
                <div className="skl skl-line w70" />
                <div className="skl skl-line w90" />
                <div className="skl skl-line w50" />
              </div>
            ))}
          </div>
        )}
        {more.state === "error" && <div className="err" style={{ margin: "0" }}>{more.error}</div>}
        {more.state === "ready" && more.data && <MoreAnalysisPanel data={more.data} />}
      </div>

      {/* Section Five — Price Outlook */}
      <div className="ma-section">
        <div className="rec-head">
          <div>
            <div className="panel-tag">Section Five</div>
            <h2 className="panel-title">Price Outlook</h2>
          </div>
          <span className="panel-num">1.5</span>
        </div>

        {priceOutlook.state === "idle" && (
          <div className="ma-empty">
            <div className="placeholder">
              <div className="glyph">↗</div>
              <div className="lbl">Price Action</div>
              <div className="ex">Analyst consensus, 52-week range, technical levels, and volatility will appear here.</div>
            </div>
          </div>
        )}
        {priceOutlook.state === "loading" && (
          <div className="po-grid">
            {[0,1,2,3].map(i => (
              <div className="po-card" key={i}>
                <div className="skl skl-head" />
                <div className="skl skl-line w90" />
                <div className="skl skl-line w70" />
                <div className="skl skl-line w90" />
                <div className="skl skl-line w50" />
              </div>
            ))}
          </div>
        )}
        {priceOutlook.state === "error" && <div className="err" style={{ margin: "0" }}>{priceOutlook.error}</div>}
        {priceOutlook.state === "ready" && priceOutlook.data && <PriceOutlookPanel data={priceOutlook.data} />}
      </div>

      {/* Section Six — synthesis recommendation */}
      <div className="rec-section">
        <div className="rec-head">
          <div>
            <div className="panel-tag">Section Six</div>
            <h2 className="panel-title">The Recommendation</h2>
          </div>
          <span className="panel-num">1.6</span>
        </div>

        {rec.state === "idle" && (
          <div className="rec-empty">
            <div className="placeholder">
              <div className="glyph">◆</div>
              <div className="lbl">Awaiting Synthesis</div>
              <div className="ex">A hypothetical Buy / Hold / Sell call will appear here after Sections 1–5 complete.</div>
            </div>
          </div>
        )}
        {rec.state === "waiting" && (
          <div className="rec-waiting">
            <span className="dot busy" />
            <span>QUEUED · Waiting for Sections 1–5 to complete before synthesizing the call</span>
          </div>
        )}
        {rec.state === "loading" && (
          <div className="rec-loading">
            <div className="skl" style={{ height: 80, width: 200, borderRadius: 6 }} />
            <div style={{ flex: 1 }}>
              <div className="skl skl-line w90" style={{ height: 18 }} />
              <div className="skl skl-line w70" />
              <div className="skl skl-line w90" />
              <div className="skl skl-line w50" />
            </div>
          </div>
        )}
        {rec.state === "error" && <div className="err" style={{ margin: "0 24px 20px" }}>{rec.error}</div>}
        {rec.state === "ready" && rec.data && <RecommendationPanel data={rec.data} />}
      </div>

      {/* Footer */}
      <div className="foot">
        <div className="rule" />
        <div>
          <b>Disclaimer.</b> This tool generates AI research drafts intended as a starting point for further analysis.
          Figures, dates, and competitor references are best-effort approximations from the model's training data and may be stale or incorrect.
          Always verify against primary sources (10-K, 10-Q, Yahoo Finance, Macrotrends) before making investment decisions.
          Not financial advice.
        </div>
      </div>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={(cfg) => setHasKey(!!(cfg.apiKey && cfg.apiKey.trim()))}
      />

      <TweaksPanel>
        <TweakSection label="Appearance" />
        <TweakColor
          label="Accent"
          value={t.accent}
          options={["#e3a857", "#6aa3ff", "#7ad19a", "#d97fb1", "#c1c1c1"]}
          onChange={(v) => setTweak("accent", v)}
        />
        <TweakRadio
          label="Density"
          value={t.density}
          options={["compact", "comfy"]}
          onChange={(v) => setTweak("density", v)}
        />
        <TweakToggle
          label="Serif headings"
          value={t.serifHeadings}
          onChange={(v) => setTweak("serifHeadings", v)}
        />

        <TweakSection label="Analyst Voice" />
        <TweakRadio
          label="Tone"
          value={t.tone}
          options={["bear", "balanced", "bull"]}
          onChange={(v) => setTweak("tone", v)}
        />
        <TweakRadio
          label="Voice"
          value={t.voice}
          options={["plain", "detached", "punchy"]}
          onChange={(v) => setTweak("voice", v)}
        />
        <TweakSlider
          label="Catalyst horizon"
          value={t.horizon}
          min={3}
          max={24}
          step={3}
          unit=" mo"
          onChange={(v) => setTweak("horizon", v)}
        />
      </TweaksPanel>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);

# Stock Analyzer

A research-terminal-style equity analysis tool. Enter a ticker (and optionally two competitors + today's price) and it generates a six-section analyst report:

1. **The Deep Dive** — business model, moat & competition, 12-month catalysts, asymmetry check
2. **Peer Comparison** — relative valuation table (P/S, EV/EBITDA, gross margin, rev growth, Value/Growth score)
3. **The Short Report** — skeptical 3-point risk assessment (accounting, customer concentration, competitive threats)
4. **More Analysis** — insider activity, earnings beat/miss streak, options flow, news sentiment
5. **Price Outlook** — analyst consensus, 52-week range, technical levels, volatility
6. **The Recommendation** — synthesizes all of the above into a Buy / Hold / Sell with price targets and a risk-score breakdown

A built-in Tweaks panel adjusts accent color, density, analyst tone (bear/balanced/bull), voice, and catalyst horizon.

## Running it standalone (from GitHub / your own machine)

This version works **anywhere** — you just supply your own LLM API key:

1. Open `Stock Analyzer.html` in a browser (or host it, e.g. GitHub Pages).
2. Click the **⚙ Settings** button in the top-right.
3. Pick a provider — **Anthropic**, **OpenAI**, or **OpenRouter** — and paste your API key.
4. (Optional) set a specific model; otherwise a sensible default is used.
5. Click **Save**, then run any ticker.

Your key is stored only in your browser's `localStorage`. It is **never** committed to the source and is sent only to the provider you chose.

### CORS note
Some browsers block direct calls to `api.anthropic.com` and `api.openai.com` from a static file. If reports fail with a network error, use the **OpenRouter** provider — it permits browser-side calls — or serve the page through a small proxy.

### Built-in mode
If you opened this inside the environment it was authored in, a built-in AI backend is detected automatically and no key is needed.

## Files

| File | Purpose |
|------|---------|
| `Stock Analyzer.html` | Entry point — styles + script tags |
| `app.jsx` | All React components, prompts, and state logic |
| `tweaks-panel.jsx` | Reusable Tweaks panel shell |

## Running locally

It's a static page with no build step (Babel transpiles the JSX in-browser). Serve the folder with any static server:

```bash
npx serve .
# then open the printed URL and click "Stock Analyzer.html"
```

## Disclaimer

Outputs are AI-generated analyst drafts from model training data — figures, dates, and competitor references may be stale or incorrect. Not financial advice. Verify against primary sources (10-K, 10-Q, Yahoo Finance, Macrotrends) before making any decisions.

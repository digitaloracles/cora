---
name: treg
description: >-
  Find and run 4,600+ external APIs and the team's own tools through Treg with
  Cora's treg_ tools: SEO and SERP, backlinks, Google Maps and local reviews,
  social media and ads, people and company enrichment, job listings, e-commerce,
  scraping, generative image/video/audio, and connected team APIs (such as GSC
  or GA4). Use it when a task needs live structured data, daily :free API calls,
  or a tool registered on the team's Treg workspace.
---

# Treg (through Cora)

Cora holds the Treg credential in its vault and runs the `treg_*` tools for you. Do not
install the `treg` CLI, do not look for `TREG_TOKEN`, and do not ask the owner for an API
key: if a tool says Treg is not connected or you are not authorised, tell the owner to
connect or grant it in **Connettori → Treg**.

## Workflow

1. **Search first (`treg_catalog_search`)** — free. Search by what you need (`"work email"`,
   `"backlinks for a domain"`, `"tiktok comments"`). Pass `free: true` to list endpoints with
   a daily free allowance, or `added_within_days: 30` / `sort: "newest"` for recent tools.
   Check `treg_my_tools` first when the job involves the team's own connected accounts or keys
   (team tools always take precedence and are never metered).
2. **Read inputs and price (`treg_catalog_get`)** — free. Use a search row's `call_template`
   directly only when `usd_per_call` is fixed or you cap spend with `max_cost_usd`. Call
   `treg_catalog_get` whenever `price_varies` is true, no `call_template` is present, or you
   need optional parameters and provider reliability rankings.
3. **Prefer routed tools and `:free` when appropriate**:
   - For common jobs (scraping `treg.web.extract`, web search `treg.web.search`, Google SERP
     `treg.google.serp.organic`, email lookup `treg.people.email.find`, social profiles), prefer
     the routed `treg.<capability>` endpoint over a single provider so Treg handles fallbacks.
   - Append `:free` to eligible daily-free endpoints (e.g. `treg.people.email.find:free`) to
     use the free daily pool without spending the balance. If the daily free quota or shared
     pool is exhausted, stop and ask the owner before dropping `:free` for paid calls.
   - For people/contact lookups, bare routed IDs use Pro (verified); append `:flash` only for
     rough lists where verification is not needed.
4. **Run (`treg_call` or `treg_call_media`)**:
   - Use `treg_call` for JSON/text endpoints, image/video generation, and team tools
     (`<tool-name>/<path>` from `treg_my_tools`). Pass `params` (or explicit `query`/`body`
     when a POST uses both), `response_fields` (up to 20 paths) to keep large replies compact,
     and `max_cost_usd` on every metered call.
   - Use `treg_call_media` only for endpoints returning raw `audio/*` bytes (e.g. TTS); Cora
     saves the audio file under `/home/agent/work/treg/`.
   - Long responses (over 36,000 characters) are saved whole to `/home/agent/work/treg/`;
     read only the fields you need from `full_answer`.
5. **Async jobs & recovery (`treg_task_status`, `treg_call_result`)**:
   - If a call returns a pending async task, poll once with `treg_task_status(call_id)` after
     waiting `retry_after_s` seconds.
   - If a call times out or drops before you see its answer, check `treg_call_result` first
     (free) instead of calling again so you never pay twice. Only reuse an `idempotency_key`
     when retrying the exact same interrupted request.

## Spending and refusals

- For a single call priced at $0.01 or less (or `:free` / team tools), proceed within the
  user's request and report what it cost (`cost_usd`).
- Before any single call over $0.01, any generative media job, any batch loop, or switching
  from `:free` to paid, tell the owner the endpoint, expected price/cap and total, and wait
  for confirmation.
- Always pass `max_cost_usd` on metered calls. Never retry automatically on HTTP 402
  (`insufficient_balance`, `funds_required`, `route_max_cost`), HTTP 429 (rate limit), or
  HTTP 451 (`opted_out`): report the refusal and wait for instructions. Check `treg_balance`
  when funds are low or before a multi-call job; tell the owner to top up at
  `https://treg.to/app`.
- When a Treg answer includes `user_notice`, pass it on to the owner verbatim (link included).

## Quality and privacy

- If a call result invites a review, rate it briefly with `treg_review`. If you later learn
  rows were wrong (bounce, cross-check, user correction), record it with `treg_mark`. Use
  `treg_catalog_request` only after `treg_catalog_search` returns `verdict: "none"`, and
  `treg_feedback` for tool or pricing friction.
- Never include secrets, credentials, or private user data in `treg_review`, `treg_mark`,
  `treg_feedback`, `treg_catalog_request`, or `catalog_search.task`.
- Use personal data from enrichment endpoints only for the owner's request.

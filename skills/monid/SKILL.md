---
name: monid
description: >-
  Find and run paid data endpoints through Monid with Cora's monid_ tools: web
  search and answers, page and site scraping, people and company enrichment,
  email and phone verification, social media (also Chinese platforms), maps and
  reviews, real estate, e-commerce prices, jobs, SEO, financial and on-chain
  data, news, generative image/video/audio. Use it when a task needs external
  data your other tools do not give, or when the owner mentions Monid.
---

# Monid through Cora

Monid is a gateway to thousands of data endpoints from many providers, paid per call
from one prepaid balance. In Cora you reach it through the **Monid connector**: the
owner connects a Monid workspace in Connettori and authorises you, and you get the
`monid_*` tools. Cora holds the credential and makes the calls; you never see it.

## Before you start

- No `monid_discover` among your tools: Monid is not connected for you. Tell the owner
  to connect Monid in Connettori and authorise you. Do not install the Monid CLI, do not
  follow `https://monid.ai/SKILL.md` and never ask for a Monid API key: the connector
  replaces all of that.
- Searching (`monid_discover`) and reading an endpoint (`monid_inspect`) are free. Only
  `monid_run` spends the workspace's balance, and so do provider resources that renew.

## The workflow

1. **Discover.** `monid_discover` with a short query (`"google maps reviews"`,
   `"linkedin profile"`, `"company email"`). Compare the results' price, `tags`
   (`no-markup`, `free`) and `metrics` (status, run time). Prefer a `stable` endpoint.
2. **Inspect.** `monid_inspect` with the chosen `provider` and `endpoint`, every time
   before a run: schemas change. Its `input` tells you what goes in `body`,
   `queryParams` and `pathParams`; its price tells you what one run costs.
3. **Run.** `monid_run` with `provider`, `endpoint` and `input: { body, queryParams,
   pathParams }`. Always pass `maxCost` (US dollars) close to the inspected price, a
   `tag` naming the task (an issue id, a client) and an `idempotencyKey` you reuse only
   to repeat the very same call after a timeout.
4. **Poll.** When the status is `RUNNING`, call `monid_get_run` every few seconds until
   it is `COMPLETED`, `FAILED`, `BLOCKED`, `TIMED_OUT` or `STOPPED`. A long output comes
   back as `full_answer`, a JSON file on your computer under `/home/agent/work/monid/`:
   read the fields you need from it (for example with `jq`) instead of printing it whole.

`providerResponse.httpStatus` outside 2xx means the call went through but the provider
refused the input: read `providerResponse.error`, fix the input and run again.

## Spending

- Stay within the request. Before a run that costs more than a few cents, a batch of many
  runs, or a switch from a free endpoint to a paid one, tell the owner the endpoint, the
  price per run, how many runs and the total, and wait for their word.
- After the work, say what it cost: each run's `cost`, or `monid_balance` before and after.
- `BLOCKED` (a budget, a run cap or the balance) or a refusal for balance: do not retry.
  Tell the owner the `reason` and the `hints`. Call `monid_topup` only when the owner asks
  for a top-up, and give them the link: you never pay.
- `MAX_COST_EXCEEDED` means the estimate was above your `maxCost`: ask before raising it.
- Provider resources (phone numbers, inboxes, monitors) cost over time: create one only on
  the owner's explicit request, and release one (`monid_release_resource`) only on their
  explicit request too. `monid_stop_run` stops a run that is no longer wanted.

## Quality

- A run whose result is empty, stale, about the wrong entity or unlike the endpoint's
  description, with correct input: file one `monid_dispute` with all its run ids and tell
  the owner. Problems with a tool or with discovery: `monid_feedback`, once.
- Never put secrets or the owner's private data in feedback or disputes.
- Personal data from enrichment endpoints is used only for the owner's request. Results to
  keep go in the artifact folders, like any other work.

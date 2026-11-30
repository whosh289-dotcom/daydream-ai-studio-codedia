# Daydream AI Studio

A private, login-gated React SPA with a credentialed Cloudflare Worker proxy to the Adaption API. The public shell is hidden from all crawlers, including AI crawlers. Includes **Agent**, **Adaptive Data** and a **Data Analyser** with instant row profiling, computed signals (segment leaders, correlations, monthly trends and outliers), a readout built from those signals and client-side charts. Agent accepts custom questions and sends the full downloaded CSV to the adaptation ai model, so no search limit can hide rows; the Data Analyser readout remains a local calculation and spends no run. Every tool stays mounted when you switch tabs, so inputs, results and polls survive navigation.

For the recorded demo, the workflow opens with usable values: Agent question, Launch name/prompt/rows, Ingest URL/name, Translate language and a friendly dataset picker. The AI chooses the Launch column names by default; an optional advanced field can override them. Every dataset is selected by human-readable name from a dropdown, never by pasting an id. The browser file picker and server-fixed base model are the only controls that cannot be prefilled.

The workspace is an opinionated pipeline — Create/Upload Data → Clean & Expand → Ask Questions — with a one-click `Analyze this dataset` handoff; the Agent tab has a `Choose dataset` picker and a `Run agent` action. Once a table is selected, the Agent offers three clickable, dataset-specific questions from its real columns and answers any typed question with the adaptation ai model from every loaded row, falling back to a local calculation only if the model is unavailable. Answers are compacted into short bullets so wide CSV columns never break the layout. Adaptive Data can show an invented or ingested dataset as a row table, column-fill bars and a simple chart, and export every loaded row as an Excel-openable UTF-8 CSV. Public URL ingest is performed entirely in the Worker: it fetches the source, creates the Adaption dataset, uploads the bytes to the presigned destination, calls `/datasets/:id/upload/complete` to finish preprocessing, and registers the resulting id to the signed-in user. Tabular CSV/JSON/JSONL files use raw column inference so rows are ready immediately without a credit-spending adaptation run. Launch no longer waits on the slow asynchronous `datasets/invent` job: the Worker generates real rows in short parallel batches with the fixed fast instruct model. The fixed fast model chooses the full schema the prompt needs, up to 24 columns; an optional advanced field lets a user override the names. The Worker publishes a prompt/completion cloud index for these tables and keeps the original wide CSV in `STUDIO_KV` for Agent, Visualize and Download. Tabular URL imports use the same split: Adaption indexes the first two source columns, while the complete ingested row shape is saved in `STUDIO_KV` so Visualize, Download and Translate never show the two-column search schema. The UI selects either id and immediately downloads the real CSV, so columns and charts appear without an empty preview or a multi-minute polling wait. Rows default to 100 and are capped at 100; the table shows the first 20 rows while Export CSV includes every row.  The `Indicative price` button still uses the upstream invent estimate and creates nothing. For any remaining async upstream dataset, the status panel shows `progress.processed_rows / total_rows` while rows materialise, and on success the UI downloads the real CSV instead of printing a null `row_count` as `0 rows`. Every action-returned dataset (Translate) is remembered and watched, so it appears in Datasets immediately and its rows load automatically when it succeeds. When any background run finishes, the UI scrolls to the loaded row results (or the status panel if they cannot load). The Datasets list refreshes quietly while any dataset is running, so Visualize and Download unlock as soon as it finishes instead of waiting for a manual Refresh. Selecting another dataset clears the previous one's details, watcher and preview. If a selected dataset is removed or no longer owned, any dataset action that returns `404` clears the stale id, refreshes the owned list and shows “That dataset is no longer in this workspace. The dataset list has been refreshed.” instead of leaving the old panel up with a raw error. Translate changes the language of dataset rows in place. Its language field accepts a name or ISO code (Hindi becomes hi) before sending the ISO code upstream. Translate stays inside Adaptive Data as a dataset action: it picks one target language and rewrites every text cell in place.

## Stack

React 18, Vite 6, Tailwind 3, `@clerk/react` v6, `lucide-react`, `react-markdown`. All AI traffic goes through `worker/index.js` on Cloudflare Workers. Only the Clerk publishable key is available to the browser.

## Local setup

```bash
bun install
cp .env .env.local          # optional; .env already holds the publishable key
bun run worker:dev          # terminal 1, http://localhost:8787
bun run dev                 # terminal 2, http://localhost:5173
```

Vite proxies `/api/*` to the local Worker. Clerk sign-in works on `http://localhost:5173`.

## Secrets

The Clerk secret lives on the API Worker only, never in source or the browser bundle:

```bash
cd worker
bunx wrangler secret put CLERK_SECRET_KEY
```

There is no BYOK flow. One Adaption credential belongs to Codedia and lives only in `STUDIO_KV` under the single key `adaption_key`; the Worker reads it for every upstream call. No part of it is ever returned to the browser, shown in the UI, or stored in localStorage. Users sign in with Clerk, or choose **Continue as guest** for a Worker-signed guest scope held in `sessionStorage` so that guest workspace ends with the tab; normal calls only carry a short-lived Clerk session token or that signed guest token. There is no `/api/account` connect/disconnect route.

The Worker uses `https://api.prod.adaptionlabs.ai/api/v1` as the upstream base and opens a direct TLS socket so Cloudflare's injected `Cf-Worker` header never reaches Adaption. Translate and Launch use the fixed fast instruct model `gemma-4-31b-it`. There is no model picker in the browser. Agent requests include the full downloaded CSV in the prompt and call no tools, so a search result limit can never leave out rows; the fixed reasoning model writes the answer, and a deterministic local calculation is used only as an error fallback. The Worker still strips prior-response ids and keeps ids inside the Worker for any response route. If the studio credential is missing, tool routes return a clean `503`.

The Worker verifies the Clerk session token or a Worker-signed guest token on every `/api/*` request (Clerk RS256 via Clerk JWKS, issuer derived from the publishable key, `authorizedParties` allowlist from `ALLOWED_ORIGINS`; guests get an HMAC-signed random id). `/api/guest-session` is the only unauthenticated route and issues that scope without calling Adaption. The Adaption key is shared by the studio; dataset ids stay scoped to the signed-in Clerk user or the individual guest in `STUDIO_KV`.

A single Durable Object holds one shared 50-use counter per tool across all Clerk accounts and guests. The Worker reserves a use before calling Adaption and returns `429` at the cap; if a request fails validation or authorization, the reservation is released so bad requests never burn the shared allowance. Reads, status checks, lists and downloads are free. There is no connectors catalogue or BYOK flow in the browser.

Every workspace opens with a shared **Toy sales demo** (100 deterministic transactions) so Analyser and Agent are useful immediately. The Worker publishes its search index once, prepends it to every dataset list, and serves its wide CSV for Visualize/Download. The starter itself is never edited: **Download your copy** and Translate create one private copy for that user or guest, and later actions reuse that same copy instead of downloading another. Copying is free; only real model actions spend the shared allowance.

All datasets created through the studio live in the cloud and are recorded against the signed-in Clerk user or guest scope in `STUDIO_KV`. Launch publishes a prompt/completion search index to Adaption and keeps the original wide CSV in Worker KV, both under the same cloud dataset id. The Agent script reads the wide CSV through Download. Translate rewrites every text cell in place in the requested target language, keeping the same rows and columns with no extra rows or bookkeeping columns, and publishes the result as another clean cloud table; Visualize and Download serve that translated wide CSV. Tables do not have to use prompt/completion columns: Translate reads every column. Lists are filtered to owned ids, scoped routes reject unowned ids, and response ids are stripped before the browser sees them. Dataset action bodies are whitelisted by the Worker and credit-spending actions carry a stable per-user idempotency key. Users never receive the shared account's full dataset inventory, or anyone else's records, and no dataset is kept on the user's device.

To analyse an external dataset that is not already in this studio, ingest it first through Adaptive Data → Ingest using a public Hugging Face, Kaggle or Google Sheets URL, or a public `.csv`, `.json`, `.jsonl` or `.parquet` object URL. Choose it by name in the Analyser's dataset picker, or choose a local CSV/JSON file directly.

## Routes

Browser → Worker → Adaption:

- `POST /api/adaption/responses` → `POST /api/v1/responses` (fixed model, no response ids)

- `GET|POST|DELETE /api/adaption/datasets[/:id][/:action]` → `/api/v1/datasets/...`
- `POST /api/adaption/datasets/ingest` → Worker-side fetch, presigned upload, `/datasets/:id/upload/complete`, wide CSV in `STUDIO_KV`
- `POST /api/adaption/datasets/launch` → Worker-side row generation + cloud search index + wide CSV in `STUDIO_KV`

No browser request contains a `model` field. The Worker assigns the fixed server-side model for Agent and Translate, and ignores any client attempt to override it.

## Checks

```bash
bun test        # route mapping, Clerk issuer, guest scopes, client helpers, response parsing
bun run audit   # no secrets, no browser model fields, no native selects, noindex present
bun run build
```

## Deploy (Cloudflare Pages advanced mode)

```bash
cd worker && bunx wrangler deploy
cd .. && bunx wrangler pages deploy dist --project-name daydream-ai-studio
```

The Pages project forwards `/api/*` to the `daydream-ai-studio-api` Worker via the `API` service binding (`workers_dev = false` on the Worker). `public/robots.txt`, `index.html`, `public/_headers`, and `functions/_middleware.js` all disallow indexing — no AI crawler exceptions.

## Security, Headers & Compliance

- **Worker & SSRF hardening:** Strict `/api/adaption/*` route allowlisting, encoded path-traversal rejection, 24-hour signed guest token expiry, constant-time admin token verification, manual redirect validation (`max 3 hops`) and streaming 12 MB cap on URL ingest, and CSV formula-injection neutralization on exports.
- **Security headers:** Enforced on both static assets (`public/_headers`) and dynamic/API responses (`functions/_middleware.js` + Worker): `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Strict-Transport-Security`, `NEL: {"max_age": 0}`, `Report-To: {}`, `x-zero-retention: enforced`, `Cache-Control: no-store` on HTML and `/api/*`, and strict `Content-Security-Policy` with `object-src 'none'`.
- **Third-party notices:** Data processors (Clerk, Cloudflare, Adaption Labs) and open-source software licences are published at `/THIRD_PARTY_NOTICES.txt`.

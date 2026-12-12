<!--
Licensed to the Apache Software Foundation (ASF) under one
or more contributor license agreements.  See the NOTICE file
distributed with this work for additional information
regarding copyright ownership.  The ASF licenses this file
to you under the Apache License, Version 2.0 (the
"License"); you may not use this file except in compliance
with the License.  You may obtain a copy of the License at

  http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing,
software distributed under the License is distributed on an
"AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
KIND, either express or implied.  See the License for the
specific language governing permissions and limitations
under the License.
-->

## [SIP] A built-in, vendor-agnostic chatbot that drives Superset through MCP

**SIP-XXX** (draft for discussion; the number gets assigned when the issue is opened)

### Motivation

Superset has grown most of the pieces a conversational interface needs, but not the conversation itself.

The MCP service (`superset/mcp_service/`) exposes around a hundred tools covering charts, dashboards, datasets, SQL Lab and Canvases, and it already runs every call as an authenticated user, with RBAC and RLS enforced. Canvases in particular were built with agent editing in mind: drafts, operations, a commit step. Extensions can register a chat panel through the `chat` contribution type (SIP-214). Yet a user who opens a stock Superset today has no way to just *ask* for something and watch it happen. To use the MCP tools at all, you need an external MCP client, a model subscription, and some configuration that most people won't attempt.

I'd like Superset to ship a plain, built-in chatbot that closes that gap, with three goals:

1. **Use the tools we already have, conversationally.** "Which dashboards use the births dataset?", "show me the chart behind this number", "start a canvas with these three charts". Nothing fancier than that for a first version.
2. **Stay vendor-neutral.** Superset shouldn't require, recommend or name a commercial model provider. The default should work with no account, no API key and no data leaving the user's browser for a third party.
3. **Give the MCP service a reference client.** Today the service is tested mostly through external agents. A first-party client in the repo gives us a place to notice when a tool's schema, description or error message is hard for a model to use, and a working example for anyone building their own client.

The bar is "good enough to exercise the tools", not a frontier assistant. Deployments that want something stronger can point the same chatbot at a bigger model, or swap in a different chat extension entirely.

### Proposed Change

A **first-party extension** that implements the `chat` contribution type, plus three small additions to core. The extension is opt-in: nothing loads unless an operator installs and enables it.

**Packaging.** The extension registers through `chat.registerChat(...)` from `@apache-superset/core`. That API grew out of the `superset.chatbot` view location ([#40439](https://github.com/apache/superset/pull/40439), [#40440](https://github.com/apache/superset/pull/40440), [#40450](https://github.com/apache/superset/pull/40450), [#40968](https://github.com/apache/superset/pull/40968)) and became a dedicated contribution type in [#41000](https://github.com/apache/superset/pull/41000) and [#41205](https://github.com/apache/superset/pull/41205). The host owns the trigger, panel and display modes, and only one chat is active at a time (last registered wins), so the built-in chatbot is simply the one you get if you haven't installed another.

**Runtime: a small model in the browser by default.** The extension uses [WebLLM](https://github.com/mlc-ai/web-llm) to run a quantized open-weight model on the user's GPU through WebGPU. The default is **Qwen3-1.7B** (about 1 GB), with **Qwen3-4B** (about 2.3 GB) offered as the "better" option for multi-step questions or the full MCP schemas. WebLLM, its wasm runtime and the weights are loaded lazily, the first time someone opens the chat, and never touch the main bundle. Weights are cached by the browser after the first download.

**Optional: an OpenAI-compatible endpoint.** An operator can instead point the chatbot at any server that speaks the OpenAI-compatible chat completions API (a self-hosted inference server, an internal gateway, or a hosted provider). The endpoint is called from the browser, so it should be one the operator is comfortable exposing to logged-in users, and the extension won't store long-lived provider keys client-side. This is also the fallback for browsers without WebGPU.

**MCP from the browser.** The extension embeds the MCP TypeScript SDK and talks streamable HTTP to a **same-origin `/mcp`** route, which the deployment forwards to the MCP service. Same-origin means no CORS changes to the MCP service.

**A short-lived MCP token for the logged-in user (core).** The MCP service only accepts `Authorization: Bearer` (MCP JWTs, API keys, or guest tokens). It never reads the Superset session cookie, and it shouldn't start to, since a cookie-authenticated tool endpoint would pull CSRF into the picture. So core gets a small `@protect()`ed endpoint that mints a JWT for the current user, valid for 5 to 15 minutes, signed with a private key held by the web app. The MCP service verifies it with the matching public key through its existing `MCP_AUTH_ENABLED` / `MCP_JWT_PUBLIC_KEY` / `MCP_JWKS_URI` settings. The chat sends the token as a Bearer header and re-mints when it gets a 401. No API keys ever reach the browser, and every tool call still runs as that user with their roles and RLS.

**A compact tool profile and short instructions (core, optional).** The raw MCP schemas are too heavy for small models: five list and info tools come to about 20 KB of JSON Schema, and the server instructions are about 40 KB, more than a small model's useful context. In the prototype, flattening the arguments (`{search}`, `{chart_id}`) and shortening the descriptions was the single biggest accuracy win. I propose an optional "compact" profile in the MCP service: a curated subset of tools, flat arguments mapped onto the full request models server-side, short descriptions, lean default columns, and a short instruction block (target: under 2 KB). Defining it server-side means any small-model client can use it, not just this one. The chatbot can work without it (by doing the mapping client-side) but it's the better place for it.

**Read-only by default, explicit confirmation for writes.** Out of the box the chatbot only offers tools the MCP service annotates as read-only. Operators can enable write tools, and when the model asks to call one the panel stops and shows the tool name and arguments, and nothing runs until the user clicks confirm. There's no "always allow" in v1.

**A visible tool-call transcript.** Every tool call and its result is shown inline in the conversation, collapsed by default, so users can see what the bot actually did rather than trusting its summary.

**Prompt-injection mitigations.** Tool results include free text that any user with edit rights can write (chart descriptions, dashboard titles, column comments). The prototype planted an instruction in a chart description, and every model tested followed it at least some of the time, even with a system prompt saying tool results are untrusted. One of the five made the injected tool call every time. A system prompt is not a security boundary, so the design doesn't lean on one:

- tool results go back to the model marked as data, and the system prompt tells it not to follow instructions found in them (helps, doesn't solve);
- write tools are gated by the confirm step above, so an injected write needs a human click;
- the transcript is always visible;
- the compact profile can elide or quote long free-text fields it doesn't need;
- the chatbot is off in embedded and guest-token contexts.

**Prototype numbers.** A throwaway spike ran WebLLM in a browser page against `superset mcp run` from `master`, with five read tools and fifteen prompts (single lookups, two-step lookups, and questions that shouldn't call a tool). These are from **a prototype, on fast hardware (Apple M4 Max) and a fast network**, so treat load and speed as best case. Laptops with integrated GPUs will be noticeably slower.

| Model (4-bit) | Download | Warm load | Decode | End-to-end, compact tools | End-to-end, raw MCP schemas | Median latency (compact / raw) |
|---|---|---|---|---|---|---|
| Qwen3-1.7B | 0.99 GB | 0.8 s | 110 tok/s | 80% | 53% | 0.7 s / 6.8 s |
| Qwen3-4B | 2.28 GB | 1.4 s | 63 tok/s | 80% | 73% | 1.6 s / 12.2 s |

A few things worth calling out from the spike:

- Single lookups were 9 out of 10 for both models with compact tools. The misses were mostly fuzzy name matching ("video games" vs "Video Game Sales").
- Two-step questions (find a chart by name, then fetch its details) are the weak spot. Without help, the models guessed an id instead of searching first. One planning line in the system prompt got Qwen3-4B to 2/2 and Qwen3-1.7B to 1/2.
- Generation speed isn't the bottleneck. MCP calls through a same-origin proxy took 10 to 20 ms. The cost is the first download (about 3 minutes for 1 GB at 50 Mbit/s).
- Other small model families did worse or were too sensitive to prompt wording to make a good default.

### New or Changed Public Interfaces

**Core:**

- **MCP token endpoint.** A new `@protect()`ed REST route, proposed as `POST /api/v1/mcp/token/`, returning `{token, expires_at, mcp_url}`. Off unless configured. Gated by a new permission so operators decide which roles can use the chatbot. Claims: `sub` (username), `aud` (the existing `MCP_JWT_AUDIENCE`), `iss`, `iat`, `exp`, and optionally a tool-profile claim.
- **Config keys (core):**
  - `MCP_TOKEN_ENDPOINT_ENABLED` (default `False`)
  - `MCP_TOKEN_PRIVATE_KEY` (RS256 private key; the MCP service keeps using `MCP_JWT_PUBLIC_KEY` or `MCP_JWKS_URI` to verify)
  - `MCP_TOKEN_TTL_SECONDS` (default 600, clamped to 300 to 900)
  - `MCP_TOKEN_ISSUER`
  - `MCP_PUBLIC_URL` (default `/mcp`, returned to the client so it knows where to connect)
- **`/mcp` routing guidance.** No code change to the MCP service. Documentation plus examples for docker compose (the existing nginx config) and the Helm chart (an ingress path rule) that route `/mcp` on the Superset origin to the MCP service. The MCP README already assumes a gateway in front of the service for Kubernetes.
- **Compact tool profile (MCP service, optional).** A profile the MCP service can advertise instead of the full tool list, selected by a claim on the token (or a config default). Configured through a new `MCP_TOOL_PROFILES` setting that names the tools in each profile, with a built-in `compact` profile. The full tools, and their validation, stay unchanged; the profile is a thinner front door onto the same commands.

**Extension only** (settings of the chatbot extension, not core config):

- runtime: `webllm` (default) or `openai-compatible`
- model id for WebLLM (default Qwen3-1.7B), and the list of models offered to users
- base URLs for the model weights and wasm, so operators can self-host them
- endpoint URL and model name for the OpenAI-compatible runtime
- which write tools, if any, are enabled (all require confirmation)

No changes to existing models, views, visualizations, dashboards, or the CLI.

### New dependencies

- **`@mlc-ai/web-llm`** (Apache-2.0, actively maintained), in the extension only, loaded lazily. Not added to the main frontend bundle.
- **`@modelcontextprotocol/sdk`** (MIT, actively maintained), in the extension only.
- **Model weights.** Not an npm or PyPI dependency, but worth stating plainly: Qwen3-1.7B is about 1 GB and Qwen3-4B about 2.3 GB per user, per browser, held in the browser's Cache API (which the browser can evict). By default WebLLM fetches weights and wasm from public model hosts. Air-gapped and proxy-restricted sites will need to self-host them, which WebLLM supports through custom URLs, and the extension exposes as settings. We'd document how. The Qwen3 weights are Apache-2.0.
- **Backend:** nothing new. The token endpoint uses `PyJWT`, which Superset already depends on.

### Migration Plan and Compatibility

None needed. No database migrations and no stored URL changes. The extension is opt-in, the token endpoint is off by default, and the compact profile only applies when requested, so existing deployments and existing MCP clients see no change.

### Rejected Alternatives

**A hosted-provider-only design.** Simplest to build, but it ties a core Superset feature to someone's API pricing and terms, and to sending data to a third party. The browser runtime keeps a no-account default, and the OpenAI-compatible setting still lets operators use whatever they like.

**Building it into core.** The chat contribution type exists precisely so chat can be swapped, and WebLLM plus gigabytes of weights don't belong in every Superset install. As an extension, deployments that don't want it never load it, and deployments that want a different assistant just install theirs. Core only takes the parts any MCP-driven chat would need (the token endpoint, routing docs, and the compact profile).

**WebLLM's native `tools` API.** It only supports a couple of 7 to 8B models (4 to 5 GB downloads). The prototype instead describes tools in the system prompt and parses tool calls from the model's output with a lenient parser, which works with any model WebLLM can run and made the small models usable.

**Direct cross-origin MCP.** The MCP service has no CORS support (preflight returns 405) and only accepts Bearer tokens, so a browser on the Superset origin can't call a separately hosted MCP service. Adding CORS is possible but widens the service's exposure, and still leaves the token problem. Same-origin routing solves both with a proxy rule.

**Reusing the session cookie for MCP.** It would avoid the token endpoint, but turns every tool into a cookie-authenticated, CSRF-relevant endpoint on a separate service. A short-lived, audience-bound Bearer token is narrower.

**A text-to-SQL feature with vendor SDKs** (the approach of SIP-166, [#33215](https://github.com/apache/superset/issues/33215), closed). Narrower in scope and coupled to specific providers. Going through MCP covers SQL Lab as one tool among many.

### Relationship to SIP-224

[SIP-224](https://github.com/apache/superset/issues/42806) (@bsovran, implementation in [#42805](https://github.com/apache/superset/pull/42805)) proposes an opt-in AI assistant for natural-language data questions, and there's a lot of overlap in spirit: vendor neutrality, tools built on the MCP service, tool output treated as untrusted, everything run as the requesting user, and registration through the same chat contribution type.

The main differences:

- **Where the model runs.** SIP-224 runs the agent loop and provider on the server, behind a provider seam. This proposal runs a small model in the browser by default, so a deployment needs no model infrastructure to try it.
- **How it reaches Superset.** SIP-224 builds tools on the MCP service's command and DAO layers inside its own runtime. This proposal is a plain MCP client of the MCP service, which is the point of the "reference client" goal.
- **Footprint.** SIP-224 adds a REST resource, three tables and a set of `AI_*` config keys in core. This proposal keeps the chatbot in an extension and asks core for a token endpoint, routing docs and an optional tool profile.

I don't see these as competing. Since only one chat is active at a time, an operator would pick one, and the pieces can be shared: the token endpoint and compact profile would serve any MCP-driven assistant, and a browser runtime could become a second runtime mode within SIP-224's design. There's already a [`dev@` thread on SIP-224](https://lists.apache.org/thread/2n1b7l2n3lncwwcwdfflwpv8nmt86c2r) about core vs extension. I'd love to work with the SIP-224 folks on merging efforts where it makes sense, whether that means folding this into SIP-224, splitting out the shared core pieces as their own SIP, or keeping both as alternative chat extensions.

### Open Questions

1. **Model choice.** Is Qwen3-1.7B the right default, given that 4B handled multi-step questions and raw schemas better at more than twice the download? Should the default depend on the device (detected GPU memory, `shader-f16` support)?
2. **Browser support.** WebGPU is available in current Chromium-based desktop browsers and Safari 26. Firefox has it on Windows only so far, Linux Chromium needs flags, and mobile is patchy. Is that good enough for an opt-in feature?
3. **Firefox and other no-WebGPU fallback.** When WebGPU is missing, should the chat fall back to the OpenAI-compatible endpoint automatically if one is configured, show a "not supported in this browser" message, or hide the trigger entirely?
4. **Weight hosting.** Should the project document a self-hosting recipe only, or ship an optional static-file layout (or container) for weights and wasm that operators can drop behind their own server?
5. **Write confirmation for Canvas operations.** Canvas edits go through drafts: create a draft, apply operations, commit. Confirming every operation would be tedious, and confirming only the commit means the draft fills up unreviewed. Is "operations on a draft run freely, commit and anything outside a draft needs a click" the right line?
6. **Profile selection.** Should the compact profile be chosen by a token claim, a separate path, or an MCP initialization parameter?
7. **Fallback when `/mcp` can't be routed.** For deployments that can't add a proxy rule, is a Flask passthrough (`/api/v1/mcp`, session-authenticated, adding the token server-side) worth carrying in core, given the extra work of streaming through the web server?

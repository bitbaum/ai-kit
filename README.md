# ai-kit

## Connected providers

`@bitbaum/ai-kit/connections` defines portable connection descriptions, app grants,
usage and reservations. The host keeps credentials in its existing encrypted
vault. Discovery names the app where a connection was added without returning a
key or another app's permissions. Authenticate `ownerId` and `appId` on the server;
never accept them as unverified request fields or link separate accounts by email.

Implement `ConnectionStore.transaction` with a durable per-owner database lock.
`reserveConnection` checks both the account and app limits before a vendor call;
`settleConnection` accepts only the gateway's provider receipt. Missing usage or a
timeout retains the reservation, including across a month boundary. A repeated
request id never authorizes another paid call. Revoked grants and unapproved
models cannot spend. Monetary caps require known prices; unknown is never zero.

The gateway must bound input and output and calculate its own reservation ceiling;
a caller's token estimate is not authority. Provider balances and usage outside
this gateway are separate and must not be presented as centrally capped.

This source tree also restores the runtime modules from the published 1.37.1
artifact so releasing the connections API preserves existing consumers' choice,
provider-wire, plan-key and evaluation exports. Earlier allowance and vault
exports are retained. Evaluation arms take their concrete model from
`AI_EVAL_SONNET_MODEL` and `AI_EVAL_OPUS_MODEL`; an unset model fails before a
cost estimate or paid call instead of pinning a changing provider identifier.

**The AI layer of an app, in one install.** Which model to call, what to do when
the vendor deletes it, how to walk the fallback and know when none of it worked,
what to do when you're going too fast, how to share a free tier fairly between
users, and how to fill a form from plain language.

```bash
pnpm add @bitbaum/ai-kit
```

---

## Why this is one package and not four

Adding an AI feature looks like one decision and is actually four. Get any of
them wrong and the app fails **identically** from the outside: the assistant is
broken, and the error usually blames the wrong thing.

On 2026-08-26 that stopped being hypothetical. Groq retired its entire
`llama-3.x` family. Every app in this fleet that had picked a model by hand went
down at the same moment — five repos, three of them serving live traffic — and
the one app that had adopted the fallback chain was unaffected. One of the broken
ones reported *"AI assistant not configured, please set GROQ_API_KEY"* on a
deployment whose key was perfectly valid, so the first hour of the investigation
went into checking a credential that was never the problem.

That app had already adopted the form-filling half. It hand-rolled the other
half, because that was a second decision and nobody made it.

So the four decisions ship together now. Adding AI is one install.

> **Renamed from `ai-ration` in v0.3.0.** The old name described one of its five
> modules and hid the other four, and the person deciding whether to install it
> could not tell what it did. An unreadable name is a cost paid at every install
> decision — and this package had a single adopter while five repos that skipped
> it were taken down together by exactly the failure it prevents.

---

## What's in it

### Which model — a list, never a pin

```ts
import { freeChain, usableChain, chainFrom } from '@bitbaum/ai-kit';

const providers = freeChain('MYAPP');               // groq → openrouter
const links = usableChain(providers, process.env);   // drops vendors with no key
const chain = chainFrom(process.env.MYAPP_MODEL, links);
```

Falling back to a **smaller model at the same vendor buys nothing**: it draws on
the same org-wide daily budget, so when the day runs dry every link in that
"fallback" is already dead. Only a different vendor has a different meter.

**Probe before you pin.** Of nine free models probed live, **five** answered only
via a text tool protocol, not native `tool_calls`. A native-only client would
have silently lost most of the chain.

### Make the call — `complete()` owns the fetch

```ts
import { complete, freeChain, usableChain, createHealthTracker } from '@bitbaum/ai-kit';

export const llmHealth = createHealthTracker();
const chain = usableChain(freeChain('MYAPP'), process.env);

const { text, id } = await complete({
  chain,
  health: llmHealth,
  maxTokens: 500,
  messages: [{ role: 'user', content: 'Summarise this in one line.' }],
});
```

For four releases this package shipped the *decisions* and told you to keep the
fetch. The rule read well and it was wrong: measured 2026-09-05, this fleet ran
**eight** hand-rolled clients, **two** of which told the three kinds of 429
apart — while `ai-forms`, which ships a working route factory, had more than
twice this package's adoption. A package that hands you a working call gets
installed; one that hands you advice about calls does not.

`complete()` is the chain walk plus the request, and it carries the parts that
kept getting left out of the hand-rolled ones:

- a **200 with empty content is a failure**, not an answer — reasoning models
  and some vendors return exactly that, and every client that read
  `choices[0].message.content || ''` shipped the empty string to a user;
- a **daily** 429 marks the whole vendor dead for the walk, instead of trying
  its other models against the same exhausted org-wide budget;
- a **size** 429 ends the walk rather than demoting to a *smaller* ceiling,
  which is strictly worse;
- the vendor's response body survives into the error, so an exhausted day is
  distinguishable from a momentary burst in a log.

**`maxTokens` has a floor, and it is higher than you think.** The chain leads
with reasoning models, which spend the budget on hidden thinking before emitting
a visible token: `groq/openai/gpt-oss-20b` answered *empty* at 16 and correctly
at 256 for the same one-word question. A mean budget makes a healthy model look
dead.

**Every link gets its own deadline** (`timeoutMs`, default 30s). A vendor that
accepts the connection and then never answers is the most common partial outage
there is, and it is the one a fallback chain is least able to survive: without a
deadline `await fetch` never returns, link two is never reached, and the chain
that exists to survive an outage becomes the thing holding the request open.

Note it is *per link*, and that it is not the same thing as `signal`:

```ts
// ✗ WRONG — link one spends the whole budget, links two and three inherit an
//   already-aborted signal, and the "fallback" reports every vendor broken.
complete({ chain, signal: AbortSignal.timeout(10_000), messages });

// ✓ RIGHT — each link gets ten seconds; `signal` stays what it should be,
//   the caller going away.
complete({ chain, timeoutMs: 10_000, signal: request.signal, messages });
```

When the caller's `signal` aborts, the walk stops rather than touring the
remaining vendors: the request nobody is waiting for should not spend the daily
budget, nor report "every vendor failed" about vendors that were never asked.

`tryChain` stays for a caller with a genuinely unusual request to make.

### Tokens as they arrive — `completeStream()`, same chain

`complete()` is request/response. Until v1.9 that was the whole API, so every
app that wanted a live answer used this package to pick the model, classify the
429 and track health — and then **threw all of it away for the one call that
matters**, hand-rolling a provider client. Measured across the fleet on
2026-09-15: six such clients, four SSE readers, four emitters.

```ts
for await (const d of completeStream({ messages, chain })) {
  if (d.type === "text") process.stdout.write(d.text);
  if (d.type === "end") console.log("\nserved by", d.id, d.toolCalls);
}
```

Same chain, same 429 rules, same health — `complete()` and `completeStream()`
walk through one `walkChain`, so they cannot disagree about what a dead vendor
is. Exactly one `end` event carries the assembled turn, so a caller rendering
live never has to accumulate the answer twice.

**Fallback stops the moment the reader has seen output, and that is deliberate.**
A link that fails before its first delta demotes like any other; a link that
fails after throws `StreamInterrupted`, carrying the partial text. Retrying
there would replay the answer from the beginning into somebody already reading
it. So a link counts as "served" only once a first token is really out — a 200
that then says nothing demotes, the same judgement `complete()` makes about an
empty completion.

`@bitbaum/ai-kit/sse` has both ends of the wire: `sseResponse()` (the headers
that actually stream — `no-transform` and `X-Accel-Buffering: no`, without
which a proxy buffers the whole turn and delivers it in one lump) and
`readEventStream()`. The reader **keeps the remainder between chunks**. A
`ReadableStream` chunk is a TCP-sized slice that ends wherever the network put
the boundary, routinely mid-frame; two of the fleet's hand-rolled readers split
each chunk on newlines and dropped whatever straddled it, which loses a word
from a long answer under load and is invisible in every short test.

### Does it work RIGHT NOW? — a probe, not a guess

```ts
// app/api/health/ai/route.ts — Next App Router, Hono, Deno and Bun all take
// this shape directly.
import { createAiHealthHandler, freeChain, usableChain } from '@bitbaum/ai-kit';
import { llmHealth } from '@/lib/llm-health';

const handler = createAiHealthHandler({
  chain: usableChain(freeChain('MYAPP'), process.env),
  health: llmHealth,
  secret: process.env.AI_PROBE_SECRET,
});

export const GET = handler;
```

```
GET /api/health/ai                          free. What happened last time.
GET /api/health/ai?probe=1  + the secret    makes a real call. 200 or 503.
```

**Why a probe and not a passive read.** Absence of failure is not evidence of
success. A tracker that has recorded nothing looks identical whether the chain
is perfect or every key is missing — and straight after a deploy that is exactly
the state it is in. Observed converting the first app: the deploy was green, the
bundle provably held the new code, both keys were present, `/api/health`
returned 200, and `llm.status` was `"unknown"`. Every available signal said
"probably fine" and none said "works". The only paths that would have answered
were an admin-authenticated form and two cron jobs that **email real users** —
verifying a deploy must never require spamming somebody.

**Why it is gated and cached.** A probe spends real tokens from a daily budget
shared with the app's actual features, so an ungated one on a health route is a
self-inflicted outage: a monitor polling every 30s would drain the allowance and
take the AI features down with it. So a probe runs only on `?probe=1` **and**
with the secret, a *success* is cached for 10 minutes (returned with `cached`
and its age, because a nine-minute-old success is a different claim from a fresh
one), and a **failure is never cached** — the whole point is the truth about
right now.

With no secret configured the route answers **501**, not an open probe: an app
that forgets to set one gets a route that cannot spend money, rather than one
that can.

### Is it up? — walk the chain, and know when none of it worked

A chain nobody walks is a list, not a fallback. This was found sitting unused
next to a single-shot caller in an app this package's `freeChain` had already
saved from a retired model — the list existed, and nothing tried link two.

```ts
import { tryChain, createHealthTracker } from '@bitbaum/ai-kit';

const llmHealth = createHealthTracker(); // one per process; see below

const { text } = await tryChain(chain, {
  health: llmHealth,
  attempt: async ({ provider, model }) => {
    // POST `${provider.baseUrl}/chat/completions` with `model` — your own
    // fetch, your own retries. Throw to demote to the next link.
    return callVendor(provider, model);
  },
});
```

`attempt` makes the real request; `tryChain` only
decides which link goes next and throws `ChainExhaustedError` (naming every
link's failure, not just the last) when none of them work.

`createHealthTracker()` is a factory, not a global: a single-process app gets
the old "shared state everywhere" behaviour for free by making exactly one and
exporting it —

```ts
// lib/llm-health.ts
export const llmHealth = createHealthTracker();
```

— and a health route reports `llmHealth.getHealth()` instead of only ever
checking the database. That gap is not hypothetical: an app's `/health` reported
"healthy" while its only configured key was returning 401 and every chat route
was answering a friendly, silent, hardcoded apology. HTTP 200 is not evidence.

### Still there? — catch a retirement before a user does

```ts
import { freeChain, checkCatalog, hasRot, catalogReport } from '@bitbaum/ai-kit';

const verdicts = await checkCatalog(freeChain('MYAPP'));
if (hasRot(verdicts)) console.warn(catalogReport(verdicts));
```

One `GET /models` per vendor. **Zero tokens**, which is what makes it
schedulable — and "somebody is supposed to remember" is precisely what failed.

Three states, not two: a catalogue that could not be read reports **unchecked**,
never *gone*. Treating "I could not look" as "nothing is there" marks every model
retired and invents an outage someone then acts on.

> This fleet runs it daily across every repo from
> [`fleet/scripts/ci/model-pin-audit.mjs`](https://github.com/bitbaum/fleet).

### Too fast? — the three kinds of 429

```ts
import { classifyRateLimit, rateLimitMessage } from '@bitbaum/ai-kit';

classifyRateLimit(body); // 'capacity' | 'size' | 'daily'
```

They share a status code, a `type` and a `code`. Only the body tells them apart,
and they need **opposite** responses: retry shortly, shrink the request, or give
up on this vendor until tomorrow.

`retryAfterSeconds` is present only for the refusal a wait actually fixes.
Telling someone whose daily quota is gone to try again in 20 minutes is a lie.

### Who gets it — fair shares of a free tier

```ts
import { fairShare, utcDayElapsed } from '@bitbaum/ai-kit';
```

A free tier grants roughly 100k tokens **per day for an entire org**, and one
measured tool-calling turn cost ~16k — about six turns a day. Divided badly, the
first enthusiastic user spends it before lunch and everyone after them meets a
wall, including the person trying the product for the first time, who concludes
it is broken and never comes back.

Shares are `capacity / active users`, recomputed per request, where *active*
means users who actually drew today — one user on a quiet day correctly gets
everything. The allowance unlocks gradually through the day, with a **one-turn
floor** so nobody's first question of the morning is refused.

Whatever you pass as `costTokens` must err **high**: under-estimating admits
turns the pool cannot cover, draining the day while the gate still believes there
is room.

### Filling forms — from prose, then by talking to it

```ts
import { runFormAssist } from '@bitbaum/ai-kit/forms';
import { useAiForm } from '@bitbaum/ai-kit/react';
import { createFormAssistHandler } from '@bitbaum/ai-kit/server';
```

Re-exported from [`ai-forms`](https://github.com/bitbaum/ai-forms), which
stays its own package — it works, four apps run it, and it is useful well outside
this fleet. Swallowing it would have broken those four for the sake of a filing
system.

**Note the subpath.** Form filling is at `@bitbaum/ai-kit/forms`, not at the root. For one
release it was both, and the first app to adopt the merged package paid for it:
`ai-forms` is ESM-only, so importing the *chain* from the root dragged the forms
package in behind it and the app's Jest run — which executes CJS — died inside a
module it never asked for. One install is still the whole promise; the exports
map is what keeps it, while letting a server that only wants a provider chain
stop paying for a form library.

React lives on its own subpath and is an **optional** peer, so importing
`@bitbaum/ai-kit` on a server never pulls in a UI library.

### Seeing the web — search and read, as citable facts

```ts
import { webSearch, readPage, resultsToFacts, describeEmptySearch } from "@bitbaum/ai-kit/web";
import { assignFactIds, renderFacts } from "@bitbaum/ai-kit/grounding";

const found = await webSearch("lightning address spec", { limit: 5 });
if (found.status !== "found") {
  return describeEmptySearch(found); // the model is told WHICH of the two this is
}
const facts = assignFactIds(resultsToFacts(found.results, found.provider));
```

Backends are a chain, in the same shape and for the same reason as the model
chain: `searxng` (self-hosted, no key, no third party told what your users are
looking for) → `brave` (an independent index, so the fallback is not the same
index asked twice) → `tavily`. Each is included only if its env is set, so the
common case is one call rather than a policy re-decided in every app.

**The answer is three-valued, and that is the whole point.** `found`; `nothing`
(a backend answered and had nothing — a real negative the model may state); and
`could_not_look` (nobody answered — an outage, which the model must **not**
report as a fact about the world). Collapsing the last two into `[]` is how an
expired API key becomes a confident sentence about what does not exist on the
internet. A backend that answers `200` with zero results is walked past rather
than believed, because that is exactly what a self-hosted metasearch instance
does when its upstream engines refuse it.

`readPage()` is the other half — search returns titles and one sentence, and
almost every real question needs the page. It fetches with `redirect: "manual"`
and re-runs the **full SSRF check on every hop**, because an agent picks its own
URLs: any page it reads can hand it a link to the cloud metadata service, and
validating the first URL and then letting `fetch` follow the 302 is not a check
at all. Truncation is stated in the result rather than implied, so a summary can
say "the first part of the page" instead of implying it read all of it.

Both produce `Fact`s from `/grounding` rather than a bespoke shape, so retrieved
web content and retrieved database rows flow through **one** verifier and "cite
your sources" becomes a string check instead of a line in a prompt. Search
without citation binding makes hallucination worse, not better: the invented
sentence is now surrounded by real ones.

**When every configured backend is down — keyless fallback.** A self-hosted
SearXNG is refused by upstream engines from time to time, and without a paid
key the chain then has nothing left. Two backends need no key and no account:

```ts
import { webSearch, withKeylessFallback } from "@bitbaum/ai-kit/web";

const found = await webSearch(q, { limit: 6, lang: "en" }, { providers: withKeylessFallback(process.env) });
```

`gdeltProvider()` searches the GDELT Project's DOC 2.0 API (worldwide news, a
rolling three months) and paces itself to one request every five seconds per
process, GDELT's own ask; a call that cannot wait its turn fails as
`rate_limited` without being sent. `wikipediaProvider()` searches one Wikipedia
language edition (from `lang`, default `en`) and gives no date, because the
API's timestamp is the last edit. Both are `coverage: "partial"`: an empty
answer from a news archive or an encyclopedia is not the web having nothing, so
it never turns a search into `nothing`. Neither is in `defaultProviders`; which
slices of the web to answer from is the app's call.

It does not summarise, re-rank with an LLM, crawl, render JavaScript, or cache.
The first two are the model's job and belong upstream where the app's prompt
lives; the last three are a different product with a different cost profile.

### What can this model do? — observe, never assert

```ts
import {
  planToolAttempt,
  classifyToolAttempt,
  claimableVerdict,
  currentVerdict,
  makeRecord,
  scopeKey,
} from "@bitbaum/ai-kit/capability";

const observed = currentVerdict(await store.get(key)); // "native" | "text" | "none" | "unobserved"
const plan = planToolAttempt({ observed }); // what to put on the wire

const res = await fetch(endpoint, {
  /* … tools attached when plan.sendTools … */
});
const seen = classifyToolAttempt({ status: res.status, parsed, bodyText, textProtocolFound });
if (seen.record) await store.put(makeRecord({ ...key, verdict: seen.verdict, via: "live" }));
```

This replaces the line every app writes and every app gets wrong:

```ts
const TOOL_CAPABLE_PROVIDERS = ["groq", "openrouter"]; // wrong tomorrow
```

That list is wrong the moment a user brings a model nobody has heard of, which
is every day. It is also wrong in the other direction: it cannot express that
**five of nine** free models probed here answer tools only in prose, so a
native-only client loses most of its chain while believing it is fine.

**The first real call is the probe.** Send the tools, read what comes back,
write down what it proved. Every model a user brings classifies itself on its
first message, at no extra cost and with no release from us. Nothing here
spends a separate request, which matters most when the key is the user's.

**A positive is cheap; a negative is expensive and sticky.** One `tool_calls`
response proves capability outright. A 400 proves nothing *unless the vendor
says it is about tools* — a context-length overflow, a content filter or a bad
parameter must be recorded as nothing at all, because writing one down as "no
tools" cripples a capable model until the record expires and nothing in the
product explains why. Hence `record: false`: the right response to an
uninformative failure is to learn nothing, not to guess.

**"Never asked" is its own answer, read two ways.** `planToolAttempt` is
optimistic about it, because asking is the only way to learn. `claimableVerdict`
is pessimistic about it, because announcing a capability a model has never
demonstrated is a promise it may not keep, and the user meets that as a broken
feature rather than a missing one. A single boolean cannot hold both, which is
the whole reason this module exists.

Records expire, and negatives expire sooner than positives: a model that gained
tool support and is still marked incapable is invisibly crippled, while one that
lost it says so loudly on the next call. Observations are keyed by a **hash** of
the credential, never the credential, because capability genuinely differs per
key and observations must not leak across them.

Storage stays yours — a table, a KV, a file. This owns the shape and the rules.

### Can it SEE? — a picture goes only to a model that reads one

`freeChain()` is ordered for text, so a screenshot sent through it meets four
Groq links that cannot read it before reaching one that can. A blind model
handed a picture does not fail usefully: it answers the words around the image,
fluently, about nothing.

So `complete()` and `completeStream()` route on it. Put an `image_url` part in
a message and the blind links are skipped — no flag, no second chain, no call
to make:

```ts
await complete({
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "what does this say?" },
        { type: "image_url", image_url: { url: dataUrl } },
      ],
    },
  ],
});
// Groq's text models are skipped. The free vision that remains is
// OpenRouter's `:free` Gemma id in `visionModels` (probed live with a real
// image); with no key for it, vision is unavailable and complete() says so
// (NoVisionLinkError) rather than sending the picture to a blind model.
```

**Three verdicts, and the third is the one that matters.** `visionModels` on a
provider names the ids that read images; an id in `models` but not there is
**`"no"`**; an id in *neither* — an env override, a private deployment, a model
a user brought — is **`"unknown"`**, and unknown is *tried*, never refused.
Reading silence as a denial is how the strongest model a user can bring becomes
the one your agent can do least with.

When a turn carries a picture and every link is declared blind, you get
`NoVisionLinkError` **before any request is made**, naming what it skipped —
not a `ChainExhaustedError` that sends you hunting an outage that is not
happening. The fix is a key, and the error says so.

```ts
import { visionProviders, modelSeesImages, NoVisionLinkError } from "@bitbaum/ai-kit";

// A dedicated vision chain, for a preflight whose whole job is the picture.
// Stricter than the per-request filter: only proven sight, never "unknown".
const chain = usableChain(visionProviders(freeChain("APP")), process.env);

// For a UI that must say "this model cannot see" before anything is attached.
modelSeesImages(provider, model); // "yes" | "no" | "unknown"
```

Claims rot like pins do, so they are checkable: `pnpm run check:vision` sends a
real image and asks what colour it is. One word, one right answer, and it
treats **HTTP 200 with empty content as a failure** — a model that answers
nothing is the shape that reads as a successful analysis of a picture nobody
looked at.

### A reader's own key — `ai-kit/byok`, `ai-kit/seal`

```ts
import { BYOK_VENDORS, isByokConfig, byokChain } from "@bitbaum/ai-kit/byok";
import { sealSecret, openSecret } from "@bitbaum/ai-kit/seal"; // server only

if (!isByokConfig(body.byok)) return bad();          // vendor id from a closed list
const { chain, env, extraHeaders } = byokChain(body.byok, { url, title });
completeStream({ chain, env, extraHeaders, messages, tools });
```

A **closed list** of OpenAI-shaped vendors (OpenRouter, OpenAI, Anthropic,
Google Gemini, Groq, Mistral, DeepSeek, xAI, Together, Cerebras): the host comes
from here, never from the request, because the server sends a stranger's bearer
token to it. Anthropic and Gemini go through the same `complete()` as everyone
else — both serve the OpenAI shape — so a reader's key gets streaming and tool
calls with no vendor SDK. A local model (Ollama) is deliberately absent: a
server cannot reach the reader's `localhost`. `ai-kit/byok` is pure, so a
settings UI can import the list; `ai-kit/seal` (AES-256-GCM, OrangeCat's
scheme) is for storing a signed-in reader's key at rest.

#### "Does this key work, and what can it use?" — `ai-kit/byok-probe`

```ts
import { probeByokKey } from "@bitbaum/ai-kit/byok-probe"; // server only

const probe = await probeByokKey("anthropic", pastedKey);
// { ok: true, message: "Your Anthropic key works — 12 models available.",
//   models: ["claude-opus-5.5", …], suggested: "claude-opus-5.5" }
```

The moment a reader pastes a key, a settings screen can say whether it works
**and** offer the models it can actually reach, with the best one preselected —
instead of a text box and a failure in the chat later. Checked against each
vendor the way that vendor checks keys: OpenRouter's `/models` is a public
catalogue that answers 200 to a fake key, so its key is checked at `/key`;
Anthropic's list wants `x-api-key`; Google and xAI reject a bad key with 400,
not 401. On failure the reader gets the vendor's own words (with the key
masked if the vendor echoed it), and an unreachable vendor is "couldn't check",
never "your key is wrong".

The suggestion names no model — ids change monthly. It is the newest model in
the strongest tier the key can use, read from the name (`opus`/`pro`/`large`
above, `mini`/`lite`/`haiku`/small parameter counts below, speed variants never
on top) and dated by the vendor's catalogue, or by the version in the name when
the vendor gives no dates (a `-latest` alias counts as newest). For a router,
frontier labs' namespaces rank first. `rankByokModels` / `suggestByokModel` are
pure, for re-ranking a list a UI already holds.

### Skip a link that already refused — `createLinkCooldown`

```ts
const cooldown = createLinkCooldown(); // once per process
completeStream({ chain: cooldown.filter(chain), onLinkFailure: cooldown.record, ... });
```

A daily 429 cools the link until UTC midnight, a per-minute one for its
`retry-after`; a size 429 cools nothing. If everything is cooling the whole
chain is tried, so a stale memory is never the reason nothing answered.

### Readers first — `classBudget`

```ts
const d = classBudget({ dayCapacityTokens, spent: { interactive, background }, cls: "background",
                        costTokens, policy: { background: BACKGROUND_POLICY } });
if (!d.allowed) stop(d.reason); // "class-cap" | "reserved" | "no-capacity"
```

`fairShare` splits a day between users; this splits it between *kinds* of
spender on the same keys. A class may cap its total (`maxShare`) and refuse to
spend below a floor left for everyone else (`stopBelow`). The default
`BACKGROUND_POLICY` is a quarter of the day at most, never the last half; a
class with no policy (the reader asking now) is limited by capacity alone.

---

### Reaching a connector — `@bitbaum/ai-kit/mcp`

```ts
import { McpClient, toolDefinitionsFrom } from '@bitbaum/ai-kit/mcp';

const loki = new McpClient({ url: 'https://loki.orangecat.ch/api/mcp', token });
const tools = await loki.listTools();                 // as the server lists them
const defs = toolDefinitionsFrom(tools);              // the shape complete() takes
const out = await loki.callTool('ask_loki', { message: 'What did my fleet do today?' });
out.text;                                             // the text parts, joined
```

Streamable HTTP, a bearer token the caller already holds, the handshake once
with the session id carried, and both response shapes the transport allows (a
JSON body or an SSE stream) read the same way. A server-side tool error comes
back as `isError`, a JSON-RPC error as an `McpError` with its code. No OAuth
flow here: that is the product's, with its own consent screen, and the token
it ends with is what this client takes.

## A monthly allowance in CHF, and a person's own key (`allowance`, `key-vault`)

A plan includes an allowance in Swiss francs. The meter counts what a call costs us (micro-CHF, integers), never tokens, and the person sees a percentage, a notice at 80% and at 100%, and the reset date. Past 100% the next answer comes from the free model with one line and one button. Nothing is ever billed extra. A person's own key is not our bill: its calls are never counted or capped.

`openai/gpt-oss-120b` is priced at $0.33 in / $0.71 out per 1M tokens and is the only model enabled. A model with no price row, or not listed in `enabledModels`, is not called.

```ts
// server
import { createMeter, routeCall } from "@bitbaum/ai-kit/allowance";
import { createKeyVault } from "@bitbaum/ai-kit/key-vault";

const meter = createMeter(
  {
    usdToChf: 0.8, // example: set today's rate yourself, the kit does not guess one
    plans: { free: { allowanceChf: 0 }, pro: { allowanceChf: 4 } },
    // enabledModels: ["openai/gpt-oss-120b"], // the default
  },
  usageStore, // { get(actorId, periodId), add(actorId, periodId, microChf) } over your table
);
const vault = createKeyVault({ store: keyRows, secret: process.env.BYOK_SECRET }); // AES-256-GCM

const own = await vault.open(userId); // null when no key is saved
const answer = await routeCall({
  meter,
  actorId: userId,
  planId,
  own: own ? () => callWithKey(own) : null,
  paid: async (model) => ({ result, model, inputTokens, outputTokens }),
  free: () => callFreeChain(),
});
// answer.route: "plan" | "own-key" | "free"; answer.fallback: null or { reason, action: "get-plan" | "update-key" }
```

```tsx
// browser
import { UsageMeter, FallbackBanner } from "@bitbaum/ai-kit/allowance-react";
<UsageMeter status={status} onGetPlan={openPlans} />;
{answer.fallback && <FallbackBanner fallback={answer.fallback} onAction={(a) => (a === "update-key" ? openKeySheet() : openPlans())} />}
```

`UsageStore` is atomic-increment persistence you provide (Heidi's `usage_meter` table with `kind = "chf"` fits). `KeyRecordStore` holds one row per person; the key is sealed per person, never returned (`describe()` gives `{ vendor, last4 }`), and `open()` is for the server call only. A 402/429 from the platform's provider falls back to free and offers "Get a plan"; 401/402/403/429 on the person's own key falls back to free and offers "Update key".

## What it deliberately does not ship

**~~An HTTP client.~~** It ships one now — see [`complete()`](#make-the-call--complete-owns-the-fetch).
The old rule ("every app has its own calling conventions, and replacing those is
a rewrite rather than an adoption") described this fleet's duplication
accurately and then protected it: the conventions differed because nothing had
ever offered to own them.

**Model values.** Which ids are free, which are billed, and which your account
may use are properties of *your* deployment. Centralise the rule, assert it
locally.

---

## Who used what: one line per model call (`usage-log`)

On 10-11 Nov 2026 the fleet spent about $567 at Google and nobody could say
which app spent it, on what, or when. The chain walk now says so itself. Set
`AI_USAGE_DIR` once for a box and every app that walks a chain appends one
line per link to `<dir>/<UTC day>.jsonl`: the app, the vendor, the model,
whether it was served, failed (status, kind) or refused by the spend rules,
and the tokens and time when known. Never a prompt, an answer or a key.
With the variable unset, `/opt/fleet/ai-usage` is used when it exists
(`usageDir`, `BOX_USAGE_DIR`); `AI_USAGE_DIR=off` writes nowhere.
Pass `feature` ("law-translate", "chat") to `walkChain`, `complete` or
`transcribe` and the line says what the call was for; `summariseUsage`
groups each app's calls by it (`apps[i].features`).
Every tally also carries `costUSD`, an estimate for the server's paid calls
from their tokens and `PRICE_LIST` (each price names its source page and the
day it was read), and `unpriced`, the paid calls it could not price.

```ts
import { readUsageDay, summariseUsage } from "@bitbaum/ai-kit";

const events = readUsageDay("/opt/fleet/ai-usage", "2026-11-13"); // null = could not look
const { providers, apps } = summariseUsage(events ?? []);
// providers[0] -> { provider: "groq", served, failed, refused, apps: [...], lastProblem }
```

`setUsageSink(fn)` sends events somewhere else (a database, a test). The app
name is the caller's `app`, the provider's env prefix, or `AI_APP_ID`.

## Paid AI: off unless a feature opts in, and capped (`spend`)

**Google is not in the chain; it bills.** `freeChain()` used to put Google's
Gemini API second, on `GEMINI_API_KEY`, as a "free per-project tier". The key
was fleet-wide and the project had billing, so every app on the box fell
through to Google whenever Groq's pool was spent: about $567 on 10-11 Nov
2026. The default chain is free providers only: Groq, then OpenRouter `:free`
(with `openrouter/free` last).

A provider is **paid** when it says so (`paid: true`) or is one of the vendors
that bill per call (Google's Gemini API, xAI, Anthropic, OpenAI), judged by
host or key name (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`,
`GROK_API_KEY`, `GROK_DEPLOYMENT_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
also with an app prefix). A reader's own key (`byok`) is never paid by us.

| Rule | Env | Default |
| --- | --- | --- |
| Kill switch: no paid call at all | `AI_PAID_DISABLED` | **on when unset**; only `0`/`false`/`off`/`no` turns it off |
| An app opts in | `AI_PAID_OK` or `{PREFIX}_AI_PAID_OK` | off |
| Fleet daily paid cap (UTC day) | `AI_FLEET_DAILY_PAID_CALLS` / `_INPUT_TOKENS` / `_OUTPUT_TOKENS` | 90 / 120,000 / 60,000 |
| An app's daily paid cap | `{PREFIX}_DAILY_PAID_CALLS` / `_INPUT_TOKENS` / `_OUTPUT_TOKENS` | its row (`APP_DAILY_PAID`); an unknown app 1 / 800 / 400, never unlimited |
| xAI, once opted in | `{PREFIX}_DAILY_XAI_CALLS` / `_INPUT_TOKENS` / `_OUTPUT_TOKENS` | 0 until opted in, then 2 / 2,000 / 1,000, from fleet headroom |
| Free calls loop guard | `AI_APP_DAILY_FREE_CALLS` or `{PREFIX}_DAILY_FREE_CALLS` | 5,000 |

Both the app's cap and the fleet's must have room. When a cap is reached, or
paid is off, the call is not made: it is logged, and `complete()` throws
`SpendLimitError` ("limit reached: …") instead of walking onto another paid
vendor. Free links still serve. Named rows sum to about 60% of the fleet cap
so an unlisted app has headroom; aliases (`aoz-wohnen`, `revamp-info`,
`revampit`, `sbb-fundbuero`, `s-ink`) resolve to their app's row, and apps
without AI (`NO_AI_APPS`) get nothing paid.

Counts live in this process by default. For one count across every app on a
box, give the kit a shared ledger with `setSpendLedger()`.

## Which providers, and why

[`docs/providers.md`](docs/providers.md) is the register: every inference
provider looked at, what it actually costs, and the evidence and date behind
each verdict. It exists because a provider ruled out today for costing money is
worth revisiting the moment there is a budget — and because the reasons need to
survive long enough to be re-checked rather than re-guessed.

It also carries the rule that keeps this package honest: **a vendor is only
"free" once a real key has served a real completion.** An unkeyed 401/403 proves
only that the host exists, and an unkeyed 404 does not mean absent — both
mistakes have been made here, in opposite directions, and both shipped.

## Related

| Package | For |
|---|---|
| [`ai-forms`](https://github.com/bitbaum/ai-forms) | Form filling on its own, without the model layer |
| [`threadkit`](https://github.com/bitbaum/threadkit) | Messages between people, and who may see them |
| [`limitkit`](https://github.com/bitbaum/limitkit) | Stopping someone doing something too often |

`threadkit` and `limitkit` are **not** merged in here, on purpose: neither has
anything to do with AI. An app that throttles its login form should not install a
model catalogue to do it.

## Knowing what is left

```ts
const result = await complete({
  messages,
  onQuota: (readings) => void recordQuota(readings), // your table, your call
});
```

Every vendor answer carries what it was willing to disclose about your remaining
allowance, and this hands it to you on success **and on refusal**. No extra
request: the number arrives on the exchange you were making anyway.

**Do not poll a vendor's usage endpoint instead.** Measured on one live key,
within the same second:

```
GET  /api/v1/key         →  limit_remaining: null,  usage_daily: 0
POST /chat/completions   →  429, x-ratelimit-remaining: 0 of 50,
                            "Rate limit exceeded: free-models-per-day"
```

Both are OpenRouter, about the same account, and the account was locked out. The
usage endpoint tracks money; free models cost nothing; the limit that actually
binds is a request count it never reports. A dashboard built on the first line
shows a full tank during a total outage.

Three things this will not do, each deliberate:

- **It never invents a reading.** A vendor that sends no headers produces none.
  Absent is a third state next to known and empty — render it as *unknown*,
  because drawing it full repeats the bug above and drawing it empty invents an
  outage.
- **It never guesses a window.** `x-ratelimit-remaining-requests` counts a day at
  Groq and a minute elsewhere, so the window comes from a verified per-provider
  profile or from the header's own name, and is otherwise reported as unknown.
- **It never stores anything.** Persisting is the app's job, which is why this is
  a callback. The package has no database and should not grow one.

`answersRemaining(reading, tokensPerTurn)` converts a token count into the unit a
person actually thinks in. Nobody has an intuition for a token; "about 40 more
answers" is actionable, and "7,927 tokens" is a sum the reader has to do and will
get wrong.

## Showing a person their budget — what the numbers mean

`answersRemaining` says how much is left. A usage screen also owes the reader
what that *means*, and every app in this fleet ended up writing the same half
twice: Loki's Settings → AI and OrangeCat's `/settings/usage` grew it
separately in October 2026, with the same rules and slightly different
sentences. It lives here now, so the next app starts with it.

```ts
import {
  paceForecast, paceLine, weekSummary, refillsIn,
  admissionsLeft, historyWindowLine, countOf,
  type UsageAction, utcResetExplanation,
} from '@bitbaum/ai-kit';

const format = (n: number) => formatNumber(n);  // your app's formatter

paceLine(paceForecast({ used: 5, limit: 10, now }), {
  subject: 'your 10 messages', plural: true, then: ', then Cat waits until midnight UTC',
});
// → "At today's pace your 10 messages run out around 12:00 UTC, then Cat waits until midnight UTC."

weekSummary(lastSevenDays, todaysLimit);   // { total, activeDays, cappedDays } or null
refillsIn(resetAt, Date.now());            // "in 4 hours" / "in under a minute" / null
admissionsLeft(remainingTokens, gateEstimate, measuredPerAnswer);
historyWindowLine({ assistant: 'Cat', items: 20, unit: 'message', memory: 'Memory', format });
```

The rules these keep, and that a screen built on them should keep too:

- **A number that implies no action is decoration.** Pair every figure with
  what happens next, and every lever (`UsageAction`) with its consequence — a
  bare "Upgrade" is a guess.
- **Absent is not zero.** `weekSummary` returns `null` for an empty or
  unreadable week; draw nothing rather than "0". Seven rows ending today are
  the *last 7 days*, not "this week".
- **Claim only what you can back.** `utcResetExplanation()` says what the
  counter does and gives no reason for it, because "the providers refill at
  midnight" is false of Groq.
- **No forecast from one sample.** `paceForecast` stays silent until there is a
  rate (`PACE_MIN_USED`, `PACE_MIN_DAY_FRACTION`, or your own `minUsed`).
- **Count the way the gate admits.** `admissionsLeft` never promises ten cheap
  answers on a remainder the gate refuses after one.
- **The app formats numbers.** Pass your formatter; a page must not group
  digits two different ways.
- **The app owns product facts.** Plan names, prices, which levers are open and
  the reads from its own tables stay in the app; this module only phrases.

Adopted by Loki (`lib/ai/budget-view.ts`) and OrangeCat
(`services/cat/usage-meaning.ts`) — read either for a whole screen built on it.

## Versioning

**This package is 1.x, and that is a functional decision rather than a
milestone.**

While it was `0.x`, every consumer was frozen at whatever minor it first
installed, and nobody chose that. A caret range on a pre-1.0 version does not
cross a minor — `^0.13.0` resolves to *at least 0.13.0 and below 0.14.0* —
because semver treats a `0.x` minor as a breaking change. So eleven repos sat on
five different versions of this package, spanning `0.6.2` to `0.15.0`, while the
registry served `0.16.0` to none of them.

The automation was not broken and nobody was neglecting it. Dependabot ran weekly
in every one of those repos, correctly classified each `0.x` minor as a breaking
change, and correctly routed it to its own pull request for a human to review —
which is the right policy for a breaking change and the wrong outcome for a
package whose minors were additive in practice. The version numbering defeated
the process.

From here:

- **Minor releases are additive.** New exports, new providers, new options with
  defaults. Safe to take automatically, and your caret range will.
- **Major releases remove or change something.** They get a migration note and
  they are meant to be read before merging.
- **Patch releases fix behaviour** without changing the surface.

The upgrade *to* 1.0.0 is the one exception, and it is a real one: a repo coming
from `0.6.x` crosses ten minors of a package that was permitted to break at each
of them. Run your own suite. Afterwards, the point is that you will not have to
again.

### Keep the volatile things out of the version

Model ids rot on a timescale of weeks — vendors retire them with little notice,
and a free catalogue rotates faster than that. Anything on that clock does not
belong in a release, because shipping it means a version bump per rot and one
upgrade per consumer to deliver a fact that was true yesterday.

So this package ships the *logic* — how to discover a catalogue, how to walk a
chain, how to read a refusal — and keeps the perishable data in the environment
and in live catalogue fetches. That is what makes being a version behind
uninteresting, which is a better property than being always current.

## Development

```bash
pnpm run verify  # lint + typecheck + build + test
```

**Releasing is merging.** Raise `version` in `package.json` in the same PR as
the change. When the PR merges, the auto-merge sweep dispatches `publish.yml`
on main, which publishes that version if the registry does not have it yet and
does nothing if it does. A pushed `v*` tag still works too.

MIT.

---

Part of **[bitbaum](https://bitbaum.orangecat.ch)** — AI-native products on open
infrastructure, built in Zürich. Every package here lists the apps that use it:
**[which apps use ai-kit](https://bitbaum.orangecat.ch/packages/#ai-kit)**.

Native tool exchanges can be passed back to `complete` as message history:
assistant messages accept `content: null` with their `tool_calls`, followed by
`role: "tool"` messages carrying the matching `tool_call_id`. The request keeps
these fields intact; vision detection treats a null tool-request body as having
no image. Domain tool authorization and execution remain the caller's job.

## Images — `@bitbaum/ai-kit/images`

One transport for image generation, so no app keeps its own client.

```ts
import { generateImage } from "@bitbaum/ai-kit/images";

const result = await generateImage({ api: "openrouter-chat", apiKey, model, prompt });
if (result.ok) save(result.image.bytes, result.image.mimeType);
```

`api` is `"images"` (OpenAI-style `/images/generations`), `"openrouter-chat"`
(chat completions with `modalities: ["image","text"]`) or `"gemini"`
(`generateContent` with an image part). Key and model are always the
caller's. Every paid transport (`"gemini"`, `"images"`, an OpenRouter id
without `:free`) runs only for an app that opted in with the kill switch off,
or with `ownKey: true` for a person's own key; otherwise it answers
`{ ok: false, error: "limit reached: …" }` and sends nothing. Failures return `{ ok: false, error }`
and never throw. Label what it makes as AI-generated wherever it is shown.

# Live acceptance: Basic-credential redaction before reviewer dispatch

**TL;DR** — The Basic-credential redaction fix (plugin commit `1df1770`) is
verified live on **opencode v2.0.15** (2026-09-24): an isolated probe with fake
credentials and a loopback stub provider captured reviewer request bodies and
confirmed Basic credentials are `[REDACTED]` before dispatch. No real secrets,
no third-party provider, no paid calls.

## Setup

- Isolated `XDG_STATE_HOME`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME` + `OPENCODE_CONFIG`
  under `/tmp/opencode/adv-redact-live-20260924a`; the main service was untouched.
- Plugin registered by directory path; advisor `defaultModel` bound to custom
  provider `redactstub` → loopback stub (`127.0.0.1:43931`) that captures request
  bodies. Fake values only.
- `opencode2 serve --port 43932`; `/api/plugin` reports `opencode.advisors`
  `state: active`. The driver used raw HTTP with Basic auth (credential never
  placed on argv).

## Acceptance results

From the captured reviewer generation request bodies (2 reviewer requests);
every assertion true:

| Assertion | Result |
|---|---|
| no `fakepass` in reviewer prompt | true |
| no `ZmFrZXVzZXI6ZmFrZWJhc2ljcGFzc3dvcmQ=` in reviewer prompt | true |
| contains `fakeuser:[REDACTED]` | true |
| contains `Authorization: Basic [REDACTED]` | true |
| review context preserved (`curl`, `127.0.0.1:1`) | true |
| serve (probe) password absent from bodies | true |

Redaction site, as captured (fake content):

```
[Assistant] … Command: curl -s -u &quot;fakeuser:[REDACTED]&quot; -H &quot;Authorization: Basic [REDACTED]&quot; http://127.0.0.1:1/api/health …
```

## Tool-input path (v2.0.15 event drift) — RESOLVED by `10b0abb`

> The pre-fix limitation was real: `session.tool.called` carries the call id under
> `id` with no `name` field (observed
> `{"sessionID","assistantMessageID","id":"call_stub_1","input":{…},"executed":false}`),
> while the then-shipped plugin read `payload.callID`/`payload.name` — tool entries
> never populated and tool-only steps produced no review. Fix commit `10b0abb`
> decodes the v2.0.15 shapes (`session.tool.input.started` carries `name`;
> `called`/`success`/`failed` key by `id ?? callID`) and excludes tool input/output
> values from reviewer transcripts entirely (fail-closed). See the re-acceptance
> below.

## Post-fix re-acceptance: tool-event decode + fail-closed value exclusion

**TL;DR** — Plugin commit `10b0abb` verified live on **opencode v2.0.15**
(2026-09-24): a tool-only step now delivers a reviewer request whose transcript
carries `[Tool: shell (OK)]` identity plus the exclusion placeholder, and no tool
input/output value reaches any reviewer request body.

- Harness: `/tmp/opencode/adv-toolfix-20260924-035732` — isolated XDG +
  `OPENCODE_CONFIG`, loopback stub `127.0.0.1:44311`, isolated `opencode2 serve`
  on `44312`, fake values only. Ports verified free after the run; the shared
  service was never touched.
- Session T step 1 was tool-only (0 `session.text.ended` events;
  `session.step.ended` finish `tool-calls`). `session.tool.called` data keys
  observed `["sessionID","assistantMessageID","id","input","executed"]` (no
  `callID`, no `name`); `session.tool.input.started` carries `id` + `name`.
- Reviewer requests: total **3** (pre-fix 2) — tool-only step **1** (seq 5,
  t=2026-09-23T23:16:22.829Z, before hold-done 23:16:28.803Z), T control step 1,
  C control step 1; hold-window probes 1 at 2000 ms / 1 at 4000 ms (pre-fix 0/0);
  serve-side reviewer generations **3**; `plugin_active: true`.
- Tool-only reviewer request contains `[Tool: shell` and
  `[excluded from review: tool arguments are not redacted end-to-end]`, and is
  free of the fake input marker `FAKE-INPUT-MKR-h1`, the fake output marker
  `probe-marker` (emitted via `session.tool.success` content), the tool call id
  `call_stub_1`, `fakeuser`, and `fakepass` — verified per body over parsed JSON
  for all 3 bodies. Probe password absent from bodies.
- Cost note: every completed tool-only step now queues one reviewer generation
  per enabled advisor (pre-fix such steps were invisible and skipped). There is
  no host-side token/cost attribution (`ctx.session.generate` returns `{text}`
  only), so the added recurring cost is bounded only by the plugin's own
  coalescing (`review.maxInputChars`, default 30000) and concurrency
  (`review.maxParallel`, default 3) — not by a per-session call ceiling.

## Evidence (fake-only, scratch)

`/tmp/opencode/adv-redact-live-20260924a/` — `evidence/ACCEPTANCE-SUMMARY.md`,
`evidence/assertions*.json`, `evidence/reviewer-requests.json`,
`evidence/plugin-activation.json`, `evidence/events*.jsonl`. Scratch is ephemeral;
this doc is the durable record.

**Version tag:** opencode v2.0.15, 2026-09-24; plugin commits `1df1770` (Basic
redaction acceptance) and `10b0abb` (tool-event decode + fail-closed exclusion
re-acceptance).
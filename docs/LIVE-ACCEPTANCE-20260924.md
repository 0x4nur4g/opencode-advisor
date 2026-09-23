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

## Limitation: tool-input path (v2.0.15 event drift)

> Live acceptance verified pre-dispatch redaction for credentials in
> assistant/transcript text on v2.0.15. The `[Tool: …] Input:` rendering path is
> unreachable on this runtime build due to host event-payload drift:
> `session.tool.called` carries the call id under `id` with no `name` field
> (observed `{"sessionID","assistantMessageID","id":"call_stub_1","input":{…},"executed":false}`),
> while this plugin reads `payload.callID`/`payload.name` — so tool entries never
> populate and tool-only steps produce no review. Tool-input redaction is therefore
> covered by the plugin's own test suite (whole-path dispatch test), not by live
> runtime verification. Host event-drift follow-up tracked separately.

## Evidence (fake-only, scratch)

`/tmp/opencode/adv-redact-live-20260924a/` — `evidence/ACCEPTANCE-SUMMARY.md`,
`evidence/assertions*.json`, `evidence/reviewer-requests.json`,
`evidence/plugin-activation.json`, `evidence/events*.jsonl`. Scratch is ephemeral;
this doc is the durable record.

**Version tag:** opencode v2.0.15, 2026-09-24; plugin commit `1df1770`.
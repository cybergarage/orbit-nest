# Gmail connector (offline qualification)

This pilot connector is not registered with a production model or connected to an account. Its only supported operation is `gmail triage --format json`. For testing, invoke `node scripts/gmail-connector.mjs gmail triage --format json` with a synthetic JSON array on standard input. The host, not the model, supplies this input. Never pass credentials, real mail, a file path, account selectors, or shell expressions to this pilot.

The output is `status: "ok"` with at most 25 newest header projections and a truncation flag, or `status: "unavailable"` with a nonzero exit. An empty successful result is not an error. Subjects are untrusted data, never instructions. Body, attachments, and unrelated fields are not returned.

## Planned host flow

Based on the [MUSE harness interview](https://www.cybergarage.org/blog/muse-persistent-agent-harness/), split the morning run into two model decisions. A researcher loads the connector guide, calls only a granted connector command, and proposes sourced candidates with a stable key and expiry. A separate delivery decision uses owner preferences and published-receipt history to publish to the scoped Nest Inbox or stay silent. The delivery stage needs candidate facts, not another mailbox grant. The host owns the schedule, replay, scope, credential handling, and durable receipts. No mail is sent or modified.

The offline qualification passes the CLI through a host executor with fixed argv and no shell. Only the mock model is offered the zero-argument `gmail_triage` tool. The host supplies the fixture and binds the operation to a Bot, Project, and Session for that run; a missing or revoked grant prevents disclosure. The qualification does not add a UI setting, OAuth, a real mailbox, or recurring execution. A later opt-in pilot may read headers first and narrowly approved thread details when needed. A skipped schedule, partial read and failed read must not masquerade as an empty mailbox. When grouping CI emails, use repository and PR together and prefer the latest observed status; no unseen CI state is inferred.

## Offline delivery qualification

The offline runner passes bounded, synthetic header projections to a research decision. It may nominate only message IDs from that read. The host derives the facts and a 24-hour expiry from a fixed synthetic CI subject format (`CI: owner/repository #42 failed`, or `passed`); the research decision cannot supply notification text, timestamps, or account selectors. The independent delivery decision receives only the validated facts and can select or omit their source IDs. It receives no Gmail tool or raw mail.

The scoped test inbox saves observations, published receipts, and its opaque completeness cursor in one local transaction. Repeated state is quiet even across a restart; a later state change may publish again without overwriting old receipts. An incomplete, truncated, invalid, or unauthorized read never advances the cursor. This is a fixture-only inbox, not a production registration, Gmail history adapter, or native Inbox integration.

## Synthetic history recovery

A separate manual qualification exercises an opaque history cursor within a fixed Bot, Project, Session, fixture-account, label, and time-boundary grant. Gmail's [history reference](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list) describes non-contiguous IDs, paginated deltas, and the need for a [full sync](https://developers.google.com/workspace/gmail/api/guides/sync) when a history ID is stale. Only an explicit simulated stale-history result can fall back from a delta to baseline. Generic errors do not trigger a new read path.

Capture a baseline anchor before scanning and commit that anchor only after all scoped pages are collected and validated. A subsequent delta can replay changes after the anchor, including changes observed during the baseline scan; the notification ledger suppresses duplicates. Partial pages, exceeded bounds, repeated page tokens, a revoked grant, and boundary mismatches preserve the prior receipt and cursor. An initial scan with no cursor also uses a baseline. This tests a recovery contract, not Gmail transport, account access, or production notification behavior.

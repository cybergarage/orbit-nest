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

### Metadata scope qualification (offline)

Nest's proposed pilot uses only [`gmail.metadata`](https://developers.google.com/workspace/gmail/api/auth/scopes).
That restricted OAuth scope is mailbox-level, not a Google-enforced label restriction. Nest must separately bind one account, label, date range, and Bot/Project/Session/run grant. Do not request body access, send/modify scopes, or Calendar access. Complete the applicable Google verification and data-use review before distribution.

The offline host boundary in `scripts/offline-gmail-metadata.ts` illustrates a bounded baseline with simulated Google responses: label-filtered `messages.list` (no `q` with this scope), continue by `nextPageToken`, then verify the current label and half-open time range from each METADATA response. Never infer completeness from `resultSizeEstimate` or an assumed order. No full messages, body, snippet, or unrequested headers go to the caller. Incomplete scans hand off no rows and must not advance the stored cursor. Typed `history.list` events and cursor integration are separate work.

Before the first real-account test:

1. Qualify a signed packaged host against the upstream [Core Keychain adapter](https://github.com/cybergarage/orbit/pull/72), using an isolated credential/profile (write, read, lock/unavailable, remove). Never fall back to plaintext or prompt for a token in chat.
2. With separate consent for a dedicated account/label, verify [Google desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) in the system browser with PKCE S256, a loopback-only callback, matching single-use state, and no broad or stale extra Gmail permissions. Fail closed on mismatch, denial, expiry, disconnected grants, or the wrong mailbox. Keep credentials in the host.
3. Verify metadata-only projection and disconnect on that account with a manual, local run. Include an outside-label and an outside-window synthetic message. Do not enable background runs, external inference, or mailbox writes.

This qualification does not configure OAuth, integrate a live transport, or use personal email.

### Offline qualification of the inference boundary

The synthetic delivery test uses the real Project Ollama adapter through an
injected fake transport. Before each generation, the host guard checks the
fixed loopback origin (no redirects), requires trusted-host evidence for the
same local service with cloud disabled by its launch environment, and matches
the approved local completion/tool model to its inventory SHA-256 digest. Probe traffic contains no mail. A model replacement between
research and delivery must not publish a receipt or advance the cursor;
an unchanged cursor permits a retry after restoring the approved fixture.

The fixture injects that evidence and fails closed when it is absent.
Ollama documents [local-only launch configuration](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features);
its authenticated desktop UI cloud-status route is not relied on as a
daemon API. This qualifies the offline route only. Loopback and digest
checks are not authentication of the daemon or atomic pinning of a
mutable tag; production integration still needs to attest the isolated
service and bind the model through inference. No live Gmail or OAuth is
enabled by this test.

# OC AI Incident Coordinator

The OC AI Incident Coordinator is an ITIL-aligned service-desk layer for Common Intelligence Layer (CIL) AI-client failures. It coordinates human communication, state, routing decisions, recovery orchestration, escalation, and audit events.

OC does **not** execute AI work, call OpenAI APIs, select models, or generate tokens. Those responsibilities remain in Codex-IDE.

## Feature flag

Set `ENABLE_OC_AI_INCIDENT_COORDINATOR=true` (or `1`) to enable the coordinator at runtime.

## NATS subjects

### Subscriptions

- `cil.incident.ai_client`
- `cil.gateway.command.received`
- `cil.task.result.degraded`
- `cil.incident.recovered`
- `codex.state.changed`
- `codex.usage.reset.available`

### Publications

- `cil.task.request.retry`
- `cil.task.request.reduce`
- `cil.task.request.reroute`
- `oc.notice.human`
- `oc.incident.major`
- `oc.audit.event`

## Decision matrix

| Reason                        | OC action                  |
| ----------------------------- | -------------------------- |
| `RATE_LIMITED`                | retry                      |
| `OPENAI_SERVICE_UNAVAILABLE`  | retry, then reroute        |
| `CONTEXT_WINDOW_EXCEEDED`     | reduce task                |
| `TOKEN_BUDGET_EXCEEDED`       | reduce task                |
| `RESPONSE_TRUNCATED`          | continuation request       |
| `AUTH_OR_QUOTA_FAILURE`       | escalate                   |
| `TOOL_TIMEOUT`                | retry                      |
| `MALFORMED_MODEL_OUTPUT`      | repair attempt             |
| `CODEX_USAGE_RESET_AVAILABLE` | operator approval required |
| `UNKNOWN_AI_CLIENT_FAILURE`   | P2 incident                |

## Capacity-domain classification

OC keeps the legacy reasons above for compatibility, and adds operator-facing capacity metadata to incident records, retry/reroute/reduce payloads, human notices, and audit-visible routing context:

- `capacityDomain`: `worker`, `control_plane`, `provider`, `auth_profile`, `gateway`, or `unknown`
- `operatorClassification`: `WORKER_CAPACITY_EXHAUSTED`, `CONTROL_PLANE_COOLDOWN`, `PROVIDER_QUOTA_EXHAUSTED`, `AUTH_PROFILE_COOLDOWN`, `GATEWAY_PROTECTION`, or `UNKNOWN_CAPACITY_LIMIT`
- `recoveryExpectation`: short human-readable recovery guidance
- `requiresHumanDecision`: whether OC expects an operator decision before recovery can continue

Default mappings:

| Legacy reason                 | Capacity domain | Operator classification     | Recovery expectation                         |
| ----------------------------- | --------------- | --------------------------- | -------------------------------------------- |
| `CODEX_USAGE_RESET_AVAILABLE` | `worker`        | `WORKER_CAPACITY_EXHAUSTED` | Operator action may be required              |
| `RATE_LIMITED`                | `control_plane` | `CONTROL_PLANE_COOLDOWN`    | Automatic recovery after cooldown expiration |
| `AUTH_OR_QUOTA_FAILURE`       | `provider`      | `PROVIDER_QUOTA_EXHAUSTED`  | Depends on provider quota/credential state   |
| Other legacy reasons          | `unknown`       | `UNKNOWN_CAPACITY_LIMIT`    | Investigate telemetry                        |

Callers that know the exact capacity source can override the default by supplying all four metadata fields. For example, a model-auth subsystem can classify a legacy `RATE_LIMITED` event as `capacityDomain=auth_profile` and `operatorClassification=AUTH_PROFILE_COOLDOWN` without changing the decision matrix.

Operator-facing wording should prefer explicit classification labels, for example:

- `[WORKER_CAPACITY_EXHAUSTED] Codex usage exhausted. Operator action may be required.`
- `[CONTROL_PLANE_COOLDOWN] OC entered temporary cooldown due to model/provider failover. Automatic recovery expected.`
- `[PROVIDER_QUOTA_EXHAUSTED] OpenAI provider quota unavailable. Recovery depends on upstream provider capacity.`
- `[AUTH_PROFILE_COOLDOWN] Auth profile temporarily unusable. Fallback model selection may be active.`
- `[GATEWAY_PROTECTION] Gateway protection throttled the request. Retry after the protection window.`

## State transition diagram

```mermaid
stateDiagram-v2
  [*] --> NEW
  NEW --> ACKNOWLEDGED: incident received
  ACKNOWLEDGED --> INVESTIGATING: normal AI-client incident
  ACKNOWLEDGED --> WAITING_FOR_OPERATOR: CODEX_USAGE_RESET_AVAILABLE
  INVESTIGATING --> RECOVERING: retry/reduce/reroute/repair path selected
  WAITING_FOR_OPERATOR --> RECOVERING: operator chooses use-reset/reroute/reduce
  WAITING_FOR_OPERATOR --> FAILED: operator cancels
  RECOVERING --> RESOLVED: cil.incident.recovered
  INVESTIGATING --> RESOLVED: cil.incident.recovered
  RECOVERING --> FAILED: recovery exhausted
```

## `CODEX_USAGE_RESET_AVAILABLE` handling

When `codex.usage.reset.available` arrives, OC:

1. Stops retry-loop routing by not publishing `cil.task.request.retry`.
2. Moves the incident to `WAITING_FOR_OPERATOR`.
3. Preserves `correlationId`.
4. Publishes a human notice on `oc.notice.human`.
5. Awaits one operator decision: `use-reset`, `reroute`, `reduce`, or `cancel`.
6. Audits both the operator decision and whether the reset will be consumed.

Sample notice:

```json
{
  "correlationId": "corr-reset-1",
  "status": "requires_decision",
  "summary": "Codex usage reset is available.",
  "choices": ["use-reset", "reroute", "reduce", "cancel"],
  "requiresHumanDecision": true
}
```

## Host iMessage command bridge

Docker deployments cannot read macOS Messages directly unless the operator mounts the Messages database into the container. Keep the Gateway in Docker and run the host bridge on macOS when inbound CIL commands need to come from Messages:

```bash
CIL_NATS_URL=nats://127.0.0.1:4222 node --import tsx scripts/openclaw-cil-host-imessage-bridge.ts
```

The bridge reads recent inbound rows from the host Messages database in SQLite read-only mode, accepts only allowlisted senders and `[CIL-*]` command prefixes, publishes accepted commands to `cil.gateway.command.received`, publishes rejects to `cil.gateway.command.rejected`, and publishes health to `cil.gateway.command.monitor.health`. It does not send outbound iMessages.

Set `ENABLE_OC_CIL_COMMAND_SUBSCRIBER=1` plus `CIL_NATS_URL` for the Docker Gateway so OC subscribes to `cil.gateway.command.received`. `[CIL-PING]` records an internal `[CIL-PONG]` acknowledgement. `[CIL-INCIDENT] reason=CODEX_USAGE_RESET_AVAILABLE` routes through the incident coordinator and produces the `WORKER_CAPACITY_EXHAUSTED` operator decision notice.

## Major incident rules

OC opens a P1 major incident by publishing `oc.incident.major` when any condition is met:

- 3 or more workers fail.
- Repeated quota failures reach the configured threshold.
- OpenAI is unavailable for more than 15 minutes.
- All fallback paths are exhausted.

Sample major incident notice:

```json
{
  "correlationId": "corr-major-1",
  "severity": "P1",
  "reason": "3 or more workers failed",
  "openedAt": "2026-06-19T16:35:00.000Z",
  "impactedWorkers": ["worker-a", "worker-b", "worker-c"],
  "itilPractice": "Major Incident Management"
}
```

## Audit schema

Every state change, retry, routing decision, operator decision, reset-consumption decision, and major incident opening is published to `oc.audit.event`.

```ts
type AuditEvent = {
  correlationId: string;
  eventType:
    | "state_change"
    | "retry_requested"
    | "operator_decision"
    | "reset_consumption_decision"
    | "routing_decision"
    | "major_incident_opened";
  previousState?: AiIncidentState;
  nextState?: AiIncidentState;
  reason?: AiIncidentReason;
  action?: AiIncidentAction;
  decision?: "use-reset" | "reroute" | "reduce" | "cancel";
  subject?: string;
  actor: "oc" | "operator";
  timestamp: string;
  details?: Record<string, unknown>;
};
```

## ITIL alignment

- Incident Management: incident intake, acknowledgement, investigation, and recovery coordination.
- Major Incident Management: P1 publication when major rules are met.
- Problem Management: structured reasons/actions and audit trail support repeat-failure review.
- Knowledge Management: documented decision matrix, notices, and audit schema.
- Service Continuity Management: reroute/reduce/retry paths keep work moving when possible.
- Service Level Management: timestamps and state transitions support SLA review.

## Known limitations

- The current implementation is transport-neutral: it exposes subject constants and a `publish(subject, payload)` interface, but does not add a concrete NATS client dependency.
- Incident records are in-memory. Durable storage/snapshots should be added before relying on this across process restarts.
- Operator decision intake is an API surface (`recordOperatorDecision`) but not yet wired to a specific UI or command channel.
- `codex.state.changed` is declared as a subscription subject for integration parity but currently has no special state-specific handler.

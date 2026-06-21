# OC AI Operations Control Plane

Phase 2 moves OC from incident coordination into a lightweight AI Operations Center. AISCF remains inside Codex-IDE; OC owns the service-desk/control-plane layer over the Common Intelligence Layer (CIL).

OC still does **not** execute AI work, call OpenAI APIs, select models, or generate tokens.

## Feature flag

Set `ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE=true` (or `1`) to enable the operations control-plane runtime.

## NATS subjects

### Subscriptions

- `cil.worker.heartbeat`
- `cil.worker.recovered`
- `cil.metrics.ai`
- `cil.incident.ai_client`
- `cil.incident.recovered`

### Publications

- `oc.operator.decision`
- `oc.audit.event`

## Dashboard architecture

The dashboard is an in-memory projection built from event streams:

1. Worker heartbeats update the worker registry.
2. AI incident events open or update dashboard incidents.
3. Recovery events mark incidents recovered.
4. AI metrics provide current operational counters.
5. A snapshot API exposes:
   - `incidentsBySeverity`: P1/P2/P3/P4 counts.
   - `openIncidents`: correlation id, severity, reason, status, workers, timestamps.
   - `workerSummary`: counts by worker state.
   - `latestMetrics`: most recent `cil.metrics.ai` payload.

Severity defaults:

- P2: `AUTH_OR_QUOTA_FAILURE`, `UNKNOWN_AI_CLIENT_FAILURE`
- P3: `OPENAI_SERVICE_UNAVAILABLE`, `RATE_LIMITED`, `TOOL_TIMEOUT`
- P4: context/token/truncation/malformed output/reset-available cases
- P1 remains reserved for the major-incident path from Phase 1 (`oc.incident.major`).

## Worker registry design

Each worker record tracks:

```ts
type WorkerRecord = {
  workerId: string;
  state: "online" | "degraded" | "recovering" | "offline" | "suspended";
  lastHeartbeat: string;
  activeTasks: string[];
  suspendedTasks: string[];
  updatedAt: string;
  metadata?: Record<string, unknown>;
};
```

`cil.worker.heartbeat` is authoritative for state, heartbeat time, active tasks, and suspended tasks. Partial heartbeat task lists preserve prior task lists when omitted.

## Usage reset governance

The governance projection tracks:

- `resetsAvailable`
- `resetsConsumed`
- `approvalHistory`

A reset can only be consumed through `recordUsageResetApproval`. OC rejects approval if no reset is available, publishes `oc.operator.decision`, and writes a `reset_approval` audit event.

```ts
type UsageResetApproval = {
  approvalId: string;
  correlationId: string;
  operatorId: string;
  approved: boolean;
  decidedAt: string;
  resetAvailableBefore: number;
  resetConsumedAfter: number;
  notes?: string;
};
```

## Recovery approval workflow

Operators pre-approve recovery actions per `workerId + taskId`:

- `resume`
- `hold`
- `reroute`
- `reduce`
- `cancel`

When `cil.worker.recovered` arrives, OC:

1. Loads the worker's suspended tasks, or the task ids included in the recovery event.
2. Reconciles each task against the approval table.
3. Resumes only tasks approved with `resume`.
4. Keeps unapproved or explicitly held tasks suspended.
5. Removes canceled tasks from suspension.
6. Publishes `oc.operator.decision` for resumed tasks.
7. Logs `worker_recovered` and `recovery_reconciled` audit events.

## Audit schema

Operational audits are persisted through `oc.audit.event`:

```ts
type OpsAuditEvent = {
  eventType:
    | "worker_heartbeat"
    | "incident_dashboard_updated"
    | "operator_decision"
    | "reset_approval"
    | "reroute"
    | "reduction"
    | "worker_recovered"
    | "recovery_reconciled";
  correlationId?: string;
  workerId?: string;
  taskId?: string;
  actor: "oc" | "operator" | "worker";
  timestamp: string;
  details?: Record<string, unknown>;
};
```

## Sample operator decision publication

```json
{
  "type": "usage-reset",
  "approvalId": "approval-1",
  "correlationId": "corr-reset",
  "operatorId": "operator-a",
  "approved": true,
  "decidedAt": "2026-06-19T17:16:00.000Z",
  "resetAvailableBefore": 1,
  "resetConsumedAfter": 1,
  "notes": "Use reset for approved recovery."
}
```

## Remaining operational risks

- The control plane is transport-neutral and does not yet instantiate a concrete NATS client.
- State is in-memory; production use needs durable projections or event replay on restart.
- UI surfaces for dashboards and approval queues are not yet wired.
- P1 dashboard counts currently depend on the Phase 1 major-incident stream being bridged into the dashboard projection.
- Recovery actions publish control-plane decisions only; downstream task execution remains the responsibility of CIL/Codex workers.

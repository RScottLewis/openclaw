# CIL Live Infrastructure Validation

Phase 3 validates AISCF/CIL reliability primitives against live infrastructure while keeping OC transport-neutral and out of AI execution.

## NATS/JetStream configuration

The live adapter is `NatsJetStreamAdapter`.

Default live-test inputs:

- `CIL_NATS_URL=nats://127.0.0.1:4222`
- `CIL_NATS_STREAM=CIL_VALIDATION`
- `CIL_NATS_DURABLE=oc-cil-validation`
- `CIL_NATS_TEST_SUBJECT=cil.validation.test`

The adapter creates a file-backed WorkQueue stream when missing and publishes with `Nats-Msg-Id` for JetStream deduplication.

## Redis lease strategy

`RedisCheckpointStore` stores checkpoints and resume leases with a configurable key prefix. Resume uses `SET leaseKey owner NX PX ttl` so only one worker owns a task lease at a time. Renew and release use owner-check Lua scripts.

## Fencing tokens

Every successful resume lease increments `fence:<taskId>`. Checkpoint writes require both:

1. The caller owns the current lease.
2. The checkpoint fencing token is not stale relative to Redis.

This prevents stale workers from writing after another worker acquires a newer lease.

## Duplicate resume prevention

Workers call `preventDuplicateResume(taskId, workerId)` before resuming. The first worker gets `{ acquired: true, lease }`; concurrent workers receive `{ acquired: false, ownerId }` and must not resume.

## Corrupt checkpoint quarantine

Memory, file, and Redis stores parse and validate checkpoint schema on read. Invalid JSON or invalid schema returns `status: "corrupt"`, deletes/removes the active checkpoint, and writes the raw payload into quarantine storage.

## Live test command

```bash
OPENCLAW_LIVE_CIL_INFRA=1 \
CIL_NATS_URL=nats://127.0.0.1:4222 \
CIL_REDIS_URL=redis://127.0.0.1:6379 \
node scripts/run-vitest.mjs run --config test/vitest/vitest.unit-src.config.ts src/cil/live-infra-validation.live.test.ts
```

Shortcut:

```bash
scripts/cil/live-infra-validation.sh
```

The live test file is skipped unless `OPENCLAW_LIVE_CIL_INFRA=1` is set.

#!/usr/bin/env bash
set -euo pipefail

: "${CIL_NATS_URL:=nats://127.0.0.1:4222}"
: "${CIL_REDIS_URL:=redis://127.0.0.1:6379}"

OPENCLAW_LIVE_CIL_INFRA=1 \
CIL_NATS_URL="$CIL_NATS_URL" \
CIL_REDIS_URL="$CIL_REDIS_URL" \
node scripts/run-vitest.mjs run --config test/vitest/vitest.unit-src.config.ts src/cil/live-infra-validation.live.test.ts

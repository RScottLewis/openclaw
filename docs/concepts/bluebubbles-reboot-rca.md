# P2 Problem: BlueBubbles Connectivity Loss After Mac Studio Reboot

## Root cause

Current live OpenClaw configuration does not enable the BlueBubbles channel/plugin. BlueBubbles itself starts after reboot, but OpenClaw only starts the native `imessage` channel, so no BlueBubbles webhook monitor is registered and no BlueBubbles inbound subscription/catchup path is active.

## Evidence

- `openclaw status --deep` shows only `iMessage` under enabled channels.
- Gateway config contains `env.vars.BLUEBUBBLES_URL` and `env.vars.BLUEBUBBLES_PASSWORD`, but no `channels.bluebubbles` and no `plugins.entries.bluebubbles`.
- `launchctl list` shows both `com.bluebubbles.server` and `ai.openclaw.gateway` loaded/running.
- `lsof` shows BlueBubbles listening on TCP `*:1234` and OpenClaw listening on `127.0.0.1:18789`.
- Messages.app storage is readable through `~/Library/Messages/chat.db`.

## Current startup sequence

1. macOS launchd starts `com.bluebubbles.server` with `RunAtLoad=true`.
2. macOS launchd starts `ai.openclaw.gateway` with `RunAtLoad=true` and `KeepAlive=true`.
3. OpenClaw loads configured plugins/channels.
4. Current config loads `imessage`, `openai`, `google`, and `memory-core`; it does not load BlueBubbles.
5. Since BlueBubbles plugin is not loaded, `/bluebubbles-webhook` is not registered for live inbound BlueBubbles delivery/catchup.

## Components requiring manual intervention

- BlueBubbles channel registration in OpenClaw config.
- BlueBubbles server webhook URL verification after the channel is enabled.
- Full reboot drill with `[CIL-PING]`/`[CIL-PONG]` has not been run.

## Exact failure point

The failure is at OpenClaw startup/configuration: BlueBubbles is running, but OpenClaw does not instantiate the BlueBubbles channel provider or webhook target after reboot.

## Health monitor design

`ImessageGatewayHealthMonitor` checks four components every 60 seconds when scheduled by the gateway:

- BlueBubbles reachable
- Messages.app reachable
- NATS reachable
- OC reachable

It publishes:

- `cil.gateway.imessage.connected`
- `cil.gateway.imessage.disconnected`
- `cil.gateway.imessage.recovered`
- `cil.gateway.imessage.health`

The monitor is transport-neutral. Recovery actions are injected so production wiring can restart/reconnect BlueBubbles, Messages.app integration, NATS, or OC without the monitor owning service lifecycle policy.

## Remaining risks

- Live config has not been patched to enable BlueBubbles.
- No real NATS process is visible in the current process/listener check.
- The 60-second scheduler is implemented as a monitor primitive, not yet wired into gateway startup.
- Reboot drill requires operator approval and physical/device coordination.

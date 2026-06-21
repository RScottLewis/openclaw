import { describe, expect, it } from "vitest";
import {
  IMESSAGE_GATEWAY_HEALTH_SUBJECTS,
  ImessageGatewayHealthMonitor,
  failedComponents,
} from "./imessage-gateway-health.ts";

function ok(detail = "ok") {
  return async () => ({ ok: true, detail });
}

function bad(detail = "down") {
  return async () => ({ ok: false, detail });
}

describe("ImessageGatewayHealthMonitor", () => {
  it("publishes connected and health events when every component is reachable", async () => {
    const publications: Array<{ subject: string; payload: Record<string, unknown> }> = [];
    const monitor = new ImessageGatewayHealthMonitor({
      now: () => new Date("2026-06-19T18:54:00.000Z"),
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
      checks: {
        bluebubbles: ok("BlueBubbles /api/v1/ping OK"),
        messagesApp: ok("Messages chat.db readable"),
        nats: ok("NATS ping OK"),
        oc: ok("OpenClaw gateway reachable"),
      },
    });

    const result = await monitor.runHealthCheck();

    expect(result.snapshot.overall).toBe("connected");
    expect(publications.map((item) => item.subject)).toEqual([
      IMESSAGE_GATEWAY_HEALTH_SUBJECTS.health,
      IMESSAGE_GATEWAY_HEALTH_SUBJECTS.connected,
    ]);
  });

  it("publishes disconnected after a previously connected path loses BlueBubbles", async () => {
    const publications: Array<{ subject: string; payload: Record<string, unknown> }> = [];
    let bluebubblesUp = true;
    const monitor = new ImessageGatewayHealthMonitor({
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
      checks: {
        bluebubbles: async () => ({ ok: bluebubblesUp, detail: bluebubblesUp ? "ok" : "offline" }),
        messagesApp: ok(),
        nats: ok(),
        oc: ok(),
      },
    });

    await monitor.runHealthCheck();
    bluebubblesUp = false;
    const result = await monitor.runHealthCheck();

    expect(result.snapshot.overall).toBe("degraded");
    expect(publications.map((item) => item.subject)).toContain(
      IMESSAGE_GATEWAY_HEALTH_SUBJECTS.disconnected,
    );
    expect(failedComponents(result.snapshot)).toEqual(["bluebubbles"]);
  });

  it("recovers failed components and publishes recovered once all checks pass", async () => {
    const publications: Array<{ subject: string; payload: Record<string, unknown> }> = [];
    let bluebubblesUp = false;
    let natsUp = false;
    const monitor = new ImessageGatewayHealthMonitor({
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
      checks: {
        bluebubbles: async () => ({ ok: bluebubblesUp }),
        messagesApp: ok(),
        nats: async () => ({ ok: natsUp }),
        oc: ok(),
      },
      recover: {
        bluebubbles: async () => {
          bluebubblesUp = true;
          return { ok: true, recovered: true };
        },
        nats: async () => {
          natsUp = true;
          return { ok: true, recovered: true };
        },
      },
    });

    const result = await monitor.recoverDisconnectedComponents();

    expect(result.before.overall).toBe("degraded");
    expect(result.after.overall).toBe("connected");
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: IMESSAGE_GATEWAY_HEALTH_SUBJECTS.recovered,
          payload: expect.objectContaining({ recoveredComponents: ["bluebubbles", "nats"] }),
        }),
      ]),
    );
  });
});

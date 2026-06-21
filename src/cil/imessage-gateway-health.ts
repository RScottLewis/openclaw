export const IMESSAGE_GATEWAY_HEALTH_SUBJECTS = {
  connected: "cil.gateway.imessage.connected",
  disconnected: "cil.gateway.imessage.disconnected",
  recovered: "cil.gateway.imessage.recovered",
  health: "cil.gateway.imessage.health",
} as const;

export type ImessageGatewayComponent = "bluebubbles" | "messagesApp" | "nats" | "oc";

export type ComponentHealth = {
  ok: boolean;
  detail?: string;
  recovered?: boolean;
};

export type ImessageGatewayHealthSnapshot = {
  timestamp: string;
  overall: "connected" | "disconnected" | "degraded";
  bluebubbles: ComponentHealth;
  messagesApp: ComponentHealth;
  nats: ComponentHealth;
  oc: ComponentHealth;
};

export type ImessageGatewayHealthChecks = {
  bluebubbles: () => Promise<ComponentHealth>;
  messagesApp: () => Promise<ComponentHealth>;
  nats: () => Promise<ComponentHealth>;
  oc: () => Promise<ComponentHealth>;
};

export type ImessageGatewayRecoveryActions = Partial<
  Record<ImessageGatewayComponent, () => Promise<ComponentHealth>>
>;

export type HealthPublication = {
  subject: string;
  payload: Record<string, unknown>;
};

export type HealthPublishFn = (
  subject: string,
  payload: Record<string, unknown>,
) => void | Promise<void>;

export type ImessageGatewayHealthMonitorOptions = {
  checks: ImessageGatewayHealthChecks;
  recover?: ImessageGatewayRecoveryActions;
  publish: HealthPublishFn;
  now?: () => Date;
};

export class ImessageGatewayHealthMonitor {
  private readonly checks: ImessageGatewayHealthChecks;
  private readonly recover: ImessageGatewayRecoveryActions;
  private readonly publish: HealthPublishFn;
  private readonly now: () => Date;
  private previousOverall: ImessageGatewayHealthSnapshot["overall"] | undefined;

  constructor(options: ImessageGatewayHealthMonitorOptions) {
    this.checks = options.checks;
    this.recover = options.recover ?? {};
    this.publish = options.publish;
    this.now = options.now ?? (() => new Date());
  }

  async runHealthCheck(): Promise<{
    snapshot: ImessageGatewayHealthSnapshot;
    publications: HealthPublication[];
  }> {
    const snapshot = await this.collectSnapshot();
    const publications: HealthPublication[] = [];

    publications.push(
      await this.publishAndRemember(IMESSAGE_GATEWAY_HEALTH_SUBJECTS.health, snapshot),
    );

    if (snapshot.overall === "connected" && this.previousOverall !== "connected") {
      publications.push(
        await this.publishAndRemember(IMESSAGE_GATEWAY_HEALTH_SUBJECTS.connected, snapshot),
      );
    }
    if (snapshot.overall !== "connected" && this.previousOverall === "connected") {
      publications.push(
        await this.publishAndRemember(IMESSAGE_GATEWAY_HEALTH_SUBJECTS.disconnected, snapshot),
      );
    }

    this.previousOverall = snapshot.overall;
    return { snapshot, publications };
  }

  async recoverDisconnectedComponents(): Promise<{
    before: ImessageGatewayHealthSnapshot;
    after: ImessageGatewayHealthSnapshot;
    publications: HealthPublication[];
  }> {
    const before = await this.collectSnapshot();
    const failed = failedComponents(before);

    for (const component of failed) {
      await this.recover[component]?.();
    }

    const after = await this.collectSnapshot();
    const publications: HealthPublication[] = [
      await this.publishAndRemember(IMESSAGE_GATEWAY_HEALTH_SUBJECTS.health, after),
    ];

    if (before.overall !== "connected" && after.overall === "connected") {
      publications.push(
        await this.publishAndRemember(IMESSAGE_GATEWAY_HEALTH_SUBJECTS.recovered, {
          ...after,
          recoveredComponents: failed,
        }),
      );
    }

    this.previousOverall = after.overall;
    return { before, after, publications };
  }

  private async collectSnapshot(): Promise<ImessageGatewayHealthSnapshot> {
    const [bluebubbles, messagesApp, nats, oc] = await Promise.all([
      this.checks.bluebubbles(),
      this.checks.messagesApp(),
      this.checks.nats(),
      this.checks.oc(),
    ]);

    return {
      timestamp: this.now().toISOString(),
      overall: overallStatus({ bluebubbles, messagesApp, nats, oc }),
      bluebubbles,
      messagesApp,
      nats,
      oc,
    };
  }

  private async publishAndRemember(
    subject: string,
    payload: Record<string, unknown>,
  ): Promise<HealthPublication> {
    await this.publish(subject, payload);
    return { subject, payload };
  }
}

export function overallStatus(
  components: Record<ImessageGatewayComponent, ComponentHealth>,
): ImessageGatewayHealthSnapshot["overall"] {
  const okCount = Object.values(components).filter((component) => component.ok).length;
  if (okCount === 4) {
    return "connected";
  }
  if (okCount === 0) {
    return "disconnected";
  }
  return "degraded";
}

export function failedComponents(
  snapshot: ImessageGatewayHealthSnapshot,
): ImessageGatewayComponent[] {
  return (["bluebubbles", "messagesApp", "nats", "oc"] as const).filter(
    (component) => !snapshot[component].ok,
  );
}

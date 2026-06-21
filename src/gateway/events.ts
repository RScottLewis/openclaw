export const GATEWAY_EVENT_UPDATE_AVAILABLE = "update.available" as const;

export type GatewayUpdateAvailable = {
  currentVersion: string;
  latestVersion: string;
  channel: string;
};

export type GatewayUpdateAvailableEventPayload = {
  updateAvailable: GatewayUpdateAvailable | null;
};

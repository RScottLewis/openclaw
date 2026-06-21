import { importOptionalNats } from "./nats-jetstream-adapter.ts";

export type NatsCoreMessageHandler = (
  subject: string,
  payload: Record<string, unknown>,
) => void | Promise<void>;

export class NatsCoreAdapter {
  private connection: unknown;
  private readonly servers: string | string[];
  private readonly name?: string;

  constructor(options: { servers: string | string[]; name?: string }) {
    this.servers = options.servers;
    this.name = options.name;
  }

  async connect(): Promise<void> {
    const nats = await importOptionalNats();
    this.connection = await nats.connect({
      servers: this.servers,
      name: this.name,
    });
  }

  async close(): Promise<void> {
    const connection = this.connection as
      | { drain?: () => Promise<void>; close?: () => Promise<void> }
      | undefined;
    if (connection?.drain) {
      await connection.drain();
      return;
    }
    await connection?.close?.();
  }

  async publish(subject: string, payload: Record<string, unknown>): Promise<void> {
    const nats = await importOptionalNats();
    const connection = this.requireConnection();
    const codec = nats.StringCodec();
    connection.publish(subject, codec.encode(JSON.stringify(payload)));
    await connection.flush?.();
  }

  async subscribe(subject: string, handler: NatsCoreMessageHandler): Promise<void> {
    const nats = await importOptionalNats();
    const connection = this.requireConnection();
    const codec = nats.StringCodec();
    const subscription = connection.subscribe(subject);
    void (async () => {
      for await (const rawMessage of subscription) {
        const message = rawMessage as { subject: string; data: Uint8Array };
        await handler(
          message.subject,
          JSON.parse(codec.decode(message.data)) as Record<string, unknown>,
        );
      }
    })();
  }

  private requireConnection(): {
    publish: (subject: string, payload: Uint8Array) => void;
    flush?: () => Promise<void>;
    subscribe: (subject: string) => AsyncIterable<unknown>;
  } {
    if (!this.connection) {
      throw new Error("NATS core adapter is not connected");
    }
    return this.connection as ReturnType<NatsCoreAdapter["requireConnection"]>;
  }
}

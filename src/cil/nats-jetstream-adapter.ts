export type JetStreamAdapterOptions = {
  servers: string | string[];
  stream: string;
  subjects: string[];
  durableName: string;
  name?: string;
};

export type JetStreamPublishOptions = {
  messageId: string;
  expectedStream?: string;
};

export type JetStreamDelivery = {
  subject: string;
  payload: Record<string, unknown>;
  sequence?: number;
  duplicate?: boolean;
  ack(): void | Promise<void>;
  nak?(): void | Promise<void>;
};

export type JetStreamMessageHandler = (delivery: JetStreamDelivery) => void | Promise<void>;

export class NatsJetStreamAdapter {
  private connection: unknown;
  private jetstream: unknown;
  private readonly options: JetStreamAdapterOptions;

  constructor(options: JetStreamAdapterOptions) {
    this.options = options;
  }

  async connect(): Promise<void> {
    const nats = await importOptionalNats();
    const connection = await nats.connect({
      servers: this.options.servers,
      name: this.options.name,
    });
    this.connection = connection;
    this.jetstream = connection.jetstream();
    await this.ensureStream(nats, connection);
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

  async publish(
    subject: string,
    payload: Record<string, unknown>,
    options: JetStreamPublishOptions,
  ): Promise<void> {
    const nats = await importOptionalNats();
    const jetstream = this.requireJetStream();
    const headers = nats.headers();
    headers.set("Nats-Msg-Id", options.messageId);
    if (options.expectedStream) {
      headers.set("Nats-Expected-Stream", options.expectedStream);
    }
    const codec = nats.StringCodec();
    await jetstream.publish(subject, codec.encode(JSON.stringify(payload)), { headers });
  }

  async subscribe(subject: string, handler: JetStreamMessageHandler): Promise<void> {
    const nats = await importOptionalNats();
    const jetstream = this.requireJetStream();
    const consumer = await jetstream.consumers.get(this.options.stream, this.options.durableName);
    const messages = await consumer.consume({ filter_subject: subject });
    const codec = nats.StringCodec();
    void (async () => {
      for await (const rawMessage of messages) {
        const message = rawMessage as {
          subject: string;
          data: Uint8Array;
          seq?: number;
          info?: { duplicate?: boolean };
          ack: () => void | Promise<void>;
          nak?: () => void | Promise<void>;
        };
        await handler({
          subject: message.subject,
          payload: JSON.parse(codec.decode(message.data)) as Record<string, unknown>,
          sequence: message.seq,
          duplicate: Boolean(message.info?.duplicate),
          ack: () => message.ack(),
          nak: () => message.nak?.(),
        });
      }
    })();
  }

  private async ensureStream(
    nats: Awaited<ReturnType<typeof importOptionalNats>>,
    connection: { jetstreamManager: () => Promise<unknown> },
  ): Promise<void> {
    const manager = connection.jetstreamManager() as Promise<{
      streams: {
        info: (stream: string) => Promise<unknown>;
        add: (config: Record<string, unknown>) => Promise<unknown>;
      };
      consumers: {
        add: (stream: string, config: Record<string, unknown>) => Promise<unknown>;
      };
    }>;
    const jsm = await manager;
    try {
      await jsm.streams.info(this.options.stream);
    } catch {
      await jsm.streams.add({
        name: this.options.stream,
        subjects: this.options.subjects,
        storage: nats.StorageType.File,
        retention: nats.RetentionPolicy.Workqueue,
        duplicate_window: 2 * 60 * 1_000_000_000,
      });
    }

    try {
      await jsm.consumers.add(this.options.stream, {
        durable_name: this.options.durableName,
        ack_policy: nats.AckPolicy.Explicit,
        deliver_policy: nats.DeliverPolicy.All,
      });
    } catch {
      // Durable already exists. Keep the existing consumer to avoid disrupting live drills.
    }
  }

  private requireJetStream(): {
    publish: (
      subject: string,
      payload: Uint8Array,
      options: Record<string, unknown>,
    ) => Promise<unknown>;
    consumers: {
      get: (
        stream: string,
        durableName: string,
      ) => Promise<{
        consume: (options: Record<string, unknown>) => Promise<AsyncIterable<unknown>>;
      }>;
    };
  } {
    if (!this.jetstream) {
      throw new Error("NATS JetStream adapter is not connected");
    }
    return this.jetstream as ReturnType<NatsJetStreamAdapter["requireJetStream"]>;
  }
}

export async function importOptionalNats(): Promise<{
  connect: (options: Record<string, unknown>) => Promise<{
    jetstream: () => unknown;
    jetstreamManager: () => Promise<unknown>;
    publish: (subject: string, payload: Uint8Array) => void;
    flush?: () => Promise<void>;
    subscribe: (subject: string) => AsyncIterable<unknown>;
    drain?: () => Promise<void>;
    close?: () => Promise<void>;
  }>;
  headers: () => { set(key: string, value: string): void };
  StringCodec: () => { encode(input: string): Uint8Array; decode(input: Uint8Array): string };
  StorageType: { File: string };
  RetentionPolicy: { Workqueue: string };
  AckPolicy: { Explicit: string };
  DeliverPolicy: { All: string };
}> {
  const importFn = new Function("specifier", "return import(specifier)") as (
    specifier: string,
  ) => Promise<unknown>;
  try {
    return (await importFn("nats")) as Awaited<ReturnType<typeof importOptionalNats>>;
  } catch (error) {
    throw new Error(`NATS package is required for live CIL validation: ${String(error)}`);
  }
}

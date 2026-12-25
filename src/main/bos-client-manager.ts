export interface BosEnvValues {
  IMEDWAY_GATEWAY_KEY: string;
  IMEDWAY_BOS_TOKEN: string;
}

export interface BosClientLike {
  status(): { configured: boolean; connected: boolean };
  query(input: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
  close(): Promise<void>;
}

export type BosClientFactory = (options: { env: BosEnvValues }) => BosClientLike;

function freezeEnv(env: BosEnvValues): BosEnvValues {
  return Object.freeze({ IMEDWAY_GATEWAY_KEY: env.IMEDWAY_GATEWAY_KEY, IMEDWAY_BOS_TOKEN: env.IMEDWAY_BOS_TOKEN });
}

export class BosClientManager {
  private current: BosClientLike;
  private envValues: BosEnvValues;
  private factory: BosClientFactory;
  private queue: Promise<unknown> = Promise.resolve();
  readonly client: BosClientLike;

  constructor(initialEnv: BosEnvValues, factory: BosClientFactory) {
    this.factory = factory;
    this.envValues = freezeEnv(initialEnv);
    this.current = factory({ env: this.envValues });
    this.client = {
      status: () => this.current.status(),
      query: (input, options) => this.current.query(input, options),
      close: () => this.close(),
    };
  }

  currentEnv(): BosEnvValues {
    return this.envValues;
  }

  updateEnv(nextEnv: BosEnvValues): Promise<void> {
    const run = this.queue.then(async () => {
      if (
        this.envValues.IMEDWAY_GATEWAY_KEY === nextEnv.IMEDWAY_GATEWAY_KEY
        && this.envValues.IMEDWAY_BOS_TOKEN === nextEnv.IMEDWAY_BOS_TOKEN
      ) {
        return;
      }
      const nextClient = this.factory({ env: freezeEnv(nextEnv) });
      const previous = this.current;
      this.current = nextClient;
      this.envValues = freezeEnv(nextEnv);
      await previous.close().catch(() => {});
    });
    this.queue = run.catch(() => {});
    return run;
  }

  close(): Promise<void> {
    const run = this.queue.then(() => this.current.close());
    this.queue = run.catch(() => {});
    return run;
  }
}

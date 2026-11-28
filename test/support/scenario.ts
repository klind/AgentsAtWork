import { drainEffects, dryRunExecutor, type EffectExecutor } from '../../src/runtime/effects/worker.js';
import type { JobEvent } from '../../src/runtime/machine/events.js';
import { DEFAULT_POLICY, type Policy } from '../../src/runtime/machine/policy.js';
import type { State } from '../../src/runtime/machine/states.js';
import { openSqlite, type Db } from '../../src/runtime/store/database.js';
import { JobStore, type Job, type NewJob } from '../../src/runtime/store/job-store.js';
import { openPglite } from './pglite.js';

/** A job with no spec file behind it, so any number of them may run at once. */
export const SPEC: NewJob = {
  specHash: null,
  repo: 'acme/api',
  flow: 'brownfield',
  autoMerge: true,
  approvalRequired: false,
};

/**
 * Drives a real job through a real database by injecting events, with every effect executed in dry
 * run. The clock is fake and advances one second per tick so ledger order and backoff are testable.
 */
export class Scenario {
  private clock = Date.parse('2026-09-19T12:00:00Z');

  /** Everything the store logged, in order. Ignored events land here, not in the ledger. */
  readonly logged: { message: string; fields: Record<string, unknown> }[] = [];

  private constructor(
    readonly db: Db,
    readonly store: JobStore,
    private readonly executor: EffectExecutor,
  ) {}

  /** `executorFor` builds the executor from the store, for an executor that reports events itself. */
  static async start(
    options: { policy?: Policy; executor?: EffectExecutor; executorFor?: (store: JobStore) => EffectExecutor } = {},
  ): Promise<Scenario> {
    const { db, close } = await openTestDatabase();
    let made = 0;
    const store = new JobStore(db, options.policy ?? DEFAULT_POLICY, {
      now: () => new Date(scenario.clock),
      // Counted, so the jobs of a test are named job00001, job00002, and so on.
      newId: () => `job${String(++made).padStart(5, '0')}-0000-4000-8000-000000000000`,
      logger: {
        info: (message, fields = {}) => scenario.logged.push({ message, fields }),
        error: (message, fields = {}) => scenario.logged.push({ message, fields }),
      },
    });
    const scenario: Scenario = new Scenario(db, store, options.executorFor?.(store) ?? options.executor ?? dryRunExecutor);
    scenario.closeDb = close;
    return scenario;
  }

  async job(spec: Partial<NewJob> = {}): Promise<Job> {
    const job = await this.store.create({ ...SPEC, ...spec });
    await this.settle();
    return job;
  }

  /** Inject events in order, settling effects after each, and return the job as it ends up. */
  async inject(jobId: string, events: JobEvent[]): Promise<Job> {
    for (const event of events) {
      this.advance(1000);
      await this.store.apply(jobId, event);
      await this.settle();
    }
    return this.store.get(jobId);
  }

  async settle(): Promise<void> {
    await drainEffects(this.store, this.executor);
  }

  advance(ms: number): void {
    this.clock += ms;
  }

  /** Every state the job has been in, read from the ledger alone. */
  async path(jobId: string): Promise<State[]> {
    const ledger = await this.store.ledger(jobId);
    return ledger.filter((e) => e.kind === 'JobReceived' || e.kind === 'Transition').map((e) => e.to!);
  }

  async close(): Promise<void> {
    await this.closeDb();
  }

  private closeDb: () => Promise<void> = () => this.db.destroy();
}

/**
 * The database a scenario runs on: SQLite in memory, or with `AGENTSATWORK_TEST_DATABASE=postgres`
 * a real Postgres in the test process (`npm run test:postgres`), so both databases run the same
 * tests (DESIGN.md section 8).
 */
export const TEST_DATABASE = process.env.AGENTSATWORK_TEST_DATABASE === 'postgres' ? 'postgres' : 'sqlite';

async function openTestDatabase(): Promise<{ db: Db; close: () => Promise<void> }> {
  if (TEST_DATABASE === 'postgres') return openPglite();
  const db = await openSqlite(':memory:');
  return { db, close: () => db.destroy() };
}

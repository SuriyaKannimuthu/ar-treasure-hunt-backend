import type { Config } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { Metrics } from './metrics.ts';

/** Everything a service needs; built once in app.ts. */
export interface Context {
  config: Config;
  db: Database;
  metrics: Metrics;
}

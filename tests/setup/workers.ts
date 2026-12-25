import fs from 'fs';
import path from 'path';
import { parse } from 'dotenv';

/** Every worker drives its own browser, so the default suits a small machine. */
const DEFAULT_WORKERS = 2;
const LOCAL_ENV = path.resolve(__dirname, '../../.env.local');

/**
 * How many Playwright workers run at once: `E2E_WORKERS` from the environment,
 * or else from `.env.local`, since it describes the machine and not the project.
 *
 * Only that one value is taken from the file. The rest of it is for the
 * development app, and must not reach the tests.
 */
export function e2eWorkers(): number {
  const local = fs.existsSync(LOCAL_ENV) ? parse(fs.readFileSync(LOCAL_ENV)).E2E_WORKERS : undefined;
  const value = process.env.E2E_WORKERS || local;
  if (!value) return process.env.CI ? 1 : DEFAULT_WORKERS;
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`E2E_WORKERS must be a positive whole number, not "${value}"`);
  return Number(value);
}

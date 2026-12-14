/**
 * Loads the repository's .env file when the API, migrations or seed run without Docker (npm run dev).
 * Variables already set in the environment (Docker, the hosting platform) always win.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = process.env.ENV_FILE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../.env');
if (existsSync(file)) process.loadEnvFile(file);

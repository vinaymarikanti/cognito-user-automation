// Resolves connection settings from flags → named environment (cognito-envs.json) → env vars.
// The env file holds only non-secret settings (pool ID, region, profile name, default group).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadEnvironments(file) {
  const candidates = [file, process.env.COGNITO_ENVS_FILE, path.join(process.cwd(), 'cognito-envs.json'), path.join(ROOT, 'cognito-envs.json')].filter(Boolean);
  for (const f of candidates) {
    if (fs.existsSync(f)) {
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const [name, env] of Object.entries(parsed)) {
        if (/key|secret|token|password/i.test(JSON.stringify(Object.keys(env)))) {
          throw new Error(`Environment "${name}" in ${f} contains credential-like keys. Use IAM roles/profiles instead.`);
        }
      }
      return { file: f, envs: parsed };
    }
  }
  return { file: null, envs: {} };
}

export function resolveConnection(opts) {
  let env = {};
  if (opts.env) {
    const { file, envs } = loadEnvironments(opts.envFile);
    if (!envs[opts.env]) {
      const known = Object.keys(envs);
      throw new Error(`Unknown environment "${opts.env}"${file ? ` in ${file}` : ' (no cognito-envs.json found)'}${known.length ? `. Known: ${known.join(', ')}` : ''}`);
    }
    env = envs[opts.env];
  }
  return {
    envName: opts.env,
    userPoolId: opts.poolId ?? env.userPoolId ?? process.env.COGNITO_USER_POOL_ID,
    region: opts.region ?? env.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION,
    profile: opts.profile ?? env.profile ?? undefined, // undefined → default credential chain
    defaultGroups: env.defaultGroups ?? [],
    protected: Boolean(env.protected),
    expectedPoolName: env.expectedPoolName,
  };
}

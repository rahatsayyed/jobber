// src/lib/userData.ts
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const USER_FILES = [
  'resume.json',
  'easy-apply-answers.json',
  'fact-gate.json',
  'languages.json',
  'profile.json',
  'account.json',
  'reply-facts.json',
  // Personal preference config (what to hunt for, where, which companies). Read through userConfigPath().
  'linkedin-discovery.json',
  'naukri-discovery.json',
  'wellfound-discovery.json',
  'target-regions.json',
  'role-families.json',
  'portals.json',
  'portals-seed.json',
] as const;
export type UserFile = (typeof USER_FILES)[number];

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * The file a loader should read for a personal preference config: `user-data/<file>` when it exists,
 * otherwise the generic template `user-data.example/<file>` (so a fresh clone still runs with neutral values).
 */
export function userConfigPath(
  file: UserFile,
  env: NodeJS.ProcessEnv = process.env,
  root: string = projectRoot,
  exists: (p: string) => boolean = existsSync,
): string {
  const real = userDataPath(file, env, root);
  return exists(real) ? real : path.join(root, 'user-data.example', file);
}

export function userDataDir(env: NodeJS.ProcessEnv = process.env, root: string = projectRoot): string {
  const override = env.JOBAPPLIER_USER_DATA?.trim();
  if (override) return path.isAbsolute(override) ? override : path.resolve(root, override);
  return path.join(root, 'user-data');
}

export function userDataPath(file: UserFile, env: NodeJS.ProcessEnv = process.env, root: string = projectRoot): string {
  return path.join(userDataDir(env, root), file);
}

export function missingUserDataMessage(file: UserFile): string {
  return `user-data/${file} not found. Run \`npm run user-data -- init\` to copy the templates, then fill them in (the setup skill does this for you).`;
}

/** Where each file lived before the user-data folder existed (relative to the project root). */
export const LEGACY_PATHS: Record<UserFile, string[]> = {
  'resume.json': ['input/resume.json'],
  'easy-apply-answers.json': ['config/easy-apply-answers.json'],
  'fact-gate.json': ['config/fact-gate.json'],
  'languages.json': ['config/languages.json'],
  'profile.json': [],
  'account.json': [],
  'reply-facts.json': [],
  'linkedin-discovery.json': ['config/linkedin-discovery.json'],
  'naukri-discovery.json': ['config/naukri-discovery.json'],
  'wellfound-discovery.json': ['config/wellfound-discovery.json'],
  'target-regions.json': ['config/target-regions.json'],
  'role-families.json': ['config/role-families.json'],
  'portals.json': ['config/portals.json'],
  'portals-seed.json': ['config/portals-seed.json'],
};

export interface CopyOp {
  from: string;
  to: string;
}

export function planMigration(
  root: string,
  exists: (p: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): CopyOp[] {
  const ops: CopyOp[] = [];
  for (const file of USER_FILES) {
    const to = userDataPath(file, env, root);
    if (exists(to)) continue;
    const from = LEGACY_PATHS[file].map((rel) => path.join(root, rel)).find((p) => exists(p));
    if (from) ops.push({ from, to });
  }
  return ops;
}

export function planInit(root: string, exists: (p: string) => boolean, env: NodeJS.ProcessEnv = process.env): CopyOp[] {
  const ops: CopyOp[] = [];
  for (const file of USER_FILES) {
    const to = userDataPath(file, env, root);
    if (!exists(to)) ops.push({ from: path.join(root, 'user-data.example', file), to });
  }
  return ops;
}

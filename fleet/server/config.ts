import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FleetConfig {
  host: string;
  port: number;
  fleetRoot: string;
  webDistDir: string;
  dataDir: string;
  backupsDir: string;
  attachmentsDir: string;
  masterKey: string;
  adminPassword: string;
  defaultSkillsDir: string;
  defaultImagePrefix: string;
  defaultGitRepo: string;
  defaultGitBranch: string;
}

function findFleetRoot(): string {
  const startDir = path.dirname(fileURLToPath(import.meta.url));
  let cur = startDir;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, '..');
}

export function loadConfig(): FleetConfig {
  const fleetRoot = findFleetRoot();
  const dataDir = process.env.FLEET_DATA_DIR
    ? path.resolve(process.env.FLEET_DATA_DIR)
    : path.join(fleetRoot, 'data');

  const candidateSkills = process.env.FLEET_DEFAULT_SKILLS_DIR
    ? path.resolve(process.env.FLEET_DEFAULT_SKILLS_DIR)
    : path.resolve(fleetRoot, '..', 'skills');

  const defaultSkillsDir = fs.existsSync(candidateSkills) ? candidateSkills : '';
  const portNum = Number.parseInt(process.env.FLEET_PORT || '9090', 10);

  return {
    host: process.env.FLEET_HOST || '127.0.0.1',
    port: Number.isFinite(portNum) && portNum > 0 ? portNum : 9090,
    fleetRoot,
    webDistDir: path.join(fleetRoot, 'web', 'dist'),
    dataDir,
    backupsDir: path.join(dataDir, 'backups'),
    attachmentsDir: path.join(dataDir, 'attachments'),
    masterKey: process.env.FLEET_MASTER_KEY || '',
    adminPassword: process.env.FLEET_ADMIN_PASSWORD || '',
    defaultSkillsDir,
    defaultImagePrefix: process.env.FLEET_DEFAULT_IMAGE_PREFIX || 'ghcr.io/qwqcool/artex',
    defaultGitRepo: process.env.FLEET_DEFAULT_GIT_REPO || 'https://github.com/QWQcool/ARTEX.git',
    defaultGitBranch: process.env.FLEET_DEFAULT_GIT_BRANCH || 'main',
  };
}

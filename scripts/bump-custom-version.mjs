#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAndroidVersionCode, parseBaseVersion } from './resolve-custom-version.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'apps/readest-app/package.json');
const CUSTOM_VERSION_JSON_PATH = path.join(REPO_ROOT, 'apps/readest-app/custom-version.json');

const SUB_INT_RE = /^\d+$/;

function parseSub(value, label) {
  const raw = String(value).trim();
  if (!SUB_INT_RE.test(raw)) {
    throw new Error(`Invalid ${label} "${value}": expected an integer between 1 and 99.`);
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isInteger(num) || num < 1 || num > 99) {
    throw new Error(`Invalid ${label} "${value}": must be between 1 and 99.`);
  }
  return num;
}

function parseArgs(argv) {
  let setValue = null;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--set') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('Missing value for --set flag.');
      }
      setValue = next;
      i += 1;
    } else if (arg.startsWith('--set=')) {
      setValue = arg.slice('--set='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { setValue, dryRun };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  const baseVersion = pkg.version;
  parseBaseVersion(baseVersion);

  let current = null;
  if (fs.existsSync(CUSTOM_VERSION_JSON_PATH)) {
    current = JSON.parse(fs.readFileSync(CUSTOM_VERSION_JSON_PATH, 'utf8'));
  }

  let nextSub;
  if (args.setValue !== null) {
    nextSub = parseSub(args.setValue, '--set value');
  } else if (current && current.base === baseVersion && Number.isInteger(current.sub)) {
    nextSub = current.sub + 1;
    if (nextSub > 99) {
      throw new Error(`Cannot bump sub version past 99 for base ${baseVersion}.`);
    }
  } else {
    nextSub = 1;
  }

  const nextPayload = {
    base: baseVersion,
    sub: nextSub,
  };
  const nextVersion = `${baseVersion}.${nextSub}`;
  const versionCode = computeAndroidVersionCode(baseVersion, nextSub);
  const releaseTag = `v${nextVersion}-custom`;
  const iosTag = `custom-ios-v${nextVersion}`;

  if (args.dryRun) {
    console.log('[dry-run] Would write apps/readest-app/custom-version.json:');
    console.log(JSON.stringify(nextPayload, null, 2));
  } else {
    fs.writeFileSync(CUSTOM_VERSION_JSON_PATH, `${JSON.stringify(nextPayload, null, 2)}\n`, 'utf8');
    console.log('Updated apps/readest-app/custom-version.json:');
    console.log(JSON.stringify(nextPayload, null, 2));
  }

  console.log(`New custom version: ${nextVersion}`);
  console.log(`Android versionCode: ${versionCode}`);
  console.log(`Release tag: ${releaseTag}`);
  console.log(`Suggested iOS trigger tag: ${iosTag}`);
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

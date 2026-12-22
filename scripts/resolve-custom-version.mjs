#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PACKAGE_JSON = path.join(REPO_ROOT, 'apps/readest-app/package.json');
const DEFAULT_CUSTOM_VERSION_JSON = path.join(REPO_ROOT, 'apps/readest-app/custom-version.json');

const BASE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const TAG_VERSION_RE = /(?:^|-)v(\d+\.\d+\.\d+)\.(\d+)$/;
const SUB_INT_RE = /^\d+$/;

function parseSubVersion(value, label) {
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

export function parseBaseVersion(base) {
  const match = BASE_VERSION_RE.exec(String(base ?? '').trim());
  if (!match) {
    throw new Error(`Invalid base version "${base}": expected strict X.Y.Z format.`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

export function computeAndroidVersionCode(base, sub) {
  const { major, minor, patch } = parseBaseVersion(base);
  const subNum = parseSubVersion(sub, 'sub version');
  const baseCode = major * 1_000_000 + minor * 1_000 + patch;
  return baseCode * 100 + subNum;
}

export function resolveCustomVersionInfo({
  baseVersion,
  config = null,
  overrideSub = '',
  refType = '',
  refName = '',
}) {
  parseBaseVersion(baseVersion);
  let sub;

  const trimmedOverride =
    overrideSub === null || overrideSub === undefined ? '' : String(overrideSub).trim();

  if (trimmedOverride !== '') {
    sub = parseSubVersion(trimmedOverride, 'sub version override');
  } else if (refType === 'tag' && refName) {
    const tagMatch = TAG_VERSION_RE.exec(refName);
    if (tagMatch) {
      const [, tagBase, tagSub] = tagMatch;
      if (tagBase !== baseVersion) {
        throw new Error(
          `Tag "${refName}" base version (${tagBase}) does not match package.json version (${baseVersion}).`,
        );
      }
      sub = parseSubVersion(tagSub, `tag sub version in "${refName}"`);
    }
  }

  if (sub === undefined) {
    if (config && typeof config === 'object') {
      if (!config.base || config.base === baseVersion) {
        sub = parseSubVersion(config.sub, 'custom-version.json "sub"');
      } else {
        sub = 1;
      }
    } else {
      sub = 1;
    }
  }

  const version = `${baseVersion}.${sub}`;
  const versionCode = computeAndroidVersionCode(baseVersion, sub);

  return {
    base_version: baseVersion,
    sub_version: sub,
    version,
    version_code: versionCode,
    release_tag: `v${version}-custom`,
  };
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function parseArgs(argv) {
  let sub = '';
  let githubOutput = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--github-output') {
      githubOutput = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--sub') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('Missing value for --sub flag.');
      }
      sub = next;
      i += 1;
    } else if (arg.startsWith('--sub=')) {
      sub = arg.slice('--sub='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { sub, githubOutput, json };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = readJsonIfExists(DEFAULT_PACKAGE_JSON);
  if (!pkg || typeof pkg.version !== 'string') {
    throw new Error(`Could not read version from ${DEFAULT_PACKAGE_JSON}`);
  }
  const config = readJsonIfExists(DEFAULT_CUSTOM_VERSION_JSON);
  const overrideSub = args.sub !== '' ? args.sub : (process.env.INPUT_SUB_VERSION ?? '');

  const info = resolveCustomVersionInfo({
    baseVersion: pkg.version,
    config,
    overrideSub,
    refType: process.env.GITHUB_REF_TYPE ?? '',
    refName: process.env.GITHUB_REF_NAME ?? '',
  });

  if (args.githubOutput) {
    const outPath = process.env.GITHUB_OUTPUT;
    if (!outPath) {
      throw new Error('GITHUB_OUTPUT is not set.');
    }
    const lines = [
      `base_version=${info.base_version}`,
      `sub_version=${info.sub_version}`,
      `version=${info.version}`,
      `version_code=${info.version_code}`,
      `release_tag=${info.release_tag}`,
    ];
    fs.appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    console.log(
      `Resolved custom version: ${info.version} (base=${info.base_version}, sub=${info.sub_version}, versionCode=${info.version_code}, tag=${info.release_tag})`,
    );
    return;
  }

  if (args.json) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  console.log(info.version);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

import customVersionConfig from '../../custom-version.json';
import packageJson from '../../package.json';

export interface CustomVersionConfig {
  base?: string;
  sub?: number;
}

const parseValidSub = (value: number | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return parsed >= 1 && parsed <= 99 ? parsed : null;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 99) {
    return value;
  }
  return null;
};

export const computeAndroidVersionCode = (baseVersion: string, sub: number): number | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(baseVersion.trim());
  const validSub = parseValidSub(sub);
  if (!match || validSub === null) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  return (major * 1_000_000 + minor * 1_000 + patch) * 100 + validSub;
};

export const resolveCustomVersion = (
  baseVersion: string,
  config?: CustomVersionConfig,
  overrideSub?: number | string | null,
): string => {
  const explicitSub = parseValidSub(overrideSub);
  if (explicitSub !== null) {
    return `${baseVersion}.${explicitSub}`;
  }

  const configSub = parseValidSub(config?.sub);
  if (configSub !== null) {
    const effectiveSub = !config?.base || config.base === baseVersion ? configSub : 1;
    return `${baseVersion}.${effectiveSub}`;
  }

  return baseVersion;
};

export const getDisplayVersion = (baseVersion: string = packageJson.version): string => {
  const envVersion = process.env['NEXT_PUBLIC_CUSTOM_VERSION']?.trim();
  if (envVersion) {
    return envVersion;
  }
  if (baseVersion !== packageJson.version) {
    return baseVersion;
  }
  return resolveCustomVersion(baseVersion, customVersionConfig);
};

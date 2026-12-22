// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeAndroidVersionCode,
  getDisplayVersion,
  resolveCustomVersion,
} from '@/utils/customVersion';
import customVersionConfig from '../../../custom-version.json';
import packageJson from '../../../package.json';

describe('resolveCustomVersion', () => {
  it('appends sub version when base matches', () => {
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 1 })).toBe('0.12.26.1');
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 12 })).toBe('0.12.26.12');
  });

  it('appends sub version when config base is omitted', () => {
    expect(resolveCustomVersion('0.12.26', { sub: 3 })).toBe('0.12.26.3');
  });

  it('auto-resets sub version to 1 when upstream base changes', () => {
    expect(resolveCustomVersion('0.12.27', { base: '0.12.26', sub: 5 })).toBe('0.12.27.1');
  });

  it('prefers valid explicit overrideSub over config', () => {
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 1 }, 7)).toBe('0.12.26.7');
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 1 }, '9')).toBe('0.12.26.9');
  });

  it('ignores invalid or out-of-range sub values', () => {
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 0 })).toBe('0.12.26');
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 100 })).toBe('0.12.26');
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 1.5 })).toBe('0.12.26');
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 2 }, 'bad')).toBe('0.12.26.2');
    expect(resolveCustomVersion('0.12.26', { base: '0.12.26', sub: 2 }, 0)).toBe('0.12.26.2');
    expect(resolveCustomVersion('0.12.26', undefined)).toBe('0.12.26');
  });
});

describe('computeAndroidVersionCode', () => {
  it('derives monotonic versionCode from base and sub version', () => {
    expect(computeAndroidVersionCode('0.12.26', 1)).toBe(1_202_601);
    expect(computeAndroidVersionCode('0.12.26', 2)).toBe(1_202_602);
    expect(computeAndroidVersionCode('0.12.27', 1)).toBe(1_202_701);
  });

  it('returns null for invalid inputs', () => {
    expect(computeAndroidVersionCode('0.12.26.1', 1)).toBeNull();
    expect(computeAndroidVersionCode('0.12.26', 0)).toBeNull();
    expect(computeAndroidVersionCode('0.12.26', 100)).toBeNull();
  });
});

describe('getDisplayVersion', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns version resolved from custom-version.json by default', () => {
    const expectedSub =
      !customVersionConfig.base || customVersionConfig.base === packageJson.version
        ? customVersionConfig.sub
        : 1;
    expect(getDisplayVersion()).toBe(`${packageJson.version}.${expectedSub}`);
  });

  it('prefers NEXT_PUBLIC_CUSTOM_VERSION env override when set', () => {
    vi.stubEnv('NEXT_PUBLIC_CUSTOM_VERSION', '0.12.26.9');
    expect(getDisplayVersion()).toBe('0.12.26.9');
    expect(getDisplayVersion('0.11.20')).toBe('0.12.26.9');
  });

  it('passes through a mismatched mocked base version unchanged', () => {
    vi.stubEnv('NEXT_PUBLIC_CUSTOM_VERSION', '');
    expect(getDisplayVersion('0.11.20')).toBe('0.11.20');
  });
});

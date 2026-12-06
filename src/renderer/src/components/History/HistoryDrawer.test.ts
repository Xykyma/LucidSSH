import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubI18nBridge } from '@/i18n/test-bridge';

/**
 * Относительное время в истории команд на реальных словарях через
 * initRendererI18n: «только что», минуты, часы, дни в обоих языках.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

describe('relativeTime с реальными словарями', () => {
  it('ru: только что / минуты / часы / дни', async () => {
    stubI18nBridge('ru');
    const { initRendererI18n } = await import('@/i18n');
    const i18next = (await import('i18next')).default;
    const { relativeTime } = await import('./HistoryDrawer');
    await initRendererI18n();
    const t = i18next.t.bind(i18next);

    expect(relativeTime(isoAgo(10_000), t)).toBe('только что');
    expect(relativeTime(isoAgo(5 * 60_000), t)).toBe('5 мин назад');
    expect(relativeTime(isoAgo(3 * 3_600_000), t)).toBe('3 ч назад');
    expect(relativeTime(isoAgo(2 * 86_400_000), t)).toBe('2 д назад');
  });

  it('en: just now / minutes / hours / days', async () => {
    stubI18nBridge('en');
    const { initRendererI18n } = await import('@/i18n');
    const i18next = (await import('i18next')).default;
    const { relativeTime } = await import('./HistoryDrawer');
    await initRendererI18n();
    const t = i18next.t.bind(i18next);

    expect(relativeTime(isoAgo(10_000), t)).toBe('just now');
    expect(relativeTime(isoAgo(5 * 60_000), t)).toBe('5 min ago');
    expect(relativeTime(isoAgo(3 * 3_600_000), t)).toBe('3 h ago');
    expect(relativeTime(isoAgo(2 * 86_400_000), t)).toBe('2 d ago');
  });
});

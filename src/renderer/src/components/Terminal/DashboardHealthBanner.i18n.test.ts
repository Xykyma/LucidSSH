import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_METRICS, type DashboardMetrics } from '@shared/dashboard';
import { stubI18nBridge } from '@/i18n/test-bridge';

/**
 * Тексты health-алертов дашборда (issueText) на реальных словарях через
 * initRendererI18n — отдельно от DashboardHealthBanner.test.ts, где
 * react-i18next замокан целиком и настоящий initReactI18next недоступен.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const metrics: DashboardMetrics = {
  ...EMPTY_METRICS,
  cpuPercent: 97,
  ramUsedMb: 950,
  ramTotalMb: 1000,
  diskPercent: 93
};

describe('issueText с реальными словарями', () => {
  it('ru: cpu/ram/disk с подстановкой значений, rebootRequired', async () => {
    stubI18nBridge('ru');
    const { initRendererI18n } = await import('@/i18n');
    const i18next = (await import('i18next')).default;
    const { issueText } = await import('./DashboardHealthBanner');
    await initRendererI18n();
    const t = i18next.t.bind(i18next);

    expect(issueText(t, 'cpu', metrics)).toBe('Высокая нагрузка CPU: 97%');
    expect(issueText(t, 'ram', metrics)).toBe('Высокое использование RAM: 95%');
    expect(issueText(t, 'disk', metrics)).toBe('Диск заполнен на 93%');
    expect(issueText(t, 'rebootRequired', metrics)).toBe(
      'Сервер требует перезагрузки после установки обновлений'
    );
  });

  it('en: те же алерты на английском', async () => {
    stubI18nBridge('en');
    const { initRendererI18n } = await import('@/i18n');
    const i18next = (await import('i18next')).default;
    const { issueText } = await import('./DashboardHealthBanner');
    await initRendererI18n();
    const t = i18next.t.bind(i18next);

    expect(issueText(t, 'cpu', metrics)).toBe('High CPU load: 97%');
    expect(issueText(t, 'rebootRequired', metrics)).not.toBe('dashboard.healthBanner.rebootRequired');
  });
});

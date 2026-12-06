import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubI18nBridge } from './test-bridge';

/**
 * Регрессионная проверка i18n renderer на границе initRendererI18n и
 * существующего callback-backend (ipc-backend): реальные словари отдаются
 * через тестовый двойник preload-моста (test-bridge). Сам t не мокается:
 * проверяются переключение языка, fallback, интерполяция без экранирования,
 * plural forms en и массивы returnObjects.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function freshRenderer(): Promise<{
  initRendererI18n: () => Promise<void>;
  i18next: (typeof import('i18next'))['default'];
}> {
  vi.resetModules();
  const { initRendererI18n } = await import('./index');
  const i18next = (await import('i18next')).default;
  return { initRendererI18n, i18next };
}

describe('initRendererI18n + ipc-backend с реальными словарями', () => {
  it('старт на ru, переключение ru → en → ru без перезапуска', async () => {
    stubI18nBridge('ru');
    const { initRendererI18n, i18next } = await freshRenderer();
    await initRendererI18n();
    expect(i18next.t('tabs.close')).toBe('Закрыть вкладку');
    await i18next.changeLanguage('en');
    expect(i18next.t('tabs.close')).toBe('Close tab');
    await i18next.changeLanguage('ru');
    expect(i18next.t('tabs.close')).toBe('Закрыть вкладку');
  });

  it('интерполяция строк с кириллицей, <, &, кавычками — без экранирования', async () => {
    stubI18nBridge('ru');
    const { initRendererI18n, i18next } = await freshRenderer();
    await initRendererI18n();
    const name = 'srv <a> & "кавычки" \'ё\'';
    expect(i18next.t('tabs.closeConfirm.body', { name })).toBe(
      `Сессия с «${name}» активна. Закрыть вкладку и разорвать соединение?`
    );
  });

  it('plural forms en: 1/0/2', async () => {
    stubI18nBridge('en');
    const { initRendererI18n, i18next } = await freshRenderer();
    await initRendererI18n();
    expect(i18next.t('guard.targetsLabel', { count: 1 })).toBe('1 affected object:');
    expect(i18next.t('guard.targetsLabel', { count: 0 })).toBe('0 affected objects:');
    expect(i18next.t('guard.targetsLabel', { count: 2 })).toBe('2 affected objects:');
  });

  it('массивы returnObjects отрисовываются (guide.cards.*.items)', async () => {
    stubI18nBridge('ru');
    const { initRendererI18n, i18next } = await freshRenderer();
    await initRendererI18n();
    const items: unknown = i18next.t('guide.cards.navigation.items', { returnObjects: true });
    if (!Array.isArray(items)) throw new Error('guide items не массив');
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => typeof item === 'string')).toBe(true);
  });

  it('отсутствующий ключ common проходит fallback ru → en и en → ru (фикстура)', async () => {
    // поставляемые словари не меняются — двусторонний fallback на фикстуре
    stubI18nBridge('ru', {
      ru: { fixKey: 'фикстура ru', onlyRu: 'только ru' },
      en: { fixKey: 'fixture en', onlyEn: 'only en' }
    });
    const { initRendererI18n, i18next } = await freshRenderer();
    await initRendererI18n();
    expect(i18next.t('fixKey')).toBe('фикстура ru');
    expect(i18next.t('onlyEn')).toBe('only en'); // нет в ru → en
    await i18next.changeLanguage('en');
    expect(i18next.t('fixKey')).toBe('fixture en');
    expect(i18next.t('onlyRu')).toBe('только ru'); // нет в en → ru
  });

  it('ресурс языка отсутствует (backend отдал {}) — fallback на ru', async () => {
    stubI18nBridge('de'); // папки assets/locales/de нет — мост вернёт {}
    const { initRendererI18n, i18next } = await freshRenderer();
    await initRendererI18n();
    expect(i18next.t('tabs.close')).toBe('Закрыть вкладку');
    await i18next.changeLanguage('en');
    expect(i18next.t('tabs.close')).toBe('Close tab');
  });
});

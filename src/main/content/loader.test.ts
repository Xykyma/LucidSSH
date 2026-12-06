import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Контент-базы на реальных файлах через штатный loader (граница, которую
 * использует приложение): errors.core.json + commands.core.json, слитые с
 * реальными ru/en-переводами. Синтетический fallback по ID покрыт в
 * merge.test.ts — здесь проверяется, что поставляемые данные полны:
 * ни один паттерн/команда не остаётся без локализованного текста.
 */

let appPath = '';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => appPath,
    getLocale: () => 'ru-RU'
  }
}));

beforeEach(() => {
  appPath = resolve(fileURLToPath(import.meta.url), '../../../..');
});

afterEach(() => {
  vi.resetModules();
});

async function freshLoader(): Promise<typeof import('./loader')> {
  vi.resetModules();
  return import('./loader');
}

describe('loadErrorPatterns на реальных файлах', () => {
  it.each(['ru', 'en'] as const)('%s: все паттерны с локализованным текстом', async (lang) => {
    const { loadErrorPatterns } = await freshLoader();
    const patterns = loadErrorPatterns(lang);
    expect(patterns.length).toBeGreaterThan(0);
    for (const p of patterns) {
      expect(p.title, `${lang}:${p.id}.title`).not.toBe('');
      expect(p.title, `${lang}:${p.id}.title`).not.toBe(p.id); // fallback на id = перевод отсутствует
      expect(p.explanation, `${lang}:${p.id}.explanation`).not.toBe('');
      for (const [i, check] of p.checks.entries()) {
        expect(check.text, `${lang}:${p.id}.checks[${i}]`).not.toBe('');
      }
      // regex из core компилируется штатным компилятором детектора
      // (поддерживает ведущие инлайн-флаги вида (?i), которые JS не понимает)
      const { compilePattern } = await import('../errors/detector');
      expect(compilePattern(p.match), `${lang}:${p.id}.match`).not.toBeNull();
    }
  });

  it('ru и en дают одинаковый набор id (fallback ru по ID не понадобился)', async () => {
    const { loadErrorPatterns } = await freshLoader();
    const ruIds = loadErrorPatterns('ru').map((p) => p.id);
    const enIds = loadErrorPatterns('en').map((p) => p.id);
    expect(enIds).toEqual(ruIds);
  });
});

describe('loadCommandCatalog на реальных файлах', () => {
  it.each(['ru', 'en'] as const)('%s: категории и команды локализованы', async (lang) => {
    const { loadCommandCatalog } = await freshLoader();
    const db = loadCommandCatalog(lang);
    expect(db.categories.length).toBeGreaterThan(0);
    expect(db.commands.length).toBeGreaterThan(0);
    for (const cat of db.categories) {
      expect(db.categoryLabels[cat], `${lang}:categoryLabels.${cat}`).toBeTruthy();
    }
    for (const cmd of db.commands) {
      expect(cmd.summary, `${lang}:${cmd.name}.summary`).not.toBe('');
      expect(cmd.keywords.length, `${lang}:${cmd.name}.keywords`).toBeGreaterThan(0);
      for (const [i, flag] of cmd.flags.entries()) {
        expect(flag.desc, `${lang}:${cmd.name}.flags[${i}]`).not.toBe('');
      }
    }
  });
});

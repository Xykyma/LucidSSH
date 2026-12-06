import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';

/**
 * Тестовый двойник preload-моста для i18n-тестов renderer: повторяет
 * main-обработчик IPC.i18nGetResource — отдаёт реальные словари из
 * assets/locales, отсутствующий ресурс → {} (не ошибка). Один на все
 * тестовые файлы, чтобы имитация не разъезжалась с обработчиком.
 */

const repoRoot = resolve(fileURLToPath(import.meta.url), '../../../../..');

/**
 * language — стартовый язык; dicts — необязательная фикстура словарей по
 * языкам (для проверки fallback на отсутствующих ключах без изменения
 * поставляемых словарей); без dicts отдаются реальные assets/locales.
 */
export function stubI18nBridge(language: string, dicts?: Record<string, Record<string, unknown>>): void {
  vi.stubGlobal('window', {
    lucidSSH: {
      i18nGetLanguage: () => Promise.resolve(language),
      i18nGetResource: (lng: string, ns: string) => {
        if (dicts) return Promise.resolve(dicts[lng] ?? {});
        try {
          const raw = readFileSync(join(repoRoot, 'assets', 'locales', lng, `${ns}.json`), 'utf8');
          return Promise.resolve(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          return Promise.resolve({});
        }
      }
    }
  });
}

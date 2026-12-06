import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Регрессионная проверка i18n main-процесса на границе initMainI18n/t с
 * реальными словарями (не мокая сам t): языки ru/en, переключение, fallback
 * ru→en и en→ru, интерполяция, plural forms, отсутствие новых пропущенных
 * ключей и необработанных {{placeholders}}. Fallback и отсутствие ресурса
 * проверяются на временных фикстурах — поставляемые словари не меняются.
 */

let appPath = '';
let userData = '';
let locale = 'ru-RU';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => appPath,
    getPath: () => userData,
    getLocale: () => locale,
    getVersion: () => '1.1.0'
  }
}));

const repoRoot = resolve(fileURLToPath(import.meta.url), '../../../..');

let tmpDirs: string[] = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lucid-i18n-'));
  tmpDirs.push(dir);
  return dir;
}

async function freshI18n(): Promise<typeof import('./index')> {
  vi.resetModules();
  return import('./index');
}

function readDict(lng: string): unknown {
  return JSON.parse(
    readFileSync(join(repoRoot, 'assets', 'locales', lng, 'common.json'), 'utf8')
  );
}

/** dict → плоская карта «путь.к.ключу» → строка (массивы — по индексам). */
function flatten(value: unknown, prefix: string, out: Map<string, string>): Map<string, string> {
  if (typeof value === 'string') {
    out.set(prefix, value);
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => flatten(item, `${prefix}.${i}`, out));
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

function baseKey(key: string): string {
  return key.replace(PLURAL_SUFFIX, '');
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{\{(\w+)\}\}/g)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
}

/** Фикстурные словари во временном каталоге: null — каталог языка без common.json. */
function writeFixture(root: string, dicts: Record<string, Record<string, string> | null>): void {
  for (const [lng, dict] of Object.entries(dicts)) {
    const dir = join(root, 'assets', 'locales', lng);
    mkdirSync(dir, { recursive: true });
    if (dict !== null) {
      writeFileSync(join(dir, 'common.json'), JSON.stringify(dict), 'utf8');
    }
  }
}

beforeEach(() => {
  // appPath указывает на корень репозитория, чтобы localesDir() видел
  // настоящие assets/locales; userData — пустой временный профиль.
  appPath = repoRoot;
  userData = makeTmp();
  locale = 'ru-RU';
});

afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe('реальные словари через initMainI18n/t', () => {
  it('старт на ru, переключение ru → en → ru без перезапуска', async () => {
    const { initMainI18n, t, changeMainLanguage } = await freshI18n();
    await initMainI18n();
    expect(t('tabs.close')).toBe('Закрыть вкладку');
    await changeMainLanguage('en');
    expect(t('tabs.close')).toBe('Close tab');
    await changeMainLanguage('ru');
    expect(t('tabs.close')).toBe('Закрыть вкладку');
  });

  it('интерполяция числа в обоих языках', async () => {
    const { initMainI18n, t, changeMainLanguage } = await freshI18n();
    await initMainI18n();
    expect(t('dashboard.healthBanner.cpu', { value: 95 })).toBe('Высокая нагрузка CPU: 95%');
    await changeMainLanguage('en');
    expect(t('dashboard.healthBanner.cpu', { value: 95 })).toBe('High CPU load: 95%');
  });

  it('plural forms ru: 1/2/5/11/21 и дробное other', async () => {
    const { initMainI18n, t } = await freshI18n();
    await initMainI18n();
    expect(t('guard.targetsLabel', { count: 1 })).toBe('Затронут 1 объект:');
    expect(t('guard.targetsLabel', { count: 2 })).toBe('Затронуто 2 объекта:');
    expect(t('guard.targetsLabel', { count: 5 })).toBe('Затронуто 5 объектов:');
    expect(t('guard.targetsLabel', { count: 11 })).toBe('Затронуто 11 объектов:');
    expect(t('guard.targetsLabel', { count: 21 })).toBe('Затронут 21 объект:');
    expect(t('guard.targetsLabel', { count: 1.5 })).toBe('Затронуто 1.5 объектов:');
  });

  it('тексты системных уведомлений (notif.*) в обоих языках', async () => {
    const { initMainI18n, t, changeMainLanguage } = await freshI18n();
    await initMainI18n();
    expect(t('notif.disconnect')).not.toBe('notif.disconnect');
    expect(t('notif.commandFailed', { code: 2 })).toContain('2');
    expect(t('notif.commandLong', { sec: 45 })).toContain('45');
    await changeMainLanguage('en');
    expect(t('notif.disconnect')).not.toBe('notif.disconnect');
    expect(t('notif.commandFailed', { code: 2 })).toContain('2');
    expect(t('notif.commandLong', { sec: 45 })).toContain('45');
    // языки реально различаются
    const en = t('notif.disconnect');
    await changeMainLanguage('ru');
    expect(t('notif.disconnect')).not.toBe(en);
  });
});

describe('fallback на фикстурных словарях (поставляемые не меняются)', () => {
  const ruDict = { fixKey: 'фикстура ru', onlyRu: 'только ru' };
  const enDict = { fixKey: 'fixture en', onlyEn: 'only en' };

  it('ru → en: ключ, отсутствующий в ru, берётся из en', async () => {
    appPath = makeTmp();
    writeFixture(appPath, { ru: ruDict, en: enDict });
    const { initMainI18n, t } = await freshI18n();
    await initMainI18n();
    expect(t('fixKey')).toBe('фикстура ru');
    expect(t('onlyEn')).toBe('only en');
  });

  it('en → ru: ключ, отсутствующий в en, берётся из ru', async () => {
    appPath = makeTmp();
    writeFixture(appPath, { ru: ruDict, en: enDict });
    writeFileSync(join(userData, 'config.json'), JSON.stringify({ language: 'en' }), 'utf8');
    const { initMainI18n, t } = await freshI18n();
    await initMainI18n();
    expect(t('fixKey')).toBe('fixture en');
    expect(t('onlyRu')).toBe('только ru');
  });

  it('ресурс языка отсутствует целиком — загрузка не падает, fallback на ru', async () => {
    appPath = makeTmp();
    // каталог en существует (язык валиден), но common.json в нём нет
    writeFixture(appPath, { ru: ruDict, en: null });
    writeFileSync(join(userData, 'config.json'), JSON.stringify({ language: 'en' }), 'utf8');
    const { initMainI18n, t } = await freshI18n();
    await initMainI18n();
    expect(t('fixKey')).toBe('фикстура ru');
    expect(t('onlyRu')).toBe('только ru');
  });
});

describe('паритет поставляемых словарей', () => {
  const ruFlat = flatten(readDict('ru'), '', new Map());
  const enFlat = flatten(readDict('en'), '', new Map());

  it('наборы ключей ru и en совпадают с точностью до plural-суффиксов', () => {
    const ruKeys = [...new Set([...ruFlat.keys()].map(baseKey))].sort();
    const enKeys = [...new Set([...enFlat.keys()].map(baseKey))].sort();
    expect(enKeys).toEqual(ruKeys);
  });

  it('плейсхолдеры каждого ключа совпадают между ru и en', () => {
    const byBase = (flat: Map<string, string>): Map<string, string[]> => {
      const grouped = new Map<string, Set<string>>();
      for (const [key, text] of flat) {
        const base = baseKey(key);
        const set = grouped.get(base) ?? new Set<string>();
        for (const p of placeholders(text)) set.add(p);
        grouped.set(base, set);
      }
      return new Map([...grouped].map(([k, v]) => [k, [...v].sort()]));
    };
    expect(byBase(enFlat)).toEqual(byBase(ruFlat));
  });

  it('динамические ключи clog.* разрешаются в обоих языках без сырых плейсхолдеров', async () => {
    const { initMainI18n, t, changeMainLanguage } = await freshI18n();
    await initMainI18n();
    const clogKeys = [
      ...new Set([...ruFlat.keys()].filter((k) => k.startsWith('clog.')).map(baseKey))
    ].sort();
    expect(clogKeys.length).toBeGreaterThan(0);
    for (const lng of ['ru', 'en'] as const) {
      await changeMainLanguage(lng);
      const flat = lng === 'ru' ? ruFlat : enFlat;
      for (const key of clogKeys) {
        // параметры собираем из всех plural-вариантов ключа
        const params: Record<string, string | number> = {};
        for (const [k, text] of flat) {
          if (baseKey(k) !== key) continue;
          for (const p of placeholders(text)) params[p] = p === 'count' ? 1 : 'x';
        }
        const out = t(key, params);
        expect(out, `${lng}:${key}`).not.toBe(key);
        expect(out, `${lng}:${key}`).not.toContain('{{');
      }
    }
  });
});

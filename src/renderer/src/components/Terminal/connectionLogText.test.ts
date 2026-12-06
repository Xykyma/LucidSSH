import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionLogEntry } from '@shared/ssh';
import { stubI18nBridge } from '@/i18n/test-bridge';

/**
 * Текст записи лога соединения на реальных словарях через initRendererI18n:
 * запись без параметров, запись с параметрами и префикс bastion (SSH-05).
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function entry(partial: Omit<ConnectionLogEntry, 'timestamp' | 'level'>): ConnectionLogEntry {
  return { timestamp: new Date().toISOString(), level: 'info', ...partial };
}

describe('formatLogEntry с реальными словарями', () => {
  it('запись без параметров, с параметрами и префикс bastion', async () => {
    stubI18nBridge('ru');
    const { initRendererI18n } = await import('@/i18n');
    const i18next = (await import('i18next')).default;
    const { formatLogEntry } = await import('./connectionLogText');
    await initRendererI18n();
    const t = i18next.t.bind(i18next);

    expect(formatLogEntry(t, entry({ messageKey: 'clog.hostkeyKnown' }))).toBe(
      'Отпечаток совпадает с сохранённым в known_hosts'
    );
    expect(
      formatLogEntry(t, entry({ messageKey: 'clog.tcpConnecting', params: { address: '10.0.0.1', port: 22 } }))
    ).toBe('Подключение к 10.0.0.1:22…');
    expect(
      formatLogEntry(
        t,
        entry({ messageKey: 'clog.tcpConnecting', params: { address: '10.0.0.1', port: 22 }, step: 'jump' })
      )
    ).toBe('Jump-хост · Подключение к 10.0.0.1:22…');
  });
});

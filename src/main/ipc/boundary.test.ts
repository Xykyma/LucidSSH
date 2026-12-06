import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { AppConfig } from '@shared/config';
import { DEFAULT_HOTKEYS } from '@shared/hotkeys';
import type { Host } from '@shared/hosts';
import type { Snippet } from '@shared/history';
import type { SubmitResult } from '@shared/guard';
import { IPC } from '@shared/ipc';

/**
 * Стенд каналов IPC (spec.md, `.scratch/ipc-boundary-invariants/`, ADR-0018).
 *
 * Регистрирует все 85 хендлеров Запрос/ответ через мок `ipcMain` и бьёт в них
 * по имени канала из `IPC`, с фальшивым `event` и сырыми `unknown`-аргументами —
 * как renderer. Хендлеры НЕ рефакторятся в именованные экспорты: шов теста —
 * канал, а не функция (см. «Решения», п.2 spec.md) — иначе тест проверял бы,
 * что проверка верна, а не что хендлер её вызывает.
 *
 * На стенде — параметрический тест сторожа отправителя по всем каналам без
 * списка исключений (п.1) и точечные тесты инвариантов границы 3–7. Инвариант
 * 2 (Страж) — предмет PR-2, здесь не проверяется.
 *
 * Одна тестовая программа: `vi.mock` поднимается только в файле, где написан,
 * поэтому весь стенд и все случаи — здесь, а не в общем хелпере.
 */

// --- Стенд: регистр хендлеров и путь к репозиторию (нужны внутри vi.mock,
// поэтому объявлены через vi.hoisted — обычные top-level const в фабрику не
// протекают). ---
const stand = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  repoRoot: ''
}));
// localesDir() (i18n, не мокается) резолвится от app.getAppPath() — используем
// настоящий корень репозитория, чтобы пункт 7 проверял NS_RE/LANG_RE и
// существование файлов на настоящих assets/locales, а не на моке.
stand.repoRoot = resolve(fileURLToPath(import.meta.url), '../../../..');

// --- electron: ipcMain складывает хендлеры в Map и бросает на повторной
// регистрации канала — как настоящий Electron (spec.md, «Границы»). ---
vi.mock('electron', () => {
  const register = (channel: string, fn: (...args: unknown[]) => unknown): void => {
    if (stand.handlers.has(channel)) {
      throw new Error(`Duplicate ipcMain registration for channel "${channel}"`);
    }
    stand.handlers.set(channel, fn);
  };
  return {
    ipcMain: {
      handle: vi.fn(register),
      on: vi.fn(register)
    },
    app: {
      getVersion: vi.fn(() => '0.0.0-test'),
      getAppPath: vi.fn(() => stand.repoRoot),
      isPackaged: false
    },
    shell: { openExternal: vi.fn() },
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    clipboard: { readText: vi.fn(), writeText: vi.fn() },
    Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) }
  };
});

vi.mock('../window/mainWindow', () => ({
  getMainWindow: vi.fn(),
  forceCloseWindow: vi.fn()
}));

// --- Делегаты — явными фабриками (spec.md, решение 3): keytar грузит нативный
// бинарь при require, автомок без фабрики импортировал бы оригинал. С
// фабриками нативные модули не грузятся вовсе — rebuild:test не нужен. ---

const configFixture = vi.hoisted(() => ({ cfg: undefined as unknown as AppConfig }));

vi.mock('../config/store', () => {
  const saveConfig = vi.fn();
  const loadConfig = vi.fn(() => configFixture.cfg);
  // Инвариант 5 (spec.md, «Границы — приняты намеренно») опирается на этот
  // порядок: мутатор над фикстурой → saveConfig(). Сеттер, бросивший на
  // диапазоне/типе, не доходит до записи. Если store.ts:51-56 поменяет
  // порядок — эту фабрику нужно поправить вместе с ним.
  const updateConfig = vi.fn((mutator: (cfg: AppConfig) => void) => {
    mutator(configFixture.cfg);
    saveConfig();
    return configFixture.cfg;
  });
  const resetConfig = vi.fn(() => configFixture.cfg);
  const isPortableBuild = vi.fn(() => false); // дефолт — установленная версия
  return { loadConfig, updateConfig, saveConfig, resetConfig, isPortableBuild };
});

vi.mock('../content/loader', () => ({
  loadCommandCatalog: vi.fn()
}));

vi.mock('../guard/manager', () => ({
  submitCommand: vi.fn(),
  submitRawInput: vi.fn(),
  confirmDangerousCommand: vi.fn(),
  cancelDangerousCommand: vi.fn()
}));

vi.mock('../history/repository', () => ({
  addHistoryNote: vi.fn(),
  clearHistory: vi.fn(),
  clearHistoryForHost: vi.fn(),
  deleteHistoryEntry: vi.fn(),
  eraseStoredOutput: vi.fn(),
  historyCountForHost: vi.fn(),
  listHistory: vi.fn(),
  listHistoryHosts: vi.fn(),
  totalHistoryCount: vi.fn()
}));

vi.mock('../history/snippets', () => ({
  createSnippet: vi.fn(),
  deleteSnippet: vi.fn(),
  findDuplicateSnippet: vi.fn(),
  getSnippet: vi.fn(),
  hostHasSnippets: vi.fn(),
  listSnippets: vi.fn(),
  reorderSnippets: vi.fn(),
  resolveHostSnippets: vi.fn(),
  updateSnippet: vi.fn()
}));

vi.mock('../hosts/dashboardMutes', () => ({
  addDismissedAlert: vi.fn(),
  listDismissedAlerts: vi.fn(),
  replaceDismissedAlerts: vi.fn()
}));

vi.mock('../hosts/exportImport', () => ({
  buildExport: vi.fn(),
  // instanceof в hosts.ts (catch-блоки hostsImportPick/hostsImportApply) —
  // настоящий класс, а не vi.fn (тикет 01, «Стенд»).
  ImportFormatError: class ImportFormatError extends Error {},
  importHosts: vi.fn(),
  previewImport: vi.fn()
}));

vi.mock('../hosts/externalImport', () => ({
  applyExternalImport: vi.fn()
}));

vi.mock('../hosts/keyFile', () => ({
  keyFileExists: vi.fn()
}));

vi.mock('../hosts/puttyDetect', () => ({
  countPuttySessions: vi.fn()
}));

vi.mock('../hosts/puttyImport', () => ({
  importPuttyPreview: vi.fn()
}));

vi.mock('../hosts/sshConfigImport', () => ({
  importSshConfigPreview: vi.fn()
}));

vi.mock('../hosts/winscpImport', () => ({
  importWinScpRegistryPreview: vi.fn(),
  importWinScpIniPreview: vi.fn()
}));

vi.mock('../keychain', () => ({
  setSecret: vi.fn(),
  getSecretForConnection: vi.fn(),
  hasSecret: vi.fn(),
  deleteSecret: vi.fn()
}));

vi.mock('../startup/profileIdentity', () => ({
  // Тикет 05: по умолчанию — установленная версия (profileId null);
  // portable-кейсы переопределяют через mockGetProfileId.mockReturnValue.
  getProfileId: vi.fn(() => null)
}));

vi.mock('../ssh/hostKeyDecision', () => ({
  applyHostKeyDecision: vi.fn()
}));

vi.mock('../ssh/keygen', () => ({
  applyPassphrase: vi.fn(),
  clearPendingDeployment: vi.fn(),
  findSshKeygen: vi.fn(),
  generateKeyPair: vi.fn()
}));

vi.mock('../ssh/knownHosts', () => ({
  listKnownHosts: vi.fn(),
  parseHostToken: vi.fn(),
  removeKnownHostLine: vi.fn(),
  sha256Fingerprint: vi.fn()
}));

vi.mock('../ssh/sessionManager', () => ({
  answerAuthPrompt: vi.fn(),
  connectHost: vi.fn(),
  connectQuickHost: vi.fn(),
  destroySession: vi.fn(),
  disconnectSession: vi.fn(),
  getSessionLog: vi.fn(),
  listSessions: vi.fn(),
  resizeSession: vi.fn(),
  sessionExists: vi.fn(),
  // Не вызываются легитимной проводкой (ADR-0008, пункт 2): единственный
  // законный вызывающий — guard/manager.ts. Здесь как vi.fn ради
  // «прямой записи в провод нет» в тестах ниже — реестр шпионов
  // (collectMockFns) подхватывает их программно.
  sendInput: vi.fn(),
  sendCommandLine: vi.fn()
}));

vi.mock('../ssh/testConnection', () => ({
  testConnection: vi.fn()
}));

vi.mock('../updates/updater', () => ({
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  getStatus: vi.fn(),
  installUpdate: vi.fn()
}));

vi.mock('../hosts/repository', () => ({
  listHosts: vi.fn(),
  getHost: vi.fn(),
  getHostCredential: vi.fn(),
  createHost: vi.fn(),
  updateHost: vi.fn(),
  deleteHost: vi.fn(),
  setHostCredentialId: vi.fn(),
  // Атомарность «ротация + поля» в hosts:update (тикет 05) — на стенде
  // транзакция выполняет колбэк, как настоящая.
  runInTransaction: vi.fn((fn: () => unknown) => fn()),
  reorderHosts: vi.fn(),
  findHostByAddressPort: vi.fn(),
  hostExists: vi.fn(),
  setProxyJumpHostId: vi.fn(),
  checkJumpHost: vi.fn(),
  listHostsReferencingProxyJump: vi.fn(),
  listGroups: vi.fn(),
  createGroup: vi.fn(),
  renameGroup: vi.fn(),
  setGroupCollapsed: vi.fn(),
  deleteGroup: vi.fn(),
  groupExists: vi.fn()
}));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn()
}));

// Не мокаются (spec.md, «Границы»): '../hosts/validate' (чистые валидаторы),
// './validate' (сторож — предмет теста), '../i18n' (пункт 7 проверяет
// настоящие NS_RE/LANG_RE, не мок), '@shared/*'.

// --- Импорты после моков ---
import * as electron from 'electron';
import * as mainWindowModule from '../window/mainWindow';
import * as configStoreModule from '../config/store';
import * as contentLoaderModule from '../content/loader';
import * as guardManagerModule from '../guard/manager';
import * as historyRepositoryModule from '../history/repository';
import * as historySnippetsModule from '../history/snippets';
import * as dashboardMutesModule from '../hosts/dashboardMutes';
import * as exportImportModule from '../hosts/exportImport';
import * as externalImportModule from '../hosts/externalImport';
import * as keyFileModule from '../hosts/keyFile';
import * as puttyDetectModule from '../hosts/puttyDetect';
import * as puttyImportModule from '../hosts/puttyImport';
import * as sshConfigImportModule from '../hosts/sshConfigImport';
import * as winscpImportModule from '../hosts/winscpImport';
import * as keychainModule from '../keychain';
import { SecretStoreUnavailableError } from '../keychain/errors';
import { SECRET_STORE_UNAVAILABLE } from '@shared/hosts';
import * as profileIdentityModule from '../startup/profileIdentity';
import * as hostKeyDecisionModule from '../ssh/hostKeyDecision';
import * as keygenModule from '../ssh/keygen';
import * as knownHostsModule from '../ssh/knownHosts';
import * as sessionManagerModule from '../ssh/sessionManager';
import * as testConnectionModule from '../ssh/testConnection';
import * as updaterModule from '../updates/updater';
import * as hostsRepositoryModule from '../hosts/repository';
import * as fsPromisesModule from 'node:fs/promises';

import { IpcValidationError } from './validate';
import { registerIpcHandlers } from './index';
import { registerHostIpcHandlers } from './hosts';
import { registerSessionIpcHandlers } from './sessions';
import { registerConfigIpcHandlers } from './config';
import { registerContentIpcHandlers } from './content';
import { registerHistoryIpcHandlers } from './history';
import { registerSecurityIpcHandlers } from './security';
import { registerUpdateIpcHandlers } from './updates';

// --- Регистрация — один раз, при инициализации модуля теста (не в beforeAll):
// it.each ниже читает список каналов на этапе сбора тестов, до первого
// beforeAll/beforeEach. Ровно как src/main/index.ts:43-50. ---
registerIpcHandlers();
registerHostIpcHandlers();
registerSessionIpcHandlers();
registerConfigIpcHandlers();
registerContentIpcHandlers();
registerHistoryIpcHandlers();
registerSecurityIpcHandlers();
registerUpdateIpcHandlers();

const NON_EVENT_CHANNELS: string[] = Object.values(IPC).filter(
  (channel) => !channel.startsWith('ev:')
);

// --- Фальшивое главное окно (образец — events.test.ts) ---
const mainFrame: object = {};
const mainWebContents = { mainFrame, send: vi.fn() };
const fakeMainWindow = {
  webContents: mainWebContents,
  minimize: vi.fn(),
  maximize: vi.fn(),
  unmaximize: vi.fn(),
  isMaximized: vi.fn(() => false),
  isDestroyed: vi.fn(() => false),
  close: vi.fn()
};

const mockGetMainWindow = vi.mocked(mainWindowModule.getMainWindow);

function mainEvent(): IpcMainInvokeEvent {
  return { sender: mainWebContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
}
function foreignEvent(): IpcMainInvokeEvent {
  return { sender: {}, senderFrame: {} } as unknown as IpcMainInvokeEvent;
}
function subframeEvent(): IpcMainInvokeEvent {
  return { sender: mainWebContents, senderFrame: {} } as unknown as IpcMainInvokeEvent;
}

/** Зовёт хендлер по имени канала — как renderer через preload. Нормализует
 *  синхронный throw и rejected promise (хендлеры бывают async) в одну форму. */
async function invoke(
  channel: string,
  event: IpcMainInvokeEvent,
  ...args: unknown[]
): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  const handler = stand.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for channel "${channel}"`);
  try {
    const value = await handler(event, ...args);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Перебирает экспорты замоканного модуля (и на глубину 1 — вложенные объекты
 *  вроде electron.ipcMain/app/shell/dialog/clipboard), собирая vi.fn-шпионы.
 *  Программно — иначе новый делегат выпадет из проверки «ни один не вызван»
 *  молча (тикет 01, пункт 1). */
function collectMockFns(value: unknown, depth: number, out: unknown[]): void {
  if (vi.isMockFunction(value)) {
    out.push(value);
    return;
  }
  if (depth > 0 && typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) collectMockFns(v, depth - 1, out);
  }
}

const MOCKED_MODULES: unknown[] = [
  electron,
  mainWindowModule,
  configStoreModule,
  contentLoaderModule,
  guardManagerModule,
  historyRepositoryModule,
  historySnippetsModule,
  dashboardMutesModule,
  exportImportModule,
  externalImportModule,
  keyFileModule,
  puttyDetectModule,
  puttyImportModule,
  sshConfigImportModule,
  winscpImportModule,
  keychainModule,
  profileIdentityModule,
  hostKeyDecisionModule,
  keygenModule,
  knownHostsModule,
  sessionManagerModule,
  testConnectionModule,
  updaterModule,
  hostsRepositoryModule,
  fsPromisesModule
];

/** Все шпионы делегатов/electron/fs, КРОМЕ getMainWindow — тот считается отдельно
 *  (сторож обязан позвать его ровно один раз, чтобы решить, что сторонний
 *  отправитель отклонён). */
function delegateSpies(): unknown[] {
  const out: unknown[] = [];
  for (const mod of MOCKED_MODULES) collectMockFns(mod, 2, out);
  return out.filter((fn) => fn !== mockGetMainWindow);
}

function createConfigFixture(): AppConfig {
  return {
    version: '0.0.0-test',
    language: 'ru',
    window: { width: 1280, height: 800, maximized: false },
    pendingKeyDeployments: [],
    ui: {
      expertMode: false,
      hints: {
        commandCatalog: true,
        outputTooltips: true,
        errorPanel: true,
        connectionDialog: true
      },
      theme: 'dark',
      notifications: { systemToasts: true, longCommandThresholdSec: 30 },
      dashboardVisible: true,
      catalogPanelOpen: true,
      leftPanelWidth: 220,
      rightPanelWidth: 320
    },
    terminal: {
      font: 'JetBrains Mono',
      fontSize: 13,
      opacity: 1,
      bell: 'off',
      brightBold: true,
      selectToCopy: false,
      rightClickPaste: false
    },
    connection: { autoreconnect: true, keepaliveIntervalSec: 30, connectTimeoutSec: 15 },
    guard: { globalEnabled: true },
    hotkeys: { ...DEFAULT_HOTKEYS },
    history: { enabled: true, saveOutput: false },
    shownCounts: {},
    updates: { autoCheck: true, source: '' },
    portableWarningAcknowledged: false
  };
}

function fakeHost(overrides: Partial<Host> = {}): Host {
  return {
    id: 1,
    name: 'srv1',
    address: '10.0.0.1',
    port: 22,
    username: 'root',
    authMethod: 'password',
    guardEnabled: true,
    historyEnabled: true,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

function fakeSnippet(overrides: Partial<Snippet> = {}): Snippet {
  return {
    id: 1,
    name: 'snip',
    command: 'ls',
    danger: false,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

function validHostInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'srv1',
    address: '10.0.0.1',
    port: 22,
    username: 'root',
    authMethod: 'password',
    guardEnabled: true,
    historyEnabled: true,
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetMainWindow.mockReturnValue(fakeMainWindow as unknown as BrowserWindow);
  configFixture.cfg = createConfigFixture();
  // Дефолтная идентичность секрета (NFR-05, тикет 04): любой id, прошедший
  // проверку существования, адресуется. Тесты точечно переопределяют.
  vi.mocked(hostsRepositoryModule.getHostCredential).mockImplementation((id: number) => ({
    hostId: id,
    credentialId: `cred-${id}`
  }));
  // Дефолт — установленная версия; portable-кейсы тикета 05 переопределяют
  // (mockReturnValue сбрасывался бы между тестами не полностью — держим тут).
  vi.mocked(profileIdentityModule.getProfileId).mockReturnValue(null);
  // Дефолт — не portable; portable-кейсы тикета 06 переопределяют.
  vi.mocked(configStoreModule.isPortableBuild).mockReturnValue(false);
});

describe('регистрация каналов', () => {
  it('множество каналов IPC без префикса ev: совпадает с множеством зарегистрированных — в обе стороны', () => {
    expect(new Set(stand.handlers.keys())).toEqual(new Set(NON_EVENT_CHANNELS));
    expect(stand.handlers.size).toBe(NON_EVENT_CHANNELS.length);
  });
});

describe('пункт 1 — сторож отправителя (параметрический тест по всем 85 каналам)', () => {
  // Без списка исключений (spec.md, решение 4): новый канал попадает под
  // проверку без правки теста.
  it.each(NON_EVENT_CHANNELS)(
    '%s: чужой sender — IpcValidationError, ни один делегат не вызван',
    async (channel) => {
      const result = await invoke(channel, foreignEvent());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect((result.error as IpcValidationError).message).toBe('IPC from unknown sender rejected');

      expect(mockGetMainWindow).toHaveBeenCalledTimes(1);
      for (const spy of delegateSpies()) {
        expect(spy).not.toHaveBeenCalled();
      }
    }
  );

  describe('hosts:list — обе ветки отказа + контроль легитимного вызова', () => {
    it('subframe — IPC from subframe rejected', async () => {
      const result = await invoke(IPC.hostsList, subframeEvent());
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect((result.error as IpcValidationError).message).toBe('IPC from subframe rejected');
    });

    it('окна нет (getMainWindow → null) — IPC from unknown sender rejected', async () => {
      mockGetMainWindow.mockReturnValue(null);
      const result = await invoke(IPC.hostsList, mainEvent());
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect((result.error as IpcValidationError).message).toBe('IPC from unknown sender rejected');
    });

    it('mainEvent — делегат вызван (стенд пропускает легитимный вызов)', async () => {
      const mockListHosts = vi.mocked(hostsRepositoryModule.listHosts);
      mockListHosts.mockReturnValue([]);
      const result = await invoke(IPC.hostsList, mainEvent());
      expect(result).toEqual({ ok: true, value: [] });
      expect(mockListHosts).toHaveBeenCalledTimes(1);
    });
  });

  // Проверка, что параметрический тест выше реально ловит регрессию: сторож,
  // переставленный ПОСЛЕ делегата, линтер ADR-0011 пропускает (spec.md,
  // «Дыра правила ESLint»), а этот тест должен покраснеть.
  //
  // Проверено вручную (не в CI): в src/main/ipc/hosts.ts, hostDelete, порядок
  // временно менялся на
  //   const id = validateId(rawId, 'hostId');
  //   assertSenderIsMainWindow(event);
  // — кейс `hosts:delete` из it.each выше падал с сообщением об ошибке
  // валидатора id на undefined вместо «IPC from unknown sender rejected» (и
  // repo.getHost/deleteHost получали вызов до отказа). Правка возвращена.
});

describe('clipboard:read', () => {
  it('возвращает обычный текст без изменений', async () => {
    vi.mocked(electron.clipboard.readText).mockResolvedValueOnce('текст\nбуфера');

    expect(await invoke(IPC.clipboardRead, mainEvent())).toEqual({
      ok: true, value: 'текст\nбуфера'
    });
  });

  it('дожидается текста и обрезает его до миллиона символов', async () => {
    const text = 'я'.repeat(1_000_000);
    vi.mocked(electron.clipboard.readText).mockResolvedValueOnce(`${text}лишнее`);

    const result = await invoke(IPC.clipboardRead, mainEvent());

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value === text).toBe(true);
  });

  it('заменяет отказ Clipboard API безопасной ошибкой до журналирования Electron', async () => {
    vi.mocked(electron.clipboard.readText).mockRejectedValueOnce(
      new Error('synthetic clipboard contents', { cause: new Error('nested synthetic data') })
    );

    const result = await invoke(IPC.clipboardRead, mainEvent());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toHaveProperty('message', 'Clipboard read failed');
    expect(result.error).not.toHaveProperty('cause');
  });
});

describe('clipboard:write', () => {
  it('отклоняет чужого отправителя до записи даже с допустимым текстом', async () => {
    const result = await invoke(IPC.clipboardWrite, foreignEvent(), 'пример');

    expect(result).toEqual({ ok: false, error: expect.any(IpcValidationError) });
    expect(electron.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('передаёт в буфер текст допустимой длины', async () => {
    const text = 'x'.repeat(1_000_000);
    const write = vi.mocked(electron.clipboard.writeText).mockResolvedValueOnce(undefined);

    expect(await invoke(IPC.clipboardWrite, mainEvent(), text)).toEqual({
      ok: true, value: undefined
    });
    expect(write.mock.calls[0]?.[0] === text).toBe(true);
  });

  it.each([
    { reason: 'не строка', value: { text: 'пример' } },
    { reason: 'длиннее миллиона символов', value: 'x'.repeat(1_000_001) }
  ])('не обращается к буферу, если аргумент $reason', async ({ value }) => {
    expect(await invoke(IPC.clipboardWrite, mainEvent(), value)).toEqual({
      ok: true, value: undefined
    });
    expect(electron.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('обрабатывает отказ ОС, не выводя содержимое буфера', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.mocked(electron.clipboard.writeText).mockRejectedValueOnce(new Error('секретный текст'));

      expect(await invoke(IPC.clipboardWrite, mainEvent(), 'секретный текст')).toEqual({
        ok: true, value: undefined
      });
      expect(warning.mock.calls).toEqual([['Clipboard write failed']]);
    } finally {
      warning.mockRestore();
    }
  });
});

describe('host form edit menu — узкий канал без кода, ролей и содержимого поля', () => {
  it.each([undefined, null, 0, 1, 'true', {}, []].map((value) => ({ value })))(
    'отклоняет canCopy=$value до открытия меню',
    async ({ value }) => {
      const result = await invoke(IPC.hostFormMenuShow, mainEvent(), value);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect(electron.Menu.buildFromTemplate).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])('canCopy=%s влияет только на нативный Copy', async (canCopy) => {
    const result = await invoke(IPC.hostFormMenuShow, mainEvent(), canCopy);
    expect(result).toEqual({ ok: true, value: undefined });
    expect(electron.Menu.buildFromTemplate).toHaveBeenCalledWith([
      expect.objectContaining({ role: 'copy', enabled: canCopy }),
      expect.objectContaining({ role: 'paste' })
    ]);
    const menu = vi.mocked(electron.Menu.buildFromTemplate).mock.results.at(-1)!.value;
    expect(menu.popup).toHaveBeenCalledWith({ window: fakeMainWindow });
  });

  it('отклоняет запрос из subframe до открытия меню', async () => {
    const result = await invoke(IPC.hostFormMenuShow, subframeEvent(), true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(IpcValidationError);
    expect(electron.Menu.buildFromTemplate).not.toHaveBeenCalled();
  });

  it('не открывает меню у уже уничтоженного окна', async () => {
    fakeMainWindow.isDestroyed.mockReturnValueOnce(true);
    expect(await invoke(IPC.hostFormMenuShow, mainEvent(), false)).toEqual({ ok: true, value: undefined });
    expect(electron.Menu.buildFromTemplate).not.toHaveBeenCalled();
  });
});

// NFR-05 (тикет 06): AppInfo сообщает portable-признаки, не раскрывая путь,
// profileId или credentialId; portable-warning:confirm подтверждает только
// предупреждение текущего portable-профиля.
describe('пункт 6 — portable-предупреждение (AppInfo + portable-warning:confirm)', () => {
  const mockIsPortableBuild = vi.mocked(configStoreModule.isPortableBuild);
  const mockSaveConfig = vi.mocked(configStoreModule.saveConfig);

  it('app:get-info — установленная версия: portable и portableWarningRequired false', async () => {
    const result = await invoke(IPC.appGetInfo, mainEvent());

    expect(result).toEqual({
      ok: true,
      value: { version: '0.0.0-test', language: 'ru', portable: false, portableWarningRequired: false }
    });
  });

  it('app:get-info — portable без отметки: required true; с отметкой — false; путь/ID не раскрываются', async () => {
    mockIsPortableBuild.mockReturnValue(true);

    const required = await invoke(IPC.appGetInfo, mainEvent());
    expect(required).toEqual({
      ok: true,
      value: { version: '0.0.0-test', language: 'ru', portable: true, portableWarningRequired: true }
    });

    configFixture.cfg.portableWarningAcknowledged = true;
    const acked = await invoke(IPC.appGetInfo, mainEvent());
    expect(acked).toEqual({
      ok: true,
      value: { version: '0.0.0-test', language: 'ru', portable: true, portableWarningRequired: false }
    });
  });

  it('portable-warning:confirm — установленная версия: no-op, запись не вызывается', async () => {
    const result = await invoke(IPC.portableWarningConfirm, mainEvent());

    expect(result).toEqual({ ok: true, value: undefined });
    expect(mockSaveConfig).not.toHaveBeenCalled();
    expect(configFixture.cfg.portableWarningAcknowledged).toBe(false);
  });

  it('portable-warning:confirm — portable: отметка выставлена и сохранена', async () => {
    mockIsPortableBuild.mockReturnValue(true);

    const result = await invoke(IPC.portableWarningConfirm, mainEvent());

    expect(result).toEqual({ ok: true, value: undefined });
    expect(configFixture.cfg.portableWarningAcknowledged).toBe(true);
    expect(mockSaveConfig).toHaveBeenCalledTimes(1);
  });

  it('portable-warning:confirm — повторный вызов безопасен: записи нет', async () => {
    mockIsPortableBuild.mockReturnValue(true);
    configFixture.cfg.portableWarningAcknowledged = true;

    const result = await invoke(IPC.portableWarningConfirm, mainEvent());

    expect(result).toEqual({ ok: true, value: undefined });
    expect(mockSaveConfig).not.toHaveBeenCalled();
  });

  it('portable-warning:confirm — ошибка записи: отметка не принята, повторный успешный вызов работает', async () => {
    mockIsPortableBuild.mockReturnValue(true);
    mockSaveConfig.mockImplementationOnce(() => {
      throw new Error('EACCES');
    });

    const failed = await invoke(IPC.portableWarningConfirm, mainEvent());
    expect(failed.ok).toBe(false);
    expect(configFixture.cfg.portableWarningAcknowledged).toBe(false); // не принято

    const retried = await invoke(IPC.portableWarningConfirm, mainEvent());
    expect(retried).toEqual({ ok: true, value: undefined });
    expect(configFixture.cfg.portableWarningAcknowledged).toBe(true);
    expect(mockSaveConfig).toHaveBeenCalledTimes(2);
  });
});

describe('пункт 2 — каналы Стража доходят до guard/manager, не до провода', () => {
  const mockSessionExists = vi.mocked(sessionManagerModule.sessionExists);
  const mockSendInput = vi.mocked(sessionManagerModule.sendInput);
  const mockSendCommandLine = vi.mocked(sessionManagerModule.sendCommandLine);
  const mockSubmitCommand = vi.mocked(guardManagerModule.submitCommand);
  const mockSubmitRawInput = vi.mocked(guardManagerModule.submitRawInput);
  const mockConfirmDangerousCommand = vi.mocked(guardManagerModule.confirmDangerousCommand);
  const mockCancelDangerousCommand = vi.mocked(guardManagerModule.cancelDangerousCommand);

  const SESSION_ID = '11111111-1111-1111-1111-111111111111';
  const SUBMIT_RESULT: SubmitResult = { status: 'sent' };

  beforeEach(() => {
    mockSessionExists.mockReturnValue(true);
  });

  it('guard:submit — submitCommand вызван ровно с (sessionId, command), провод не тронут', async () => {
    mockSubmitCommand.mockReturnValue(SUBMIT_RESULT);

    const result = await invoke(IPC.guardSubmit, mainEvent(), SESSION_ID, 'rm -rf /');

    expect(result).toEqual({ ok: true, value: SUBMIT_RESULT });
    expect(mockSubmitCommand).toHaveBeenCalledTimes(1);
    expect(mockSubmitCommand).toHaveBeenCalledWith(SESSION_ID, 'rm -rf /');
    expect(mockSendInput).not.toHaveBeenCalled();
    expect(mockSendCommandLine).not.toHaveBeenCalled();
  });

  it('session:send-input — submitRawInput вызван с (sessionId, data), провод не тронут', async () => {
    mockSubmitRawInput.mockReturnValue(SUBMIT_RESULT);

    const result = await invoke(IPC.sessionSendInput, mainEvent(), SESSION_ID, 'ls\n');

    expect(result).toEqual({ ok: true, value: SUBMIT_RESULT });
    expect(mockSubmitRawInput).toHaveBeenCalledTimes(1);
    expect(mockSubmitRawInput).toHaveBeenCalledWith(SESSION_ID, 'ls\n');
    expect(mockSendInput).not.toHaveBeenCalled();
    expect(mockSendCommandLine).not.toHaveBeenCalled();
  });

  it('guard:confirm — confirmDangerousCommand вызван, провод не тронут', async () => {
    mockConfirmDangerousCommand.mockReturnValue(true);
    const requestId = '22222222-2222-2222-2222-222222222222';

    const result = await invoke(IPC.guardConfirm, mainEvent(), requestId, 'file.txt');

    expect(result).toEqual({ ok: true, value: { allowed: true } });
    expect(mockConfirmDangerousCommand).toHaveBeenCalledWith(requestId, 'file.txt');
    expect(mockSendInput).not.toHaveBeenCalled();
    expect(mockSendCommandLine).not.toHaveBeenCalled();
  });

  it('guard:cancel — cancelDangerousCommand вызван, провод не тронут', async () => {
    const requestId = '33333333-3333-3333-3333-333333333333';

    const result = await invoke(IPC.guardCancel, mainEvent(), requestId);

    expect(result).toEqual({ ok: true, value: undefined });
    expect(mockCancelDangerousCommand).toHaveBeenCalledWith(requestId);
    expect(mockSendInput).not.toHaveBeenCalled();
    expect(mockSendCommandLine).not.toHaveBeenCalled();
  });
});

describe('пункт 3 — hostDelete без force не удаляет', () => {
  const mockListDependents = vi.mocked(hostsRepositoryModule.listHostsReferencingProxyJump);
  const mockGetHost = vi.mocked(hostsRepositoryModule.getHost);
  const mockDeleteHost = vi.mocked(hostsRepositoryModule.deleteHost);
  const mockDeleteSecret = vi.mocked(keychainModule.deleteSecret);
  const mockClearPendingDeployment = vi.mocked(keygenModule.clearPendingDeployment);

  beforeEach(() => {
    mockGetHost.mockReturnValue(fakeHost());
  });

  it.each([undefined, 'true', 1, {}])(
    'зависимые хосты есть, force=%p (не литерал true) — не удаляет, возвращает dependents',
    async (rawForce) => {
      const dependent = fakeHost({ id: 2, name: 'dependent' });
      mockListDependents.mockReturnValue([dependent]);

      const result = await invoke(IPC.hostDelete, mainEvent(), 1, rawForce);

      expect(result).toEqual({ ok: true, value: { deleted: false, dependents: [dependent] } });
      expect(mockDeleteHost).not.toHaveBeenCalled();
      expect(mockDeleteSecret).not.toHaveBeenCalled();
      expect(mockClearPendingDeployment).not.toHaveBeenCalled();
    }
  );

  it('force===true при зависимых — удаляет (контроль)', async () => {
    mockListDependents.mockReturnValue([fakeHost({ id: 2 })]);

    const result = await invoke(IPC.hostDelete, mainEvent(), 1, true);

    expect(result).toEqual({ ok: true, value: { deleted: true } });
    expect(mockDeleteHost).toHaveBeenCalledWith(1);
    expect(mockDeleteSecret).toHaveBeenCalledWith({ hostId: 1, credentialId: 'cred-1' });
  });
});

describe('пункт 4 — сортировка только в пределах одной группы/скоупа', () => {
  describe('hosts:reorder', () => {
    const mockGetHost = vi.mocked(hostsRepositoryModule.getHost);
    const mockReorderHosts = vi.mocked(hostsRepositoryModule.reorderHosts);

    it('id из разных групп (включая null против числа) — отказ, reorderHosts не вызван', async () => {
      mockGetHost.mockImplementation((id: number) =>
        id === 1 ? fakeHost({ id: 1, groupId: undefined }) : fakeHost({ id: 2, groupId: 5 })
      );

      const result = await invoke(IPC.hostsReorder, mainEvent(), [1, 2]);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect(mockReorderHosts).not.toHaveBeenCalled();
    });

    it('один id не найден — отказ, reorderHosts не вызван', async () => {
      mockGetHost.mockImplementation((id: number) => (id === 1 ? fakeHost({ id: 1 }) : null));

      const result = await invoke(IPC.hostsReorder, mainEvent(), [1, 2]);

      expect(result.ok).toBe(false);
      expect(mockReorderHosts).not.toHaveBeenCalled();
    });

    it('одна группа — reorderHosts вызван с id в переданном порядке (контроль)', async () => {
      mockGetHost.mockImplementation((id: number) => fakeHost({ id, groupId: 5 }));

      const result = await invoke(IPC.hostsReorder, mainEvent(), [2, 1]);

      expect(result).toEqual({ ok: true, value: undefined });
      expect(mockReorderHosts).toHaveBeenCalledWith([2, 1]);
    });
  });

  describe('snippets:reorder', () => {
    const mockGetSnippet = vi.mocked(historySnippetsModule.getSnippet);
    const mockReorderSnippets = vi.mocked(historySnippetsModule.reorderSnippets);

    it('сниппеты с hostId null и 5 — отказ, reorderSnippets не вызван', async () => {
      mockGetSnippet.mockImplementation((id: number) =>
        id === 1 ? fakeSnippet({ id: 1, hostId: undefined }) : fakeSnippet({ id: 2, hostId: 5 })
      );

      const result = await invoke(IPC.snippetsReorder, mainEvent(), [1, 2]);

      expect(result.ok).toBe(false);
      expect(mockReorderSnippets).not.toHaveBeenCalled();
    });

    it('несуществующий id — отказ, reorderSnippets не вызван', async () => {
      mockGetSnippet.mockImplementation((id: number) => (id === 1 ? fakeSnippet({ id: 1 }) : null));

      const result = await invoke(IPC.snippetsReorder, mainEvent(), [1, 2]);

      expect(result.ok).toBe(false);
      expect(mockReorderSnippets).not.toHaveBeenCalled();
    });

    it('один скоуп (hostId=5) — reorderSnippets вызван с id в переданном порядке (контроль)', async () => {
      mockGetSnippet.mockImplementation((id: number) => fakeSnippet({ id, hostId: 5 }));

      const result = await invoke(IPC.snippetsReorder, mainEvent(), [2, 1]);

      expect(result).toEqual({ ok: true, value: undefined });
      expect(mockReorderSnippets).toHaveBeenCalledWith([2, 1]);
    });
  });
});

describe('пункт 5 — allow-list configUpdate', () => {
  const mockSaveConfig = vi.mocked(configStoreModule.saveConfig);

  it.each(['foo', 'language', 'pendingKeyDeployments', 'updates.source', 42, null])(
    'путь %p — не в allow-list, отказ, saveConfig не вызван',
    async (rawPath) => {
      const result = await invoke(IPC.configUpdate, mainEvent(), rawPath, 14);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect((result.error as IpcValidationError).message).toBe('path: unknown setting');
      expect(mockSaveConfig).not.toHaveBeenCalled();
    }
  );

  // Живой дефект (spec.md): `rawPath in WRITABLE` смотрит цепочку прототипа.
  // До fix (config.ts:82, `in` → `Object.hasOwn`) эти четыре ключа наследуются
  // от Object.prototype как ФУНКЦИИ — allow-list их пропускает, сеттер
  // вызывается как WRITABLE[key](value, cfg) (т.е. Object.prototype.toString и
  // т.п. с левым this), ничего не мутирует, не бросает — и updateConfig всё
  // равно доходит до saveConfig(). Эти четыре кейса КРАСНЫЕ до fix.
  it.each(['toString', 'constructor', 'hasOwnProperty', 'valueOf'])(
    'ключ прототипа %p — отказ IpcValidationError, saveConfig не вызван (красный до fix)',
    async (rawPath) => {
      const result = await invoke(IPC.configUpdate, mainEvent(), rawPath, 14);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect((result.error as IpcValidationError).message).toBe('path: unknown setting');
      expect(mockSaveConfig).not.toHaveBeenCalled();
    }
  );

  // `__proto__` — не собственное свойство и не функция: тот же WRITABLE[key]
  // возвращает Object.prototype, вызов `setter(...)` бросает TypeError ДО
  // saveConfig(). До fix — некатегоризированная ошибка, не IpcValidationError:
  // тоже красный кейс.
  it('__proto__ — отказ IpcValidationError, saveConfig не вызван (красный до fix)', async () => {
    const result = await invoke(IPC.configUpdate, mainEvent(), '__proto__', 14);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(IpcValidationError);
    expect((result.error as IpcValidationError).message).toBe('path: unknown setting');
    expect(mockSaveConfig).not.toHaveBeenCalled();
  });

  it('значение вне диапазона (terminal.fontSize=100) — отказ, saveConfig не вызван', async () => {
    const result = await invoke(IPC.configUpdate, mainEvent(), 'terminal.fontSize', 100);
    expect(result.ok).toBe(false);
    expect(mockSaveConfig).not.toHaveBeenCalled();
  });

  it('значение не того типа (ui.expertMode="yes") — отказ, saveConfig не вызван', async () => {
    const result = await invoke(IPC.configUpdate, mainEvent(), 'ui.expertMode', 'yes');
    expect(result.ok).toBe(false);
    expect(mockSaveConfig).not.toHaveBeenCalled();
  });

  it('valid path/value (terminal.fontSize=14) — saveConfig вызван, ответ содержит новое значение (контроль)', async () => {
    const result = await invoke(IPC.configUpdate, mainEvent(), 'terminal.fontSize', 14);

    expect(mockSaveConfig).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.value as { terminal: { fontSize: number } }).terminal.fontSize).toBe(14);
  });
});

describe('HIST-09 — history.saveOutput: allow-list и стирание вывода при выключении', () => {
  const mockErase = vi.mocked(historyRepositoryModule.eraseStoredOutput);
  const mockSaveConfig = vi.mocked(configStoreModule.saveConfig);

  it.each(['yes', 1, null, undefined])(
    'значение %p не boolean — отказ, saveConfig и стирание не вызваны',
    async (value) => {
      const result = await invoke(IPC.configUpdate, mainEvent(), 'history.saveOutput', value);

      expect(result.ok).toBe(false);
      expect(mockSaveConfig).not.toHaveBeenCalled();
      expect(mockErase).not.toHaveBeenCalled();
    }
  );

  it('false → true — настройка записана, вывод не стирается', async () => {
    const result = await invoke(IPC.configUpdate, mainEvent(), 'history.saveOutput', true);

    expect(result.ok).toBe(true);
    expect(configFixture.cfg.history.saveOutput).toBe(true);
    expect(mockErase).not.toHaveBeenCalled();
  });

  it('true → false — настройка записана, весь сохранённый вывод стёрт (один раз)', async () => {
    configFixture.cfg.history.saveOutput = true;

    const result = await invoke(IPC.configUpdate, mainEvent(), 'history.saveOutput', false);

    expect(result.ok).toBe(true);
    expect(configFixture.cfg.history.saveOutput).toBe(false);
    expect(mockErase).toHaveBeenCalledTimes(1);
  });

  it('false → false — стирать нечего, вызова нет', async () => {
    await invoke(IPC.configUpdate, mainEvent(), 'history.saveOutput', false);

    expect(mockErase).not.toHaveBeenCalled();
  });

  it('сброс до заводских (SET-08) при включённой настройке стирает вывод', async () => {
    configFixture.cfg.history.saveOutput = true;
    vi.mocked(configStoreModule.resetConfig).mockImplementationOnce(() => {
      configFixture.cfg = createConfigFixture();
      return configFixture.cfg;
    });

    const result = await invoke(IPC.configReset, mainEvent());

    expect(result.ok).toBe(true);
    expect(mockErase).toHaveBeenCalledTimes(1);
  });

  it('сброс до заводских при выключенной настройке — без стирания', async () => {
    await invoke(IPC.configReset, mainEvent());

    expect(mockErase).not.toHaveBeenCalled();
  });

  it('каналы удаления истории доходят до репозитория, где очищаются копии (HIST-08)', async () => {
    await invoke(IPC.historyClear, mainEvent());
    await invoke(IPC.historyClearForHost, mainEvent(), 3);
    await invoke(IPC.historyDelete, mainEvent(), 5);

    expect(historyRepositoryModule.clearHistory).toHaveBeenCalledTimes(1);
    expect(historyRepositoryModule.clearHistoryForHost).toHaveBeenCalledWith(3);
    expect(historyRepositoryModule.deleteHistoryEntry).toHaveBeenCalledWith(5);
  });
});

describe('пункт 6 — hostCreate/hostUpdate не пишут при отказе', () => {
  const mockGroupExists = vi.mocked(hostsRepositoryModule.groupExists);
  const mockCheckJumpHost = vi.mocked(hostsRepositoryModule.checkJumpHost);
  const mockGetHost = vi.mocked(hostsRepositoryModule.getHost);
  const mockCreateHost = vi.mocked(hostsRepositoryModule.createHost);
  const mockUpdateHost = vi.mocked(hostsRepositoryModule.updateHost);
  const mockSetSecret = vi.mocked(keychainModule.setSecret);

  describe('hosts:create', () => {
    it('groupId несуществующей группы — отказ, createHost/setSecret не вызваны', async () => {
      mockGroupExists.mockReturnValue(false);

      const result = await invoke(
        IPC.hostCreate,
        mainEvent(),
        validHostInput({ groupId: 5 }),
        'secret'
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect((result.error as IpcValidationError).message).toBe('groupId: group not found');
      expect(mockCreateHost).not.toHaveBeenCalled();
      expect(mockSetSecret).not.toHaveBeenCalled();
    });

    it('proxyJumpHostId — checkJumpHost отклоняет — IpcValidationError, createHost/setSecret не вызваны', async () => {
      mockCheckJumpHost.mockReturnValue('self');

      const result = await invoke(
        IPC.hostCreate,
        mainEvent(),
        validHostInput({ proxyJumpHostId: 3 }),
        undefined
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(IpcValidationError);
      expect((result.error as IpcValidationError).message).toBe('proxyJumpHostId: self');
      expect(mockCreateHost).not.toHaveBeenCalled();
      expect(mockSetSecret).not.toHaveBeenCalled();
    });

    it('валидный ввод с секретом — createHost, затем setSecret(идентичность, secret) (контроль)', async () => {
      mockCreateHost.mockReturnValue(42);

      const result = await invoke(IPC.hostCreate, mainEvent(), validHostInput(), 's3cr3t');

      expect(result).toEqual({ ok: true, value: { id: 42 } });
      expect(mockCreateHost).toHaveBeenCalledTimes(1);
      expect(mockSetSecret).toHaveBeenCalledWith({ hostId: 42, credentialId: 'cred-42' }, 's3cr3t');
    });
  });

  describe('hosts:create — keychain недоступен', () => {
    const mockDeleteHost = vi.mocked(hostsRepositoryModule.deleteHost);

    it('setSecret падает — канал отклоняется, созданная строка удалена', async () => {
      mockCreateHost.mockReturnValue(42);
      mockSetSecret.mockRejectedValueOnce(new Error('no keychain'));

      const result = await invoke(IPC.hostCreate, mainEvent(), validHostInput(), 's3cr3t');

      expect(result.ok).toBe(false);
      expect(mockDeleteHost).toHaveBeenCalledWith(42);
    });

    it('падение, затем успех — в базе ровно один хост', async () => {
      const db = new Set<number>();
      let nextId = 1;
      // Once, не постоянные: beforeEach чистит только историю вызовов, не реализации.
      const create = (): number => {
        db.add(nextId);
        return nextId++;
      };
      mockCreateHost.mockImplementationOnce(create).mockImplementationOnce(create);
      mockDeleteHost.mockImplementationOnce((id: number) => {
        db.delete(id);
      });
      mockSetSecret.mockRejectedValueOnce(new Error('no keychain'));

      const first = await invoke(IPC.hostCreate, mainEvent(), validHostInput(), 's3cr3t');
      const second = await invoke(IPC.hostCreate, mainEvent(), validHostInput(), 's3cr3t');

      expect(first.ok).toBe(false);
      expect(second.ok).toBe(true);
      expect([...db]).toEqual([2]);
      expect(mockSetSecret).toHaveBeenLastCalledWith({ hostId: 2, credentialId: 'cred-2' }, 's3cr3t');
    });
  });

  describe('hosts:update', () => {
    it('смена authMethod, setSecret падает — updateHost не вызван, строка прежняя', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7, authMethod: 'key', keyPath: 'C:\\k\\id' }));
      mockSetSecret.mockRejectedValueOnce(new Error('no keychain'));

      const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(), 'newpass');

      expect(result.ok).toBe(false);
      expect(mockUpdateHost).not.toHaveBeenCalled();
    });

    it('хост не найден — отказ, updateHost/setSecret не вызваны', async () => {
      mockGetHost.mockReturnValue(null);

      const result = await invoke(IPC.hostUpdate, mainEvent(), 1, validHostInput(), undefined);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect((result.error as IpcValidationError).message).toBe('hostId: not found');
      expect(mockUpdateHost).not.toHaveBeenCalled();
      expect(mockSetSecret).not.toHaveBeenCalled();
    });

    it('groupId несуществующей группы — отказ, updateHost/setSecret не вызваны', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 1 }));
      mockGroupExists.mockReturnValue(false);

      const result = await invoke(
        IPC.hostUpdate,
        mainEvent(),
        1,
        validHostInput({ groupId: 5 }),
        undefined
      );

      expect(result.ok).toBe(false);
      expect(mockUpdateHost).not.toHaveBeenCalled();
      expect(mockSetSecret).not.toHaveBeenCalled();
    });

    it('checkJumpHost отклоняет — IpcValidationError, checkJumpHost получил id хоста вторым аргументом, updateHost/setSecret не вызваны', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));
      mockCheckJumpHost.mockReturnValue('chain');

      const result = await invoke(
        IPC.hostUpdate,
        mainEvent(),
        7,
        validHostInput({ proxyJumpHostId: 3 }),
        undefined
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect((result.error as IpcValidationError).message).toBe('proxyJumpHostId: chain');
      expect(mockCheckJumpHost).toHaveBeenCalledWith(3, 7);
      expect(mockUpdateHost).not.toHaveBeenCalled();
      expect(mockSetSecret).not.toHaveBeenCalled();
    });

    it('валидный ввод с секретом — updateHost, затем setSecret(идентичность, secret) (контроль)', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));

      const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(), 's3cr3t');

      expect(result).toEqual({ ok: true, value: undefined });
      expect(mockUpdateHost).toHaveBeenCalledTimes(1);
      expect(mockSetSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' }, 's3cr3t');
    });
  });
});

describe('сохранённый секрет используется только для того, для чего сохранён (SEC-01)', () => {
  const mockGetHost = vi.mocked(hostsRepositoryModule.getHost);
  const mockSetSecret = vi.mocked(keychainModule.setSecret);
  const mockDeleteSecret = vi.mocked(keychainModule.deleteSecret);
  const mockGetSecret = vi.mocked(keychainModule.getSecretForConnection);
  const mockTest = vi.mocked(testConnectionModule.testConnection);

  describe('hosts:update — смена метода аутентификации', () => {
    it('key → password без нового секрета — passphrase удалён, setSecret не вызван', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7, authMethod: 'key', keyPath: 'C:\\k\\id' }));

      const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(), undefined);

      expect(result.ok).toBe(true);
      expect(mockDeleteSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' });
      expect(mockSetSecret).not.toHaveBeenCalled();
    });

    it('password → key без нового секрета — пароль удалён', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));

      const result = await invoke(
        IPC.hostUpdate,
        mainEvent(),
        7,
        validHostInput({ authMethod: 'key', keyPath: 'C:\\k\\id' }),
        undefined
      );

      expect(result.ok).toBe(true);
      expect(mockDeleteSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' });
    });

    it('смена метода с новым секретом — секрет перезаписан, не удалён (контроль)', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7, authMethod: 'key', keyPath: 'C:\\k\\id' }));

      await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(), 'newpass');

      expect(mockSetSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' }, 'newpass');
      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });

    it('метод не менялся, секрета нет — сохранённый не тронут (контроль)', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));

      await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(), undefined);

      expect(mockDeleteSecret).not.toHaveBeenCalled();
      expect(mockSetSecret).not.toHaveBeenCalled();
    });
  });

  describe('session:testConnection — сохранённый секрет только для той же записи хоста', () => {
    const stored = fakeHost({ id: 7 });

    it('ввод совпадает с записью хоста — секрет из keychain передан в testConnection (контроль)', async () => {
      mockGetHost.mockReturnValue(stored);
      mockGetSecret.mockResolvedValue('stored');

      await invoke(IPC.sessionTestConnection, mainEvent(), validHostInput(), undefined, 7);

      expect(mockTest).toHaveBeenCalledWith(expect.anything(), 'stored', 7);
    });

    it.each([
      ['address', { address: 'evil.example' }],
      ['port', { port: 2222 }],
      ['username', { username: 'admin' }],
      ['authMethod', { authMethod: 'key', keyPath: 'C:\\k\\id' }],
      ['proxyJumpHostId', { proxyJumpHostId: 3 }]
    ])('%s отличается — keychain не читается, testConnection без секрета', async (_f, patch) => {
      mockGetHost.mockReturnValue(stored);
      mockGetSecret.mockResolvedValue('stored');

      await invoke(IPC.sessionTestConnection, mainEvent(), validHostInput(patch), undefined, 7);

      expect(mockGetSecret).not.toHaveBeenCalled();
      expect(mockTest).toHaveBeenCalledWith(expect.anything(), undefined, 7);
    });

    it('keyPath отличается у key-хоста — keychain не читается', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7, authMethod: 'key', keyPath: 'C:\\k\\id' }));

      await invoke(
        IPC.sessionTestConnection,
        mainEvent(),
        validHostInput({ authMethod: 'key', keyPath: 'C:\\k\\other' }),
        undefined,
        7
      );

      expect(mockGetSecret).not.toHaveBeenCalled();
    });

    it('хост не найден — keychain не читается', async () => {
      mockGetHost.mockReturnValue(null);

      await invoke(IPC.sessionTestConnection, mainEvent(), validHostInput(), undefined, 7);

      expect(mockGetSecret).not.toHaveBeenCalled();
    });

    it('новый секрет из формы — используется он, keychain не читается (контроль)', async () => {
      mockGetHost.mockReturnValue(stored);

      await invoke(
        IPC.sessionTestConnection,
        mainEvent(),
        validHostInput({ address: 'other.example' }),
        'fresh',
        7
      );

      expect(mockGetSecret).not.toHaveBeenCalled();
      expect(mockTest).toHaveBeenCalledWith(expect.anything(), 'fresh', 7);
    });
  });
});

describe('смена SSH-назначения и сохранённый секрет (тикет 05)', () => {
  const mockGetHost = vi.mocked(hostsRepositoryModule.getHost);
  const mockUpdateHost = vi.mocked(hostsRepositoryModule.updateHost);
  const mockSetHostCredentialId = vi.mocked(hostsRepositoryModule.setHostCredentialId);
  const mockSetSecret = vi.mocked(keychainModule.setSecret);
  const mockDeleteSecret = vi.mocked(keychainModule.deleteSecret);
  const mockGetProfileId = vi.mocked(profileIdentityModule.getProfileId);

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  // Каждое поле назначения: заплатка к валидному вводу меняет ровно его.
  const DESTINATION_FIELDS: Array<[string, Record<string, unknown>, Partial<Host>]> = [
    ['address', { address: '10.0.0.2' }, {}],
    ['port', { port: 2222 }, {}],
    ['username', { username: 'admin' }, {}],
    ['authMethod', { authMethod: 'key', keyPath: 'C:\\keys\\id' }, {}],
    ['keyPath', { authMethod: 'key', keyPath: 'C:\\keys\\other' }, { authMethod: 'key', keyPath: 'C:\\keys\\id' }]
  ];

  const portable = (): void => {
    mockGetProfileId.mockReturnValue('profile-1');
  };

  describe('установленная версия (profileId null)', () => {
    it.each(DESTINATION_FIELDS)(
      'смена %s без нового секрета — прежний удалён до updateHost, идентичность прежняя',
      async (_field, patch, hostPatch) => {
        mockGetHost.mockReturnValue(fakeHost({ id: 7, ...hostPatch }));

        const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(patch), undefined);

        expect(result.ok).toBe(true);
        expect(mockDeleteSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' });
        expect(mockSetSecret).not.toHaveBeenCalled();
        expect(mockSetHostCredentialId).not.toHaveBeenCalled();
        expect(mockUpdateHost).toHaveBeenCalledWith(7, expect.anything());
        expect(mockDeleteSecret.mock.invocationCallOrder[0]).toBeLessThan(
          mockUpdateHost.mock.invocationCallOrder[0] ?? 0
        );
      }
    );

    it.each(DESTINATION_FIELDS)(
      'смена %s с новым секретом — секрет заменён под прежней идентичностью, не удалён',
      async (_field, patch, hostPatch) => {
        mockGetHost.mockReturnValue(fakeHost({ id: 7, ...hostPatch }));

        const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(patch), 'newpass');

        expect(result.ok).toBe(true);
        expect(mockSetSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' }, 'newpass');
        expect(mockDeleteSecret).not.toHaveBeenCalled();
        expect(mockSetHostCredentialId).not.toHaveBeenCalled();
        expect(mockUpdateHost).toHaveBeenCalledWith(7, expect.anything());
      }
    );

    it('отказ deleteSecret при смене назначения — updateHost не вызван, запись прежняя', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));
      mockDeleteSecret.mockRejectedValueOnce(new Error('no keychain'));

      const result = await invoke(
        IPC.hostUpdate,
        mainEvent(),
        7,
        validHostInput({ address: '10.0.0.2' }),
        undefined
      );

      expect(result.ok).toBe(false);
      expect(mockUpdateHost).not.toHaveBeenCalled();
    });
  });

  describe('portable-профиль', () => {
    beforeEach(() => {
      portable();
    });

    it.each(DESTINATION_FIELDS)(
      'смена %s без нового секрета — новый credentialId, общий секрет не тронут',
      async (_field, patch, hostPatch) => {
        mockGetHost.mockReturnValue(fakeHost({ id: 7, ...hostPatch }));

        const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(patch), undefined);

        expect(result.ok).toBe(true);
        expect(mockSetSecret).not.toHaveBeenCalled();
        expect(mockDeleteSecret).not.toHaveBeenCalled();
        // Отсоединение от общего секрета копий: новая идентичность, прежняя
        // запись в Хранилище не адресуется и не удаляется.
        expect(mockSetHostCredentialId).toHaveBeenCalledTimes(1);
        const [rotatedId, rotatedCred] = mockSetHostCredentialId.mock.calls[0] as [number, string];
        expect(rotatedId).toBe(7);
        expect(rotatedCred).toMatch(UUID_RE);
        expect(rotatedCred).not.toBe('cred-7');
        expect(mockUpdateHost).toHaveBeenCalledWith(7, expect.anything());
      }
    );

    it.each(DESTINATION_FIELDS)(
      'смена %s с новым секретом — секрет сохранён под новой идентичностью, прежний не тронут',
      async (_field, patch, hostPatch) => {
        mockGetHost.mockReturnValue(fakeHost({ id: 7, ...hostPatch }));

        const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(patch), 'newpass');

        expect(result.ok).toBe(true);
        expect(mockDeleteSecret).not.toHaveBeenCalled();
        expect(mockSetSecret).toHaveBeenCalledTimes(1);
        const [cred, sec] = mockSetSecret.mock.calls[0] as [
          { hostId: number; credentialId: string },
          string
        ];
        expect(cred.hostId).toBe(7);
        expect(cred.credentialId).toMatch(UUID_RE);
        expect(cred.credentialId).not.toBe('cred-7');
        expect(sec).toBe('newpass');
        // Запись секрета — до смены идентичности: упавшее Хранилище оставило
        // бы запись хоста (включая credentialId) прежней.
        expect(mockSetSecret.mock.invocationCallOrder[0]).toBeLessThan(
          mockSetHostCredentialId.mock.invocationCallOrder[0] ?? Infinity
        );
        expect(mockSetHostCredentialId).toHaveBeenCalledWith(7, cred.credentialId);
        expect(mockUpdateHost).toHaveBeenCalledWith(7, expect.anything());
      }
    );

    it('отказ setSecret при смене назначения — запись и общий секрет прежние', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));
      mockSetSecret.mockRejectedValueOnce(new Error('no keychain'));

      const result = await invoke(
        IPC.hostUpdate,
        mainEvent(),
        7,
        validHostInput({ address: '10.0.0.2' }),
        'newpass'
      );

      expect(result.ok).toBe(false);
      expect(mockUpdateHost).not.toHaveBeenCalled();
      expect(mockSetHostCredentialId).not.toHaveBeenCalled();
      // Общий секрет копий не удаляется даже при отказе записи нового.
      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });

    it('явная смена только секрета без смены назначения — прежний credentialId, общий секрет обновлён', async () => {
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));

      const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(), 'newpass');

      expect(result.ok).toBe(true);
      expect(mockSetSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' }, 'newpass');
      expect(mockSetHostCredentialId).not.toHaveBeenCalled();
      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });
  });

  describe('не-назначение: идентичность и секрет сохраняются', () => {
    beforeEach(() => {
      // Реализации vi.fn живут между тестами (clearAllMocks не сбрасывает):
      // ранее в файле checkJumpHost возвращал 'self'.
      vi.mocked(hostsRepositoryModule.checkJumpHost).mockReturnValue(null);
      vi.mocked(hostsRepositoryModule.groupExists).mockReturnValue(true);
    });

    const NON_DESTINATION: Array<[string, Record<string, unknown>]> = [
      ['имени', { name: 'srv2' }],
      ['группы', { groupId: 5 }],
      ['настроек Стража', { guardEnabled: false }],
      ['настроек истории', { historyEnabled: false }],
      ['jump-хоста', { proxyJumpHostId: 3 }]
    ];

    it.each(NON_DESTINATION)(
      'установленная: смена %s без секрета — keychain не тронут, идентичность прежняя',
      async (_what, patch) => {
        mockGetHost.mockReturnValue(fakeHost({ id: 7 }));

        const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(patch), undefined);

        expect(result.ok).toBe(true);
        expect(mockSetSecret).not.toHaveBeenCalled();
        expect(mockDeleteSecret).not.toHaveBeenCalled();
        expect(mockSetHostCredentialId).not.toHaveBeenCalled();
        expect(mockUpdateHost).toHaveBeenCalledWith(7, expect.anything());
      }
    );

    it('portable: не-назначение с новым секретом — прежняя идентичность, общий секрет обновлён', async () => {
      portable();
      mockGetHost.mockReturnValue(fakeHost({ id: 7 }));

      const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput({ name: 'srv2' }), 'newpass');

      expect(result.ok).toBe(true);
      expect(mockSetSecret).toHaveBeenCalledWith({ hostId: 7, credentialId: 'cred-7' }, 'newpass');
      expect(mockSetHostCredentialId).not.toHaveBeenCalled();
      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });
  });
});

describe('пункт 7 — i18nGetResource: путь только из провалидированных сегментов', () => {
  const mockReadFile = vi.mocked(fsPromisesModule.readFile);

  it.each(['../..', 'ru/../en', 'RU', 'r'])(
    'язык %p — отказ, readFile не вызван',
    async (lang) => {
      const result = await invoke(IPC.i18nGetResource, mainEvent(), lang, 'common');
      expect(result.ok).toBe(false);
      expect(mockReadFile).not.toHaveBeenCalled();
    }
  );

  it.each(['../config', 'common/../../x', 'a\\b', 'Common', 'nope'])(
    'namespace %p — отказ, readFile не вызван',
    async (ns) => {
      const result = await invoke(IPC.i18nGetResource, mainEvent(), 'ru', ns);
      expect(result.ok).toBe(false);
      expect(mockReadFile).not.toHaveBeenCalled();
    }
  );

  it('ru/common — readFile вызван один раз с путём внутри assets/locales/ru/ (контроль)', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({ hello: 'world' }));

    const result = await invoke(IPC.i18nGetResource, mainEvent(), 'ru', 'common');

    expect(result).toEqual({ ok: true, value: { hello: 'world' } });
    expect(mockReadFile).toHaveBeenCalledTimes(1);
    const calledPath = mockReadFile.mock.calls[0]?.[0] as string;
    // path.relative, не сравнение строк целиком — разделители Windows/POSIX.
    expect(relative(join(stand.repoRoot, 'assets', 'locales', 'ru'), calledPath)).toBe('common.json');
  });
});

describe('UNC/device-путь к ключу отклоняется на каждом входе, ФС и БД не тронуты', () => {
  const NETWORK_PATHS = [
    '\\\\evil\\share\\id',
    '//evil/share/id',
    '\\\\?\\UNC\\evil\\share',
    '\\\\.\\pipe\\x',
    '\\/evil/x',
    '  \\\\evil\\s'
  ];
  const keyHost = (keyPath: string) => validHostInput({ authMethod: 'key', keyPath });

  it.each(NETWORK_PATHS)('hosts:create %j — отказ, createHost не вызван', async (p) => {
    const result = await invoke(IPC.hostCreate, mainEvent(), keyHost(p), undefined);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(IpcValidationError);
    expect(vi.mocked(hostsRepositoryModule.createHost)).not.toHaveBeenCalled();
  });

  it.each(NETWORK_PATHS)('hosts:update %j — отказ, updateHost не вызван', async (p) => {
    const result = await invoke(IPC.hostUpdate, mainEvent(), 1, keyHost(p), undefined);
    expect(result.ok).toBe(false);
    expect(vi.mocked(hostsRepositoryModule.updateHost)).not.toHaveBeenCalled();
  });

  it.each(NETWORK_PATHS)('session:testConnection %j — отказ, testConnection не вызван', async (p) => {
    const result = await invoke(IPC.sessionTestConnection, mainEvent(), keyHost(p), undefined, undefined);
    expect(result.ok).toBe(false);
    expect(vi.mocked(testConnectionModule.testConnection)).not.toHaveBeenCalled();
  });

  it.each(NETWORK_PATHS)('hosts:keyFileExists %j — отказ, keyFileExists не вызван', async (p) => {
    const result = await invoke(IPC.hostKeyFileExists, mainEvent(), p);
    expect(result.ok).toBe(false);
    expect(vi.mocked(keyFileModule.keyFileExists)).not.toHaveBeenCalled();
  });

  it('hosts:keyFileExists — обычный путь доходит до keyFileExists (контроль)', async () => {
    vi.mocked(keyFileModule.keyFileExists).mockReturnValue(true);
    const result = await invoke(IPC.hostKeyFileExists, mainEvent(), 'C:\\keys\\id');
    expect(result).toEqual({ ok: true, value: true });
  });
});

describe('keygen:open-install — deep-link только на Windows', () => {
  const realPlatform = process.platform;
  const mockOpenExternal = vi.mocked(electron.shell.openExternal);

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
  });

  it('linux — ms-settings не открывается', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const result = await invoke(IPC.keygenOpenInstall, mainEvent());
    expect(result.ok).toBe(true);
    expect(mockOpenExternal).not.toHaveBeenCalled();
  });

  it('win32 — открывается компонент Windows (контроль)', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await invoke(IPC.keygenOpenInstall, mainEvent());
    expect(mockOpenExternal).toHaveBeenCalledWith('ms-settings:optionalfeatures');
  });
});

// Тикет 07 (NFR-05): manual-only обновления ведут на GitHub Releases, а не к
// скачиванию пакета. Канал без аргументов: открывает только фиксированный
// доверенный URL и только из главного окна.
describe('app:open-releases-page — ручной переход на Releases', () => {
  const mockOpenExternal = vi.mocked(electron.shell.openExternal);

  it('главное окно — открывается страница Releases проекта', async () => {
    await invoke(IPC.appOpenReleasesPage, mainEvent());
    expect(mockOpenExternal).toHaveBeenCalledWith('https://github.com/Xykyma/LucidSSH/releases');
  });

  it('чужой отправитель — отказ, openExternal не вызывается', async () => {
    const result = await invoke(IPC.appOpenReleasesPage, foreignEvent());
    expect(result.ok).toBe(false);
    expect(mockOpenExternal).not.toHaveBeenCalled();
  });
});

describe('Хранилище секретов недоступно (тикет 08)', () => {
  const mockGetHost = vi.mocked(hostsRepositoryModule.getHost);
  const mockCreateHost = vi.mocked(hostsRepositoryModule.createHost);
  const mockDeleteHost = vi.mocked(hostsRepositoryModule.deleteHost);
  const mockUpdateHost = vi.mocked(hostsRepositoryModule.updateHost);
  const mockSetSecret = vi.mocked(keychainModule.setSecret);
  const mockHasSecret = vi.mocked(keychainModule.hasSecret);
  const mockDeleteSecret = vi.mocked(keychainModule.deleteSecret);

  it('hosts:create — причина отличима от валидации, строка хоста откатана', async () => {
    mockCreateHost.mockReturnValue(42);
    mockSetSecret.mockRejectedValueOnce(new SecretStoreUnavailableError());

    const result = await invoke(IPC.hostCreate, mainEvent(), validHostInput(), 's3cr3t');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as Error).message).toBe(SECRET_STORE_UNAVAILABLE);
    expect(result.error).not.toBeInstanceOf(IpcValidationError);
    expect(mockDeleteHost).toHaveBeenCalledWith(42);
  });

  it('hosts:update — причина отличима от валидации, строка хоста не изменена', async () => {
    mockGetHost.mockReturnValue(fakeHost({ id: 7 }));
    mockSetSecret.mockRejectedValueOnce(new SecretStoreUnavailableError());

    const result = await invoke(IPC.hostUpdate, mainEvent(), 7, validHostInput(), 's3cr3t');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as Error).message).toBe(SECRET_STORE_UNAVAILABLE);
    expect(mockUpdateHost).not.toHaveBeenCalled();
  });

  it('hosts:hasSecret — отказ хранилища → false', async () => {
    mockHasSecret.mockRejectedValueOnce(new SecretStoreUnavailableError());

    expect(await invoke(IPC.hostHasSecret, mainEvent(), 1)).toEqual({ ok: true, value: false });
  });

  it('hosts:hasSecret — прочая ошибка не маскируется под false', async () => {
    mockHasSecret.mockRejectedValueOnce(new Error('boom'));

    expect((await invoke(IPC.hostHasSecret, mainEvent(), 1)).ok).toBe(false);
  });

  it('hosts:delete — отказ deleteSecret после удаления строки → { deleted: true }', async () => {
    mockGetHost.mockReturnValue(fakeHost());
    mockDeleteSecret.mockRejectedValueOnce(new SecretStoreUnavailableError());

    const result = await invoke(IPC.hostDelete, mainEvent(), 1, true);

    expect(result).toEqual({ ok: true, value: { deleted: true } });
    expect(mockDeleteHost).toHaveBeenCalledWith(1);
  });

  it('hosts:deleteSecret — отказ не молчаливый успех', async () => {
    mockDeleteSecret.mockRejectedValueOnce(new SecretStoreUnavailableError());

    const result = await invoke(IPC.hostDeleteSecret, mainEvent(), 1);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as Error).message).toBe(SECRET_STORE_UNAVAILABLE);
  });
});

import type { JSX } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { HistoryEntry, HistoryHostChip } from '@shared/history';
import { isSignalExitCode } from '@shared/ssh';
import { insertIntoComposer } from '@/stores/composerBus';
import { usePanels } from '@/stores/panels';
import { useHosts } from '@/stores/hosts';
import { useConfig } from '@/stores/config';
import { Icon } from '@/components/common/Icon';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { useBackdropClose } from '@/hooks/useBackdropClose';
import { useEscapeClose } from '@/hooks/useEscapeClose';
import { QUICK_CONNECT_HOST_ID } from '@shared/quickConnect';
import { resolveClearTarget, showsSessionChip, type HostFilter } from './historyHostFilter';

/**
 * Панель истории команд (HistoryDrawer, Design_Brief §3.5; скриншот 06).
 * Выезжает справа. Поиск, фильтр-чипы, строки с копированием/вставкой/
 * сохранением в сниппет, заметками, статусами Стража, маскированными
 * секретами (HIST-01…07). Без вкладки «Избранное» — по ТЗ §3.13 ★-избранное
 * заменено кнопкой-закладкой → SnippetSaveDialog, отдельный список снипетов
 * уже есть в панели «Команды» (CatalogPanel), дублировать здесь не нужно.
 */

const HINT_LIMIT = 3; // §5.1: подсказка показывается не более 3 раз

export function relativeTime(iso: string, t: TFunction): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return t('history.time.now');
  if (min < 60) return t('history.time.minutes', { count: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t('history.time.hours', { count: h });
  return t('history.time.days', { count: Math.floor(h / 24) });
}

export function HistoryDrawer({
  activeHostId,
  onOpenCatalog
}: {
  activeHostId?: number;
  /** Переход в каталог по клику на пометку «сохранено» (SNIP-12, решение 8
   *  spec.md): target задан — сохранённая вкладка+сниппет видимы и получают
   *  прокрутку+подсветку; не задан — каталог просто открывается (серверный
   *  сниппет чужого хоста, или нет активной сессии для серверного). */
  onOpenCatalog: (target?: { tab: 'server' | 'global'; snippetId: number }) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const { closeHistory, openSnippetDialog, historyRevision, snippetsRevision } = usePanels();
  const { hosts } = useHosts();
  const { config, markHint } = useConfig();
  const saveOutput = config?.history.saveOutput ?? false;
  const expertMode = config?.ui.expertMode ?? false;
  const shownCounts = config?.shownCounts ?? {};
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [hostFilter, setHostFilter] = useState<HostFilter>('all');
  const [noteEditing, setNoteEditing] = useState<number | null>(null);
  const [noteText, setNoteText] = useState('');
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearHostCount, setClearHostCount] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // × на таблетке удалённого хоста — отдельный диалог, не завязанный на
  // hostFilter/clearTarget: клик не должен менять текущий фильтр, если
  // пользователь отменит очистку (решение 5, spec.md).
  const [deletedChipClearTarget, setDeletedChipClearTarget] = useState<HistoryHostChip | null>(null);
  const [deletedChipClearCount, setDeletedChipClearCount] = useState(0);

  const openDeletedChipClear = async (chip: HistoryHostChip): Promise<void> => {
    setDeletedChipClearCount(await window.lucidSSH.historyCountForHost(chip.hostId));
    setDeletedChipClearTarget(chip);
  };

  const confirmDeletedChipClear = async (): Promise<void> => {
    if (!deletedChipClearTarget) return;
    await window.lucidSSH.clearHistoryForHost(deletedChipClearTarget.hostId);
    if (hostFilter === deletedChipClearTarget.hostId) setHostFilter('all');
    setDeletedChipClearTarget(null);
    refreshHistory();
    refreshHostChips();
  };

  // «Эта сессия» очищает по хосту активной сессии, а не всё сразу (HIST-08);
  // Быстрое подключение — отдельная цель, не «хост» (см. historyHostFilter.ts).
  const clearTarget = resolveClearTarget(hostFilter, activeHostId);

  const openClearConfirm = async (): Promise<void> => {
    // «Эта сессия» указывала на сессию, которая с тех пор пропала (закрылась,
    // пока дровер оставался открытым) — не подставляем случайно «очистить
    // всё», а тихо возвращаемся к «Все».
    if (clearTarget.kind === 'stale') {
      setHostFilter('all');
      return;
    }
    if (clearTarget.kind !== 'all') {
      setClearHostCount(await window.lucidSSH.historyCountForHost(clearTarget.hostId));
    }
    setClearConfirmOpen(true);
  };

  const clearAll = async (): Promise<void> => {
    if (clearTarget.kind === 'host' || clearTarget.kind === 'quickConnect') {
      await window.lucidSSH.clearHistoryForHost(clearTarget.hostId);
      setHostFilter('all');
    } else if (clearTarget.kind === 'all') {
      await window.lucidSSH.clearHistory();
    }
    // 'stale' здесь означало бы, что цель пропала между открытием диалога и
    // подтверждением (см. openClearConfirm) — ничего не делаем, а не
    // откатываемся к полной очистке.
    setClearConfirmOpen(false);
    refreshHistory();
    refreshHostChips();
  };

  const refreshHistory = useCallback(() => {
    void window.lucidSSH.listHistory(query ? { text: query } : undefined).then(setEntries);
    void window.lucidSSH.historyCount().then(setTotal);
  }, [query]);

  // Таблетки — отдельный запрос по всей истории (HIST-08), не из страницы
  // listHistory (LIMIT 2000): иначе хост, чьи строки все старше, таблетки не
  // получает, а поиск с нулём совпадений стирал бы чип и имя хоста в диалоге
  // очистки (живой дефект до этой миграции).
  const [hostChips, setHostChips] = useState<HistoryHostChip[]>([]);
  const refreshHostChips = useCallback(() => {
    void window.lucidSSH.listHistoryHosts().then(setHostChips);
  }, []);

  useEffect(() => {
    refreshHistory();
    // historyRevision: перечитать при записи новой команды, даже пока панель открыта
    // (main шлёт ev:history-recorded — иначе список замирает на моменте открытия).
    // snippetsRevision: пометка «сохранено» (SNIP-12) считается в listHistory —
    // диалог сохранения открывается поверх дровера (z-[60] над z-50), без
    // перечитывания пометка не появится, пока дровер не переоткроют.
  }, [refreshHistory, historyRevision, snippetsRevision]);

  useEffect(() => {
    refreshHostChips();
  }, [refreshHostChips, historyRevision]);

  useEscapeClose('history-drawer', closeHistory);

  // Подписи кнопки и диалога очистки — по цели (HIST-08). 'stale' диалог не
  // открывает (см. openClearConfirm), поэтому ему достаются подписи «Все».
  const clearTargetHostName =
    clearTarget.kind === 'host'
      ? (hostChips.find((c) => c.hostId === clearTarget.hostId)?.hostName ?? '')
      : '';
  const clearCopy =
    clearTarget.kind === 'host'
      ? {
          button: t('history.clearHost'),
          title: t('history.clearHostConfirm.title', { host: clearTargetHostName }),
          body: t('history.clearHostConfirm.body', { host: clearTargetHostName, count: clearHostCount })
        }
      : clearTarget.kind === 'quickConnect'
        ? {
            button: t('history.clearQuickConnect'),
            title: t('history.clearQuickConnectConfirm.title'),
            body: t('history.clearQuickConnectConfirm.body', { count: clearHostCount })
          }
        : {
            button: t('history.clear'),
            title: t('history.clearConfirm.title'),
            body: t('history.clearConfirm.body', { total })
          };

  const visible = useMemo(
    () =>
      entries.filter((e) => {
        if (hostFilter === 'all') return true;
        if (hostFilter === 'session') return e.hostId === activeHostId;
        return e.hostId === hostFilter;
      }),
    [entries, hostFilter, activeHostId]
  );

  const saveNote = async (id: number): Promise<void> => {
    await window.lucidSSH.addHistoryNote(id, noteText);
    setNoteEditing(null);
    setNoteText('');
    refreshHistory();
  };

  // Решение 3 (spec.md): сохранение из строки истории привязывает «Для этого
  // сервера» к хосту СТРОКИ, не активной вкладки. Хоста строки нет в hosts
  // (удалён) или это Быстрое подключение — серверная область недоступна
  // вовсе (иначе серверный сниппет привязался бы к невидимому сироте).
  // Имя — текущее из стора хостов, не денормализованное e.hostName строки.
  const resolveSourceHost = useCallback(
    (e: HistoryEntry): { hostId?: number; hostName?: string } => {
      if (e.hostId === undefined || e.hostId === QUICK_CONNECT_HOST_ID) return {};
      const host = hosts.find((h) => h.id === e.hostId);
      return host ? { hostId: host.id, hostName: host.name } : {};
    },
    [hosts]
  );

  // Клик по пометке «сохранено» (решение 8 spec.md): цель — сниппет, видимый
  // СЕЙЧАС в каталоге. Серверный — только если хост строки (=хост сниппета,
  // см. решение 2/10) совпадает с активной вкладкой; иначе (чужой хост или
  // нет активной сессии) видимой цели нет — каталог открывается без перехода.
  const goToSnippet = (e: HistoryEntry): void => {
    if (!e.snippet) return;
    closeHistory();
    if (e.snippet.hostId === undefined) {
      onOpenCatalog({ tab: 'global', snippetId: e.snippet.id });
    } else if (e.snippet.hostId === activeHostId) {
      onOpenCatalog({ tab: 'server', snippetId: e.snippet.id });
    } else {
      onOpenCatalog();
    }
  };

  const backdrop = useBackdropClose(closeHistory);

  // Незавершённая правка (ADR-0010): заметка редактируется поверх дровера —
  // регистрируется позже него, значит по LIFO получает Esc первой (живой баг
  // до этой миграции: Esc отменял правку и тут же закрывал весь дровер).
  useEscapeClose('history-drawer-note', () => setNoteEditing(null), noteEditing !== null);

  return (
    <div
      className="animate-[esh-fade_.15s_ease] fixed inset-0 z-50 bg-black/70"
      {...backdrop}
      role="presentation"
    >
      <aside
        className="animate-[esh-slidein_.22s_cubic-bezier(.2,.7,.3,1)] absolute top-0 right-0 flex h-full w-[560px] max-w-[92%] flex-col border-l border-border-strong bg-bg-panel"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="shrink-0 border-b border-border-default px-[18px] pt-[15px] pb-3">
          <div className="flex items-center justify-between">
            <span className="text-[15px] font-semibold text-text-strong">{t('history.title')}</span>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={closeHistory}
              className="flex size-[24px] items-center justify-center rounded-[4px] text-text-muted hover:bg-bg-elevated hover:text-text-strong"
            >
              <Icon name="close" size={15} />
            </button>
          </div>
          <div className="relative mt-[11px]">
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('history.searchPlaceholder')}
              className="h-8 w-full rounded-[4px] border border-border-default bg-bg-base px-3 pr-8 text-[12.5px] text-text-strong outline-none placeholder:text-text-dim focus:border-accent"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
                aria-label={t('history.searchClear')}
                className="absolute inset-y-0 right-2 flex w-6 items-center justify-center text-text-dim hover:text-text-strong"
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
          <div className="mt-[10px] flex flex-wrap gap-[6px]">
            <Chip active={hostFilter === 'all'} onClick={() => setHostFilter('all')}>
              {t('history.filterAll')}
            </Chip>
            {hostChips.map((chip) => (
              <Chip
                key={chip.hostId}
                active={hostFilter === chip.hostId}
                muted={chip.deleted}
                onClick={() => setHostFilter(chip.hostId)}
                onClear={chip.deleted ? () => void openDeletedChipClear(chip) : undefined}
                clearLabel={t('history.clearDeletedHostChip')}
              >
                {chip.hostId === QUICK_CONNECT_HOST_ID ? t('history.filterQuickConnect') : chip.hostName}
                {chip.deleted && ` ${t('history.deletedHostSuffix')}`}
              </Chip>
            ))}
            {showsSessionChip(activeHostId) && (
              <Chip active={hostFilter === 'session'} onClick={() => setHostFilter('session')}>
                {t('history.filterSession')}
              </Chip>
            )}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-2">
              {visible.length === 0 ? (
                <div className="flex flex-col items-center gap-3 px-6 pt-[54px] text-center">
                  <Icon name="save" size={34} strokeWidth={1.6} className="text-text-faint" />
                  <div className="text-[13px] font-medium text-text-body">
                    {query ? t('history.noMatches') : t('history.empty.title')}
                  </div>
                  <div className="max-w-[260px] text-[12px] leading-[1.5] text-text-muted">
                    {query ? t('history.noMatchesDesc') : t('history.empty.description')}
                  </div>
                </div>
              ) : (
                visible.map((e) => {
                  const expanded = expandedId === e.id;
                  // HIST-09: при выключенном сохранении запись без вывода раскрывается
                  // в подсказку — пока не исчерпан лимит показов (§5.1) и нет Режима эксперта
                  const outputOffHint = !saveOutput && !e.output;
                  const hintLeft = !expertMode && (shownCounts['historyOutputHint'] ?? 0) < HINT_LIMIT;
                  const expandable =
                    e.guardStatus !== 'blocked' && (!outputOffHint || hintLeft || expanded);
                  return (
                  <div key={e.id} className="border-b border-border-hairline py-[10px]">
                    <div className="flex items-center gap-[10px]">
                      <button
                        type="button"
                        disabled={!expandable}
                        onClick={() => {
                          if (!expandable) return;
                          if (!expanded && outputOffHint) void markHint('historyOutputHint');
                          setExpandedId(expanded ? null : e.id);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-[6px] text-left font-mono text-[12.5px] text-text-strong hover:text-lavender disabled:cursor-default disabled:hover:text-text-strong"
                      >
                        {expandable && (
                          <Icon
                            name="chevron-right"
                            size={11}
                            className={`shrink-0 text-text-dim transition-transform ${expanded ? 'rotate-90' : ''}`}
                          />
                        )}
                        <span className="min-w-0 truncate">{e.command}</span>
                      </button>
                      {e.hasSecret && (
                        <span className="flex shrink-0 items-center gap-1 text-text-dim">
                          <Icon name="lock" size={13} />
                          <span className="text-[9.5px] font-semibold tracking-[0.03em]">
                            {t('history.secretHidden')}
                          </span>
                        </span>
                      )}
                      <div className="flex shrink-0 gap-1">
                        <IconBtn
                          title={t('history.copy')}
                          hoverColorClass="hover:text-info"
                          onClick={() => window.lucidSSH.clipboardWrite(e.command)}
                        >
                          <Icon name="copy" size={13} />
                        </IconBtn>
                        <IconBtn
                          title={t('history.insert')}
                          hoverColorClass="hover:text-success-bright"
                          onClick={() => insertIntoComposer(e.command)}
                        >
                          <Icon name="insert" size={13} />
                        </IconBtn>
                        {e.snippet ? (
                          <IconBtn
                            title={
                              e.snippet.hostId !== undefined && e.snippet.hostId !== activeHostId
                                ? t('history.savedForHost', {
                                    // Текущее имя из стора хостов (см. resolveSourceHost выше) —
                                    // не денормализованное e.hostName, могло устареть после переименования.
                                    host: hosts.find((h) => h.id === e.snippet!.hostId)?.name ?? e.hostName
                                  })
                                : t('history.savedAsSnippet', { name: e.snippet.name })
                            }
                            colorClass="text-lavender"
                            hoverColorClass="hover:text-lavender-light"
                            onClick={() => goToSnippet(e)}
                          >
                            <Icon name="catalog" size={13} />
                          </IconBtn>
                        ) : (
                          <IconBtn
                            title={t('history.saveSnippet')}
                            hoverColorClass="hover:text-lavender"
                            onClick={() => openSnippetDialog(e.command, undefined, resolveSourceHost(e))}
                          >
                            <Icon name="save" size={13} />
                          </IconBtn>
                        )}
                        <IconBtn
                          title={t('history.delete')}
                          hoverColorClass="hover:text-danger"
                          onClick={() =>
                            void window.lucidSSH.deleteHistoryEntry(e.id).then(() => {
                              refreshHistory();
                              refreshHostChips();
                            })
                          }
                        >
                          <Icon name="trash" size={13} />
                        </IconBtn>
                      </div>
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-text-muted">
                      <span
                        className={`size-[7px] rounded-full ${
                          e.exitCode === 0 || e.exitCode === undefined || isSignalExitCode(e.exitCode)
                            ? 'bg-success'
                            : 'bg-danger'
                        }`}
                      />
                      <span>
                        {e.hostName} · {e.username} · {relativeTime(e.startedAt, t)}
                        {e.exitCode !== undefined && ` · ${t('history.exit', { code: e.exitCode })}`}
                      </span>
                      {e.guardStatus === 'confirmed' && (
                        <span className="rounded-[4px] bg-warning/15 px-2 py-[1px] text-[10px] text-warning">
                          {t('history.confirmed')}
                        </span>
                      )}
                      {e.guardStatus === 'blocked' && (
                        <span className="rounded-[4px] bg-danger/15 px-2 py-[1px] text-[10px] text-danger">
                          {t('history.blocked')}
                        </span>
                      )}
                      {e.exitCode !== undefined && e.exitCode !== 0 && !isSignalExitCode(e.exitCode) && (
                        <span className="rounded-[4px] bg-danger/15 px-2 py-[1px] text-[10px] text-danger">
                          {t('history.error')}
                        </span>
                      )}
                    </div>
                    {noteEditing === e.id ? (
                      <input
                        autoFocus
                        value={noteText}
                        onChange={(ev) => setNoteText(ev.target.value)}
                        onBlur={() => void saveNote(e.id)}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter') void saveNote(e.id);
                        }}
                        placeholder={t('history.notePlaceholder')}
                        className="mt-[7px] h-7 w-full rounded-[4px] border border-border-strong bg-bg-base px-2 text-[12px] text-text-strong outline-none focus:border-accent"
                      />
                    ) : e.note ? (
                      <div className="mt-[7px] flex items-center gap-[7px] rounded-[4px] bg-warning/10 px-[9px] py-[6px] text-[11.5px] leading-[1.45] text-warning-text">
                        <Icon name="edit" size={11} className="shrink-0" />
                        <button
                          type="button"
                          onClick={() => {
                            setNoteEditing(e.id);
                            setNoteText(e.note ?? '');
                          }}
                          className="min-w-0 flex-1 truncate text-left hover:underline"
                        >
                          {e.note}
                        </button>
                        <button
                          type="button"
                          title={t('history.deleteNote')}
                          aria-label={t('history.deleteNote')}
                          onClick={() => void window.lucidSSH.addHistoryNote(e.id, '').then(refreshHistory)}
                          className="shrink-0 text-warning-text/70 hover:text-warning-text"
                        >
                          <Icon name="close" size={11} />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setNoteEditing(e.id);
                          setNoteText('');
                        }}
                        className="mt-1 text-[11px] text-text-dim hover:text-text-muted"
                      >
                        + {t('history.addNote')}
                      </button>
                    )}
                    {expanded && (
                      <div className="mt-[8px] rounded-[4px] border border-border-default bg-bg-base p-[9px]">
                        {e.output ? (
                          <>
                            <pre className="max-h-[220px] overflow-y-auto font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap text-text-body">
                              {e.output}
                            </pre>
                            {e.outputTruncated && (
                              <div className="mt-[6px] text-[10.5px] text-text-dim">
                                {t('history.output.truncated', { limit: 4000 })}
                              </div>
                            )}
                          </>
                        ) : (
                          <div className="text-[11.5px] text-text-dim">
                            {outputOffHint
                              ? t('history.output.disabledHint')
                              : e.hasSecret
                                ? t('history.output.hiddenSecret')
                                : t('history.output.empty')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })
              )}
            </div>

        <div className="flex shrink-0 items-center justify-between border-t border-border-default px-[16px] py-[10px]">
          <span className="font-mono text-[11.5px] text-text-muted">
            {t('history.footer', { shown: visible.length, total })}
          </span>
          {total > 0 && (
            <button
              type="button"
              onClick={() => void openClearConfirm()}
              className="flex items-center gap-1 rounded-[4px] px-2 py-1 text-[11.5px] text-text-dim hover:bg-danger/10 hover:text-danger"
            >
              <Icon name="trash" size={12} />
              {clearCopy.button}
            </button>
          )}
        </div>
      </aside>

      {clearConfirmOpen && (
        <ConfirmDialog
          title={clearCopy.title}
          confirmLabel={t('history.clearConfirm.confirm')}
          danger
          onConfirm={() => void clearAll()}
          onCancel={() => setClearConfirmOpen(false)}
        >
          {clearCopy.body}
        </ConfirmDialog>
      )}

      {deletedChipClearTarget && (
        <ConfirmDialog
          title={t('history.clearHostConfirm.title', { host: deletedChipClearTarget.hostName })}
          confirmLabel={t('history.clearConfirm.confirm')}
          danger
          onConfirm={() => void confirmDeletedChipClear()}
          onCancel={() => setDeletedChipClearTarget(null)}
        >
          {t('history.clearHostConfirm.body', {
            host: deletedChipClearTarget.hostName,
            count: deletedChipClearCount
          })}
        </ConfirmDialog>
      )}
    </div>
  );
}

function Chip({
  active,
  muted,
  onClick,
  onClear,
  clearLabel,
  children
}: {
  active: boolean;
  muted?: boolean;
  onClick: () => void;
  /** × на таблетке (только удалённые хосты) — очистка истории этого хоста. */
  onClear?: () => void;
  clearLabel?: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <span
      className={
        (active
          ? 'inline-flex items-center gap-1 rounded-[20px] border border-accent bg-accent/15 py-1 pl-[11px] text-[11.5px] text-lavender-light'
          : muted
            ? 'inline-flex items-center gap-1 rounded-[20px] border border-border-hairline py-1 pl-[11px] text-[11.5px] text-text-dim hover:text-text-muted'
            : 'inline-flex items-center gap-1 rounded-[20px] border border-border-default py-1 pl-[11px] text-[11.5px] text-text-muted hover:text-text-body') +
        (onClear ? ' pr-[6px]' : ' pr-[11px]')
      }
    >
      <button type="button" onClick={onClick} className="min-w-0 truncate">
        {children}
      </button>
      {onClear && (
        <button
          type="button"
          title={clearLabel}
          aria-label={clearLabel}
          onClick={(e) => {
            e.stopPropagation();
            onClear();
          }}
          className="flex size-[16px] shrink-0 items-center justify-center rounded-full text-text-dim hover:bg-danger/15 hover:text-danger"
        >
          <Icon name="close" size={10} />
        </button>
      )}
    </span>
  );
}

function IconBtn({
  title,
  onClick,
  hoverColorClass,
  colorClass,
  children
}: {
  title: string;
  onClick: () => void;
  /** Цвет иконки на hover (как у SnippetRow в каталоге — только цвет, без фона). */
  hoverColorClass: string;
  /** Базовый цвет вместо text-text-dim — постоянная (не только hover) подсветка,
   *  напр. лавандовая иконка «catalog» у уже сохранённой команды (SNIP-12). */
  colorClass?: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      className={`flex size-[24px] items-center justify-center rounded-[4px] ${colorClass ?? 'text-text-dim'} ${hoverColorClass}`}
    >
      {children}
    </button>
  );
}

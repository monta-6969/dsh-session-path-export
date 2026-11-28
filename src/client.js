window.__ModuleLoader__.load({
  id: 'dsh-session-path-export',
  factory(require) {
    const { jsx } = require('react/jsx-runtime');
    const ui = require('@deepseek-ai/dsh-client-ui-primitives');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');

    /** Locale namespace owned by this bundle. */
    const NS = 'session-path-export';

    /** Document-relative routes this bundle reuses. */
    const MARKDOWN_ROUTE = 'api/session.markdown';
    /** Route registered by the Host half. */
    const FILE_ROUTE = 'api/session.export-file';

    /** Icon key this bundle registers into the shared context-menu icon slot. */
    const ICON_KEY = 'session-path-export.folder';

    /** Contribution id of this bundle's Session header row. */
    const CONTRIBUTION_ID = 'session-path-export.export';

    /** Header order: after the shipped download row (100), before feedback (600). */
    const HEADER_ORDER = 300;

    /** Sidebar row order: after the shipped “copy Session ID” row (450), before “open in app” (500). */
    const SIDEBAR_ORDER = 470;

    const zh = {
      'menu.exportPath': '导出为目录并复制路径',
      'toast.pathCopied': '已导出并复制目录路径',
      'toast.pathCopiedWithMedia': '已导出（含图片）并复制目录路径',
      'toast.pathNotCopied': '已导出到该路径，但复制未成功，请手动复制',
      'toast.exportFailed': '导出失败，请重试',
    };

    const en = {
      'menu.exportPath': 'Export folder and copy path',
      'toast.pathCopied': 'Exported, folder path copied',
      'toast.pathCopiedWithMedia': 'Exported with images, folder path copied',
      'toast.pathNotCopied': 'Exported to this path, but the copy failed — copy it manually',
      'toast.exportFailed': 'Export failed. Try again.',
    };

    /** Readable message from an unknown rejection. */
    function messageOf(error) {
      return error instanceof Error ? error.message : String(error);
    }

    /** Clipboard write: the shell helper first, then the selection-based fallback. */
    async function copyText(text) {
      if (typeof ui.writeClipboard === 'function') {
        try {
          if (await ui.writeClipboard(text)) return true;
        } catch {
          /* fall through to the selection-based path */
        }
      }
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
        area.remove();
        return copied === true;
      } catch {
        return false;
      }
    }

    /**
     * Reserve the clipboard slot while the click still counts as user
     * activation: a ClipboardItem accepts a promise, so the text can arrive
     * seconds later when the export finishes.
     * @returns null when this browser cannot defer the write.
     */
    function beginDeferredWrite(preparation) {
      const clipboard = navigator.clipboard;
      if (typeof globalThis.ClipboardItem !== 'function') return null;
      if (clipboard === undefined || typeof clipboard.write !== 'function') return null;
      const data = preparation.then(
        (result) => new Blob([result.path], { type: 'text/plain' }),
      );
      try {
        return {
          promise: clipboard.write([new globalThis.ClipboardItem({ 'text/plain': data })]),
        };
      } catch {
        return null;
      }
    }

    /** Root-overlay toast for this bundle's settled outcomes. */
    function SessionExportToast(props) {
      const { useNotice, dismiss } = props;
      const notice = useNotice((state) => state.notice);
      if (notice === null) return null;
      const text = notice.detail === '' ? notice.text : `${notice.text} ${notice.detail}`;
      if (notice.kind === 'success') {
        return jsx(ui.Toast, { text, tone: 'success', onDone: dismiss, key: notice.seq });
      }
      return jsx(ui.Toast, {
        text,
        icon: jsx(ui.IconWarningOutlineRegular, {}),
        onDone: dismiss,
        key: notice.seq,
      });
    }

    return {
      inject: ['slots', 'locale', 'contextMenus'],
      apply(ctx) {
        const exportState = createSnapshotStore({ busy: false, notice: null });
        let noticeSeq = 0;

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-path-export: dictionaries');
        const t = ctx.locale.bind(NS);

        /** Publish one settled outcome to the root toast. */
        function notify(kind, text, detail = '') {
          exportState.update((state) => {
            state.notice = { kind, text, detail, seq: ++noticeSeq };
          });
        }

        /** Read the shipped transcript and let the Host write the export folder. */
        async function runExport(sessionId) {
          const markdown = await fetch(
            `${MARKDOWN_ROUTE}?${new URLSearchParams({ sessionId: String(sessionId) })}`,
          );
          if (!markdown.ok) throw new Error(`HTTP ${markdown.status}`);
          const body = await markdown.text();
          const written = await fetch(FILE_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: String(sessionId), markdown: body }),
          });
          const result = await written.json().catch(() => ({}));
          if (!written.ok || typeof result.path !== 'string') {
            throw new Error(typeof result.error === 'string' ? result.error : `HTTP ${written.status}`);
          }
          return result;
        }

        /** Finish one export: copy the folder path and report through the toast. */
        async function settle(preparation, deferred) {
          try {
            const result = await preparation;
            let copied = false;
            if (deferred !== null) {
              try {
                await deferred.promise;
                copied = true;
              } catch {
                copied = await copyText(result.path);
              }
            } else {
              copied = await copyText(result.path);
            }
            const withMedia = typeof result.media === 'number' && result.media > 0;
            if (!copied) notify('success', t('toast.pathNotCopied'), result.path);
            else {
              notify('success', t(withMedia ? 'toast.pathCopiedWithMedia' : 'toast.pathCopied'), result.path);
            }
          } catch (error) {
            notify('failed', t('toast.exportFailed'), messageOf(error));
          } finally {
            exportState.update((state) => {
              state.busy = false;
            });
          }
        }

        /** Export one Session to `<outDir>/<sessionId>/` and copy that path. */
        function exportPath(sessionId) {
          if (exportState.getSnapshot().busy) return;
          exportState.update((state) => {
            state.busy = true;
          });
          const preparation = runExport(sessionId);
          const deferred = beginDeferredWrite(preparation);
          void settle(preparation, deferred);
        }

        ctx.slots.inject('contextMenu.icon', () =>
          ctx.slots.register({ name: 'contextMenu.icon', key: ICON_KEY }, ui.IconFolderOpenRegular),
        );

        /**
         * One contribution per Session menu target family.
         *
         * `sessionHeader` is the conversation header's “…” trigger; `session` is
         * the sidebar Session row's trigger, where the row sits right after the
         * shipped “copy Session ID” row and before “open in app”.
         */
        const CONTRIBUTION_ID = 'session-path-export.export';

        const MENUS = [
          { target: 'sessionHeader', order: HEADER_ORDER },
          { target: 'session', order: SIDEBAR_ORDER },
        ];

        for (const menu of MENUS) {
          ctx.effect(
            () =>
              ctx.contextMenus.register({
                id: `${CONTRIBUTION_ID}.${menu.target}`,
                target: menu.target,
                order: menu.order,
                observe: () => [exportState, ctx.locale],
                resolve: ({ sessionId }) => [
                  {
                    id: 'exportPath',
                    label: t('menu.exportPath'),
                    icon: { key: ICON_KEY },
                    disabled: exportState.getSnapshot().busy,
                    run: () => {
                      exportPath(sessionId);
                    },
                  },
                ],
              }),
            `session-path-export: ${menu.target} row`,
          );
        }

        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'session-path-export.toast',
              locale: NS,
              inject: () => ({
                hooks: { notice: exportState },
                dismiss: () => {
                  exportState.update((state) => {
                    state.notice = null;
                  });
                },
              }),
            },
            SessionExportToast,
          ),
        );
      },
    };
  },
});

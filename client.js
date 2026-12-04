window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory(require) {
    const { createElement: h, useLayoutEffect, useRef, useSyncExternalStore } = require('react')
    const namespace = 'sessionDelete'
    const deletePath = 'api/dsh-session-delete'
    const icon = 'session-delete.trash'
    const translations = {
      zh: {
        action: '删除此会话',
        confirm: '永久删除',
        cancel: '取消',
        pending: '正在删除…',
        description: '这将永久删除「{title}」及其附属会话的本地记录，并停止该会话正在运行的工作。此操作无法撤销。',
        success: '已删除会话',
        busy: '该会话仍有活动或正被另一个 DSH 进程使用。请稍后重试。',
        lifecycle: '当前 DSH 无法安全关闭该会话。请确认插件与 DSH 版本匹配。',
        storage: '无法确认会话文件的位置。请检查 DSH 会话存储配置。',
        forbidden: '当前连接没有删除会话的权限。',
        partial: '部分记录已删除，剩余清理未完成。请刷新侧栏查看结果。',
        failed: '未能确认删除结果。请刷新侧栏后再试。',
      },
      en: {
        action: 'Delete this session',
        confirm: 'Delete permanently',
        cancel: 'Cancel',
        pending: 'Deleting…',
        description: 'Permanently delete the local history for “{title}” and its attached subagent sessions, and stop its active work. This action cannot be undone.',
        success: 'Session deleted',
        busy: 'This session still has active work or is open in another DSH process. Try again shortly.',
        lifecycle: 'DSH cannot safely close this session. Check that the plugin and DSH versions match.',
        storage: 'Could not verify the log location. Check the DSH session storage settings.',
        forbidden: 'This connection does not have permission to delete sessions.',
        partial: 'Some records were deleted, but cleanup did not finish. Refresh the sidebar to check the result.',
        failed: 'Could not confirm the deletion. Refresh the sidebar before trying again.',
      },
    }
    const errorLabels = new Set(['busy', 'lifecycle', 'storage', 'forbidden', 'partial'])

    const styles = `
      .dsh-session-delete-dialog {
        box-sizing: border-box; max-width: min(420px, calc(100vw - 48px));
        max-height: calc(100dvh - 48px); overflow: auto; padding: 22px 24px;
        border: 1px solid var(--dsw-alias-border-l3); border-radius: 16px;
        color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
        font: inherit;
      }
      .dsh-session-delete-dialog::backdrop { background: var(--dsw-alias-bg-mask-1); }
      .dsh-session-delete-dialog h2 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
      .dsh-session-delete-dialog p { margin: 0; line-height: 1.5; overflow-wrap: anywhere; }
      .dsh-session-delete-dialog [role=alert] { margin-top: 12px; color: var(--dsw-alias-state-error-primary); }
      .dsh-session-delete-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 20px; }
      .dsh-session-delete-actions button {
        padding: 7px 14px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px;
        color: inherit; background: transparent; font: inherit; cursor: pointer;
      }
      .dsh-session-delete-actions button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .dsh-session-delete-actions button:disabled { opacity: .55; cursor: progress; }
      .dsh-session-delete-actions .dsh-session-delete-confirm {
        color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary);
        font-weight: 600;
      }
    `

    function TrashIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M2.5 4h11M6 4V2.5h4V4m2.5 0-.8 9.3H4.3L3.5 4M6.5 6.5v4m3-4v4',
          stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function DeleteDialog({ t, source, cancel, confirm }) {
      const item = useSyncExternalStore(source.subscribe, source.getSnapshot)
      const dialog = useRef(null)
      const cancelButton = useRef(null)
      const open = item !== null
      useLayoutEffect(() => {
        if (!open) return
        const element = dialog.current
        element.showModal()
        cancelButton.current.focus()
        return () => { element.close() }
      }, [open])

      if (!open) return null
      return h('dialog', {
        ref: dialog,
        className: 'dsh-session-delete-dialog',
        'aria-labelledby': 'dsh-session-delete-title',
        'aria-describedby': 'dsh-session-delete-description',
        onCancel(event) { event.preventDefault(); cancel() },
      },
      h('style', null, styles),
      h('h2', { id: 'dsh-session-delete-title' }, t('action')),
      h('p', { id: 'dsh-session-delete-description' }, t('description', { title: item.target.displayTitle })),
      item.error ? h('p', { role: 'alert' }, t(item.error)) : null,
      h('div', { className: 'dsh-session-delete-actions' },
        h('button', { type: 'button', ref: cancelButton, disabled: item.pending, onClick: cancel }, t('cancel')),
        h('button', {
          type: 'button', className: 'dsh-session-delete-confirm', disabled: item.pending || item.error === 'partial', onClick: confirm,
        }, t(item.pending ? 'pending' : 'confirm'))))
    }

    return {
      inject: ['contextMenus', 'locale', 'remoteAccess', 'sessions', 'slots'],
      apply(ctx) {
        let item = null
        let disposed = false
        const listeners = new Set()
        const source = {
          getSnapshot: () => item,
          subscribe(listener) {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
        }
        const publish = value => {
          item = value
          for (const listener of listeners) listener()
        }
        const open = target => { if (item === null) publish({ target, pending: false }) }
        const cancel = () => { if (item?.pending !== true) publish(null) }
        const t = ctx.locale.bind(namespace)

        const confirm = async () => {
          if (item === null || item.pending || item.error === 'partial') return
          const { target } = item
          publish({ target, pending: true })
          let result
          try {
            const response = await fetch(deletePath, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: target.sessionId, confirm: true }),
            })
            result = response.status === 401 || response.status === 403
              ? { ok: false, error: { code: 'forbidden' } }
              : await response.json()
          } catch {
            // Losing the response does not cancel an accepted Host deletion.
            result = { ok: false, error: { code: 'failed' } }
          }
          if (disposed) return
          void ctx.sessions.refresh().catch(error => ctx.logger.warn('session-delete: sidebar refresh failed', error))
          if (result?.ok === true) {
            publish(null)
            ctx.contextMenus.notify(t('success'), true)
          } else {
            const code = result?.error?.code
            publish({ target, pending: false, error: errorLabels.has(code) ? code : 'failed' })
          }
        }

        ctx.effect(() => () => { disposed = true; listeners.clear() }, 'session-delete: dialog lifetime')
        ctx.effect(() => ctx.locale.register(namespace, translations), 'session-delete: dictionaries')
        ctx.remoteAccess.whenAccess('dsh-session-delete/delete', () => ctx.contextMenus.register({
          id: 'session.delete-permanently', target: 'session', order: 700,
          observe: () => [ctx.locale],
          resolve: target => [{
            id: 'delete', label: t('action'), danger: true, afterContent: true,
            separatorBefore: true, icon: { key: icon }, run: () => open(target),
          }],
        }))
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: icon }, TrashIcon))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'session-delete', locale: namespace, inject: () => ({ source, cancel, confirm }),
        }, DeleteDialog))
      },
    }
  },
})

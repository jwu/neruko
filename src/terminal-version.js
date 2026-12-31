import width from 'string-width'
import { deployedVersion, isCommit, runningVersion as tui } from './version.js'

function mismatch(host) {
  return host && tui && host !== tui
}

export function versionStatus(client) {
  let connection, host = null, deployed = null, interval, refresh, pending, retry = false
  function current() {
    const peer = client && 'current' in client ? client.current : client
    return peer?.status === 'disconnected' || peer?.status === 'closed' ? null : peer
  }
  function value() {
    const update = tui && deployed !== tui ? deployed : null
    return { host: connection === current() ? host : null, tui, deployed, update }
  }

  // A Host process cannot change commit within one connection.
  function check(reason = 'poll') {
    const peer = current()
    const next = deployedVersion()
    const changed = connection !== peer
    if (changed) {
      pending?.cancel()
      connection = peer
      host = null
    }
    if (reason === 'start' || changed || next !== deployed) {
      deployed = next
      refresh?.()
    }
    if (!peer || (!changed && reason === 'poll' && !retry)) return
    if (pending) return pending.promise
    const { promise, resolve } = Promise.withResolvers()
    retry = false
    const timer = setTimeout(() => { retry = true; finish(null) }, 1500)
    function finish(result) {
      if (pending?.promise !== promise) return
      clearTimeout(timer)
      pending = null
      resolve()
      if (peer !== current()) return
      const commit = isCommit(result?.commit) ? result.commit : null
      if (host !== commit) {
        host = commit
        refresh?.()
      }
    }
    pending = { promise, cancel() { clearTimeout(timer); pending = null; resolve() } }
    Promise.resolve().then(() => peer.call('version')).then(finish, () => finish(null))
    return promise
  }

  return {
    start(render) {
      refresh = render
      if (interval) return
      interval = setInterval(check, 2000)
      interval.unref()
      check('start')
    },
    stop() {
      clearInterval(interval)
      interval = refresh = undefined
      pending?.cancel()
    },
    get value() { return value() },
    async describe() {
      await check('manual')
      const { host, deployed, update } = value()
      const lines = [`Host ${host ?? '未知'}`, `TUI ${tui ?? '未知'}`, `已部署 ${deployed ?? '未知'}`]
      if (mismatch(host)) lines.push('Host 与 TUI 版本不一致')
      lines.push(update ? `TUI 可更新至 ${update}` : `TUI 可用更新：${deployed && tui ? '无' : '未知'}`)
      return lines.join('\n')
    },
    footer(available, paint) {
      const { host, update } = value()
      const short = id => id?.slice(0, 7) ?? '?'
      const versions = ` Host ${short(host)} · TUI ${short(tui)}`
      const labels = mismatch(host) ? [versions + ' 版本不一致', versions + ' ≠', ' 版本不一致', ' 不一致', ' ≠'] : [versions]
      const arrow = update && available >= 2 ? ' ' + paint('update', '↑') : ''
      const room = available - width(arrow)
      const label = labels.find(text => width(text) <= room)
      if (!label) return arrow
      if (!label.startsWith(versions)) return paint('muted', label) + arrow
      const suffix = label.slice(versions.length)
      return paint('muted', ' Host ') + paint('fg', short(host)) +
        paint('muted', ' · TUI ') + paint('fg', short(tui)) +
        (suffix ? paint('muted', suffix) : '') + arrow
    },
  }
}

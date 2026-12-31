// A project identifies the intended recipient. Discovery only supplies candidates.
// Select a transport once per operation, never retry a delivery on another route.
import { ProjectError, validAddress } from '../core/projects.js'

const direct = address => address?.startsWith('direct:')
export const agentAddress = address => validAddress(address) ||
  (typeof address === 'string' && /^direct:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(address))

export function agentRoutes(registry, link, herdr) {
  const peers = () => link?.list() ?? []
  async function discover({ address }) {
    if (direct(address)) return peers().filter(peer => peer.address === address)
    if (address) return herdr('discover', { address })
    let terminals
    try { terminals = await herdr('discover', {}) } catch (error) {
      const online = peers()
      if (!online.length) throw error
      return online
    }
    return [...peers(), ...terminals]
  }
  function match(project, address) {
    const peer = peers().find(item => item.address === address)
    if (!peer || peer.project !== project) throw new ProjectError('直连已断开或项目不符，请重新发现并核对地址')
    return peer
  }
  function destination({ project, address }) {
    if (address === undefined) {
      const target = registry.get(project)
      const matches = peers().filter(peer => peer.project === project &&
        peer.machine === target.machine && peer.cwd === target.cwd)
      if (matches.length !== 1) throw new ProjectError('没有唯一匹配的直连，请用 /discover 核对后指定地址')
      address = matches[0].address
    }
    return address
  }
  function adopt({ project, address }) {
    address = destination({ project, address })
    if (!direct(address)) return herdr('adopt', { project, address })
    const peer = match(project, address)
    const existing = registry.list().find(row => row.name === project)
    if (existing && (existing.machine !== peer.machine || existing.cwd !== peer.cwd))
      throw new ProjectError('直连位置与已登记项目不符，请先核对项目目录')
    return registry.register(project, peer.machine, peer.cwd, address)
  }
  async function contact(method, params) {
    const target = registry.get(params.project)
    if (!direct(target.address)) return herdr(method, params)
    const peer = match(target.name, target.address)
    if (peer.machine !== target.machine || peer.cwd !== target.cwd) throw new ProjectError('直连位置已改变，请重新绑定')
    if (method === 'start') return peer
    return link.send(target.address, params.text)
  }
  function prepare(input) {
    const existing = registry.list().find(row => row.name === input.project)
    const previous = existing ? { ...existing } : null
    const address = input.kind === 'send' ? previous?.address : input.address
    if (!agentAddress(address)) throw new ProjectError('请先绑定在线 Lead')
    const snapshot = { ...input, address, previous }
    if (!direct(address)) return herdr('prepare', { snapshot })
    return registry.review(snapshot, match(input.project, address))
  }
  function confirm(snapshot) {
    const { project, address, kind, text } = snapshot
    if (!direct(address)) return herdr('confirm', { snapshot })
    const result = registry.review(snapshot, match(project, address), true)
    return kind === 'send' ? link.send(address, text) : result
  }
  return { discover, adopt, destination, contact, prepare, confirm }
}

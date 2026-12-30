// null follows the live tail. A numeric offset stays attached to the same
// message even when the Host's history window drops older entries.
export function transcriptScroll() {
  let top = null, marks = [], grab = null

  function reflow(next) {
    if (top !== null) {
      const anchor = marks.findLast(mark => mark.row <= top)
      if (anchor) {
        const updated = next.find(mark => mark.id === anchor.id)
        top = updated ? updated.row + top - anchor.row : 0
      }
    }
    marks = next
  }

  function layout(length, room) {
    const bottom = Math.max(0, length - room)
    if (!bottom) top = null
    const start = Math.min(top ?? bottom, bottom)
    const size = bottom && room > 1 ? Math.min(room - 1, Math.max(1, Math.round(room * room / length))) : 0
    const track = room - size
    const thumb = bottom ? Math.round(start * track / bottom) : 0
    return { start, bottom, size, thumb, track, following: top === null }
  }

  function move(event, length, room, columns) {
    const { type, x, y } = event
    const { start, bottom, size, thumb, track } = layout(length, room)
    const page = Math.max(1, room - 1)
    let target
    switch (type) {
      case 'wheel': target = start + event.lines; break
      case 'pageup': target = start - page; break
      case 'pagedown': target = start + page; break
      case 'top': target = 0; break
      case 'bottom': target = bottom; break
      case 'previous': target = marks.findLast(m => m.user && m.row < start)?.row ?? 0; break
      case 'next': target = marks.find(m => m.user && m.row > start)?.row ?? bottom; break
      case 'press':
        if (!size || x !== columns || y > room) return
        grab = y - 1 - thumb
        if (grab >= 0 && grab < size) return
        grab = Math.floor(size / 2)
        target = Math.round((y - 1 - grab) * bottom / track)
        break
      case 'drag':
        if (grab === null || !size) return
        target = Math.round((y - 1 - grab) * bottom / track)
        break
      case 'release': grab = null; return
      default: return
    }
    top = !bottom || target >= bottom ? null : Math.max(0, target)
  }

  return { reflow, layout, move, follow() { top = grab = null } }
}

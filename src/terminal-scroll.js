// null follows the live tail. A numeric offset stays attached to the same
// message even when the Host's history window drops older entries.
export function transcriptScroll() {
  let top = null, marks = [], grab = null, pinned = false

  // Keep the first message on its original screen row when the header is visible.
  function anchor() {
    if (top !== null) return marks.findLast(mark => mark.row <= top) ?? marks[0]
  }

  function reflow(next) {
    const current = anchor()
    if (current) {
      const updated = next.find(mark => mark.id === current.id)
      top = updated ? Math.max(0, updated.row + top - current.row) : 0
    }
    marks = next
  }

  function layout(length, room) {
    const bottom = Math.max(0, length - room)
    // A short viewport can gain a full page above it. Preserve even the blank
    // space below the anchor until the reader scrolls or returns to the tail.
    if (!bottom && !pinned) top = null
    const start = pinned ? top : Math.min(top ?? bottom, bottom)
    const size = bottom && room > 1 ? Math.min(room - 1, Math.max(2, Math.round(room * room / length))) : 0
    const track = room - size
    const thumb = bottom ? Math.round(Math.min(start, bottom) * track / bottom) : 0
    return { start, bottom, size, thumb, track, following: top === null }
  }

  function move(event, length, room, columns, canLoad) {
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
    const upward = type === 'top' || type === 'previous' || type === 'pageup' ||
      (type === 'wheel' && event.lines < 0) || ((type === 'press' || type === 'drag') && target < start)
    const nearTop = upward && target <= Math.min(3, page)
    pinned = upward && ((pinned && target > bottom) || (!bottom && canLoad && marks.length > 0))
    top = pinned || (bottom && target < bottom) ? Math.max(0, target) : null
    return { nearTop, changed: (top ?? bottom) !== start }
  }

  return {
    reflow, layout, move,
    snapshot() {
      const mark = anchor()
      if (mark) return { id: mark.id, offset: top - mark.row }
    },
    restore(saved) {
      const mark = marks.find(item => item.id === saved.id)
      if (!mark) return false
      top = Math.max(0, mark.row + saved.offset)
      pinned = true
      return true
    },
    get anchorId() { return anchor()?.id },
    get dragging() { return grab !== null },
    cancelDrag() { grab = null },
    get following() { return top === null },
    follow() { top = grab = null; pinned = false },
  }
}

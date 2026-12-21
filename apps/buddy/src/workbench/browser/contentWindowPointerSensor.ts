import type { Draggable } from '@dnd-kit/dom'
import { PointerSensor } from '@dnd-kit/dom'

type Options = Parameters<typeof PointerSensor.configure>[0]

// The stock sensor watches the main document and its frames, not opener-owned popups.
export class ContentWindowPointerSensor extends PointerSensor {
  #auxiliary?: AbortController

  protected override handlePointerDown(event: PointerEvent, source: Draggable, options: Options | undefined) {
    super.handlePointerDown(event, source, options)
    const doc = source.element?.ownerDocument
    if (!doc?.defaultView || !('sensor' in event) || event.sensor !== this)
      return
    const controller = this.#auxiliary = new doc.defaultView.AbortController()
    const { signal } = controller
    doc.body.addEventListener('lostpointercapture', (lost) => {
      if (lost.target === doc.body && lost.pointerId === event.pointerId && !this.manager.dragOperation.status.idle)
        this.handleCancel(lost)
    }, { signal })
    if (doc === document)
      return
    doc.addEventListener('pointermove', e => this.handlePointerMove(e, source), { signal })
    doc.addEventListener('pointerup', (e) => {
      if (e.pointerId !== event.pointerId)
        return
      const { status } = this.manager.dragOperation
      if (!status.idle) {
        e.preventDefault()
        e.stopPropagation()
        this.manager.actions.stop({ event: e, canceled: !status.initialized })
      }
      this.cleanup()
    }, { capture: true, signal })
    doc.addEventListener('pointercancel', e => this.handleCancel(e), { signal })
    doc.addEventListener('dragstart', e => e.preventDefault(), { capture: true, signal })
    doc.defaultView.addEventListener('blur', e => this.handleCancel(e), { signal })
  }

  protected override cleanup() {
    this.#auxiliary?.abort()
    this.#auxiliary = undefined
    super.cleanup()
  }
}

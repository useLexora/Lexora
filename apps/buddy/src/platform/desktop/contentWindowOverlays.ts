import type { DropdownMenuProps, TooltipInst } from 'naive-ui'
import type { PropType } from 'vue'
import { dropdownProps, modalProps, NDropdown, NModal, NPopover, NTooltip, popoverProps, tooltipProps } from 'naive-ui'
import { computed, defineComponent, h, shallowRef } from 'vue'
import { useContentWindowModal } from './useContentWindowModal'
import { useContentWindowPopup } from './useContentWindowPopup'
import { provideContentWindowScope, useContentWindowScope } from './useContentWindowScope'

export const ContentWindowTooltip = defineComponent({
  name: 'ContentWindowTooltip',
  inheritAttrs: false,
  // Naive UI shares the real trigger between a nested tooltip and its parent popover.
  __popover__: true,
  props: tooltipProps,
  setup(props, { attrs, slots, expose }) {
    const { overlayTarget } = useContentWindowScope()
    const tooltip = shallowRef<TooltipInst | null>(null)
    expose({
      setShow: (value: boolean) => tooltip.value?.setShow(value),
      syncPosition: () => tooltip.value?.syncPosition(),
    })
    return () => h(NTooltip, { ...attrs, ...props, ref: tooltip, to: overlayTarget.value ?? props.to }, slots)
  },
})

function popupProps<T extends { overBrowser: boolean }>({ overBrowser: _overBrowser, ...props }: T) {
  return props
}

function useAnchoredPopup(props: { show?: boolean, defaultShow?: boolean, overBrowser: boolean }, emit: (event: 'update:show', value: boolean) => void, onEscape?: (event: KeyboardEvent) => void) {
  const localShow = shallowRef(!!props.defaultShow)
  const show = computed(() => props.show ?? localShow.value)
  function update(value: boolean) {
    localShow.value = value
    emit('update:show', value)
  }
  const popup = useContentWindowPopup(show, () => {
    if (show.value)
      update(false)
  }, onEscape, props.overBrowser)
  if (props.overBrowser) {
    const scope = useContentWindowScope()
    provideContentWindowScope({ ownerDocument: scope.ownerDocument, overlayTarget: computed(() => show.value ? popup.overlayTarget.value : scope.overlayTarget.value) })
  }
  return { ...popup, show, update }
}

export const ContentWindowPopover = defineComponent({
  name: 'ContentWindowPopover',
  inheritAttrs: false,
  props: { ...popoverProps, overBrowser: Boolean },
  emits: { 'update:show': (value: boolean) => typeof value === 'boolean' },
  setup(props, { attrs, slots, emit }) {
    const { overlayTarget, marker, show, update } = useAnchoredPopup(props, emit)
    return () => h(NPopover, {
      ...attrs,
      ...popupProps(props),
      ...marker,
      'to': overlayTarget.value ?? props.to,
      'show': show.value,
      'onUpdate:show': update,
    }, { ...slots, trigger: slots.trigger && (() => slots.trigger!(marker)) })
  },
})

export const ContentWindowDropdown = defineComponent({
  name: 'ContentWindowDropdown',
  inheritAttrs: false,
  props: { ...dropdownProps, overBrowser: Boolean },
  emits: { 'update:show': (value: boolean) => typeof value === 'boolean', 'escape': (_event: KeyboardEvent) => true },
  setup(props, { attrs, slots, emit }) {
    const { overlayTarget, marker, show, update } = useAnchoredPopup(props, emit, event => emit('escape', event))
    const menuProps: DropdownMenuProps = (option, options) => Object.assign({}, props.menuProps?.(option, options), marker)
    return () => h(NDropdown, {
      ...attrs,
      ...popupProps(props),
      ...(overlayTarget.value && { to: overlayTarget.value }),
      'menuProps': menuProps,
      'show': show.value,
      'onUpdate:show': update,
    }, { ...slots, default: slots.default && (() => slots.default!(marker)) })
  },
})

export const ContentWindowModal = defineComponent({
  name: 'ContentWindowModal',
  inheritAttrs: false,
  props: { ...modalProps, overlay: Object as PropType<HTMLElement> },
  emits: { 'update:show': (value: boolean) => typeof value === 'boolean' },
  setup(props, { attrs, slots, emit }) {
    const { overlayTarget } = useContentWindowScope()
    const native = useContentWindowModal(() => props.show, () => {
      const close = props.closeOnEsc
      props.onEsc?.()
      if (close)
        emit('update:show', false)
    }, computed(() => props.overlay ?? overlayTarget.value))
    return () => {
      const { overlay: _overlay, ...modal } = props
      return h(NModal, { ...attrs, ...modal, ...native.value, 'onUpdate:show': (value: boolean) => emit('update:show', value) }, slots)
    }
  },
})

import { nextTick } from 'vue'

const eclipseId = 'buddy-theme-eclipse'
const layer = '::view-transition-old(root)'

export function revealDesktopTheme(anchor: DOMRect, dark: boolean, apply: () => void) {
  if (!document.startViewTransition || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    apply()
    return
  }

  const x = anchor.left + anchor.width / 2
  const y = anchor.top + anchor.height / 2
  const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))
  const full = `${Math.ceil(radius) + 1}px`
  const root = document.documentElement
  const previous = document.activeViewTransition && document.getAnimations().find(animation => animation.id === eclipseId)
  const from = previous
    ? getComputedStyle(root, layer).getPropertyValue('--buddy-eclipse-radius')
    : dark ? '0px' : full
  previous?.cancel()

  const transition = document.startViewTransition({
    types: ['buddy-theme'],
    update: async () => {
      transition.types.add('buddy-theme-live')
      apply()
      await nextTick()
      for (const animation of document.getAnimations()) {
        if (animation instanceof CSSTransition && (animation.transitionProperty.endsWith('color') || animation.transitionProperty === 'box-shadow'))
          animation.finish()
      }
    },
  })
  void transition.ready.then(() => {
    root.animate([from, dark ? full : '0px'].map(size => ({
      '--buddy-eclipse-center': `${x}px ${y}px`,
      '--buddy-eclipse-radius': size,
    })), {
      id: eclipseId,
      duration: 380,
      fill: 'forwards',
      easing: 'cubic-bezier(0.333, 0.517, 0.667, 1)',
      pseudoElement: layer,
    })
  }, () => {})
  return transition.updateCallbackDone
}

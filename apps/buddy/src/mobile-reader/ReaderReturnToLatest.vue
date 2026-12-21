<script setup lang="ts">
import { ArrowClockwise16Regular, ArrowDown16Regular } from '@vicons/fluent'

defineProps<{
  label: string
  loading: boolean
  failed: boolean
  shape: 'rounded' | 'cut'
  accentBar: boolean
}>()

const emit = defineEmits<{
  activate: []
}>()
</script>

<template>
  <button
    type="button"
    class="latest-button"
    :class="{ 'latest-failed': failed, 'latest-cut': shape === 'cut' }"
    :data-latest-shape="shape"
    :disabled="loading"
    :aria-busy="loading"
    :aria-label="label"
    :title="label"
    @click="emit('activate')"
  >
    <span class="latest-button__underlay" aria-hidden="true" />
    <span class="latest-button__shell">
      <span class="latest-button__face">
        <span v-if="accentBar" class="latest-button__accent" aria-hidden="true" />
        <span v-if="loading" class="latest-spinner" aria-hidden="true" />
        <ArrowClockwise16Regular v-else-if="failed" class="latest-icon" aria-hidden="true" />
        <ArrowDown16Regular v-else class="latest-icon" aria-hidden="true" />
      </span>
    </span>
  </button>
</template>

<style scoped lang="scss">
.latest-button {
  position: absolute;
  z-index: 3;
  bottom: 2px;
  left: 50%;
  transform: translateX(-50%);
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  min-height: 40px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--reader-latest-icon, var(--reader-muted));
  box-shadow: none;
  cursor: pointer;
  animation: latest-enter 160ms cubic-bezier(0.2, 0, 0, 1);
  -webkit-tap-highlight-color: transparent;

  &:active {
    background: transparent;
  }

  &:disabled {
    opacity: 0.85;
  }

  &:focus-visible {
    outline: none;
  }

  &:focus-visible .latest-button__shell {
    outline: 2px solid var(--buddy-focus-ring, var(--reader-accent));
    outline-offset: 2px;
  }
}

.latest-button__underlay,
.latest-button__shell {
  grid-area: 1 / 1;
  width: 24px;
  height: 24px;
  pointer-events: none;
}

.latest-button__underlay {
  border-radius: var(--reader-latest-radius, var(--buddy-radius-micro));
  background: var(--reader-latest-underlay, transparent);
  transform: translate(var(--reader-latest-offset, 0px), var(--reader-latest-offset, 0px));
}

.latest-button__shell {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1px;
  border-radius: var(--reader-latest-radius, var(--buddy-radius-micro));
  background: var(--reader-latest-border, var(--reader-border));
  box-shadow: var(--reader-latest-shadow, var(--buddy-shadow-soft));
  transition:
    background-color 100ms cubic-bezier(0.2, 0, 0, 1),
    transform 100ms cubic-bezier(0.2, 0, 0, 1);
}

.latest-button__face {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  border-radius: calc(var(--reader-latest-radius, var(--buddy-radius-micro)) - 1px);
  background: var(--reader-latest-bg, var(--reader-panel));
  transition:
    background-color 100ms cubic-bezier(0.2, 0, 0, 1),
    color 100ms cubic-bezier(0.2, 0, 0, 1);
}

.latest-button.latest-cut {
  &:focus-visible {
    outline: 2px solid var(--buddy-focus-ring, var(--reader-accent));
    outline-offset: -6px;
    border-radius: 4px;
  }

  &:focus-visible .latest-button__shell {
    outline: none;
  }

  .latest-button__underlay,
  .latest-button__shell {
    border-radius: 0;
    clip-path: polygon(
      4.5px 0,
      calc(100% - 4.5px) 0,
      100% 4.5px,
      100% calc(100% - 4.5px),
      calc(100% - 4.5px) 100%,
      4.5px 100%,
      0 calc(100% - 4.5px),
      0 4.5px
    );
  }

  .latest-button__face {
    border-radius: 0;
    clip-path: polygon(
      3.9px 0,
      calc(100% - 3.9px) 0,
      100% 3.9px,
      100% calc(100% - 3.9px),
      calc(100% - 3.9px) 100%,
      3.9px 100%,
      0 calc(100% - 3.9px),
      0 3.9px
    );
  }
}

.latest-button__accent {
  position: absolute;
  top: 0;
  left: 4.5px;
  right: 4.5px;
  height: 1.5px;
  background: var(--reader-latest-accent-bar);
  pointer-events: none;
}

.latest-button:active:not(:disabled) {
  color: var(--reader-latest-active-icon, var(--reader-accent));

  .latest-button__shell {
    background: var(--reader-latest-active-border, var(--buddy-accent-border, var(--reader-accent)));
    transform: translate(
      calc(var(--reader-latest-offset, 0px) * 0.5),
      calc(var(--reader-latest-offset, 0px) * 0.5)
    );
  }

  .latest-button__face {
    background: var(--reader-latest-active-bg, var(--buddy-accent-surface-subtle, var(--reader-brush)));
  }
}

.latest-button.latest-failed {
  color: var(--buddy-status-danger-text, var(--reader-accent));

  .latest-button__shell {
    background: var(--buddy-status-danger-border, var(--reader-accent));
  }

  .latest-button__accent {
    background: var(--buddy-status-danger-text, var(--reader-accent));
  }
}

.latest-icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
}

.latest-spinner {
  width: 12px;
  height: 12px;
  border: 1.5px solid var(--reader-latest-border, var(--reader-border));
  border-top-color: currentColor;
  border-radius: 50%;
  animation: latest-spin 0.8s linear infinite;
}

@keyframes latest-enter {
  from {
    opacity: 0;
    transform: translate(-50%, 6px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: translateX(-50%);
  }
}

@keyframes latest-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .latest-button {
    animation: none;
  }

  .latest-button__shell,
  .latest-button__face {
    transition: none;
  }

  .latest-spinner {
    animation: none;
  }
}
</style>

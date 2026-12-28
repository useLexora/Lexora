import { describe, expect, it } from 'vitest'
import { AWAITING_ANSWER_EVENT_TYPE, shouldFlashTaskbar, shouldShowDesktopNotification } from '../desktopNotificationPolicy'

const settings = {
  notificationsEnabled: true,
  subtaskNotificationsEnabled: true,
  notifyWhenFocused: false,
  taskbarFlashEnabled: true,
}

describe('desktopNotificationPolicy', () => {
  it('shows system notifications for attention events when enabled', () => {
    expect(shouldShowDesktopNotification({
      eventType: 'run.completed',
      isWindowFocused: false,
      settings,
    })).toBe(true)
    expect(shouldShowDesktopNotification({
      eventType: 'run.cancelled',
      isWindowFocused: false,
      settings,
    })).toBe(false)
    expect(shouldShowDesktopNotification({
      eventType: 'run.completed',
      isWindowFocused: true,
      settings,
    })).toBe(false)
    expect(shouldShowDesktopNotification({
      eventType: 'run.completed',
      isWindowFocused: true,
      settings: { ...settings, notifyWhenFocused: true },
    })).toBe(true)
  })

  it('flashes the taskbar only while unfocused and when the toggle is on', () => {
    expect(shouldFlashTaskbar({
      eventType: 'run.completed',
      isWindowFocused: false,
      settings,
    })).toBe(true)
    expect(shouldFlashTaskbar({
      eventType: 'approval.requested',
      isWindowFocused: false,
      settings,
    })).toBe(true)
    expect(shouldFlashTaskbar({
      eventType: 'run.completed',
      isWindowFocused: true,
      settings: { ...settings, notifyWhenFocused: true },
    })).toBe(false)
    expect(shouldFlashTaskbar({
      eventType: 'run.completed',
      isWindowFocused: false,
      settings: { ...settings, taskbarFlashEnabled: false },
    })).toBe(false)
    expect(shouldFlashTaskbar({
      eventType: 'run.completed',
      isWindowFocused: false,
      settings: { ...settings, notificationsEnabled: false },
    })).toBe(false)
    expect(shouldFlashTaskbar({
      eventType: 'run.completed',
      isSubtask: true,
      isWindowFocused: false,
      settings: { ...settings, subtaskNotificationsEnabled: false },
    })).toBe(false)
  })

  it('treats a blocking answer wait as a notifiable attention event on the question path', () => {
    expect(AWAITING_ANSWER_EVENT_TYPE).toBe('question.awaiting_answer')
    expect(shouldShowDesktopNotification({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: false,
      settings,
    })).toBe(true)
    expect(shouldShowDesktopNotification({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: false,
      settings: { ...settings, notificationsEnabled: false },
    })).toBe(false)
    expect(shouldShowDesktopNotification({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: true,
      settings,
    })).toBe(false)
    expect(shouldShowDesktopNotification({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: true,
      settings: { ...settings, notifyWhenFocused: true },
    })).toBe(true)
    expect(shouldShowDesktopNotification({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isSubtask: true,
      isWindowFocused: false,
      settings: { ...settings, subtaskNotificationsEnabled: false },
    })).toBe(false)
    expect(shouldShowDesktopNotification({
      eventType: 'question.resolved',
      isWindowFocused: false,
      settings,
    })).toBe(false)
  })

  it('flashes the taskbar for a blocking answer wait only while unfocused and enabled', () => {
    expect(shouldFlashTaskbar({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: false,
      settings,
    })).toBe(true)
    expect(shouldFlashTaskbar({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: true,
      settings: { ...settings, notifyWhenFocused: true },
    })).toBe(false)
    expect(shouldFlashTaskbar({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: false,
      settings: { ...settings, taskbarFlashEnabled: false },
    })).toBe(false)
    expect(shouldFlashTaskbar({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: false,
      settings: { ...settings, notificationsEnabled: false },
    })).toBe(false)
    expect(shouldFlashTaskbar({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isSubtask: true,
      isWindowFocused: false,
      settings: { ...settings, subtaskNotificationsEnabled: false },
    })).toBe(false)
  })
})

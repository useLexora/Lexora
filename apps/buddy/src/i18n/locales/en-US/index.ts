import app from './app'
import applicationLogs from './applicationLogs'
import approvals from './approvals'
import automations from './automations'
import chat from './chat'
import connectionRuntime from './connectionRuntime'
import connections from './connections'
import connectionSsh from './connectionSsh'
import delivery from './delivery'
import diagnostics from './diagnostics'
import discovery from './discovery'
import images from './images'
import mcp from './mcp'
import models from './models'
import onboarding from './onboarding'
import questions from './questions'
import settings from './settings'
import skills from './skills'
import speech from './speech'
import tasks from './tasks'
import usage from './usage'

export default {
  ...questions,
  ...images,
  ...app,
  ...applicationLogs,
  ...approvals,
  ...automations,
  ...chat,
  ...connectionRuntime,
  ...connections,
  ...connectionSsh,
  ...delivery,
  ...diagnostics,
  ...mcp,
  ...models,
  ...onboarding,
  ...discovery,
  ...settings,
  ...skills,
  ...speech,
  ...tasks,
  ...usage,
}

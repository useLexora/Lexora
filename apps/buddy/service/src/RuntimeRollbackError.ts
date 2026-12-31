// The daemon must distinguish a failed start from a failed release of resources
// acquired before the Runtime handle could be returned.
export class RuntimeRollbackError extends AggregateError {
  constructor(startup: unknown, cleanup: unknown) {
    super([startup, cleanup], 'Runtime initialization and cleanup failed', {
      cause: startup instanceof RuntimeRollbackError ? startup.cause : startup,
    })
  }
}

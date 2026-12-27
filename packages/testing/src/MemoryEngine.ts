/**
 * Reference in-memory flow engine with an externally owned replay store.
 *
 * @since 0.0.0
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import type * as Scope from "effect/Scope"
import {
  type EngineSubject as EngineSubjectService,
  EngineSubject as EngineSubjectTag,
  type ExecutionResult,
  type FlowSpec,
  type JournalEntryLike,
  type StepSpec
} from "./EngineSubject.ts"
import { EngineUnavailableError } from "./TestingError.ts"

type ExecutionStatus = ExecutionResult["status"] | "running"

interface StoredExecution {
  readonly executionId: string
  readonly flow: FlowSpec
  readonly payload: unknown
  readonly idempotencyKey: string | undefined
  readonly journal: ReadonlyArray<JournalEntryLike>
  readonly completed: ReadonlyMap<string | number, unknown>
  readonly status: ExecutionStatus
  readonly value: unknown
}

interface StoreState {
  readonly executions: ReadonlyMap<string, StoredExecution>
  readonly idempotencyIndex: ReadonlyMap<string, string>
  readonly nextExecutionId: number
}

const EngineStoreTypeId: unique symbol = Symbol.for("/testing/MemoryEngine/EngineStore")

/**
 * Persistent state shared by one or more in-memory engine instances.
 *
 * The store owns flow specifications, journals, terminal results, and the
 * idempotency index. Live fibers are intentionally engine-local.
 *
 * @category models
 * @since 0.0.0
 */
export interface EngineStore {
  readonly [EngineStoreTypeId]: Ref.Ref<StoreState>
}

interface ActiveExecution {
  readonly deferred: Deferred.Deferred<ExecutionResult>
  fiber: Fiber.Fiber<ExecutionResult> | undefined
  activeStepKey: string | undefined
}

interface StepOutcome {
  readonly status: "completed" | "failed" | "suspended"
  readonly value: unknown
}

type Modification<A> =
  | { readonly found: false }
  | { readonly found: true; readonly value: A }

const makeResult = (
  executionId: string,
  status: ExecutionResult["status"],
  value: unknown
): ExecutionResult => value === undefined ? { executionId, status } : { executionId, status, value }

const storedResult = (execution: StoredExecution): ExecutionResult =>
  makeResult(
    execution.executionId,
    execution.status === "running" ? "suspended" : execution.status,
    execution.value
  )

const unavailable = (message: string): EngineUnavailableError => new EngineUnavailableError({ message })

const getExecution = (
  store: EngineStore,
  executionId: string
): Effect.Effect<StoredExecution, EngineUnavailableError> =>
  Ref.get(store[EngineStoreTypeId]).pipe(
    Effect.flatMap((state) => {
      const execution = state.executions.get(executionId)
      return execution === undefined
        ? Effect.fail(unavailable(`Execution ${executionId} is unavailable`))
        : Effect.succeed(execution)
    })
  )

const modifyExecution = <A>(
  store: EngineStore,
  executionId: string,
  f: (execution: StoredExecution) => readonly [A, StoredExecution]
): Effect.Effect<A, EngineUnavailableError> =>
  Ref.modify<StoreState, Modification<A>>(store[EngineStoreTypeId], (state) => {
    const execution = state.executions.get(executionId)
    if (execution === undefined) {
      return [
        { found: false as const },
        state
      ] as const
    }
    const [value, updated] = f(execution)
    const executions = new Map(state.executions)
    executions.set(executionId, updated)
    return [{ found: true as const, value }, { ...state, executions }] as const
  }).pipe(
    Effect.flatMap((result) =>
      result.found
        ? Effect.succeed(result.value)
        : Effect.fail(unavailable(`Execution ${executionId} is unavailable`))
    )
  )

const appendEntry = (
  store: EngineStore,
  executionId: string,
  stepKey: string,
  kind: string,
  outcome: JournalEntryLike["outcome"],
  value: unknown
): Effect.Effect<JournalEntryLike, EngineUnavailableError> =>
  modifyExecution(store, executionId, (execution) => {
    const entry: JournalEntryLike = value === undefined
      ? {
        index: execution.journal.length,
        stepKey,
        kind,
        outcome
      }
      : {
        index: execution.journal.length,
        stepKey,
        kind,
        outcome,
        value
      }
    return [entry, { ...execution, journal: [...execution.journal, entry] }] as const
  })

const stepKind = (flow: FlowSpec, stepKey: string): string => {
  const visit = (steps: ReadonlyArray<StepSpec>): string | undefined => {
    for (const step of steps) {
      if (step.key === stepKey) return step.kind
      if (step.kind === "race") {
        const found = visit(step.branches)
        if (found !== undefined) return found
      }
    }
    return undefined
  }
  return visit(flow.steps) ?? "step"
}

// Branch entries describe what happened inside a race. Only a top-level
// completion advances the replay frontier. Repeated unsealed steps have
// distinct positions, even when their keys match a branch or another step.
const replayKey = (step: StepSpec, position: number): string | number =>
  step.sealed ? `${step.kind}:${step.key}` : position

const firstFrontier = (execution: StoredExecution): StepSpec | undefined =>
  execution.flow.steps.find((step, position) => !execution.completed.has(replayKey(step, position)))

const setStatus = (
  store: EngineStore,
  executionId: string,
  status: ExecutionStatus,
  value: unknown
): Effect.Effect<ExecutionResult, EngineUnavailableError> =>
  modifyExecution(store, executionId, (execution) => {
    const updated: StoredExecution = { ...execution, status, value }
    return [storedResult(updated), updated] as const
  })

const suspendIfRunning = (
  store: EngineStore,
  executionId: string,
  activeStepKey: string | undefined
): Effect.Effect<ExecutionResult, EngineUnavailableError> =>
  modifyExecution(store, executionId, (execution) => {
    if (execution.status !== "running") {
      return [storedResult(execution), execution] as const
    }
    const frontier = activeStepKey === undefined
      ? firstFrontier(execution)
      : undefined
    const stepKey = activeStepKey ?? frontier?.key
    const journal = stepKey === undefined
      ? execution.journal
      : [
        ...execution.journal,
        {
          index: execution.journal.length,
          stepKey,
          kind: stepKind(execution.flow, stepKey),
          outcome: "suspended" as const
        }
      ]
    const updated: StoredExecution = {
      ...execution,
      journal,
      status: "suspended"
    }
    return [storedResult(updated), updated] as const
  })

const abort = (
  store: EngineStore,
  executionId: string,
  activeStepKey: string | undefined
): Effect.Effect<ExecutionResult, EngineUnavailableError> =>
  modifyExecution(store, executionId, (execution) => {
    if (execution.status === "completed" || execution.status === "failed" || execution.status === "aborted") {
      return [storedResult(execution), execution] as const
    }
    const frontier = activeStepKey === undefined
      ? firstFrontier(execution)
      : undefined
    const stepKey = activeStepKey ?? frontier?.key
    const journal = stepKey === undefined
      ? execution.journal
      : [
        ...execution.journal,
        {
          index: execution.journal.length,
          stepKey,
          kind: stepKind(execution.flow, stepKey),
          outcome: "aborted" as const
        }
      ]
    const updated: StoredExecution = {
      ...execution,
      journal,
      status: "aborted",
      value: undefined
    }
    return [storedResult(updated), updated] as const
  })

const executeRaceBranch = (
  store: EngineStore,
  executionId: string,
  branch: StepSpec,
  input: unknown,
  index: number,
  settled: Set<number>
): Effect.Effect<unknown, unknown> => {
  const effect = branch.kind === "step"
    ? Effect.suspend(() => branch.run(input))
    : executeRace(store, executionId, branch, input)
  return effect.pipe(
    Effect.onExit((exit) => {
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return Effect.void
      settled.add(index)
      return appendEntry(
        store,
        executionId,
        branch.key,
        branch.kind,
        Exit.isSuccess(exit) ? "completed" : "failed",
        Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause)
      ).pipe(Effect.asVoid, Effect.orDie)
    })
  )
}

const executeRace = (
  store: EngineStore,
  executionId: string,
  race: Extract<StepSpec, { readonly kind: "race" }>,
  input: unknown
): Effect.Effect<unknown, unknown> =>
  Effect.suspend(() => {
    if (race.branches.length === 0) {
      return Effect.fail(unavailable(`Race ${race.key} has no branches`))
    }
    const settled = new Set<number>()
    return Effect.raceAll(
      race.branches.map((branch, index) => executeRaceBranch(store, executionId, branch, input, index, settled))
    ).pipe(
      Effect.tap(() =>
        Effect.gen(function*() {
          for (const [index, branch] of race.branches.entries()) {
            if (!settled.has(index)) {
              yield* appendEntry(store, executionId, branch.key, branch.kind, "aborted", undefined)
            }
          }
        }).pipe(Effect.orDie)
      )
    )
  })

const executeStep = (
  store: EngineStore,
  executionId: string,
  step: StepSpec,
  input: unknown,
  active: ActiveExecution,
  position: number
): Effect.Effect<StepOutcome, EngineUnavailableError> =>
  getExecution(store, executionId).pipe(
    Effect.flatMap((execution) => {
      const key = replayKey(step, position)
      if (execution.completed.has(key)) {
        return Effect.succeed({ status: "completed" as const, value: execution.completed.get(key) })
      }

      active.activeStepKey = step.key
      const effect = step.kind === "step"
        ? Effect.suspend(() => step.run(input))
        : executeRace(store, executionId, step, input)

      return Effect.exit(effect).pipe(
        Effect.flatMap((exit): Effect.Effect<StepOutcome, EngineUnavailableError> => {
          if (Exit.isSuccess(exit)) {
            return modifyExecution(store, executionId, (current) => {
              const completed = new Map(current.completed).set(key, exit.value)
              const journal = step.kind === "race" ? current.journal : [
                ...current.journal,
                {
                  index: current.journal.length,
                  stepKey: step.key,
                  kind: step.kind,
                  outcome: "completed" as const,
                  ...(exit.value === undefined ? {} : { value: exit.value })
                }
              ]
              return [undefined, { ...current, completed, journal }] as const
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  active.activeStepKey = undefined
                })
              ),
              Effect.as({ status: "completed" as const, value: exit.value })
            )
          }
          if (Cause.hasInterruptsOnly(exit.cause)) {
            return suspendIfRunning(
              store,
              executionId,
              active.activeStepKey
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  active.activeStepKey = undefined
                })
              ),
              Effect.map((result) => ({
                status: "suspended" as const,
                value: result.value
              }))
            )
          }
          const value = Cause.squash(exit.cause)
          return appendEntry(
            store,
            executionId,
            step.key,
            step.kind,
            "failed",
            value
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                active.activeStepKey = undefined
              })
            ),
            Effect.as({ status: "failed" as const, value })
          )
        })
      )
    })
  )

const execute = (
  store: EngineStore,
  executionId: string,
  active: ActiveExecution
): Effect.Effect<ExecutionResult, EngineUnavailableError> =>
  Effect.gen(function*() {
    const execution = yield* getExecution(store, executionId)
    let input = execution.payload
    for (const [position, step] of execution.flow.steps.entries()) {
      const outcome = yield* executeStep(store, executionId, step, input, active, position)
      if (outcome.status === "failed") {
        return yield* setStatus(store, executionId, "failed", outcome.value)
      }
      if (outcome.status === "suspended") {
        const suspended = yield* getExecution(store, executionId)
        return storedResult(suspended)
      }
      input = outcome.value
    }
    active.activeStepKey = undefined
    return yield* setStatus(store, executionId, "completed", input)
  })

const claimExecution = (
  store: EngineStore,
  options: {
    readonly flow: FlowSpec
    readonly payload: unknown
    readonly executionId?: string | undefined
    readonly idempotencyKey?: string | undefined
  }
): Effect.Effect<StoredExecution> =>
  Ref.modify(store[EngineStoreTypeId], (state) => {
    const joinedId = options.idempotencyKey === undefined
      ? undefined
      : state.idempotencyIndex.get(options.idempotencyKey)
    let nextExecutionId = state.nextExecutionId
    if (joinedId === undefined && options.executionId === undefined) {
      while (state.executions.has(`memory-${nextExecutionId}`)) {
        nextExecutionId += 1
      }
    }
    const executionId = joinedId ?? options.executionId ?? `memory-${nextExecutionId}`
    const existing = state.executions.get(executionId)
    if (existing !== undefined) {
      if (options.idempotencyKey === undefined || joinedId !== undefined) return [existing, state] as const
      const idempotencyIndex = new Map(state.idempotencyIndex).set(options.idempotencyKey, executionId)
      return [existing, { ...state, idempotencyIndex }] as const
    }

    const execution: StoredExecution = {
      executionId,
      flow: options.flow,
      payload: options.payload,
      idempotencyKey: options.idempotencyKey,
      journal: [],
      completed: new Map(),
      status: "suspended",
      value: undefined
    }
    const executions = new Map(state.executions)
    executions.set(executionId, execution)
    const idempotencyIndex = new Map(state.idempotencyIndex)
    if (options.idempotencyKey !== undefined) {
      idempotencyIndex.set(options.idempotencyKey, executionId)
    }
    return [
      execution,
      {
        executions,
        idempotencyIndex,
        nextExecutionId: options.executionId === undefined
          ? nextExecutionId + 1
          : state.nextExecutionId
      }
    ] as const
  })

/**
 * Creates an empty persistent store for memory-engine executions.
 *
 * @category constructors
 * @since 0.0.0
 */
export const makeStore = (): Effect.Effect<EngineStore> =>
  Ref.make<StoreState>({
    executions: new Map(),
    idempotencyIndex: new Map(),
    nextExecutionId: 0
  }).pipe(
    Effect.map((state): EngineStore => ({ [EngineStoreTypeId]: state }))
  )

/**
 * Constructs an in-memory engine whose durable state is held by `store`.
 *
 * Closing the construction scope interrupts only this engine instance's live
 * fibers. A fresh engine built with the same store replays completed journal
 * entries and continues at the first unfinished step.
 *
 * @category constructors
 * @since 0.0.0
 */
export const make = (
  store: EngineStore
): Effect.Effect<EngineSubjectService, never, Scope.Scope> =>
  Effect.gen(function*() {
    const scope = yield* Effect.scope
    const active = new Map<string, ActiveExecution>()

    const start = Effect.fnUntraced(function*(
      executionId: string
    ): Effect.fn.Return<ExecutionResult, EngineUnavailableError> {
      const running = active.get(executionId)
      if (running !== undefined) return yield* Deferred.await(running.deferred)

      const execution = yield* getExecution(store, executionId)
      if (
        execution.status === "completed" ||
        execution.status === "failed" ||
        execution.status === "aborted"
      ) {
        return storedResult(execution)
      }

      const deferred = Deferred.makeUnsafe<ExecutionResult>()
      const activeExecution: ActiveExecution = {
        deferred,
        fiber: undefined,
        activeStepKey: undefined
      }
      active.set(executionId, activeExecution)
      yield* setStatus(store, executionId, "running", execution.value)

      const worker = execute(store, executionId, activeExecution).pipe(
        Effect.onInterrupt(() =>
          suspendIfRunning(
            store,
            executionId,
            activeExecution.activeStepKey
          ).pipe(
            Effect.tap((result) => Deferred.succeed(deferred, result)),
            Effect.asVoid,
            Effect.orDie
          )
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (active.get(executionId) === activeExecution) {
              active.delete(executionId)
            }
          })
        ),
        Effect.tap((result) => Deferred.succeed(deferred, result)),
        Effect.orDie
      )
      activeExecution.fiber = yield* Effect.forkIn(worker, scope)
      return yield* Deferred.await(deferred)
    })

    const engine: EngineSubjectService = EngineSubjectTag.of({
      name: "MemoryEngine",
      run: (options) =>
        Effect.gen(function*() {
          const execution = yield* claimExecution(store, options)
          return yield* start(execution.executionId)
        }),
      result: (executionId) => getExecution(store, executionId).pipe(Effect.map(storedResult)),
      interrupt: (executionId) =>
        Effect.gen(function*() {
          const running = active.get(executionId)
          const result = yield* abort(store, executionId, running?.activeStepKey)
          if (running !== undefined) {
            yield* Deferred.succeed(running.deferred, result)
            if (running.fiber !== undefined) {
              yield* Fiber.interrupt(running.fiber)
            }
          }
        }).pipe(
          Effect.catchTag("EngineUnavailableError", () => Effect.void)
        ),
      resume: start,
      journal: (executionId) =>
        getExecution(store, executionId).pipe(
          Effect.map((execution) => execution.journal)
        )
    })
    return engine
  })

/**
 * Provides a scoped in-memory engine backed by `store`.
 *
 * @category layers
 * @since 0.0.0
 */
export const layer = (store: EngineStore): Layer.Layer<EngineSubjectService> =>
  Layer.effect(EngineSubjectTag)(make(store))

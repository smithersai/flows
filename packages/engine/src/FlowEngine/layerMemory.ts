// Deep reviewed and polished by a human on 2026-08-10.

/**
 * A volatile, in-memory implementation of the flow runtime port.
 *
 * @since 4.0.0
 */
import { Flow, FlowRuntime } from "@smthrs/flow"
import * as Cause from "effect/Cause"
import * as Crypto from "effect/Crypto"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberMap from "effect/FiberMap"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import type { Encoded } from "./Encoded.ts"
import { makeInstance } from "./FlowInstance.ts"
import { makeUnsafe } from "./make.ts"
import * as Round from "./Round.ts"

/**
 * Layer that provides an in-memory `FlowRuntime`.
 *
 * **When to use**
 *
 * Use to run tests and local development flows where durability is not
 * needed.
 *
 * **Gotchas**
 *
 * This layer keeps state only in memory and is not suitable for production
 * flows that require durability.
 *
 * @category layers
 * @since 4.0.0
 * @slop
 */
export const layerMemory: Layer.Layer<FlowRuntime.FlowRuntime> = Layer.effect(FlowRuntime.FlowRuntime)(
  Effect.gen(function*() {
    const scope = yield* Effect.scope

    type Registration = {
      readonly flow: Flow.Any
      readonly execute: (
        payload: object,
        executionId: string
      ) => Effect.Effect<unknown, unknown, FlowRuntime.FlowInstance | FlowRuntime.FlowRuntime>
      readonly scope: Scope.Scope
    }
    // Registrations of one tag stack: the last still-open one serves, and a
    // closed inner registration is spliced back out so the outer one serves
    // again — the same restore `make.register`'s declaration table performs.
    const flows = new Map<string, Array<Registration>>()

    type ExecutionState = {
      readonly payload: object
      readonly round: Round.Round
      readonly discard: boolean
      readonly roundService: Option.Option<Crypto.Crypto>
      /** Only waits observed on the current drive can request its replay. */
      readonly waitingChildren: Set<string>
      readonly waitingDeferreds: Set<string>
      next?: string
      waking?: Fiber.Fiber<Flow.Result<unknown, unknown>>
      instance: FlowRuntime.FlowInstance["Service"]
      fiber: Fiber.Fiber<Flow.Result<unknown, unknown>> | undefined
      /**
       * The fiber the flow body actually runs in: `Flow.intoResult` forks the
       * body as a child of the round fiber, and a normal `interrupt` targets
       * this child so the round fiber survives to CONVERT the interruption
       * into the recorded cancellation instead of dying on it.
       */
      bodyFiber: Fiber.Fiber<unknown, unknown> | undefined
    }
    const executions = new Map<string, ExecutionState>()

    // Every child execution request records an edge, including a fan-in that
    // joins an existing execution. This mirrors the durable engine's edge
    // table: keeping only the creator would miss second-parent
    // cycles and let the participants join one another forever.
    const parents = new Map<string, Set<string>>()
    const recordParent = (
      child: string,
      parent: string
    ): FlowRuntime.FlowCycleDetected | undefined => {
      const pending: Array<readonly [string, ReadonlyArray<string>]> = [[parent, [parent]]]
      const visited = new Set<string>()
      while (pending.length > 0) {
        const [current, path] = pending.shift()!
        if (current === child) {
          return new FlowRuntime.FlowCycleDetected({
            code: "flow_cycle_detected",
            path: [...path].reverse()
          })
        }
        if (visited.has(current)) continue
        visited.add(current)
        for (const ancestor of parents.get(current) ?? []) {
          pending.push([ancestor, [...path, ancestor]])
        }
      }
      const existing = parents.get(child)
      if (existing === undefined) {
        parents.set(child, new Set([parent]))
      } else {
        existing.add(parent)
      }
      return undefined
    }

    type ActionState = {
      exit: Exit.Exit<Flow.Result<unknown, unknown>> | undefined
    }
    const actions = new Map<string, ActionState>()

    // A completion can arrive after a wait read "missing" but before
    // the round's finalizers have finished. Coalesce wakes on that fiber
    // and re-drive only if the same fiber actually parked.
    const wake = (id: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const state = executions.get(id)
        const watched = state?.fiber
        if (!state || !watched || watched.pollUnsafe()) return resume(id)
        if (state.waking === watched) return Effect.void
        state.waking = watched
        return Fiber.await(watched).pipe(
          Effect.flatMap((exit) =>
            state.fiber === watched && Exit.isSuccess(exit) && exit.value._tag === "Suspended"
              ? resume(id)
              : Effect.void
          ),
          Effect.forkIn(scope),
          Effect.asVoid
        )
      })

    const latest = (id: string): string => {
      let state = executions.get(id)
      while (state?.next !== undefined) {
        const next = executions.get(state.next)
        // Only follow consecutive rounds in this lineage, even when a
        // caller has supplied an id already in use by another execution.
        if (
          !next || next.round.lineageId !== state.round.lineageId ||
          next.round.ordinal !== state.round.ordinal + 1
        ) break
        id = state.next
        state = next
      }
      return id
    }

    // A discarded execution has no caller to open its next round. Use the
    // original lineage budget and the same driver, so a later join shares
    // that round rather than re-running it.
    const advance = (state: ExecutionState, handoff: Flow.Handoff) =>
      Effect.gen(function*() {
        const origin = executions.get(state.round.lineageId)!.instance.flow
        const next = yield* Round.next(state.round, { flowName: origin._tag, maxRounds: origin.maxRounds })
        const target = flows.get(handoff.flow)?.at(-1)?.flow
        if (!target) return yield* Effect.die(new Error(`Flow ${handoff.flow} is not registered`))
        const payload = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(target.payloadSchema))(
          handoff.payload
        ) as Effect.Effect<object, Schema.SchemaError>
        if (state.instance.interrupted) return yield* Effect.interrupt
        yield* driver.execute(target, {
          executionId: next.executionId,
          payload,
          round: { ...next.round, previousExecutionId: state.instance.executionId },
          discard: true
        })
        state.next = next.executionId
      }).pipe(Effect.orDie)

    // Untraced because resume recursively drives suspended executions.
    const resume = Effect.fnUntraced(function*(executionId: string): Effect.fn.Return<void> {
      const state = executions.get(executionId)
      if (!state) return
      const exit = state.fiber?.pollUnsafe()
      // Suspension is the only settlement a re-drive continues from: a round
      // that completed has its answer, and one that handed off has already
      // opened the next round, so re-running either would re-run its effects.
      if (exit && exit._tag === "Success" && exit.value._tag !== "Suspended") {
        return
      } else if (state.fiber && !exit) {
        return
      }

      // The latest still-open registration serves every drive, so a re-drive
      // after an inner scoped registration of the tag closed follows the
      // outer registration exactly as `make.register`'s declaration table
      // does. With every registration closed the execution stays parked for
      // a process that registers the flow again — the durable driver takes
      // the same posture for a run that wakes where its flow is unknown.
      const entry = flows.get(state.instance.flow._tag)?.at(-1)
      if (entry === undefined) return
      // A child with CaptureDefects disabled can fail without producing a
      // Result. Its waiting parents must still join that failure.
      const notifyParents = (settled: Exit.Exit<Flow.Result<unknown, unknown>>) => {
        if (Exit.isSuccess(settled) && settled.value._tag === "Suspended") return Effect.void
        return Effect.forEach(
          parents.get(executionId) ?? [],
          (parent) => executions.get(parent)?.waitingChildren.has(executionId) ? wake(parent) : Effect.void,
          { discard: true }
        )
      }
      state.waitingChildren.clear()
      state.waitingDeferreds.clear()
      delete state.waking
      if (state.instance.interrupted && exit?._tag === "Success") {
        // A parked round kept its scope open. Close it with the cancellation
        // directly so SuspendOnFailure cannot park the round again.
        const cancelled = Exit.interrupt()
        state.fiber = yield* Scope.close(state.instance.scope, cancelled).pipe(
          Effect.as(new Flow.Complete({ exit: cancelled })),
          Effect.onExit(notifyParents),
          Effect.forkIn(entry.scope)
        )
        return
      }
      const instance = makeInstance(state.instance.flow, state.instance.executionId)
      instance.interrupted = state.instance.interrupted
      state.instance = instance
      state.fiber = yield* entry.execute(state.payload, state.instance.executionId).pipe(
        // Runs as the forked body fiber's first instruction: it hands
        // `interrupt` the fiber the body runs in, and it answers a
        // cancellation that landed BEFORE the body started — the flag is
        // already set, so the body self-interrupts instead of dispatching
        // work whose cancellation was requested.
        (body) =>
          Effect.withFiber<unknown, unknown, FlowRuntime.FlowInstance | FlowRuntime.FlowRuntime>(
            (fiber) => {
              state.bodyFiber = fiber
              return instance.interrupted ? Effect.interrupt : body
            }
          ),
        Effect.onExit(() => {
          if (!instance.interrupted) {
            return Effect.void
          }
          instance.suspended = false
          return Effect.withFiber((fiber) => Effect.interruptible(Fiber.interrupt(fiber)))
        }),
        Flow.intoResult,
        Effect.provideService(FlowRuntime.FlowInstance, instance),
        Effect.provideService(FlowRuntime.FlowRuntime, engine),
        Effect.flatMap((result) => {
          if (result._tag === "Handoff" && state.discard) {
            // A deferred may be completed outside the caller's context.
            // Retain only the service required by the existing round API.
            const open = Option.isSome(state.roundService)
              ? Effect.provideService(advance(state, result), Crypto.Crypto, state.roundService.value)
              : Effect.die(new Error("Missing round identity service for a discarded handoff"))
            return open.pipe(
              Effect.as(result),
              Effect.catchCause((cause) => Effect.succeed(new Flow.Complete({ exit: Exit.failCause(cause) })))
            )
          }
          return Effect.succeed(result)
        }),
        Effect.onExit(notifyParents),
        Effect.forkIn(entry.scope)
      )
    })

    const deferredResults = new Map<string, Exit.Exit<any, any>>()

    const clocks = yield* FiberMap.make<string>()

    const driver: Encoded = {
      // Untraced because registration feeds back into the in-memory engine.
      register: Effect.fnUntraced(function*(flow, execute) {
        const registration: Registration = {
          flow,
          execute,
          scope: yield* Effect.scope
        }
        const existing = flows.get(flow._tag)
        const entries = existing ?? []
        if (existing === undefined) flows.set(flow._tag, entries)
        entries.push(registration)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            entries.splice(entries.indexOf(registration), 1)
            if (entries.length === 0) flows.delete(flow._tag)
          })
        )
      }),
      // Untraced because execution recursively invokes child flows.
      execute: Effect.fnUntraced(function*(flow, options) {
        const entry = flows.get(flow._tag)?.at(-1)
        if (!entry) {
          return yield* Effect.orDie(Effect.fail(`Flow ${flow._tag} is not registered`))
        }

        // The encoded contract passes the parent on the first round.
        // A caller following a child's handoff still carries that parent
        // in its context when it joins each subsequent round.
        const parent = options.parent ?? (options.discard ?
          undefined :
          Option.getOrUndefined(yield* Effect.serviceOption(FlowRuntime.FlowInstance)))
        const roundService = options.discard ? yield* Effect.serviceOption(Crypto.Crypto) : Option.none<Crypto.Crypto>()
        let state = executions.get(options.executionId)
        // An execution id names one run of ONE flow declaration. Joining
        // another declaration's fiber would answer that flow's result under
        // this flow's declared schemas — cross-flow result leakage — so the
        // identity clash is refused, exactly as the durable driver's
        // `ensureCreatedRun` refuses a row that belongs to a different flow
        // tag. Payload identity stays the caller's contract: a reused id
        // under the SAME declaration joins the first run.
        if (state !== undefined && state.instance.flow._tag !== flow._tag) {
          return yield* Effect.die(
            new Error(
              `execution ${options.executionId} already belongs to flow ${state.instance.flow._tag}; it cannot be reused for flow ${flow._tag}`
            )
          )
        }
        if (
          state && options.round?.previousExecutionId !== undefined &&
          (state.round.lineageId !== options.round.lineageId || state.round.ordinal !== options.round.ordinal)
        ) {
          return yield* Effect.die(new Error(`execution ${options.executionId} already belongs to another round`))
        }
        if (parent !== undefined) {
          // Do not yield between the identity check and installing the
          // state. Two concurrent joiners must share the same round.
          const cycle = recordParent(options.executionId, parent.executionId)
          if (cycle) return yield* Effect.fail(cycle)
        }
        if (!state) {
          state = {
            payload: options.payload,
            instance: makeInstance(flow, options.executionId),
            fiber: undefined,
            bodyFiber: undefined,
            round: options.round ?? Round.initial(options.executionId),
            discard: options.discard,
            roundService,
            waitingChildren: new Set(),
            waitingDeferreds: new Set()
          }
          executions.set(options.executionId, state)
          yield* resume(options.executionId)
        }
        if (options.discard) return
        const joined = state.fiber!
        const result = yield* Fiber.join(joined)
        if (result._tag === "Suspended" && parent !== undefined) {
          const id = parent.executionId
          executions.get(id)?.waitingChildren.add(options.executionId)
          // A re-drive may already have finished while this join was
          // returning the previous suspension.
          if (state.fiber !== joined) yield* wake(id)
        }
        return result as any
      }),
      // Untraced because interruption is coordinated from recursive execution.
      interrupt: Effect.fnUntraced(function*(_flow, executionId) {
        executionId = latest(executionId)
        const state = executions.get(executionId)
        if (!state) return
        state.instance.interrupted = true
        // `execute` installs the state and synchronously starts `resume`
        // before it can return its execution id, so every publicly
        // observable execution has a round fiber to inspect.
        const exit = state.fiber!.pollUnsafe()
        if (exit === undefined) {
          // The round is LIVE. The interruption is delivered to the body
          // fiber rather than the round fiber: the round fiber then converts
          // it into the recorded cancellation — `Complete` with an interrupt
          // cause, after the body's finalizers ran — where interrupting the
          // round fiber itself would leave `poll` dying on a bare interrupt
          // exit. Delivery is a send, not an await: the contract is a
          // cancellation REQUEST, and a body pinned in an uninterruptible
          // region settles on its own time with the request already
          // recorded. A round fiber that has not started yet has no body
          // fiber; its body observes the flag and self-interrupts on start.
          if (state.bodyFiber !== undefined) {
            const bodyFiber = state.bodyFiber
            yield* Effect.withFiber((fiber) => Effect.sync(() => bodyFiber.interruptUnsafe(fiber.id)))
          }
          return
        }
        yield* resume(executionId)
      }),
      // Untraced because interruption is coordinated from recursive execution.
      interruptUnsafe: Effect.fnUntraced(function*(_flow, executionId) {
        executionId = latest(executionId)
        const state = executions.get(executionId)
        if (!state) return
        state.instance.interrupted = true
        // `execute` installs the state and synchronously starts `resume`
        // before it can return its execution id. `resume` assigns this fiber
        // without yielding, so every publicly observable execution has one.
        const fiber = state.fiber!
        const exit = fiber.pollUnsafe()
        if (exit === undefined) {
          yield* Fiber.interrupt(fiber)
        } else if (Exit.isSuccess(exit) && exit.value._tag === "Suspended") {
          yield* resume(executionId)
        }
      }),
      resume(_flow, executionId) {
        return resume(latest(executionId))
      },
      // Untraced because action execution is a retry-loop hot path.
      actionExecute: Effect.fnUntraced(function*(options) {
        const action = options.action
        const instance = yield* FlowRuntime.FlowInstance
        const actionId = JSON.stringify([options.key, options.attempt])
        let state = actions.get(actionId)
        if (state) {
          const exit = state.exit
          if (exit && exit._tag === "Success" && exit.value._tag === "Suspended") {
            state.exit = undefined
          } else if (exit) {
            return yield* exit
          }
        } else {
          state = { exit: undefined }
          actions.set(actionId, state)
        }
        const actionInstance = makeInstance(instance.flow, instance.executionId)
        actionInstance.interrupted = instance.interrupted
        // DECIDED (2026-08-11, pending review): the waiting classification is
        // threaded through the dispatch's instance and back, because a driver
        // gives an action its own instance while `annotateWaiting` is
        // documented to reach the parked run. An implementation that declares
        // one — `Sleep` under `timer`, `WaitFor` under `event` with its wake
        // token — writes it here, so without the thread-back the driver would
        // park on the derived default and the declaration would be inert for
        // every action. It is seeded as well as copied back so a body that
        // annotated before dispatching keeps its own declaration, and so the
        // consumption `deferredResult` performs on a settled wait travels out
        // the same way (issue #42).
        const waitingBefore = instance.waiting
        actionInstance.waiting = waitingBefore
        return yield* action.executeEncoded.pipe(
          Flow.intoResult,
          Effect.provideService(FlowRuntime.FlowInstance, actionInstance),
          Effect.onExit((exit) => {
            // Cancelling a dispatch leaves no answer for that key and attempt.
            if (!Exit.isFailure(exit) || !Cause.hasInterruptsOnly(exit.cause)) {
              state.exit = exit
            }
            return Effect.void
          }),
          Effect.ensuring(Effect.sync(() => {
            if (instance.waiting === waitingBefore) instance.waiting = actionInstance.waiting
          }))
        )
      }),
      poll: (_flow, executionId) =>
        Effect.suspend(() => {
          const state = executions.get(executionId)
          if (!state) {
            // An unknown execution is a typed failure, not `Option.none`:
            // `none` is reserved for a known run that has not settled yet.
            return Effect.fail(
              new FlowRuntime.FlowExecutionNotFound({
                code: "execution_not_found",
                executionId
              })
            )
          }
          const exit = state.fiber?.pollUnsafe()
          if (!exit) {
            return Effect.succeedNone
          }
          return exit._tag === "Success"
            ? Effect.succeedSome(exit.value)
            : Effect.die(exit.cause)
        }),
      // Untraced because deferred polling is a flow scheduler hot path.
      deferredResult: Effect.fnUntraced(function*(deferred) {
        const instance = yield* FlowRuntime.FlowInstance
        const id = JSON.stringify([instance.executionId, deferred.name])
        const exit = deferredResults.get(id)
        if (exit === undefined) executions.get(instance.executionId)?.waitingDeferreds.add(id)
        return Option.fromNullishOr(exit)
      }),
      deferredDone: (options) =>
        Effect.suspend(() => {
          const id = JSON.stringify([options.executionId, options.deferredName])
          if (deferredResults.has(id)) return Effect.void
          deferredResults.set(id, options.exit)
          // Unrelated completions must not cause a live body to replay
          // when it later parks for something else.
          return executions.get(options.executionId)?.waitingDeferreds.has(id)
            ? wake(options.executionId)
            : resume(options.executionId)
        }),
      scheduleClock: (flow, options) =>
        engine.deferredDone(options.clock.deferred, {
          flowName: flow._tag,
          executionId: options.executionId,
          deferredName: options.clock.deferred.name,
          exit: Exit.void
        }).pipe(
          Effect.delay(options.clock.duration),
          FiberMap.run(clocks, JSON.stringify([options.executionId, options.clock.name]), { onlyIfMissing: true }),
          Effect.asVoid
        )
    }
    const engine = makeUnsafe(driver)
    return engine
  })
)

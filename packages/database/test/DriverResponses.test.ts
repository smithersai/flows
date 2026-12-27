import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as SQL from "effect/unstable/sql/SqlError"
import * as D from "../src/DurableWriter.ts"
import { isRetryableWriteError as retry } from "../src/internal/WriteRetry.ts"

const sql = (cause: unknown) => new SQL.SqlError({ reason: new SQL.UnknownError({ cause }) })
const code = (cause: unknown) => D.fromSqlError(sql(cause)).code
const count = (raw: unknown) => Effect.runSync(D.affectedRows(raw))
const unsupported = (raw: unknown) => Effect.runSync(Effect.flip(D.affectedRows(raw)))

it("an explicit zero stops fallback even when the second count is positive", () => {
  expect(count({ changes: 0, rowCount: 21 })).toBe(0)
})
it("does not touch a secondary driver getter on the primary success path", () => {
  expect(count({
    changes: 9,
    get rowCount() {
      throw new Error("driver closed")
    }
  })).toBe(9)
})
it("a null driver sentinel falls back to a zero Postgres count", () => {
  expect(count({ changes: null, rowCount: 0 })).toBe(0)
})
it("a large rounded changes field cannot shadow a precise rowCount", () => {
  expect(count({ changes: 2 ** 53, rowCount: Number.MAX_SAFE_INTEGER })).toBe(Number.MAX_SAFE_INTEGER)
})
it("reads the count from a null-prototype record", () => {
  expect(count(Object.assign(Object.create(null) as object, { changes: 2 }))).toBe(2)
})
it("recognizes a driver's non-enumerable result metadata", () => {
  expect(count(Object.defineProperty([], "rowCount", { value: 4 }))).toBe(4)
})
it("an inherited changes property does not outrank an own rowCount", () => {
  expect(count(Object.assign(Object.create({ changes: 5 }) as object, { rowCount: 8 }))).toBe(8)
})
it("an invalid primary field cannot activate an inherited fallback", () => {
  const raw = Object.assign(Object.create({ rowCount: 3 }) as object, { changes: -1 })
  expect(unsupported(raw).code).toBe("unsupported")
})
it("preserves the unsupported result object as diagnostic evidence", () => {
  const raw = Object.freeze({ rowsAffected: [1, 2], insertId: 0 })
  expect(unsupported(raw).cause).toBe(raw)
})
it("refuses to coerce driver wrappers through valueOf", () => {
  let coerced = false
  expect(
    unsupported({
      rowCount: {
        valueOf() {
          coerced = true
          return 1
        }
      }
    }).code
  ).toBe("unsupported")
  expect(coerced).toBe(false)
})
it("does not truncate bigint results to a JavaScript number", () => {
  expect(unsupported({ changes: 2n ** 63n - 1n }).code).toBe("unsupported")
})
it("lastInsertRowid is not a count even for an insert into an empty table", () => {
  expect(unsupported({ lastInsertRowid: 1 }).code).toBe("unsupported")
})
it("does not infer changes from the length of RETURNING rows", () => {
  expect(unsupported([{ id: 7 }, { id: 8 }]).code).toBe("unsupported")
})
it("a malformed count cannot shadow valid metadata on a frozen result", () => {
  expect(count(Object.freeze({ changes: "11", rowCount: 4 }))).toBe(4)
})
it("normalized errors preserve the full SqlError wrapper by reference", () => {
  const source = sql({ detail: "context", cause: { code: "SQLITE_BUSY_RECOVERY" } })
  expect(D.fromSqlError(source).cause).toBe(source)
})
it("a uniqueness violation takes precedence over a nested lock", () => {
  const error = new SQL.SqlError({
    reason: new SQL.UniqueViolation({ cause: { code: "SQLITE_BUSY" }, constraint: "orders_pk" })
  })
  expect(D.fromSqlError(error).code).toBe("constraint")
})
it("a driver's disk I/O cause takes precedence over outer busy text", () => {
  expect(code({ message: "database is busy", cause: { code: "SQLITE_IOERR_TRUNCATE" } })).toBe("io")
})
it("a delayed I/O failure nested in a native Error is recognized case-insensitively", () => {
  expect(code(new Error("flushing", { cause: new Error("DISK I/O ERROR during checkpoint") }))).toBe("io")
})
it("a numeric SQLITE_BUSY ordinal without driver text is ambiguous", () => {
  expect(code({ code: 5 })).toBe("unknown")
})
it("does not scan a domain message that precedes a non-transient SQL error", () => {
  expect(retry({ message: "DEADLOCK DETECTED", cause: sql({ code: "23505" }) })).toBe(false)
})
it("switches to SQL message semantics only after unwrapping the domain cause", () => {
  expect(retry(new Error("store", { cause: sql(new Error("DATABASE IS BUSY")) }))).toBe(true)
})
it("a domain cause with only a rollback message cannot trigger a replay", () => {
  expect(retry(new Error("save", { cause: new Error("cannot rollback - no transaction is active") }))).toBe(false)
})
it("finds the driver's serialization error beneath two SqlError wrappers", () => {
  expect(code(sql({ cause: new Error("COULD NOT SERIALIZE ACCESS due to concurrent update") }))).toBe("busy")
})
it("does not treat the numeric value of a SQLSTATE as a structured code", () => {
  expect(retry(sql({ code: 40001 }))).toBe(false)
})
it("Postgres SQLSTATE matching does not accept appended diagnostic text", () => {
  expect(retry(sql({ code: "55P03: lock not available" }))).toBe(false)
})
it("does not treat a cancelled query as a serialization retry", () => {
  expect(retry(sql({ code: "57014", message: "canceling statement due to user request" }))).toBe(false)
})
it("matches extended lock codes through a cycle without losing the lock", () => {
  const outer: { cause?: unknown } = {}
  outer.cause = { code: "SQLITE_LOCKED_VTAB", cause: outer }
  expect(code(outer)).toBe("busy")
})
it("a cycle crossing a SqlError boundary terminates without a false positive", () => {
  const detail: { cause?: unknown } = {}
  const failure = sql(detail)
  detail.cause = { cause: failure }
  expect(retry(failure)).toBe(false)
})
it("a non-string message does not hide a structured lock farther down", () => {
  expect(code({ message: { text: "unknown" }, cause: { code: "40P01" } })).toBe("busy")
})
it("keeps the lock classifier iterative across a deep chain of store wrappers", () => {
  let chain: unknown = sql({ code: "SQLITE_BUSY_SNAPSHOT" })
  for (let i = 0; i < 12000; i++) chain = { cause: chain }
  expect(retry(chain)).toBe(true)
})

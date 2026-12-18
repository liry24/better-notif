// Shared mechanics for notification oracles. Records plain-data observations, runs in-memory DB adapters with
// optional failure/race injection, and compares observation traces against expected model entries.
import type { DBAdapter, Where } from '@better-auth/core/db/adapter'
import type { InternalLogger } from '@better-auth/core/env'
import { differs, pass, type Observation, type Verdict } from '@tanstack/oracles'
import { APIError } from 'better-auth/api'
import {
    array,
    boolean,
    constant,
    constantFrom,
    integer,
    oneof,
    record,
    shuffledSubarray,
    string,
    tuple,
    type Arbitrary,
} from 'fast-check'

export type { Arbitrary }
export const fc = { array, boolean, constant, constantFrom, integer, oneof, record, shuffledSubarray, string, tuple }

export type Entry = readonly [checkpoint: string, value: unknown]
export type Observe = (checkpoint: string, value: unknown) => void

export type Outcome =
    | { readonly returned: unknown }
    | {
          readonly threw: string
          readonly statusCode?: number
          readonly code?: string
          readonly message?: string
      }

export const SEEDS: readonly number[] = [20261208, 7]

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function serializeValue(value: unknown): unknown {
    if (value instanceof Date) {
        return Number.isFinite(value.getTime()) ? { dateIso: value.toISOString() } : { dateInvalid: true }
    }
    if (Array.isArray(value)) return value.map(serializeValue)
    if (isRecord(value)) {
        const entries = Object.keys(value)
            .toSorted()
            .map((key) => [key, serializeValue(value[key])] as const)
        return Object.fromEntries(entries)
    }
    return value
}

export function errorClass(error: unknown): string {
    if (error instanceof Error) return error.constructor.name
    return typeof error
}

export function toOutcome(error: unknown): Outcome {
    if (error instanceof APIError) {
        const body = isRecord(error.body) ? error.body : undefined
        const code = typeof body?.code === 'string' ? body.code : undefined
        const message = typeof body?.message === 'string' ? body.message : undefined
        return {
            threw: 'APIError',
            statusCode: error.statusCode,
            ...(code !== undefined ? { code } : {}),
            ...(message !== undefined ? { message } : {}),
        }
    }
    return {
        threw: errorClass(error),
        ...(error instanceof Error ? { message: error.message } : {}),
    }
}

export function outcome(run: () => unknown): Outcome {
    try {
        return { returned: serializeValue(run()) }
    } catch (error) {
        return toOutcome(error)
    }
}

export async function settled(run: () => Promise<unknown>): Promise<Outcome> {
    try {
        return { returned: serializeValue(await run()) }
    } catch (error) {
        return toOutcome(error)
    }
}

export function compareTrace(
    law: string,
    observations: ReadonlyArray<Observation>,
    expected: readonly Entry[],
): Verdict {
    const length = Math.max(observations.length, expected.length)
    for (let index = 0; index < length; index += 1) {
        const actual = observations[index]
        const owed = expected[index]
        const checkpoint = owed?.[0] ?? actual?.checkpoint ?? 'trace'
        const verdict = differs(
            checkpoint,
            law,
            actual === undefined ? undefined : [actual.checkpoint, actual.value],
            owed === undefined ? undefined : [owed[0], owed[1]],
            actual === undefined
                ? `missing observation ${index}`
                : owed === undefined
                  ? `unexpected observation ${index}`
                  : undefined,
        )
        if (verdict) return verdict
    }
    return pass
}

export function traceCheck(
    law: string,
    keep?: (checkpoint: string) => boolean,
): (_history: unknown, observations: ReadonlyArray<Observation>, expected: readonly Entry[]) => Verdict {
    return (_history, observations, expected) =>
        compareTrace(
            law,
            keep ? observations.filter((entry) => keep(entry.checkpoint)) : observations,
            keep ? expected.filter(([checkpoint]) => keep(checkpoint)) : expected,
        )
}

export function replaceAt(
    trace: ReadonlyArray<Observation>,
    checkpoint: string,
    value: (current: unknown) => unknown,
): ReadonlyArray<Observation> {
    return trace.map((entry) => (entry.checkpoint === checkpoint ? { checkpoint, value: value(entry.value) } : entry))
}

export function weighted<Ts extends unknown[]>(
    ...entries: { [K in keyof Ts]: readonly [weight: number, arbitrary: Arbitrary<Ts[K]>] }
): Arbitrary<Ts[number]> {
    return oneof(...entries.map(([weight, arbitrary]) => ({ weight, arbitrary })))
}

export interface MemoryAdapterOptions {
    readonly serialIds?: boolean
    readonly notificationModel?: string
    readonly enforceUnique?: boolean
    readonly failOnCreate?: (model: string, data: Record<string, unknown>) => Error | undefined
    readonly failOnFindOne?: (model: string, where: Where[]) => Error | undefined
    readonly failOnFindMany?: (model: string, where?: Where[]) => Error | undefined
    readonly failOnUpdateMany?: (model: string, where: Where[]) => Error | undefined
    readonly failOnDeleteMany?: (model: string, where: Where[]) => Error | undefined
    readonly failOnCount?: (model: string, where?: Where[]) => Error | undefined
    readonly onBeforeCreate?: (
        model: string,
        row: Record<string, unknown>,
        insertDirect: (other: Record<string, unknown>) => void,
    ) => void
    readonly onBeforeUpdateMany?: (model: string, where: Where[], rows: Record<string, unknown>[]) => void
    readonly onBeforeDeleteMany?: (model: string, where: Where[], rows: Record<string, unknown>[]) => void
}

function comparableValue(value: unknown): number | string | boolean | null {
    if (value instanceof Date) return value.getTime()
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value
    if (value === null || value === undefined) return null
    return JSON.stringify(value)
}

function compareComparable(a: unknown, b: unknown): number {
    const left = comparableValue(a)
    const right = comparableValue(b)
    if (left === right) return 0
    if (left === null) return -1
    if (right === null) return 1
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'boolean' && typeof right === 'boolean') return Number(left) - Number(right)
    return String(left) < String(right) ? -1 : 1
}

function compareWhereValue(actual: unknown, expected: unknown, field: string, serialIds: boolean): number {
    if (serialIds && field === 'id' && typeof actual === 'string' && typeof expected === 'string') {
        return compareSerialId(actual, expected)
    }
    return compareComparable(actual, expected)
}

function matchesWhereCondition(row: Record<string, unknown>, clause: Where, serialIds: boolean): boolean {
    const actual = row[clause.field]
    const op = clause.operator ?? 'eq'
    switch (op) {
        case 'eq':
            return compareWhereValue(actual, clause.value, clause.field, serialIds) === 0
        case 'ne':
            return compareWhereValue(actual, clause.value, clause.field, serialIds) !== 0
        case 'gt':
            return compareWhereValue(actual, clause.value, clause.field, serialIds) > 0
        case 'gte':
            return compareWhereValue(actual, clause.value, clause.field, serialIds) >= 0
        case 'lt':
            return compareWhereValue(actual, clause.value, clause.field, serialIds) < 0
        case 'lte':
            return compareWhereValue(actual, clause.value, clause.field, serialIds) <= 0
        case 'in':
            return (
                Array.isArray(clause.value) &&
                clause.value.some((item) => compareWhereValue(actual, item, clause.field, serialIds) === 0)
            )
        default:
            return true
    }
}

export interface DbCall {
    readonly op: 'create' | 'findOne' | 'findMany' | 'update' | 'updateMany' | 'delete' | 'deleteMany' | 'count'
    readonly model: string
    readonly where?: Where[]
    readonly select?: string[]
    readonly sortBy?: { field: string; direction: 'asc' | 'desc' }
    readonly limit?: number
}

function projectRow(row: Record<string, unknown>, select?: string[]): Record<string, unknown> {
    if (!select || select.length === 0) return structuredClone(row)
    const out: Record<string, unknown> = {}
    for (const key of select) {
        if (Object.hasOwn(row, key)) out[key] = structuredClone(row[key])
    }
    return out
}

export function createMemoryDb(options: MemoryAdapterOptions = {}) {
    const tables = new Map<string, Record<string, unknown>[]>()
    let nextSeq = 1
    const calls: DbCall[] = []
    const notifModel = options.notificationModel ?? 'notification'

    const getTable = (model: string) => {
        let rows = tables.get(model)
        if (!rows) {
            rows = []
            tables.set(model, rows)
        }
        return rows
    }

    const nextId = (explicitId: unknown): string => {
        if (typeof explicitId === 'string' && explicitId.length > 0) return explicitId
        const seq = nextSeq++
        return options.serialIds ? String(seq) : `row_${String(seq).padStart(6, '0')}`
    }

    const insertRow = (model: string, data: Record<string, unknown>): Record<string, unknown> => {
        const rows = getTable(model)
        if (
            options.enforceUnique !== false &&
            model === notifModel &&
            rows.some((r) => r.userId === data.userId && r.idempotencyKey === data.idempotencyKey)
        ) {
            const err = new Error('UNIQUE constraint failed: notification.userId, notification.idempotencyKey')
            Object.defineProperty(err, 'code', { value: 'SQLITE_CONSTRAINT_UNIQUE', enumerable: true })
            throw err
        }
        const stored: Record<string, unknown> = {
            ...structuredClone(data),
            id: nextId(data.id),
        }
        rows.push(stored)
        return structuredClone(stored)
    }

    const matchesAll = (row: Record<string, unknown>, where: Where[]) =>
        where.every((clause) => matchesWhereCondition(row, clause, options.serialIds === true))

    const filterRows = (model: string, where?: Where[]) => {
        const rows = getTable(model)
        if (!where || where.length === 0) return [...rows]
        return rows.filter((row) => matchesAll(row, where))
    }

    const adapter = {
        id: 'oracle-memory',
        async create(params: { model: string; data: Record<string, unknown> }) {
            calls.push({ op: 'create', model: params.model })
            if (options.onBeforeCreate) {
                options.onBeforeCreate(params.model, structuredClone(params.data), (other) => {
                    insertRow(params.model, other)
                })
            }
            const err = options.failOnCreate?.(params.model, params.data)
            if (err) throw err
            return insertRow(params.model, params.data)
        },
        async findOne<T>(params: { model: string; where: Where[]; select?: string[] }): Promise<T | null> {
            calls.push({
                op: 'findOne',
                model: params.model,
                where: structuredClone(params.where),
                ...(params.select ? { select: [...params.select] } : {}),
            })
            const err = options.failOnFindOne?.(params.model, params.where)
            if (err) throw err
            const matches = filterRows(params.model, params.where)
            return (matches[0] ? projectRow(matches[0], params.select) : null) as T | null
        },
        async findMany<T>(params: {
            model: string
            where?: Where[]
            select?: string[]
            limit?: number
            sortBy?: { field: string; direction: 'asc' | 'desc' }
            offset?: number
        }): Promise<T[]> {
            calls.push({
                op: 'findMany',
                model: params.model,
                ...(params.where ? { where: structuredClone(params.where) } : {}),
                ...(params.select ? { select: [...params.select] } : {}),
                ...(params.sortBy ? { sortBy: { ...params.sortBy } } : {}),
                ...(params.limit !== undefined ? { limit: params.limit } : {}),
            })
            const err = options.failOnFindMany?.(params.model, params.where)
            if (err) throw err
            let matches = filterRows(params.model, params.where)
            if (params.sortBy) {
                const { field, direction } = params.sortBy
                if (!field || (direction !== 'asc' && direction !== 'desc')) {
                    throw new Error('Invalid sortBy clause')
                }
                matches = matches.toSorted((a, b) => {
                    const cmp =
                        field === 'id' && options.serialIds
                            ? compareSerialId(String(a[field]), String(b[field]))
                            : compareComparable(a[field], b[field])
                    return direction === 'asc' ? cmp : -cmp
                })
            }
            const offset = params.offset ?? 0
            const limit = params.limit ?? matches.length
            return matches.slice(offset, offset + limit).map((row) => projectRow(row, params.select)) as T[]
        },
        async update<T>(params: { model: string; where: Where[]; update: Record<string, unknown> }): Promise<T | null> {
            calls.push({ op: 'update', model: params.model, where: structuredClone(params.where) })
            const rows = getTable(params.model)
            const target = rows.find((row) => matchesAll(row, params.where))
            if (!target) return null
            Object.assign(target, structuredClone(params.update))
            return structuredClone(target) as T
        },
        async updateMany(params: { model: string; where: Where[]; update: Record<string, unknown> }): Promise<number> {
            calls.push({ op: 'updateMany', model: params.model, where: structuredClone(params.where) })
            const rows = getTable(params.model)
            options.onBeforeUpdateMany?.(params.model, params.where, rows)
            const err = options.failOnUpdateMany?.(params.model, params.where)
            if (err) throw err
            let count = 0
            for (const row of rows) {
                if (matchesAll(row, params.where)) {
                    Object.assign(row, structuredClone(params.update))
                    count++
                }
            }
            return count
        },
        async delete(params: { model: string; where: Where[] }): Promise<void> {
            calls.push({ op: 'delete', model: params.model, where: structuredClone(params.where) })
            const rows = getTable(params.model)
            const idx = rows.findIndex((row) => matchesAll(row, params.where))
            if (idx >= 0) rows.splice(idx, 1)
        },
        async deleteMany(params: { model: string; where: Where[] }): Promise<number> {
            calls.push({ op: 'deleteMany', model: params.model, where: structuredClone(params.where) })
            const rows = getTable(params.model)
            options.onBeforeDeleteMany?.(params.model, params.where, rows)
            const err = options.failOnDeleteMany?.(params.model, params.where)
            if (err) throw err
            const kept: Record<string, unknown>[] = []
            let removed = 0
            for (const row of rows) {
                if (matchesAll(row, params.where)) removed++
                else kept.push(row)
            }
            tables.set(params.model, kept)
            return removed
        },
        async count(params: { model: string; where?: Where[] }): Promise<number> {
            calls.push({
                op: 'count',
                model: params.model,
                ...(params.where ? { where: structuredClone(params.where) } : {}),
            })
            const err = options.failOnCount?.(params.model, params.where)
            if (err) throw err
            return filterRows(params.model, params.where).length
        },
        async transaction<R>(this: DBAdapter, callback: (trx: DBAdapter) => Promise<R>): Promise<R> {
            const tablesSnapshot = new Map<string, Record<string, unknown>[]>()
            for (const [model, rows] of tables) {
                tablesSnapshot.set(model, structuredClone(rows))
            }
            const seqSnapshot = nextSeq
            try {
                return await callback(this)
            } catch (error) {
                tables.clear()
                for (const [model, rows] of tablesSnapshot) {
                    tables.set(model, rows)
                }
                nextSeq = seqSnapshot
                throw error
            }
        },
    }

    return {
        adapter: adapter as unknown as DBAdapter,
        snapshot: (model: string) => getTable(model).map((row) => structuredClone(row)),
        seedRow: (model: string, row: Record<string, unknown>) => insertRow(model, row),
        calls: () => [...calls],
        clearCalls: () => {
            calls.length = 0
        },
    }
}

function compareSerialId(a: string, b: string): number {
    const unsignedInt = /^(?:0|[1-9]\d*)$/u
    const aNum = unsignedInt.test(a)
    const bNum = unsignedInt.test(b)
    if (aNum && bNum) return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0
    if (aNum !== bNum) return aNum ? -1 : 1
    return a < b ? -1 : a > b ? 1 : 0
}

const noop = () => {}

export function createTestLogger(): {
    logger: InternalLogger
    errors: { message: string; args: unknown[] }[]
} {
    const errors: { message: string; args: unknown[] }[] = []
    const recordError = (message: string, ...args: unknown[]) => {
        errors.push({ message, args })
    }
    const logger = {
        error: recordError,
        warn: noop,
        info: noop,
        debug: noop,
    } as unknown as InternalLogger
    return { logger, errors }
}

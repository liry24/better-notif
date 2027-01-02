/*
This oracle owns server-side notification delivery, idempotency, unique-constraint race recovery, related-record loading,
hook scheduling, and single-record state/delete transitions (`packages/better-notif/src/server.ts`).

```ts
const delivery = await send(ctx, options, model, input, actor)
const stateRes = await setState(ctx, options, model, userId, id, 'readAt', true, conditions, actor, prefetched)
const delRes = await deleteRecord(ctx, options, model, userId, id, conditions, actor, prefetched)
```

Suppose a multi-recipient send encounters existing idempotency keys (matching or conflicting), concurrent unique-index
races with nested `cause` chains, >500 related accounts, secondary-storage sessions with tokens that must be stripped,
non-boolean `filter` results, pre-write or deferred `after` hook failures, or concurrent `setState`/`deleteRecord` races:
`server.ts` must preserve idempotency/conflict semantics, strip account and session credentials, isolate recipient and hook
errors without aborting unrelated recipients or created rows, and enforce access and no-op rules consistently.

Two independent laws guard these contracts:
1. `server/send-orchestration`: For every `send` call across `'all'` and explicit array recipients, existing idempotent or
   conflicting rows, unique-constraint race depth/error variants, multi-page `relatedIn` batching, credential filtering,
   `secondaryStorage` session lookup, `loadContext`/`filter` clone isolation, inline vs deferred `create.after` hooks, and
   error normalization, `send` produces exact per-recipient results, cursor pagination, and isolated hook logs.
2. `server/state-and-delete`: For every `setState` and `deleteRecord` call across default vs explicit `conditions`/`actor`/
   `prefetched` combinations, access policies, managed bypasses, no-op short-circuits, and concurrent update/delete races,
   `setState` and `deleteRecord` enforce access before no-op suppression, skip hooks on no-op or missing delete, re-read on
   concurrent update conflict to distinguish unchanged rows from `404 NOTIFICATION_NOT_FOUND`, and return clean records.

All models derive expected outcomes independently from history parameters without calling production helpers under test.

Limits: Drives `server.ts` against `createMemoryDb`, test loggers, and scripted `internalAdapter.listSessions` doubles.
*/
import type { Where } from '@better-auth/core/db/adapter'
import { oracleProperty } from '@tanstack/oracles'
import { APIError } from 'better-auth/api'

import { createNotificationModel } from '../../packages/better-notif/src/fields'
import { deleteRecord, send, setState } from '../../packages/better-notif/src/server'
import type {
    NotificationActor,
    NotificationContext,
    NotificationCreateContext,
    NotificationOptions,
    RecipientContext,
    RecipientData,
    RecipientResult,
    StoredNotification,
} from '../../packages/better-notif/src/types'
import {
    compareTrace,
    createMemoryDb,
    createTestLogger,
    fc,
    replaceAt,
    SEEDS,
    toOutcome,
    type Arbitrary,
    type Entry,
} from './support'

type RecipientsMode = 'empty-array' | 'single-array' | 'multi-array' | 'all-empty' | 'all-paged' | 'all-cursor'
type ExistingMode = 'none' | 'dup-first' | 'conflict-hash' | 'legacy-null-hash'
type RaceMode =
    | 'none'
    | 'code-sqlite'
    | 'errcode-mysql'
    | 'errno-sqlite'
    | 'msg-duplicate'
    | 'cause-depth-4'
    | 'cause-depth-5'
    | 'no-winner'
    | 'str-throw'
    | 'null-throw'
    | 'fn-throw'
    | 'api-no-body'
    | 'api-no-code'
    | 'fake-api-err'
    | 'non-error-msg'
    | 'other-err'
type RelatedMode =
    | 'normal'
    | 'explicit-true'
    | 'empty-related'
    | 'accounts-off'
    | 'sessions-off'
    | 'both-off'
    | 'accounts-off-secondary'
    | 'secondary-storage'
    | 'multi-page-505'
    | 'stalled-500'
    | 'limit-200'
type ContextMode = 'none' | 'load-context' | 'filter-allow' | 'filter-skip' | 'filter-non-bool' | 'related-error'
type HookMode = 'none' | 'before-ok' | 'before-throw-raw' | 'after-ok' | 'after-fail' | 'secondary-after-fail'

interface SendHistory {
    readonly recipientsMode: RecipientsMode
    readonly serial: boolean
    readonly limit: 1 | 2 | 5
    readonly omitActor: boolean
    readonly accessMode: 'none' | 'allow' | 'deny-second' | 'deny-winner' | 'throw-raw'
    readonly existingMode: ExistingMode
    readonly raceMode: RaceMode
    readonly relatedMode: RelatedMode
    readonly contextMode: ContextMode
    readonly hookMode: HookMode
    readonly includeMissingUser: boolean
}

const sendArb: Arbitrary<SendHistory> = fc.record({
    recipientsMode: fc.constantFrom<RecipientsMode>(
        'empty-array',
        'single-array',
        'multi-array',
        'all-empty',
        'all-paged',
        'all-cursor',
    ),
    serial: fc.boolean(),
    limit: fc.constantFrom<1 | 2 | 5>(1, 2, 5),
    omitActor: fc.boolean(),
    accessMode: fc.constantFrom<'none' | 'allow' | 'deny-second' | 'deny-winner' | 'throw-raw'>(
        'none',
        'allow',
        'deny-second',
        'deny-winner',
        'throw-raw',
    ),
    existingMode: fc.constantFrom<ExistingMode>('none', 'dup-first', 'conflict-hash', 'legacy-null-hash'),
    raceMode: fc.oneof(
        { weight: 5, arbitrary: fc.constant<RaceMode>('none') },
        {
            weight: 3,
            arbitrary: fc.constantFrom<RaceMode>(
                'code-sqlite',
                'errcode-mysql',
                'errno-sqlite',
                'msg-duplicate',
                'cause-depth-4',
                'cause-depth-5',
                'no-winner',
                'str-throw',
                'null-throw',
                'fn-throw',
                'api-no-body',
                'api-no-code',
                'fake-api-err',
                'non-error-msg',
                'other-err',
            ),
        },
    ),
    relatedMode: fc.oneof(
        {
            weight: 99,
            arbitrary: fc.constantFrom<RelatedMode>(
                'normal',
                'explicit-true',
                'empty-related',
                'accounts-off',
                'sessions-off',
                'both-off',
                'accounts-off-secondary',
                'secondary-storage',
            ),
        },
        { weight: 1, arbitrary: fc.constantFrom<RelatedMode>('multi-page-505', 'stalled-500', 'limit-200') },
    ),
    contextMode: fc.constantFrom<ContextMode>(
        'none',
        'load-context',
        'filter-allow',
        'filter-skip',
        'filter-non-bool',
        'related-error',
    ),
    hookMode: fc.constantFrom<HookMode>(
        'none',
        'before-ok',
        'before-throw-raw',
        'after-ok',
        'after-fail',
        'secondary-after-fail',
    ),
    includeMissingUser: fc.boolean(),
})

const SEND_STATES = [
    'empty-batch',
    'created-and-cursor',
    'duplicate-hit',
    'conflict-rejected',
    'race-recovered',
    'user-missing',
    'filtered-or-bad-filter',
    'deferred-after-and-failure',
] as const
type SendState = (typeof SEND_STATES)[number]

const unsignedInt = /^(?:0|[1-9]\d*)$/u

function specCompareId(a: string, b: string, serial: boolean): number {
    if (!serial) return a === b ? 0 : a < b ? -1 : 1
    const aNum = unsignedInt.test(a)
    const bNum = unsignedInt.test(b)
    if (aNum && bNum) return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0
    if (aNum !== bNum) return aNum ? -1 : 1
    return a === b ? 0 : a < b ? -1 : 1
}

function buildUniqueRaceError(mode: RaceMode): Error {
    if (mode === 'null-throw') {
        return null as unknown as Error
    }
    if (mode === 'fn-throw') {
        return Object.assign(() => {}, { code: '23505' }) as unknown as Error
    }
    if (mode === 'str-throw') {
        return 'raw-string-error' as unknown as Error
    }
    if (mode === 'api-no-body') {
        return new APIError('INTERNAL_SERVER_ERROR')
    }
    if (mode === 'api-no-code') {
        return new APIError('BAD_REQUEST', { message: 'missing code' })
    }
    if (mode === 'fake-api-err') {
        return { body: { code: 'NOTIFICATION_FAKE', message: 'fake' } } as unknown as Error
    }
    if (mode === 'non-error-msg') {
        return { message: 'unique duplicate' } as unknown as Error
    }
    if (mode === 'other-err') {
        return new Error('transient network timeout')
    }
    if (mode === 'code-sqlite') {
        const e = new Error('constraint')
        Object.defineProperty(e, 'code', { value: '23505', enumerable: true })
        return e
    }
    if (mode === 'errcode-mysql') {
        const e = new Error('mysql err')
        Object.defineProperty(e, 'errcode', { value: '1062', enumerable: true })
        return e
    }
    if (mode === 'errno-sqlite') {
        const e = new Error('sqlite errno')
        Object.defineProperty(e, 'errno', { value: 2067, enumerable: true })
        return e
    }
    if (mode === 'msg-duplicate') {
        return new Error('Duplicate entry on unique index')
    }
    // cause-depth-4, cause-depth-5, or no-winner
    const leaf = new Error('leaf')
    Object.defineProperty(leaf, 'code', { value: 'P2002', enumerable: true })
    const depth = mode === 'cause-depth-5' ? 5 : 4
    let cur: Error = leaf
    for (let i = 0; i < depth; i++) {
        cur = new Error(`wrap-${i}`, { cause: cur })
    }
    return cur
}

function isRecovableRace(mode: RaceMode): boolean {
    return (
        mode === 'code-sqlite' ||
        mode === 'errcode-mysql' ||
        mode === 'errno-sqlite' ||
        mode === 'msg-duplicate' ||
        mode === 'cause-depth-4'
    )
}

function resolveSendTargets(h: SendHistory): {
    readonly existingUsers: readonly string[]
    readonly inputRecipients: readonly string[] | 'all'
    readonly pagedIds: readonly string[]
    readonly targetIds: readonly string[]
    readonly hasMore: boolean
    readonly nextCursor: string | null
} {
    const baseUsers = h.serial ? ['10', '2', '3'] : ['u-3', 'u-1', 'u-2']
    if (h.recipientsMode === 'empty-array') {
        return {
            existingUsers: baseUsers,
            inputRecipients: [],
            pagedIds: [],
            targetIds: [],
            hasMore: false,
            nextCursor: null,
        }
    }
    if (h.recipientsMode === 'single-array') {
        const first = h.includeMissingUser ? 'u-missing' : baseUsers[1]!
        return {
            existingUsers: baseUsers,
            inputRecipients: [first],
            pagedIds: [first],
            targetIds: [first],
            hasMore: false,
            nextCursor: null,
        }
    }
    if (h.recipientsMode === 'multi-array') {
        const raw = h.includeMissingUser
            ? [baseUsers[0]!, 'u-missing', baseUsers[1]!, baseUsers[0]!]
            : [baseUsers[0]!, baseUsers[2]!, baseUsers[1]!, baseUsers[0]!]
        const sorted = [...new Set(raw)].toSorted((a, b) => specCompareId(a, b, h.serial))
        const pagedIds = sorted.slice(0, h.limit + 1)
        const targetIds = pagedIds.slice(0, h.limit)
        const hasMore = pagedIds.length > h.limit
        return {
            existingUsers: baseUsers,
            inputRecipients: raw,
            pagedIds,
            targetIds,
            hasMore,
            nextCursor: hasMore ? pagedIds[h.limit - 1]! : null,
        }
    }
    if (h.recipientsMode === 'all-empty') {
        return {
            existingUsers: [],
            inputRecipients: 'all',
            pagedIds: [],
            targetIds: [],
            hasMore: false,
            nextCursor: null,
        }
    }
    const cursor = h.recipientsMode === 'all-cursor' ? (h.serial ? '2' : 'u-1') : undefined
    const sorted = [...baseUsers].toSorted((a, b) => specCompareId(a, b, h.serial))
    const remaining = cursor === undefined ? sorted : sorted.filter((id) => specCompareId(id, cursor, h.serial) > 0)
    const pagedIds = remaining.slice(0, h.limit + 1)
    const targetIds = pagedIds.slice(0, h.limit)
    const hasMore = pagedIds.length > h.limit
    return {
        existingUsers: baseUsers,
        inputRecipients: 'all',
        pagedIds,
        targetIds,
        hasMore,
        nextCursor: hasMore ? pagedIds[h.limit - 1]! : null,
    }
}

interface SummarizedRecipient {
    readonly userId: string
    readonly status: string
    readonly hooksStatus?: string
    readonly hooksFailed?: readonly string[]
    readonly code?: string
    readonly message?: string
}

function auditSendEvent(
    phase: 'access' | 'before' | 'after',
    ev: NotificationCreateContext<{ badge: number }> & { previous?: null },
    h: SendHistory,
    hasExistingRecord: boolean,
    seenAccessCount: number,
    anomalies: string[],
) {
    if (ev.operation !== 'create') anomalies.push(`${phase}:operation`)
    if (!('session' in ev) || ev.session !== null) anomalies.push(`${phase}:session`)
    if (!(ev.headers instanceof Headers) || (!h.omitActor && ev.headers.get('x-send') !== '1')) {
        anomalies.push(`${phase}:headers`)
    }
    if (typeof ev.userId !== 'string' || ev.userId.length === 0) anomalies.push(`${phase}:userId`)
    if (!ev.changes || ev.changes.type !== 'alert' || Reflect.get(ev.changes, 'tag') !== 'hi') {
        anomalies.push(`${phase}:changes`)
    }
    if (ev.idempotencyKey !== 'idem-send') anomalies.push(`${phase}:idempotencyKey`)
    if (!ev.recipient || !ev.recipient.user || ev.recipient.user.id !== ev.userId) anomalies.push(`${phase}:user`)
    if (ev.recipient?.user?.name !== ev.userId) anomalies.push(`${phase}:user-clone-leaked`)
    if (h.contextMode === 'load-context' && ev.recipient?.context?.badge !== 42) anomalies.push(`${phase}:context`)

    if (phase === 'before') {
        if (!('record' in ev) || ev.record !== null) anomalies.push('before:record')
        if (!('previous' in ev) || ev.previous !== null) anomalies.push('before:previous')
    } else if (phase === 'after') {
        if (!ev.record || typeof ev.record !== 'object' || !ev.record.id) anomalies.push('after:record')
        else if (ev.record.userId !== ev.userId || ev.record.type !== 'alert') anomalies.push('after:record-fields')
        if (!('previous' in ev) || ev.previous !== null) anomalies.push('after:previous')
    } else {
        if (!('record' in ev)) anomalies.push('access:missing-record')
        else if (hasExistingRecord || seenAccessCount > 1) {
            if (!ev.record || typeof ev.record !== 'object' || !ev.record.id) anomalies.push('access:expected-record')
            else if (ev.record.userId !== ev.userId) anomalies.push('access:record-user')
        } else if (ev.record !== null) {
            anomalies.push('access:expected-null-record')
        }
    }
}

function auditSendDbCalls(
    calls: readonly import('./support').DbCall[],
    h: SendHistory,
    resolved: ReturnType<typeof resolveSendTargets>,
    hasAccessCreate: boolean,
    hasPreWriteCallbacks: boolean,
    hasAfterHook: boolean,
    anomalies: string[],
) {
    const { targetIds } = resolved
    if (targetIds.length === 0 && h.recipientsMode !== 'all-empty') {
        if (calls.length > 0) anomalies.push('empty-array-made-db-calls')
        return
    }
    if (h.recipientsMode === 'all-empty' || h.recipientsMode === 'all-paged' || h.recipientsMode === 'all-cursor') {
        const allUserFind = calls.find((c) => c.op === 'findMany' && c.model === 'user')
        if (!allUserFind) anomalies.push('all:missing-user-findMany')
        else {
            if (allUserFind.limit !== h.limit + 1) anomalies.push('all:user-limit')
            if (allUserFind.sortBy?.field !== 'id' || allUserFind.sortBy?.direction !== 'asc') {
                anomalies.push('all:user-sort')
            }
        }
        const extraUserQueries = calls.filter(
            (c) => c.model === 'user' && (c.op === 'findOne' || (c.op === 'findMany' && c !== allUserFind)),
        )
        if (extraUserQueries.length > 0) anomalies.push('all:unexpected-needUser-query')
    }
    if (targetIds.length === 0) return

    const existingOneCalls = calls.filter((c) => c.op === 'findOne' && c.model === 'notification')
    const existingManyCalls = calls.filter((c) => c.op === 'findMany' && c.model === 'notification')
    if (targetIds.length === 1) {
        if (existingOneCalls.length === 0) anomalies.push('single:expected-findOne-existing')
        if (existingManyCalls.length > 0) anomalies.push('single:unexpected-findMany-existing')
        const w = existingOneCalls[0]?.where ?? []
        if (!w.some((x) => x.field === 'userId') || !w.some((x) => x.field === 'idempotencyKey')) {
            anomalies.push('single:existing-where')
        }
    } else {
        if (existingManyCalls.length === 0) anomalies.push('multi:expected-findMany-existing')
        const w = existingManyCalls[0]?.where ?? []
        if (
            !w.some((x) => x.field === 'idempotencyKey') ||
            !w.some((x) => x.field === 'userId' && x.operator === 'in')
        ) {
            anomalies.push('multi:existing-where')
        }
    }

    if (h.recipientsMode === 'single-array' || h.recipientsMode === 'multi-array') {
        const expectedNeedIds = hasAccessCreate
            ? targetIds
            : targetIds.filter((id) => !(h.existingMode !== 'none' && id === targetIds[0]))
        const needOne = calls.filter((c) => c.op === 'findOne' && c.model === 'user')
        const needMany = calls.filter((c) => c.op === 'findMany' && c.model === 'user')
        if (expectedNeedIds.length === 0) {
            if (needOne.length > 0 || needMany.length > 0) anomalies.push('needUsers:expected-none')
        } else if (expectedNeedIds.length === 1) {
            if (needOne.length !== 1 || needMany.length > 0) anomalies.push('needUsers:expected-findOne')
        } else {
            if (needOne.length > 0 || needMany.length !== 1) anomalies.push('needUsers:expected-findMany')
            else {
                const w = needMany[0]?.where ?? []
                if (!w.some((x) => x.field === 'id' && x.operator === 'in')) anomalies.push('needUsers:in-where')
            }
        }
    }

    const accountsOff =
        h.relatedMode === 'accounts-off' || h.relatedMode === 'both-off' || h.relatedMode === 'accounts-off-secondary'
    const usesSecondary = h.relatedMode === 'secondary-storage' || h.relatedMode === 'accounts-off-secondary'
    const sessionsOff = h.relatedMode === 'sessions-off' || h.relatedMode === 'both-off' || usesSecondary
    const accountCalls = calls.filter((c) => c.op === 'findMany' && c.model === 'account')
    const sessionCalls = calls.filter((c) => c.op === 'findMany' && c.model === 'session')

    const existingSet = new Set(resolved.existingUsers)
    const preWriteEligibleCount = (
        hasAccessCreate ? targetIds : targetIds.filter((uid) => !(h.existingMode !== 'none' && uid === targetIds[0]))
    ).filter((uid) => existingSet.has(uid)).length
    const deferredEligibleCount =
        !hasPreWriteCallbacks &&
        hasAfterHook &&
        h.raceMode === 'none' &&
        targetIds.some((uid) => existingSet.has(uid) && !(h.existingMode !== 'none' && uid === targetIds[0]))
            ? 1
            : 0
    const expectedBatches =
        (hasPreWriteCallbacks && preWriteEligibleCount > 0 ? 1 : 0) + (deferredEligibleCount > 0 ? 1 : 0)

    if (!hasPreWriteCallbacks && !hasAfterHook) {
        if (accountCalls.length > 0 || sessionCalls.length > 0) anomalies.push('related:expected-none-no-hooks')
    }
    if (h.relatedMode !== 'multi-page-505' && h.relatedMode !== 'stalled-500' && h.relatedMode !== 'limit-200') {
        if (!accountsOff && accountCalls.length !== expectedBatches) anomalies.push('related:account-batch-count')
        if (!sessionsOff && sessionCalls.length !== expectedBatches) anomalies.push('related:session-batch-count')
    }
    if (accountsOff && accountCalls.length > 0) anomalies.push('related:unexpected-account-query')
    if (sessionsOff && sessionCalls.length > 0) anomalies.push('related:unexpected-session-query')

    for (const [idx, call] of accountCalls.entries()) {
        if (call.select?.length !== 9) anomalies.push('related:account-select')
        if (call.limit !== 500) anomalies.push('related:account-limit')
        if (call.sortBy?.field !== 'id' || call.sortBy?.direction !== 'asc') anomalies.push('related:account-sort')
        const w = call.where ?? []
        if (!w.some((x) => x.field === 'userId' && x.operator === 'in')) anomalies.push('related:account-userId-in')
        if (idx > 0 && !w.some((x) => x.field === 'id' && x.operator === 'gt'))
            anomalies.push('related:account-cursor-gt')
    }
    for (const call of sessionCalls) {
        if (call.select?.length !== 7) anomalies.push('related:session-select')
        if (call.limit !== 500) anomalies.push('related:session-limit')
        if (call.sortBy?.field !== 'id' || call.sortBy?.direction !== 'asc') anomalies.push('related:session-sort')
        const w = call.where ?? []
        if (!w.some((x) => x.field === 'userId' && x.operator === 'in')) anomalies.push('related:session-userId-in')
        const expClause = w.find((x) => x.field === 'expiresAt' && x.operator === 'gt')
        if (!expClause || !(expClause.value instanceof Date)) anomalies.push('related:session-expiresAt-gt')
    }
}

function summarizeSendResult(item: RecipientResult): SummarizedRecipient {
    if (item.status === 'skipped') return { userId: item.userId, status: 'skipped' }
    if (item.status === 'failed') {
        return { userId: item.userId, status: 'failed', code: item.error.code, message: item.error.message }
    }
    return {
        userId: item.userId,
        status: item.status,
        hooksStatus: item.hooks.status,
        hooksFailed: item.hooks.failed,
    }
}

function evaluateSendSpec(h: SendHistory): {
    readonly states: readonly SendState[]
    readonly entry: Entry
} {
    const states = new Set<SendState>()
    const resolved = resolveSendTargets(h)
    if (resolved.targetIds.length === 0) {
        states.add('empty-batch')
        return {
            states: [...states],
            entry: [
                'send',
                {
                    results: [],
                    hasMore: false,
                    nextCursor: null,
                    errorMessages: [],
                    hookErrorCount: 0,
                    loadContextCalls: 0,
                    seenTokens: 0,
                    anomalies: [],
                },
            ],
        }
    }

    const hasAccess = h.accessMode !== 'none'
    const hasPreWriteCallbacks =
        hasAccess ||
        h.contextMode === 'load-context' ||
        h.contextMode === 'filter-allow' ||
        h.contextMode === 'filter-skip' ||
        h.contextMode === 'filter-non-bool' ||
        h.hookMode === 'before-ok' ||
        h.hookMode === 'before-throw-raw'
    const hasAfterHook =
        h.hookMode === 'after-ok' || h.hookMode === 'after-fail' || h.hookMode === 'secondary-after-fail'
    const deferred = !hasPreWriteCallbacks && hasAfterHook

    const errorMessages: string[] = []
    const results: SummarizedRecipient[] = []
    let loadContextCalls = 0
    const existingSet = new Set(resolved.existingUsers)
    const firstUser = resolved.targetIds[0]!
    const secondUser = resolved.targetIds[1]
    const needsRelatedInBatch = h.relatedMode !== 'both-off' && h.relatedMode !== 'accounts-off-secondary'
    const usesSecondaryStorage = h.relatedMode === 'secondary-storage' || h.relatedMode === 'accounts-off-secondary'
    const relatedPreWriteFail = h.contextMode === 'related-error' && hasPreWriteCallbacks && needsRelatedInBatch

    const deferredIndices: { index: number; userId: string }[] = []

    for (const [index, userId] of resolved.targetIds.entries()) {
        const isExistingRow =
            userId === firstUser &&
            (h.existingMode === 'dup-first' ||
                h.existingMode === 'conflict-hash' ||
                h.existingMode === 'legacy-null-hash')
        const userExists = existingSet.has(userId)

        if (hasAccess) {
            if (!userExists) {
                states.add('user-missing')
                results.push({
                    userId,
                    status: 'failed',
                    code: 'NOTIFICATION_USER_NOT_FOUND',
                    message: 'Recipient does not exist',
                })
                continue
            }
            if (relatedPreWriteFail) {
                errorMessages.push('Notification recipient processing failed')
                results.push({
                    userId,
                    status: 'failed',
                    code: 'NOTIFICATION_SEND_FAILED',
                    message: 'Recipient processing failed; retry this user ID',
                })
                continue
            }
            if (h.hookMode === 'secondary-after-fail' && usesSecondaryStorage) {
                // secondaryStorage listSessions also fails inside loadRecipientContext when called pre-write.
                errorMessages.push('Notification recipient processing failed')
                results.push({
                    userId,
                    status: 'failed',
                    code: 'NOTIFICATION_SEND_FAILED',
                    message: 'Recipient processing failed; retry this user ID',
                })
                continue
            }
            if (h.contextMode === 'load-context') loadContextCalls++
            if (
                (h.accessMode === 'deny-second' && userId === secondUser) ||
                h.accessMode === 'throw-raw' ||
                (h.accessMode === 'deny-winner' && isExistingRow)
            ) {
                results.push({
                    userId,
                    status: 'failed',
                    code: 'NOTIFICATION_ACCESS_DENIED',
                    message: 'Notification operation denied',
                })
                continue
            }
        }

        if (isExistingRow) {
            if (h.existingMode === 'dup-first') {
                states.add('duplicate-hit')
                results.push({ userId, status: 'duplicate', hooksStatus: 'skipped', hooksFailed: [] })
            } else {
                states.add('conflict-rejected')
                results.push({
                    userId,
                    status: 'failed',
                    code: 'NOTIFICATION_IDEMPOTENCY_CONFLICT',
                    message:
                        'This recipient and key identify different content or a legacy record without a content fingerprint',
                })
            }
            continue
        }

        if (!userExists) {
            states.add('user-missing')
            results.push({
                userId,
                status: 'failed',
                code: 'NOTIFICATION_USER_NOT_FOUND',
                message: 'Recipient does not exist',
            })
            continue
        }

        if (
            (h.contextMode === 'load-context' ||
                h.contextMode === 'filter-allow' ||
                h.contextMode === 'filter-skip' ||
                h.contextMode === 'filter-non-bool' ||
                h.hookMode === 'before-ok' ||
                h.hookMode === 'before-throw-raw') &&
            (relatedPreWriteFail || (h.hookMode === 'secondary-after-fail' && usesSecondaryStorage))
        ) {
            errorMessages.push('Notification recipient processing failed')
            results.push({
                userId,
                status: 'failed',
                code: 'NOTIFICATION_SEND_FAILED',
                message: 'Recipient processing failed; retry this user ID',
            })
            continue
        }

        if (!hasAccess && h.contextMode === 'load-context') loadContextCalls++

        if (h.contextMode === 'filter-non-bool') {
            states.add('filtered-or-bad-filter')
            results.push({
                userId,
                status: 'failed',
                code: 'NOTIFICATION_INVALID_FILTER_RESULT',
                message: 'The filter must return a boolean',
            })
            continue
        }
        if (h.contextMode === 'filter-skip') {
            states.add('filtered-or-bad-filter')
            results.push({ userId, status: 'skipped' })
            continue
        }

        if (h.hookMode === 'before-throw-raw') {
            results.push({
                userId,
                status: 'failed',
                code: 'NOTIFICATION_HOOK_FAILED',
                message: 'Notification before hook failed',
            })
            continue
        }

        if (h.raceMode !== 'none') {
            if (!isRecovableRace(h.raceMode) || h.raceMode === 'no-winner') {
                errorMessages.push('Notification recipient processing failed')
                results.push({
                    userId,
                    status: 'failed',
                    code: 'NOTIFICATION_SEND_FAILED',
                    message: 'Recipient processing failed; retry this user ID',
                })
                continue
            }
            if (
                hasAccess &&
                ((h.accessMode === 'deny-second' && userId === secondUser) || h.accessMode === 'deny-winner')
            ) {
                results.push({
                    userId,
                    status: 'failed',
                    code: 'NOTIFICATION_ACCESS_DENIED',
                    message: 'Notification operation denied',
                })
                continue
            }
            states.add('race-recovered')
            results.push({ userId, status: 'duplicate', hooksStatus: 'skipped', hooksFailed: [] })
            continue
        }

        states.add('created-and-cursor')
        if (deferred) {
            deferredIndices.push({ index, userId })
            results.push({ userId, status: 'created', hooksStatus: 'skipped', hooksFailed: [] })
        } else {
            const hookFailed = hasAfterHook && h.hookMode === 'after-fail'
            if (hookFailed) {
                errorMessages.push('Notification after hook failed; the completed operation is not retried')
            }
            results.push({
                userId,
                status: 'created',
                hooksStatus: hasAfterHook ? (hookFailed ? 'failed' : 'completed') : 'skipped',
                hooksFailed: hookFailed ? ['create.after'] : [],
            })
        }
    }

    if (deferred && deferredIndices.length > 0) {
        const afterBatchFails = h.contextMode === 'related-error' && needsRelatedInBatch
        if (afterBatchFails) {
            states.add('deferred-after-and-failure')
            for (const item of deferredIndices) {
                errorMessages.push('Notification after hook context failed')
                results[item.index] = {
                    userId: item.userId,
                    status: 'created',
                    hooksStatus: 'failed',
                    hooksFailed: ['create.after'],
                }
            }
        } else {
            for (const item of deferredIndices) {
                if (h.hookMode === 'secondary-after-fail' && usesSecondaryStorage) {
                    states.add('deferred-after-and-failure')
                    errorMessages.push('Notification after hook context failed')
                    results[item.index] = {
                        userId: item.userId,
                        status: 'created',
                        hooksStatus: 'failed',
                        hooksFailed: ['create.after'],
                    }
                } else if (h.hookMode === 'after-fail') {
                    states.add('deferred-after-and-failure')
                    errorMessages.push('Notification after hook failed; the completed operation is not retried')
                    results[item.index] = {
                        userId: item.userId,
                        status: 'created',
                        hooksStatus: 'failed',
                        hooksFailed: ['create.after'],
                    }
                } else {
                    results[item.index] = {
                        userId: item.userId,
                        status: 'created',
                        hooksStatus: 'completed',
                        hooksFailed: [],
                    }
                }
            }
        }
    }

    const hookErrorCount = results.filter((r) => r.hooksStatus === 'failed').length
    if (states.size === 0) states.add('created-and-cursor')
    return {
        states: [...states],
        entry: [
            'send',
            {
                results,
                hasMore: resolved.hasMore,
                nextCursor: resolved.nextCursor,
                errorMessages,
                hookErrorCount,
                loadContextCalls,
                seenTokens: 0,
                anomalies: [],
            },
        ],
    }
}

oracleProperty<SendHistory, readonly Entry[]>({
    id: 'server/send-orchestration',
    owns: ['packages/better-notif/src/server.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every send invocation over array or all-user audiences, existing idempotent/conflicting records, unique-constraint races across nested cause chains, >500-row relatedIn pagination, account/session token stripping and secondaryStorage session lookups, loadContext/filter clone isolation, and inline vs deferred create.after hooks, send enforces access and idempotency invariants, isolates per-recipient and hook failures, strips credentials, and returns exact paginated results.',
        authority:
            'packages/better-notif/src/server.ts and test/integration/delivery.test.ts + test/integration/access.test.ts.',
        limits: 'Drives send() with createMemoryDb and synthetic error/session doubles.',
    },
    histories: {
        arbitrary: sendArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: SEND_STATES,
        constructed: [
            {
                name: 'empty-array-and-empty-all',
                enters: ['empty-batch'],
                build: () => ({
                    recipientsMode: 'empty-array',
                    serial: false,
                    limit: 2,
                    omitActor: true,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'all-cursor-paged-created-omitted-actor',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'all-cursor',
                    serial: true,
                    limit: 1,
                    omitActor: true,
                    accessMode: 'allow',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'multi-page-505',
                    contextMode: 'load-context',
                    hookMode: 'after-ok',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'duplicate-single-user',
                enters: ['duplicate-hit'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'dup-first',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'after-ok',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'conflict-legacy-null-hash',
                enters: ['conflict-rejected', 'created-and-cursor'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'legacy-null-hash',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'unique-race-cause-depth-4-recovers',
                enters: ['race-recovered'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'allow',
                    existingMode: 'none',
                    raceMode: 'cause-depth-4',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'missing-user-and-stalled-related',
                enters: ['user-missing'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'stalled-500',
                    contextMode: 'load-context',
                    hookMode: 'none',
                    includeMissingUser: true,
                }),
            },
            {
                name: 'filter-non-boolean-and-secondary-storage',
                enters: ['filtered-or-bad-filter'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'secondary-storage',
                    contextMode: 'filter-non-bool',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'deferred-after-secondary-session-error',
                enters: ['deferred-after-and-failure'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'secondary-storage',
                    contextMode: 'none',
                    hookMode: 'secondary-after-fail',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'load-context-standalone-and-accounts-off-secondary',
                enters: ['duplicate-hit', 'created-and-cursor'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'dup-first',
                    raceMode: 'none',
                    relatedMode: 'accounts-off-secondary',
                    contextMode: 'load-context',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'related-limit-200-cap',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 1,
                    omitActor: false,
                    accessMode: 'allow',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'limit-200',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-errcode-and-no-winner-and-str',
                enters: ['race-recovered'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 1,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'errcode-mysql',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-non-error-msg-object',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 1,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'non-error-msg',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-winner-access-denied',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 1,
                    omitActor: false,
                    accessMode: 'deny-winner',
                    existingMode: 'none',
                    raceMode: 'cause-depth-4',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-no-winner-with-distractors',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'allow',
                    existingMode: 'none',
                    raceMode: 'no-winner',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-msg-duplicate-recovers',
                enters: ['race-recovered'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'msg-duplicate',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-cause-depth-5-fails',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'cause-depth-5',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-null-throw-fails',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'null-throw',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-api-no-body-fails',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'api-no-body',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-api-no-code-fails',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'api-no-code',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-fake-api-err-fails',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'fake-api-err',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'empty-related-zero-rows',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'allow',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'empty-related',
                    contextMode: 'load-context',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'explicit-true-recipient-opts',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'explicit-true',
                    contextMode: 'load-context',
                    hookMode: 'after-ok',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'existing-dup-with-load-context-skips-related',
                enters: ['duplicate-hit'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'dup-first',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'load-context',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'deferred-after-ok-normal',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'after-ok',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'deferred-after-related-error',
                enters: ['deferred-after-and-failure'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'related-error',
                    hookMode: 'after-ok',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'deferred-after-explicit-fail',
                enters: ['deferred-after-and-failure'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'after-fail',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'missing-user-no-callbacks',
                enters: ['user-missing'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: true,
                }),
            },
            {
                name: 'race-fn-throw-fails',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 1,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'fn-throw',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'race-errno-sqlite-recovers',
                enters: ['race-recovered'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 1,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'errno-sqlite',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'serial-multi-array-ordering',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: true,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'all-existing-dup-with-load-context',
                enters: ['duplicate-hit'],
                build: () => ({
                    recipientsMode: 'all-paged',
                    serial: false,
                    limit: 1,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'dup-first',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'load-context',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'missing-user-with-access-allow',
                enters: ['user-missing'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'allow',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: true,
                }),
            },
            {
                name: 'prewrite-related-error-with-access',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'allow',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'related-error',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'filter-allow-with-before-ok',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'multi-array',
                    serial: false,
                    limit: 5,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'filter-allow',
                    hookMode: 'before-ok',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'filter-skip-with-before-throw',
                enters: ['filtered-or-bad-filter'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'normal',
                    contextMode: 'filter-skip',
                    hookMode: 'before-throw-raw',
                    includeMissingUser: false,
                }),
            },
            {
                name: 'secondary-storage-no-hooks-skips-sessions',
                enters: ['created-and-cursor'],
                build: () => ({
                    recipientsMode: 'single-array',
                    serial: false,
                    limit: 2,
                    omitActor: false,
                    accessMode: 'none',
                    existingMode: 'none',
                    raceMode: 'none',
                    relatedMode: 'secondary-storage',
                    contextMode: 'none',
                    hookMode: 'none',
                    includeMissingUser: false,
                }),
            },
        ],
    },
    reached: (h) => evaluateSendSpec(h).states,
    model: (h) => [evaluateSendSpec(h).entry],
    driver: async (h, observe) => {
        try {
            const { logger, errors } = createTestLogger()
            const model = createNotificationModel({ tag: { type: 'string', required: false } }, undefined)
            const resolved = resolveSendTargets(h)
            const now = new Date('2026-06-01T00:00:00.000Z')
            let seenTokens = 0
            const anomalies: string[] = []
            const usesSecondary = h.relatedMode === 'secondary-storage' || h.relatedMode === 'accounts-off-secondary'
            const accountsOff =
                h.relatedMode === 'accounts-off' ||
                h.relatedMode === 'both-off' ||
                h.relatedMode === 'accounts-off-secondary'
            const sessionsOff = h.relatedMode === 'sessions-off' || h.relatedMode === 'both-off'
            const extraTargetUid = resolved.targetIds[0] ?? resolved.existingUsers[0] ?? 'u-1'
            const checkSensitive = (data: RecipientData | RecipientContext<{ badge: number }>) => {
                for (const acc of data.accounts) {
                    if ('accessToken' in acc || 'refreshToken' in acc || 'idToken' in acc || 'password' in acc) {
                        seenTokens++
                    }
                }
                for (const sess of data.sessions) {
                    if ('token' in sess) seenTokens++
                    if (sess.expiresAt.getTime() <= Date.now() - 10_000_000) seenTokens++
                }
                if (accountsOff && data.accounts.length > 0) anomalies.push('sensitive:expected-empty-accounts')
                if (!accountsOff && (h.relatedMode === 'normal' || h.relatedMode === 'explicit-true')) {
                    if (data.accounts.length !== 1 || data.accounts[0]?.id !== `acc-${data.user.id}`) {
                        anomalies.push('sensitive:expected-account')
                    }
                }
                if (
                    !accountsOff &&
                    h.relatedMode === 'multi-page-505' &&
                    data.user.id === extraTargetUid &&
                    data.accounts.length !== 503
                ) {
                    anomalies.push('sensitive:multi-page-count')
                }
                if (sessionsOff && data.sessions.length > 0) anomalies.push('sensitive:expected-empty-sessions')
                if (!sessionsOff && (h.relatedMode !== 'empty-related' || usesSecondary)) {
                    const expectedSessId = `${usesSecondary ? 'sec-sess-' : 'sess-active-'}${data.user.id}`
                    if (data.sessions.length !== 1 || data.sessions[0]?.id !== expectedSessId) {
                        anomalies.push('sensitive:expected-session')
                    }
                }
            }

            const db = createMemoryDb({
                serialIds: h.serial,
                ...(h.raceMode !== 'none'
                    ? {
                          onBeforeCreate: (m, data, insertDirect) => {
                              if (m === 'notification' && h.raceMode !== 'no-winner') {
                                  insertDirect({
                                      ...data,
                                      createdAt: now,
                                      readAt: null,
                                      archivedAt: null,
                                  })
                                  if (h.raceMode === 'null-throw') {
                                      throw buildUniqueRaceError(h.raceMode)
                                  }
                              }
                          },
                          failOnCreate: (m) =>
                              m === 'notification' && h.raceMode !== 'null-throw'
                                  ? buildUniqueRaceError(h.raceMode)
                                  : undefined,
                      }
                    : {}),
                ...(h.contextMode === 'related-error'
                    ? {
                          failOnFindMany: (m) =>
                              m === 'account' || m === 'session' ? new Error('related-lookup-failed') : undefined,
                      }
                    : {}),
            })

            const seededUsers = [...resolved.existingUsers].toSorted((a, b) => specCompareId(a, b, h.serial))
            for (const uid of seededUsers) {
                db.seedRow('user', { id: uid, email: `${uid}@example.com`, name: uid })
                if (h.relatedMode !== 'empty-related') {
                    db.seedRow('account', {
                        id: `acc-${uid}`,
                        userId: uid,
                        accountId: `ext-${uid}`,
                        providerId: 'github',
                        scope: 'read:user',
                        accessToken: 'secret-access-token',
                        refreshToken: 'secret-refresh-token',
                        idToken: 'secret-id-token',
                        password: 'secret-password-hash',
                        createdAt: now,
                        updatedAt: now,
                        accessTokenExpiresAt: now,
                        refreshTokenExpiresAt: now,
                    })
                    db.seedRow('session', {
                        id: `sess-active-${uid}`,
                        userId: uid,
                        token: 'secret-session-token',
                        createdAt: now,
                        updatedAt: now,
                        expiresAt: new Date(Date.now() + 86_400_000),
                        ipAddress: '127.0.0.1',
                        userAgent: 'test-agent',
                    })
                    db.seedRow('session', {
                        id: `sess-expired-${uid}`,
                        userId: uid,
                        token: 'secret-expired-token',
                        createdAt: now,
                        updatedAt: now,
                        expiresAt: new Date(Date.now() - 86_400_000),
                        ipAddress: '127.0.0.1',
                        userAgent: 'expired-agent',
                    })
                }
            }
            if (h.relatedMode !== 'empty-related') {
                db.seedRow('session', {
                    id: 'sess-distractor',
                    userId: 'u-distractor',
                    token: 'secret-distractor-token',
                    createdAt: now,
                    updatedAt: now,
                    expiresAt: new Date(Date.now() + 86_400_000),
                    ipAddress: '127.0.0.1',
                    userAgent: 'distractor-agent',
                })
            }

            if (h.relatedMode === 'multi-page-505') {
                for (let i = 0; i < 502; i++) {
                    db.seedRow('account', {
                        id: `extra-acc-${String(i).padStart(4, '0')}`,
                        userId: extraTargetUid,
                        accountId: `extra-${i}`,
                        providerId: 'google',
                        scope: null,
                        accessToken: 'extra-secret',
                        createdAt: now,
                        updatedAt: now,
                        accessTokenExpiresAt: null,
                        refreshTokenExpiresAt: null,
                    })
                }
            }
            let customAccountCalls = 0
            const baseFindMany = db.adapter.findMany.bind(db.adapter)
            const baseCreate = db.adapter.create.bind(db.adapter)
            const inputNestedObj = { v: 1 }
            const syntheticTemplateRow = (userId: string, id: string) => ({
                id,
                userId,
                accountId: id,
                providerId: 'discord',
                scope: null,
                createdAt: now,
                updatedAt: now,
                accessTokenExpiresAt: null,
                refreshTokenExpiresAt: null,
            })
            const adapterForRun = {
                ...db.adapter,
                findMany: async (params: Parameters<typeof db.adapter.findMany>[0]) => {
                    if (
                        params.model === 'account' &&
                        (h.relatedMode === 'stalled-500' || h.relatedMode === 'limit-200')
                    ) {
                        customAccountCalls++
                        const pageIdx = customAccountCalls - 1
                        const endId = h.relatedMode === 'stalled-500' ? 'stall-id' : `lim-${pageIdx}-499`
                        const batch = Array.from({ length: 500 }, (_, i) =>
                            syntheticTemplateRow(extraTargetUid, i === 499 ? endId : `lim-${pageIdx}-${i}`),
                        )
                        return batch
                    }
                    return baseFindMany(params)
                },
                create: async (params: Parameters<typeof db.adapter.create>[0]) => {
                    if (params.model === 'notification') {
                        const d = params.data
                        if (d.nestedObj === inputNestedObj) anomalies.push('create:input-not-cloned')
                        if (!(d.createdAt instanceof Date)) anomalies.push('create:missing-createdAt')
                        if (!Object.hasOwn(d, 'readAt') || d.readAt !== null) anomalies.push('create:readAt-null')
                        if (!Object.hasOwn(d, 'archivedAt') || d.archivedAt !== null) {
                            anomalies.push('create:archivedAt-null')
                        }
                    }
                    return baseCreate(params)
                },
            } as unknown as NotificationContext['adapter']

            db.seedRow('notification', {
                id: 'n-dist-same-user',
                userId: resolved.targetIds[0] ?? 'u-1',
                type: 'alert',
                idempotencyKey: 'idem-other',
                contentHash: 'hash-match',
                createdAt: now,
                readAt: null,
                archivedAt: null,
            } satisfies StoredNotification)
            db.seedRow('notification', {
                id: 'n-dist-same-key',
                userId: 'u-distractor',
                type: 'alert',
                idempotencyKey: 'idem-send',
                contentHash: 'hash-match',
                createdAt: now,
                readAt: null,
                archivedAt: null,
            } satisfies StoredNotification)

            if (h.existingMode !== 'none' && resolved.targetIds.length > 0) {
                const uid = resolved.targetIds[0]!
                db.seedRow('notification', {
                    id: 'n-existing-1',
                    userId: uid,
                    type: 'alert',
                    idempotencyKey: 'idem-send',
                    contentHash:
                        h.existingMode === 'dup-first'
                            ? 'hash-match'
                            : h.existingMode === 'conflict-hash'
                              ? 'hash-other'
                              : null,
                    createdAt: now,
                    readAt: null,
                    archivedAt: null,
                } satisfies StoredNotification)
            }

            let listSessionsCalls = 0
            const ctx = {
                adapter: adapterForRun,
                logger,
                options: {
                    ...(h.serial
                        ? { advanced: { database: { generateId: 'serial' as const } } }
                        : h.limit === 1
                          ? { advanced: {} }
                          : {}),
                    ...(usesSecondary ? { secondaryStorage: {} } : {}),
                },
                internalAdapter: {
                    listSessions: async (userId: string, opts?: { onlyActiveSessions?: boolean }) => {
                        listSessionsCalls++
                        if (!opts?.onlyActiveSessions) anomalies.push('listSessions:missing-onlyActiveSessions')
                        if (h.hookMode === 'secondary-after-fail' && usesSecondary) {
                            throw new Error('secondary-session-boom')
                        }
                        return [
                            {
                                id: `sec-sess-${userId}`,
                                userId,
                                token: 'secret-secondary-token',
                                createdAt: now,
                                updatedAt: now,
                                expiresAt: new Date(Date.now() + 86_400_000),
                                ipAddress: '10.0.0.1',
                                userAgent: 'sec-ua',
                            },
                        ]
                    },
                },
            } as unknown as NotificationContext

            const secondUser = resolved.targetIds[1]
            const accessCalls = new Map<string, number>()
            const firstTargetId = resolved.targetIds[0]
            const hasAccessCreate = h.accessMode !== 'none'
            const hasPreWriteCallbacks =
                hasAccessCreate ||
                h.contextMode === 'load-context' ||
                h.contextMode === 'filter-allow' ||
                h.contextMode === 'filter-skip' ||
                h.contextMode === 'filter-non-bool' ||
                h.hookMode === 'before-ok' ||
                h.hookMode === 'before-throw-raw'
            const hasAfterHook =
                h.hookMode === 'after-ok' || h.hookMode === 'after-fail' || h.hookMode === 'secondary-after-fail'

            let hookErrorCount = 0
            let loadContextCalls = 0
            const options: NotificationOptions<{ badge: number }> = {
                ...(accountsOff || sessionsOff
                    ? {
                          recipient: {
                              ...(accountsOff ? { accounts: false } : {}),
                              ...(sessionsOff ? { sessions: false } : {}),
                          },
                      }
                    : h.relatedMode === 'explicit-true'
                      ? { recipient: { accounts: true, sessions: true } }
                      : {}),
                ...(h.contextMode === 'load-context'
                    ? {
                          loadContext: (data) => {
                              loadContextCalls++
                              checkSensitive(data)
                              data.user.name = 'mutated-in-loadContext'
                              return { badge: 42 }
                          },
                      }
                    : {}),
                ...(h.accessMode !== 'none'
                    ? {
                          access: {
                              create: (ev: NotificationCreateContext<{ badge: number }>) => {
                                  checkSensitive(ev.recipient)
                                  const count = (accessCalls.get(ev.userId) ?? 0) + 1
                                  accessCalls.set(ev.userId, count)
                                  const hasExisting = h.existingMode !== 'none' && ev.userId === firstTargetId
                                  auditSendEvent('access', ev, h, hasExisting, count, anomalies)
                                  if (h.accessMode === 'throw-raw') throw new Error('access-boom')
                                  if (h.accessMode === 'deny-winner') return ev.record === null
                                  return h.accessMode === 'deny-second' ? ev.userId !== secondUser : true
                              },
                          },
                      }
                    : {}),
                ...(h.hookMode === 'none'
                    ? h.limit === 1
                        ? { hooks: {} }
                        : h.limit === 2
                          ? { hooks: { create: {} } }
                          : {}
                    : {
                          onHookError: (errEv) => {
                              hookErrorCount++
                              if (errEv.operation !== 'create') anomalies.push('onHookError:operation')
                              if (typeof errEv.id !== 'string' || errEv.id.length === 0) {
                                  anomalies.push('onHookError:id')
                              }
                              if (typeof errEv.userId !== 'string' || errEv.userId.length === 0) {
                                  anomalies.push('onHookError:userId')
                              }
                              if (errEv.hook !== 'create.after') anomalies.push('onHookError:hook')
                              if (errEv.error === undefined) anomalies.push('onHookError:error')
                          },
                          hooks: {
                              create: {
                                  ...(h.hookMode === 'before-ok' || h.hookMode === 'before-throw-raw'
                                      ? {
                                            before: (ev) => {
                                                checkSensitive(ev.recipient)
                                                auditSendEvent('before', ev, h, false, 1, anomalies)
                                                if (h.hookMode === 'before-throw-raw') throw new Error('before-boom')
                                            },
                                        }
                                      : {}),
                                  ...(hasAfterHook
                                      ? {
                                            after: (ev) => {
                                                checkSensitive(ev.recipient)
                                                auditSendEvent('after', ev, h, true, 1, anomalies)
                                                if (h.hookMode === 'after-fail') throw new Error('after-boom')
                                            },
                                        }
                                      : {}),
                              },
                          },
                      }),
            }

            const filterFn =
                h.contextMode === 'filter-allow'
                    ? (r: RecipientContext<{ badge: number }>) => {
                          checkSensitive(r)
                          r.user.name = 'mutated-in-filter'
                          return true
                      }
                    : h.contextMode === 'filter-skip'
                      ? () => false
                      : h.contextMode === 'filter-non-bool'
                        ? () => 'yes' as unknown as boolean
                        : undefined

            const input = {
                recipients: Array.isArray(resolved.inputRecipients) ? [...resolved.inputRecipients] : ('all' as const),
                notification: { type: 'alert', tag: 'hi', nestedObj: inputNestedObj },
                contentHash: 'hash-match',
                idempotencyKey: 'idem-send',
                limit: h.limit,
                ...(h.recipientsMode === 'all-cursor' ? { cursor: h.serial ? '2' : 'u-1' } : {}),
                ...(filterFn ? { filter: filterFn } : {}),
            }

            const out = h.omitActor
                ? await send(ctx, options, model, input)
                : await send(ctx, options, model, input, {
                      session: null,
                      headers: new Headers({ 'x-send': '1' }),
                  })

            auditSendDbCalls(db.calls(), h, resolved, hasAccessCreate, hasPreWriteCallbacks, hasAfterHook, anomalies)
            if (listSessionsCalls > 0 && (!usesSecondary || sessionsOff || (!hasPreWriteCallbacks && !hasAfterHook))) {
                anomalies.push('listSessions:unexpected-call')
            }
            if (h.relatedMode === 'stalled-500' && customAccountCalls > 0 && customAccountCalls !== 2) {
                anomalies.push(`stalled:expected-2-calls-got-${customAccountCalls}`)
            }
            if (h.relatedMode === 'limit-200' && customAccountCalls > 0 && customAccountCalls !== 200) {
                anomalies.push(`limit200:expected-200-calls-got-${customAccountCalls}`)
            }
            for (const errEntry of errors) {
                if (errEntry.message === 'Notification recipient processing failed') {
                    const meta = errEntry.args[0] as Record<string, unknown> | undefined
                    if (!meta || typeof meta.userId !== 'string' || meta.userId.length === 0) {
                        anomalies.push('logger:missing-userId')
                    }
                }
            }

            for (const item of out.results) {
                if (item.status === 'created' || item.status === 'duplicate') {
                    if (
                        !item.notification ||
                        typeof item.notification.id !== 'string' ||
                        item.notification.id.length === 0 ||
                        item.notification.userId !== item.userId ||
                        item.notification.type !== 'alert'
                    ) {
                        anomalies.push('result:bad-notification')
                    }
                    if (
                        item.status === 'duplicate' &&
                        h.existingMode === 'dup-first' &&
                        item.userId === firstTargetId
                    ) {
                        if (item.notification.id !== 'n-existing-1') anomalies.push('result:wrong-existing-id')
                    }
                }
            }
            observe('send', {
                results: out.results.map(summarizeSendResult),
                hasMore: out.hasMore,
                nextCursor: out.nextCursor,
                errorMessages: errors.map((e) => e.message),
                hookErrorCount,
                loadContextCalls,
                seenTokens,
                anomalies,
            })
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) => compareTrace('server/send-orchestration', observations, expected),
    calibrations: [
        {
            name: 'allow-legacy-null-hash-duplicate',
            law: 'server/send-orchestration',
            history: { constructed: 'conflict-legacy-null-hash' },
            corrupt: (trace) => replaceAt(trace, 'send', (v) => ({ ...(v as Record<string, unknown>), hasMore: true })),
        },
        {
            name: 'fail-when-cause-depth-is-4',
            law: 'server/send-orchestration',
            history: { constructed: 'unique-race-cause-depth-4-recovers' },
            corrupt: (trace) => replaceAt(trace, 'send', (v) => ({ ...(v as Record<string, unknown>), results: [] })),
        },
        {
            name: 'swallow-deferred-after-error',
            law: 'server/send-orchestration',
            history: { constructed: 'deferred-after-secondary-session-error' },
            corrupt: (trace) =>
                replaceAt(trace, 'send', (v) => ({ ...(v as Record<string, unknown>), errorMessages: [] })),
        },
    ],
})

interface StateDeleteHistory {
    readonly fn: 'setState' | 'deleteRecord'
    readonly field: 'readAt' | 'archivedAt'
    readonly wantValue: boolean
    readonly currentValue: boolean
    readonly rowExists: boolean
    readonly conditionsMatch: boolean
    readonly omitConditions: boolean
    readonly actorMode: 'omitted' | 'normal' | 'managed'
    readonly usePrefetched: boolean
    readonly accessPolicy: 'none' | 'allow' | 'deny'
    readonly beforeHook: 'none' | 'ok' | 'throw-raw'
    readonly afterHook: 'none' | 'ok' | 'throw-raw'
    readonly concurrentRace: 'none' | 'updated-elsewhere' | 'deleted'
}

const stateDeleteArb: Arbitrary<StateDeleteHistory> = fc.record({
    fn: fc.constantFrom<'setState' | 'deleteRecord'>('setState', 'deleteRecord'),
    field: fc.constantFrom<'readAt' | 'archivedAt'>('readAt', 'archivedAt'),
    wantValue: fc.boolean(),
    currentValue: fc.boolean(),
    rowExists: fc.boolean(),
    conditionsMatch: fc.boolean(),
    omitConditions: fc.boolean(),
    actorMode: fc.constantFrom<'omitted' | 'normal' | 'managed'>('omitted', 'normal', 'managed'),
    usePrefetched: fc.boolean(),
    accessPolicy: fc.constantFrom<'none' | 'allow' | 'deny'>('none', 'allow', 'deny'),
    beforeHook: fc.constantFrom<'none' | 'ok' | 'throw-raw'>('none', 'ok', 'throw-raw'),
    afterHook: fc.constantFrom<'none' | 'ok' | 'throw-raw'>('none', 'ok', 'throw-raw'),
    concurrentRace: fc.constantFrom<'none' | 'updated-elsewhere' | 'deleted'>('none', 'updated-elsewhere', 'deleted'),
})

const STATE_DELETE_STATES = [
    'state-updated',
    'state-unchanged',
    'state-not-found',
    'state-race-unchanged',
    'state-denied',
    'delete-ok',
    'delete-missing',
    'delete-race-zero',
] as const
type StateDeleteState = (typeof STATE_DELETE_STATES)[number]

function reachStateDelete(h: StateDeleteHistory): readonly StateDeleteState[] {
    const foundRow = h.usePrefetched || (h.rowExists && (h.omitConditions || h.conditionsMatch))
    const denied = h.actorMode !== 'managed' && h.accessPolicy === 'deny'
    const writeMatch =
        h.rowExists &&
        (h.omitConditions || h.conditionsMatch) &&
        h.concurrentRace !== 'deleted' &&
        (h.fn === 'deleteRecord' || h.concurrentRace === 'none')

    if (h.fn === 'deleteRecord') {
        if (!foundRow) return ['delete-missing']
        if (denied) return ['state-denied']
        if (h.beforeHook === 'throw-raw') return ['delete-ok']
        return writeMatch ? ['delete-ok'] : ['delete-race-zero']
    }
    if (!foundRow) return ['state-not-found']
    if (denied) return ['state-denied']
    if (h.currentValue === h.wantValue) return ['state-unchanged']
    if (h.beforeHook === 'throw-raw') return ['state-updated']
    if (writeMatch) return ['state-updated']
    if (!h.rowExists || h.concurrentRace === 'deleted') return ['state-not-found']
    return ['state-race-unchanged']
}

function modelStateDelete(h: StateDeleteHistory): readonly Entry[] {
    const foundRow = h.usePrefetched || (h.rowExists && (h.omitConditions || h.conditionsMatch))
    const denied = h.actorMode !== 'managed' && h.accessPolicy === 'deny'
    const writeMatch =
        h.rowExists &&
        (h.omitConditions || h.conditionsMatch) &&
        h.concurrentRace !== 'deleted' &&
        (h.fn === 'deleteRecord' || h.concurrentRace === 'none')

    if (h.fn === 'deleteRecord') {
        if (!foundRow) {
            return [
                ['mutation', { deleted: false, hooks: { status: 'skipped', failed: [] } }],
                ['audit', []],
            ]
        }
        if (denied) {
            return [
                [
                    'mutation',
                    {
                        threw: 'APIError',
                        statusCode: 403,
                        code: 'NOTIFICATION_ACCESS_DENIED',
                        message: 'Notification operation denied',
                    },
                ],
                ['audit', []],
            ]
        }
        if (h.beforeHook === 'throw-raw') {
            return [
                [
                    'mutation',
                    {
                        threw: 'APIError',
                        statusCode: 500,
                        code: 'NOTIFICATION_HOOK_FAILED',
                        message: 'Notification before hook failed',
                    },
                ],
                ['audit', []],
            ]
        }
        if (!writeMatch) {
            return [
                ['mutation', { deleted: false, hooks: { status: 'skipped', failed: [] } }],
                ['audit', []],
            ]
        }
        return [
            [
                'mutation',
                {
                    deleted: true,
                    hooks:
                        h.afterHook === 'none'
                            ? { status: 'skipped', failed: [] }
                            : h.afterHook === 'throw-raw'
                              ? { status: 'failed', failed: ['delete.after'] }
                              : { status: 'completed', failed: [] },
                },
            ],
            ['audit', []],
        ]
    }

    if (!foundRow) {
        return [
            [
                'mutation',
                {
                    threw: 'APIError',
                    statusCode: 404,
                    code: 'NOTIFICATION_NOT_FOUND',
                    message: 'Notification not found',
                },
            ],
            ['audit', []],
        ]
    }
    if (denied) {
        return [
            [
                'mutation',
                {
                    threw: 'APIError',
                    statusCode: 403,
                    code: 'NOTIFICATION_ACCESS_DENIED',
                    message: 'Notification operation denied',
                },
            ],
            ['audit', []],
        ]
    }
    if (h.currentValue === h.wantValue) {
        return [
            [
                'mutation',
                {
                    id: 'n-sd-1',
                    userId: 'u-sd-1',
                    changed: false,
                    fieldIsSet: h.currentValue,
                    hooks: { status: 'skipped', failed: [] },
                },
            ],
            ['audit', []],
        ]
    }
    if (h.beforeHook === 'throw-raw') {
        return [
            [
                'mutation',
                {
                    threw: 'APIError',
                    statusCode: 500,
                    code: 'NOTIFICATION_HOOK_FAILED',
                    message: 'Notification before hook failed',
                },
            ],
            ['audit', []],
        ]
    }
    if (!writeMatch) {
        if (!h.rowExists || h.concurrentRace === 'deleted') {
            return [
                [
                    'mutation',
                    {
                        threw: 'APIError',
                        statusCode: 404,
                        code: 'NOTIFICATION_NOT_FOUND',
                        message: 'Notification not found',
                    },
                ],
                ['audit', []],
            ]
        }
        return [
            [
                'mutation',
                {
                    id: 'n-sd-1',
                    userId: 'u-sd-1',
                    changed: false,
                    fieldIsSet: h.concurrentRace === 'updated-elsewhere' ? h.wantValue : h.currentValue,
                    hooks: { status: 'skipped', failed: [] },
                },
            ],
            ['audit', []],
        ]
    }
    return [
        [
            'mutation',
            {
                id: 'n-sd-1',
                userId: 'u-sd-1',
                changed: true,
                fieldIsSet: h.wantValue,
                hooks:
                    h.afterHook === 'none'
                        ? { status: 'skipped', failed: [] }
                        : h.afterHook === 'throw-raw'
                          ? { status: 'failed', failed: [`${h.field === 'readAt' ? 'setRead' : 'setArchived'}.after`] }
                          : { status: 'completed', failed: [] },
            },
        ],
        ['audit', []],
    ]
}

oracleProperty<StateDeleteHistory, readonly Entry[]>({
    id: 'server/state-and-delete',
    owns: ['packages/better-notif/src/server.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every setState and deleteRecord call across optional conditions/actor/prefetched parameters, access checks, managed bypasses, no-op short-circuits, and concurrent update or delete races, setState throws 404 NOTIFICATION_NOT_FOUND when missing or deleted mid-write, enforces access before no-op suppression, skips before/after hooks on no-op or missing delete, and re-reads after 0-row update conflicts.',
        authority:
            'packages/better-notif/src/server.ts and test/integration/management.test.ts + test/integration/access.test.ts.',
        limits: 'Drives setState() and deleteRecord() against createMemoryDb with concurrent mutation hooks.',
    },
    histories: {
        arbitrary: stateDeleteArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: STATE_DELETE_STATES,
        constructed: [
            {
                name: 'state-update-default-params-archived',
                enters: ['state-updated'],
                build: () => ({
                    fn: 'setState',
                    field: 'archivedAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: true,
                    actorMode: 'omitted',
                    usePrefetched: false,
                    accessPolicy: 'none',
                    beforeHook: 'ok',
                    afterHook: 'ok',
                    concurrentRace: 'none',
                }),
            },
            {
                name: 'state-noop-enforces-access-then-skips-hooks',
                enters: ['state-unchanged'],
                build: () => ({
                    fn: 'setState',
                    field: 'readAt',
                    wantValue: false,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: false,
                    actorMode: 'managed',
                    usePrefetched: false,
                    accessPolicy: 'deny',
                    beforeHook: 'throw-raw',
                    afterHook: 'throw-raw',
                    concurrentRace: 'none',
                }),
            },
            {
                name: 'state-concurrent-update-elsewhere-returns-unchanged',
                enters: ['state-race-unchanged'],
                build: () => ({
                    fn: 'setState',
                    field: 'readAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: false,
                    actorMode: 'normal',
                    usePrefetched: true,
                    accessPolicy: 'allow',
                    beforeHook: 'ok',
                    afterHook: 'ok',
                    concurrentRace: 'updated-elsewhere',
                }),
            },
            {
                name: 'state-concurrent-delete-throws-404',
                enters: ['state-not-found'],
                build: () => ({
                    fn: 'setState',
                    field: 'readAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: true,
                    actorMode: 'normal',
                    usePrefetched: true,
                    accessPolicy: 'none',
                    beforeHook: 'none',
                    afterHook: 'none',
                    concurrentRace: 'deleted',
                }),
            },
            {
                name: 'state-access-denied-before-noop',
                enters: ['state-denied'],
                build: () => ({
                    fn: 'setState',
                    field: 'archivedAt',
                    wantValue: false,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: true,
                    actorMode: 'normal',
                    usePrefetched: false,
                    accessPolicy: 'deny',
                    beforeHook: 'none',
                    afterHook: 'none',
                    concurrentRace: 'none',
                }),
            },
            {
                name: 'delete-succeeds-with-after-hook',
                enters: ['delete-ok'],
                build: () => ({
                    fn: 'deleteRecord',
                    field: 'readAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: true,
                    actorMode: 'omitted',
                    usePrefetched: false,
                    accessPolicy: 'none',
                    beforeHook: 'ok',
                    afterHook: 'ok',
                    concurrentRace: 'none',
                }),
            },
            {
                name: 'delete-missing-returns-skipped',
                enters: ['delete-missing'],
                build: () => ({
                    fn: 'deleteRecord',
                    field: 'readAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: false,
                    conditionsMatch: false,
                    omitConditions: true,
                    actorMode: 'normal',
                    usePrefetched: false,
                    accessPolicy: 'none',
                    beforeHook: 'none',
                    afterHook: 'none',
                    concurrentRace: 'none',
                }),
            },
            {
                name: 'delete-concurrent-zero-skips-after',
                enters: ['delete-race-zero'],
                build: () => ({
                    fn: 'deleteRecord',
                    field: 'readAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: true,
                    actorMode: 'normal',
                    usePrefetched: true,
                    accessPolicy: 'none',
                    beforeHook: 'none',
                    afterHook: 'throw-raw',
                    concurrentRace: 'deleted',
                }),
            },
            {
                name: 'state-update-no-hooks-empty-hooks-obj',
                enters: ['state-updated'],
                build: () => ({
                    fn: 'setState',
                    field: 'archivedAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: true,
                    actorMode: 'normal',
                    usePrefetched: false,
                    accessPolicy: 'allow',
                    beforeHook: 'none',
                    afterHook: 'none',
                    concurrentRace: 'none',
                }),
            },
            {
                name: 'delete-no-hooks-empty-hooks-obj',
                enters: ['delete-ok'],
                build: () => ({
                    fn: 'deleteRecord',
                    field: 'archivedAt',
                    wantValue: true,
                    currentValue: false,
                    rowExists: true,
                    conditionsMatch: true,
                    omitConditions: true,
                    actorMode: 'normal',
                    usePrefetched: false,
                    accessPolicy: 'allow',
                    beforeHook: 'none',
                    afterHook: 'none',
                    concurrentRace: 'none',
                }),
            },
        ],
    },
    reached: reachStateDelete,
    model: modelStateDelete,
    driver: async (h, observe) => {
        try {
            const { logger } = createTestLogger()
            const model = createNotificationModel(undefined, undefined)
            const t1 = new Date('2026-01-01T00:00:00.000Z')
            const seedRowObj: StoredNotification = {
                id: 'n-sd-1',
                userId: 'u-sd-1',
                type: 'alert',
                idempotencyKey: 'ik-sd-1',
                contentHash: 'ch-sd-1',
                createdAt: t1,
                readAt: h.field === 'readAt' && h.currentValue ? t1 : null,
                archivedAt: h.field === 'archivedAt' && h.currentValue ? t1 : null,
            }

            const db = createMemoryDb(
                h.concurrentRace === 'deleted'
                    ? {
                          onBeforeUpdateMany: (_m, _w, rows) => {
                              const idx = rows.findIndex((r) => r.id === 'n-sd-1' && r.userId === 'u-sd-1')
                              if (idx >= 0) rows.splice(idx, 1)
                          },
                          onBeforeDeleteMany: (_m, _w, rows) => {
                              const idx = rows.findIndex((r) => r.id === 'n-sd-1' && r.userId === 'u-sd-1')
                              if (idx >= 0) rows.splice(idx, 1)
                          },
                      }
                    : h.concurrentRace === 'updated-elsewhere'
                      ? {
                            onBeforeUpdateMany: (_m, _w, rows) => {
                                const target = rows.find((r) => r.id === 'n-sd-1' && r.userId === 'u-sd-1')
                                if (target) {
                                    target[h.field] = h.wantValue ? new Date('2026-02-01T00:00:00.000Z') : null
                                }
                            },
                        }
                      : {},
            )

            db.seedRow('notification', {
                id: 'n-sd-same-user',
                userId: 'u-sd-1',
                type: 'alert',
                idempotencyKey: 'ik-sd-su',
                contentHash: 'ch-sd-su',
                createdAt: t1,
                readAt: h.field === 'readAt' && h.currentValue ? t1 : null,
                archivedAt: h.field === 'archivedAt' && h.currentValue ? t1 : null,
            })
            db.seedRow('notification', {
                id: 'n-sd-1',
                userId: 'u-other',
                type: 'alert',
                idempotencyKey: 'ik-sd-si',
                contentHash: 'ch-sd-si',
                createdAt: t1,
                readAt: h.field === 'readAt' && h.currentValue ? t1 : null,
                archivedAt: h.field === 'archivedAt' && h.currentValue ? t1 : null,
            })
            if (h.rowExists) {
                db.seedRow('notification', { ...seedRowObj })
            }

            const ctx = {
                adapter: db.adapter,
                logger,
                options: {},
                internalAdapter: { listSessions: async () => [] },
            } as unknown as NotificationContext

            const stateAnomalies: string[] = []
            const expectedOp = h.fn === 'deleteRecord' ? 'delete' : h.field === 'readAt' ? 'setRead' : 'setArchived'
            const checkMutationEvent = (
                phase: string,
                ev: {
                    operation?: string
                    changes?: Record<string, unknown>
                    record?: { id?: string; userId?: string; readAt?: unknown; archivedAt?: unknown } | null
                    previous?: { id?: string; userId?: string; readAt?: unknown; archivedAt?: unknown } | null
                    userId?: string
                    headers?: unknown
                    session?: unknown
                },
            ) => {
                if (ev.operation !== expectedOp) stateAnomalies.push(`${phase}:op`)
                if (ev.userId !== 'u-sd-1') stateAnomalies.push(`${phase}:userId`)
                if (!(ev.headers instanceof Headers) || (h.actorMode !== 'omitted' && ev.headers.get('x-sd') !== '1')) {
                    stateAnomalies.push(`${phase}:headers`)
                }
                if (!('session' in ev) || ev.session !== null) stateAnomalies.push(`${phase}:session`)
                if (!ev.record || ev.record.id !== 'n-sd-1' || ev.record.userId !== 'u-sd-1') {
                    stateAnomalies.push(`${phase}:record`)
                }
                if (!ev.previous || ev.previous.id !== 'n-sd-1' || ev.previous.userId !== 'u-sd-1') {
                    stateAnomalies.push(`${phase}:previous`)
                }
                if (phase === 'after' && h.fn === 'setState') {
                    if ((ev.record?.[h.field] !== null) !== h.wantValue) stateAnomalies.push('after:record-field')
                    if ((ev.previous?.[h.field] !== null) !== h.currentValue)
                        stateAnomalies.push('after:previous-field')
                }
                if (h.fn === 'deleteRecord') {
                    if (!ev.changes || Object.keys(ev.changes).length !== 0)
                        stateAnomalies.push(`${phase}:delete-changes`)
                } else {
                    if (!ev.changes || !(h.field in ev.changes)) stateAnomalies.push(`${phase}:state-changes`)
                    else if ((ev.changes[h.field] !== null) !== h.wantValue) stateAnomalies.push(`${phase}:state-val`)
                }
            }

            const policy =
                h.accessPolicy === 'none'
                    ? undefined
                    : h.accessPolicy === 'allow'
                      ? (ev: Parameters<typeof checkMutationEvent>[1]) => {
                            checkMutationEvent('access', ev)
                            return true
                        }
                      : (ev: Parameters<typeof checkMutationEvent>[1]) => {
                            checkMutationEvent('access', ev)
                            return false
                        }
            const beforeFn =
                h.beforeHook === 'none'
                    ? undefined
                    : (ev: Parameters<typeof checkMutationEvent>[1]) => {
                          checkMutationEvent('before', ev)
                          if (h.beforeHook === 'throw-raw') throw new Error('before-boom')
                      }
            const afterFn =
                h.afterHook === 'none'
                    ? undefined
                    : (ev: Parameters<typeof checkMutationEvent>[1]) => {
                          checkMutationEvent('after', ev)
                          if (h.afterHook === 'throw-raw') throw new Error('after-boom')
                      }
            const hookPair =
                beforeFn || afterFn
                    ? {
                          ...(beforeFn ? { before: beforeFn } : {}),
                          ...(afterFn ? { after: afterFn } : {}),
                      }
                    : undefined

            const options: NotificationOptions = {
                ...(policy
                    ? {
                          access: {
                              setRead: policy,
                              setArchived: policy,
                              delete: policy,
                          },
                      }
                    : {}),
                ...(h.afterHook !== 'none'
                    ? {
                          onHookError: (errEv) => {
                              if (
                                  errEv.operation !== expectedOp ||
                                  errEv.id !== 'n-sd-1' ||
                                  errEv.userId !== 'u-sd-1'
                              ) {
                                  stateAnomalies.push('onHookError:meta')
                              }
                          },
                      }
                    : {}),
                ...(hookPair
                    ? {
                          hooks: {
                              setRead: hookPair,
                              setArchived: hookPair,
                              delete: hookPair,
                          },
                      }
                    : h.wantValue
                      ? { hooks: {} }
                      : {}),
            }

            const conditions: Where[] = h.conditionsMatch
                ? [{ field: 'type', value: 'alert' }]
                : [{ field: 'type', value: 'mismatch' }]
            const actor: NotificationActor = {
                session: null,
                headers: h.actorMode === 'omitted' ? new Headers() : new Headers({ 'x-sd': '1' }),
                managed: h.actorMode === 'managed',
            }
            const prefetched = h.usePrefetched ? seedRowObj : undefined

            try {
                if (h.fn === 'deleteRecord') {
                    const out = h.usePrefetched
                        ? await deleteRecord(
                              ctx,
                              options,
                              model,
                              'u-sd-1',
                              'n-sd-1',
                              h.omitConditions ? [] : conditions,
                              actor,
                              prefetched,
                          )
                        : h.actorMode === 'omitted'
                          ? h.omitConditions
                              ? await deleteRecord(ctx, options, model, 'u-sd-1', 'n-sd-1')
                              : await deleteRecord(ctx, options, model, 'u-sd-1', 'n-sd-1', conditions)
                          : await deleteRecord(
                                ctx,
                                options,
                                model,
                                'u-sd-1',
                                'n-sd-1',
                                h.omitConditions ? [] : conditions,
                                actor,
                            )
                    observe('mutation', { deleted: out.deleted, hooks: out.hooks })
                } else {
                    const out = h.usePrefetched
                        ? await setState(
                              ctx,
                              options,
                              model,
                              'u-sd-1',
                              'n-sd-1',
                              h.field,
                              h.wantValue,
                              h.omitConditions ? [] : conditions,
                              actor,
                              prefetched,
                          )
                        : h.actorMode === 'omitted'
                          ? h.omitConditions
                              ? await setState(ctx, options, model, 'u-sd-1', 'n-sd-1', h.field, h.wantValue)
                              : await setState(
                                    ctx,
                                    options,
                                    model,
                                    'u-sd-1',
                                    'n-sd-1',
                                    h.field,
                                    h.wantValue,
                                    conditions,
                                )
                          : await setState(
                                ctx,
                                options,
                                model,
                                'u-sd-1',
                                'n-sd-1',
                                h.field,
                                h.wantValue,
                                h.omitConditions ? [] : conditions,
                                actor,
                            )
                    observe('mutation', {
                        id: out.notification.id,
                        userId: out.notification.userId,
                        changed: out.changed,
                        fieldIsSet: out.notification[h.field] !== null,
                        hooks: out.hooks,
                    })
                    if (out.changed) {
                        const persisted = db
                            .snapshot('notification')
                            .find((r) => r.id === 'n-sd-1' && r.userId === 'u-sd-1')
                        if (!persisted || (persisted[h.field] !== null) !== h.wantValue) {
                            stateAnomalies.push('persisted:field-mismatch')
                        }
                    }
                }
            } catch (error) {
                observe('mutation', toOutcome(error))
            }
            const snap = db.snapshot('notification')
            const distSameUser = snap.find((r) => r.id === 'n-sd-same-user')
            const distSameId = snap.find((r) => r.id === 'n-sd-1' && r.userId === 'u-other')
            if (
                !distSameUser ||
                (distSameUser[h.field] !== null) !== h.currentValue ||
                !distSameId ||
                (distSameId[h.field] !== null) !== h.currentValue
            ) {
                stateAnomalies.push('distractor:clobbered')
            }
            const updateCall = db.calls().find((c) => c.op === 'updateMany')
            if (updateCall) {
                const w = updateCall.where ?? []
                if (
                    !w.some(
                        (x) => x.field === h.field && x.operator === (h.wantValue ? 'eq' : 'ne') && x.value === null,
                    )
                ) {
                    stateAnomalies.push('updateMany:missing-guard')
                }
            }
            observe('audit', stateAnomalies)
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) => compareTrace('server/state-and-delete', observations, expected),
    calibrations: [
        {
            name: 'allow-managed-deny-override',
            law: 'server/state-and-delete',
            history: { constructed: 'state-access-denied-before-noop' },
            corrupt: (trace) =>
                replaceAt(trace, 'mutation', () => ({
                    id: 'n-sd-1',
                    userId: 'u-sd-1',
                    changed: false,
                    fieldIsSet: false,
                    hooks: { status: 'skipped', failed: [] },
                })),
        },
        {
            name: 'run-after-hook-on-zero-delete',
            law: 'server/state-and-delete',
            history: { constructed: 'delete-concurrent-zero-skips-after' },
            corrupt: (trace) =>
                replaceAt(trace, 'mutation', () => ({
                    deleted: false,
                    hooks: { status: 'failed', failed: ['delete.after'] },
                })),
        },
    ],
})

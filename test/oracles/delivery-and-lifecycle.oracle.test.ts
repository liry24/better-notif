import { oracleProperty } from '@tanstack/oracles'
/*
This oracle owns notification batch delivery pagination/aggregation (`packages/better-notif/src/delivery.ts`) and hook /
authorization isolation helpers (`packages/better-notif/src/lifecycle.ts`).

```ts
const summary = await drainSendNotification(send, { recipients: ['u2', 'u1', 'u2'], notification: { type: 'alert' }, idempotencyKey: 'k1', limit: 2 })
await authorize(access?.create, event)
const hookRes = await after(ctx, hooks?.after, event, 'afterCreate', onHookError)
```

Suppose a batch sender receives duplicate unsorted user IDs, a pre-aborted or mid-stream `AbortSignal`, `maxPages: 0` with
pending work versus empty recipients, a cursor page omitting `nextCursor`, or an `after` hook that returns a boolean or throws
into an `onHookError` callback that itself fails: `delivery.ts` must deduplicate, sort, page, and tally outcomes deterministically,
and `lifecycle.ts` must isolate mutations while preserving live `recipient.context` references and isolating hook failures.

Two independent laws guard these contracts:
1. `delivery/pagination-and-drain`: For every runner (`iterate`/`drain`), target (`array`/`all`), recipient list, cursor,
   limit, maxPages, serial mode, filter presence, abort timing, and `onPage` hook behavior, `iterateSendNotification` and
   `drainSendNotification` enforce option bounds, deduplicate/sort/filter recipient cursors, omit unexpected request fields,
   stop safely on abort/cap/missing nextCursor, propagate `onPage` errors, and aggregate exact counts/failures/lastCursor.
2. `lifecycle/isolation-guards-and-hooks`: For every operation covering `serverActor`, `isolated`, `reportHookError`,
   `authorize`, `before`, `after`, and `listScope`, headers and cloneable payloads are isolated without detaching
   `recipient.context`, managed or empty policies fail-open appropriately, boolean returns are strictly enforced or rejected,
   `APIError` instances pass through while generic/non-Error throws normalize, and `after` hook failures never throw.

All models derive expected results directly from history parameters without calling production code.

Limits: Exercises `delivery.ts` and `lifecycle.ts` with in-memory scripted senders, `AbortController`, and logger spies;
real database sends are verified separately in `server-orchestration.oracle.test.ts` and `test/integration/delivery.test.ts`.
*/
import { APIError } from 'better-auth/api'

import {
    drainSendNotification,
    iterateSendNotification,
    type SendNotificationBody,
} from '../../packages/better-notif/src/delivery'
import {
    after,
    authorize,
    before,
    isolated,
    listScope,
    reportHookError,
    serverActor,
} from '../../packages/better-notif/src/lifecycle'
import type {
    NotificationContext,
    NotificationListContext,
    NotificationOperation,
    SendNotificationResult,
} from '../../packages/better-notif/src/types'

type DeliveryItemResult = SendNotificationResult['results'][number]
import {
    compareTrace,
    createTestLogger,
    fc,
    replaceAt,
    SEEDS,
    toOutcome,
    weighted,
    type Arbitrary,
    type Entry,
} from './support'

type LimitChoice = undefined | 1 | 2 | 100 | 0 | 101 | 1.5
type MaxPagesChoice = undefined | 0 | 1 | 2 | -1 | 1.5
type RecipientsKind = 'empty' | 'duplicates-utf8' | 'duplicates-serial' | 'mixed-cursor'
type AbortKind = 'none' | 'pre-aborted' | 'after-page-1'
type OnPageKind = 'none' | 'record' | 'throw'
type AllPageKind = 'ok-mix' | 'all-fail' | 'all-hook-fail' | 'more-null-cursor'

interface DeliveryHistory {
    readonly runner: 'iterate' | 'drain'
    readonly target: 'array' | 'all'
    readonly recipientsKind: RecipientsKind
    readonly cursor: string | null
    readonly limit: LimitChoice
    readonly maxPages: MaxPagesChoice
    readonly serial: boolean | undefined
    readonly withFilter: boolean
    readonly abort: AbortKind
    readonly onPage: OnPageKind
    readonly earlyBreakAfter1: boolean
    readonly allTotal: 0 | 2 | 3
    readonly pageMode: AllPageKind
}

const deliveryArb: Arbitrary<DeliveryHistory> = fc.record({
    runner: fc.constantFrom<'iterate' | 'drain'>('iterate', 'drain'),
    target: fc.constantFrom<'array' | 'all'>('array', 'all'),
    recipientsKind: fc.constantFrom<RecipientsKind>('empty', 'duplicates-utf8', 'duplicates-serial', 'mixed-cursor'),
    cursor: fc.constantFrom<string | null>(null, '2', 'u-2', '999'),
    limit: fc.oneof(
        { weight: 7, arbitrary: fc.constantFrom<LimitChoice>(undefined, 1, 2, 100) },
        { weight: 1, arbitrary: fc.constantFrom<LimitChoice>(0, 101, 1.5) },
    ),
    maxPages: fc.oneof(
        { weight: 7, arbitrary: fc.constantFrom<MaxPagesChoice>(undefined, 0, 1, 2) },
        { weight: 1, arbitrary: fc.constantFrom<MaxPagesChoice>(-1, 1.5) },
    ),
    serial: fc.constantFrom<boolean | undefined>(undefined, false, true),
    withFilter: fc.boolean(),
    abort: fc.constantFrom<AbortKind>('none', 'pre-aborted', 'after-page-1'),
    onPage: fc.constantFrom<OnPageKind>('none', 'record', 'throw'),
    earlyBreakAfter1: fc.boolean(),
    allTotal: fc.constantFrom<0 | 2 | 3>(0, 2, 3),
    pageMode: fc.constantFrom<AllPageKind>('ok-mix', 'all-fail', 'all-hook-fail', 'more-null-cursor'),
})

const unsignedInt = /^(?:0|[1-9]\d*)$/u

function specCompareId(a: string, b: string, serial: boolean): number {
    if (serial) {
        const aNum = unsignedInt.test(a)
        const bNum = unsignedInt.test(b)
        if (aNum && bNum) return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0
        if (aNum !== bNum) return aNum ? -1 : 1
    }
    return a === b ? 0 : a < b ? -1 : 1
}

function resolveRawRecipients(kind: RecipientsKind): readonly string[] {
    switch (kind) {
        case 'empty':
            return []
        case 'duplicates-utf8':
            return ['u-b', 'u-a', 'u-b', 'u-10', 'u-2']
        case 'duplicates-serial':
            return ['10', '2', 'user-a', '2', '3']
        case 'mixed-cursor':
            return ['1', '2', '10', '20']
        default: {
            const neverKind: never = kind
            throw new Error(`Unexpected recipients kind: ${String(neverKind)}`)
        }
    }
}

function buildResultsForChunk(
    chunk: readonly string[],
    pageMode: AllPageKind,
    pageIndex: number,
): DeliveryItemResult[] {
    return chunk.map((userId, idx): DeliveryItemResult => {
        if (pageMode === 'all-fail') {
            return {
                userId,
                status: 'failed',
                error: { code: 'NOTIFICATION_USER_NOT_FOUND', message: `missing ${userId}` },
            }
        }
        if (pageMode === 'all-hook-fail') {
            return {
                userId,
                status: 'created',
                notification: { id: `n-${userId}` } as never,
                hooks: { status: 'failed', failed: ['create.after'] },
            }
        }
        const slot = (pageIndex + idx) % 5
        if (slot === 0) {
            return {
                userId,
                status: 'created',
                notification: { id: `n-${userId}` } as never,
                hooks: { status: 'completed', failed: [] },
            }
        }
        if (slot === 1) {
            return {
                userId,
                status: 'created',
                notification: { id: `n-${userId}` } as never,
                hooks: { status: 'failed', failed: ['create.after'] },
            }
        }
        if (slot === 2) {
            return {
                userId,
                status: 'duplicate',
                notification: { id: `n-${userId}` } as never,
                hooks: { status: 'skipped', failed: [] },
            }
        }
        if (slot === 3) {
            return { userId, status: 'skipped' }
        }
        return {
            userId,
            status: 'failed',
            error: { code: 'ERR_SEND', message: `fail-${userId}` },
        }
    })
}

const DELIVERY_STATES = [
    'range-error',
    'completed-empty',
    'completed-paged',
    'aborted-or-capped',
    'onpage-threw',
    'null-cursor-stopped',
    'hook-and-item-failures',
] as const
type DeliveryState = (typeof DELIVERY_STATES)[number]

function isValidLimit(limit: LimitChoice): boolean {
    return limit === undefined || (Number.isInteger(limit) && limit >= 1 && limit <= 100)
}

function isValidMaxPages(maxPages: MaxPagesChoice): boolean {
    return maxPages === undefined || (Number.isFinite(maxPages) && maxPages >= 0 && Number.isInteger(maxPages))
}

function runDeliverySpec(h: DeliveryHistory): {
    readonly states: readonly DeliveryState[]
    readonly entry: Entry
} {
    const states = new Set<DeliveryState>()
    if (!isValidLimit(h.limit)) {
        states.add('range-error')
        return {
            states: [...states],
            entry: [
                'delivery',
                {
                    threw: 'RangeError',
                    message: 'Notification batch limit must be an integer between 1 and 100',
                    calls: 0,
                    onPageCount: 0,
                },
            ],
        }
    }
    if (!isValidMaxPages(h.maxPages)) {
        states.add('range-error')
        return {
            states: [...states],
            entry: [
                'delivery',
                {
                    threw: 'RangeError',
                    message: 'maxPages must be a non-negative integer',
                    calls: 0,
                    onPageCount: 0,
                },
            ],
        }
    }

    const limit = h.limit ?? 100
    const serial = h.serial ?? false
    const cursor = h.cursor ?? undefined
    const maxPages = h.maxPages
    let aborted = h.abort === 'pre-aborted'

    interface SentReq {
        readonly recipients: readonly string[] | 'all'
        readonly notification: Record<string, unknown>
        readonly idempotencyKey: string
        readonly limit: number
        readonly hasCursor: boolean
        readonly cursor: string | null
        readonly hasFilter: boolean
    }
    const requests: SentReq[] = []
    const yieldedPages: { readonly count: number; readonly hasMore: boolean; readonly nextCursor: string | null }[] = []
    const counts = { created: 0, duplicate: 0, skipped: 0, hookFailed: 0, failed: 0 }
    const failures: { userId: string; code: string; message: string }[] = []
    let pages = 0
    let onPageCount = 0
    let lastCursor: string | null = cursor ?? null
    let completed = false

    const tally = (results: readonly DeliveryItemResult[]) => {
        for (const r of results) {
            if (r.status === 'created') {
                counts.created++
                if (r.hooks.status === 'failed') counts.hookFailed++
            } else if (r.status === 'duplicate') {
                counts.duplicate++
            } else if (r.status === 'skipped') {
                counts.skipped++
            } else if (r.status === 'failed') {
                counts.failed++
                failures.push({ userId: r.userId, code: r.error.code, message: r.error.message })
            }
        }
        if (counts.hookFailed > 0 || counts.failed > 0) states.add('hook-and-item-failures')
    }

    if (h.target === 'array') {
        const sorted = [...new Set(resolveRawRecipients(h.recipientsKind))].toSorted((a, b) =>
            specCompareId(a, b, serial),
        )
        const remaining = cursor === undefined ? sorted : sorted.filter((id) => specCompareId(id, cursor, serial) > 0)
        if (remaining.length === 0) {
            completed = !aborted
            states.add(completed ? 'completed-empty' : 'aborted-or-capped')
        } else {
            for (let offset = 0; offset < remaining.length; offset += limit) {
                if (aborted || (maxPages !== undefined && pages >= maxPages)) {
                    completed = false
                    states.add('aborted-or-capped')
                    break
                }
                const chunk = remaining.slice(offset, offset + limit)
                const hasMore = offset + chunk.length < remaining.length
                const nextCursor = hasMore ? chunk.at(-1)! : null
                requests.push({
                    recipients: chunk,
                    notification: { type: 'alert' },
                    idempotencyKey: 'idem-key',
                    limit,
                    hasCursor: false,
                    cursor: null,
                    hasFilter: h.withFilter,
                })
                const results = buildResultsForChunk(chunk, h.pageMode, pages)
                pages++
                if (h.onPage !== 'none') onPageCount++
                if (h.onPage === 'throw') {
                    states.add('onpage-threw')
                    return {
                        states: [...states],
                        entry: [
                            'delivery',
                            { threw: 'Error', message: 'onPage-boom', calls: requests.length, onPageCount },
                        ],
                    }
                }
                yieldedPages.push({ count: results.length, hasMore, nextCursor })
                lastCursor = nextCursor
                tally(results)
                if (h.abort === 'after-page-1') aborted = true
                if (!hasMore) {
                    completed = true
                    states.add('completed-paged')
                    break
                }
                if (h.runner === 'iterate' && h.earlyBreakAfter1) {
                    completed = false
                    states.add('aborted-or-capped')
                    break
                }
            }
        }
    } else {
        const pool = Array.from({ length: h.allTotal }, (_, i) => `all-${i + 1}`)
        let allCursor = cursor
        let offset = allCursor ? pool.findIndex((id) => id > allCursor!) : 0
        if (offset < 0) offset = pool.length
        while (true) {
            if (aborted || (maxPages !== undefined && pages >= maxPages)) {
                completed = false
                states.add('aborted-or-capped')
                break
            }
            const chunk = pool.slice(offset, offset + limit)
            const hasMore = offset + chunk.length < pool.length
            const nextCursor = hasMore ? (h.pageMode === 'more-null-cursor' ? null : chunk.at(-1)!) : null
            requests.push({
                recipients: 'all',
                notification: { type: 'alert' },
                idempotencyKey: 'idem-key',
                limit,
                hasCursor: allCursor !== undefined,
                cursor: allCursor ?? null,
                hasFilter: h.withFilter,
            })
            const results = buildResultsForChunk(chunk, h.pageMode, pages)
            pages++
            if (h.onPage !== 'none') onPageCount++
            if (h.onPage === 'throw') {
                states.add('onpage-threw')
                return {
                    states: [...states],
                    entry: [
                        'delivery',
                        { threw: 'Error', message: 'onPage-boom', calls: requests.length, onPageCount },
                    ],
                }
            }
            yieldedPages.push({ count: results.length, hasMore, nextCursor })
            lastCursor = nextCursor
            tally(results)
            if (h.abort === 'after-page-1') aborted = true
            if (!hasMore) {
                completed = true
                states.add(pages === 1 && results.length === 0 ? 'completed-empty' : 'completed-paged')
                break
            }
            if (!nextCursor) {
                completed = false
                states.add('null-cursor-stopped')
                break
            }
            if (h.runner === 'iterate' && h.earlyBreakAfter1) {
                completed = false
                states.add('aborted-or-capped')
                break
            }
            offset += chunk.length
            allCursor = nextCursor
        }
    }

    if (h.runner === 'iterate') {
        return {
            states: [...states],
            entry: [
                'delivery',
                {
                    runner: 'iterate',
                    requests,
                    yieldedPages,
                    onPageCount,
                    terminated:
                        h.earlyBreakAfter1 && yieldedPages.length > 0 ? 'broken' : completed ? 'completed' : 'stopped',
                },
            ],
        }
    }

    return {
        states: [...states],
        entry: [
            'delivery',
            {
                runner: 'drain',
                requests,
                onPageCount,
                summary: {
                    counts,
                    failures,
                    pages,
                    lastCursor: completed && pages === 0 ? null : lastCursor,
                    completed,
                },
            },
        ],
    }
}

oracleProperty<DeliveryHistory, readonly Entry[]>({
    id: 'delivery/pagination-and-drain',
    owns: ['packages/better-notif/src/delivery.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every runner, target, recipient set, cursor, limit, maxPages, serial mode, filter presence, abort signal, and onPage handler, iterateSendNotification and drainSendNotification enforce integer option ranges, deduplicate/sort/filter recipient cursors, transmit clean request bodies, honor abort/cap/null-nextCursor termination, propagate onPage throws, and compute exact drain summaries.',
        authority: 'packages/better-notif/src/delivery.ts and test/integration/delivery.test.ts.',
        limits: 'Drives delivery helpers with an in-memory scripted sendFn and AbortController.',
    },
    histories: {
        arbitrary: deliveryArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: DELIVERY_STATES,
        constructed: [
            {
                name: 'empty-with-cursor-clears-last-cursor',
                enters: ['completed-empty'],
                build: () => ({
                    runner: 'drain',
                    target: 'array',
                    recipientsKind: 'empty',
                    cursor: 'u-2',
                    limit: 2,
                    maxPages: 0,
                    serial: false,
                    withFilter: false,
                    abort: 'none',
                    onPage: 'none',
                    earlyBreakAfter1: false,
                    allTotal: 0,
                    pageMode: 'ok-mix',
                }),
            },
            {
                name: 'empty-preaborted-preserves-cursor',
                enters: ['aborted-or-capped'],
                build: () => ({
                    runner: 'drain',
                    target: 'array',
                    recipientsKind: 'empty',
                    cursor: 'u-2',
                    limit: 2,
                    maxPages: undefined,
                    serial: false,
                    withFilter: false,
                    abort: 'pre-aborted',
                    onPage: 'none',
                    earlyBreakAfter1: false,
                    allTotal: 0,
                    pageMode: 'ok-mix',
                }),
            },
            {
                name: 'all-null-next-cursor-stops',
                enters: ['null-cursor-stopped'],
                build: () => ({
                    runner: 'drain',
                    target: 'all',
                    recipientsKind: 'empty',
                    cursor: null,
                    limit: 2,
                    maxPages: undefined,
                    serial: false,
                    withFilter: true,
                    abort: 'none',
                    onPage: 'record',
                    earlyBreakAfter1: false,
                    allTotal: 3,
                    pageMode: 'more-null-cursor',
                }),
            },
            {
                name: 'serial-array-exact-max-pages-completes',
                enters: ['completed-paged', 'hook-and-item-failures'],
                build: () => ({
                    runner: 'drain',
                    target: 'array',
                    recipientsKind: 'duplicates-serial',
                    cursor: '2',
                    limit: 2,
                    maxPages: 2,
                    serial: true,
                    withFilter: true,
                    abort: 'none',
                    onPage: 'record',
                    earlyBreakAfter1: false,
                    allTotal: 0,
                    pageMode: 'ok-mix',
                }),
            },
            {
                name: 'onpage-error-aborts',
                enters: ['onpage-threw'],
                build: () => ({
                    runner: 'iterate',
                    target: 'array',
                    recipientsKind: 'mixed-cursor',
                    cursor: null,
                    limit: 2,
                    maxPages: undefined,
                    serial: false,
                    withFilter: false,
                    abort: 'none',
                    onPage: 'throw',
                    earlyBreakAfter1: false,
                    allTotal: 0,
                    pageMode: 'ok-mix',
                }),
            },
            {
                name: 'bad-limit-range-error',
                enters: ['range-error'],
                build: () => ({
                    runner: 'drain',
                    target: 'array',
                    recipientsKind: 'empty',
                    cursor: null,
                    limit: 101,
                    maxPages: undefined,
                    serial: false,
                    withFilter: false,
                    abort: 'none',
                    onPage: 'none',
                    earlyBreakAfter1: false,
                    allTotal: 0,
                    pageMode: 'ok-mix',
                }),
            },
            {
                name: 'empty-array-no-control',
                enters: ['completed-empty'],
                build: () => ({
                    runner: 'drain',
                    target: 'array',
                    recipientsKind: 'empty',
                    cursor: null,
                    limit: undefined,
                    maxPages: undefined,
                    serial: undefined,
                    withFilter: false,
                    abort: 'none',
                    onPage: 'none',
                    earlyBreakAfter1: false,
                    allTotal: 0,
                    pageMode: 'ok-mix',
                }),
            },
            {
                name: 'serial-defaults-false-no-control',
                enters: ['completed-paged', 'hook-and-item-failures'],
                build: () => ({
                    runner: 'drain',
                    target: 'array',
                    recipientsKind: 'duplicates-serial',
                    cursor: null,
                    limit: undefined,
                    maxPages: undefined,
                    serial: undefined,
                    withFilter: false,
                    abort: 'none',
                    onPage: 'none',
                    earlyBreakAfter1: false,
                    allTotal: 0,
                    pageMode: 'ok-mix',
                }),
            },
            {
                name: 'all-no-control',
                enters: ['completed-paged', 'hook-and-item-failures'],
                build: () => ({
                    runner: 'drain',
                    target: 'all',
                    recipientsKind: 'empty',
                    cursor: null,
                    limit: undefined,
                    maxPages: undefined,
                    serial: undefined,
                    withFilter: false,
                    abort: 'none',
                    onPage: 'none',
                    earlyBreakAfter1: false,
                    allTotal: 2,
                    pageMode: 'ok-mix',
                }),
            },
        ],
    },
    reached: (h) => runDeliverySpec(h).states,
    model: (h) => [runDeliverySpec(h).entry],
    driver: async (h, observe) => {
        try {
            const controller = new AbortController()
            if (h.abort === 'pre-aborted') controller.abort()

            const requests: {
                readonly recipients: readonly string[] | 'all'
                readonly notification: Record<string, unknown>
                readonly idempotencyKey: string
                readonly limit: number
                readonly hasCursor: boolean
                readonly cursor: string | null
                readonly hasFilter: boolean
            }[] = []
            const allPool = Array.from({ length: h.allTotal }, (_, i) => `all-${i + 1}`)
            let pageIdx = 0

            const sendFn = async (args: { body: SendNotificationBody }): Promise<SendNotificationResult> => {
                const { body } = args
                requests.push({
                    recipients: Array.isArray(body.recipients) ? [...body.recipients] : body.recipients,
                    notification: body.notification,
                    idempotencyKey: body.idempotencyKey,
                    limit: body.limit ?? -1,
                    hasCursor: Object.hasOwn(body, 'cursor'),
                    cursor: body.cursor ?? null,
                    hasFilter: Object.hasOwn(body, 'filter'),
                })
                const curPage = pageIdx++
                if (h.abort === 'after-page-1' && curPage === 0) controller.abort()
                if (Array.isArray(body.recipients)) {
                    // Notice iteratePages computes array hasMore/nextCursor itself, replacing whatever raw gave.
                    return {
                        results: buildResultsForChunk(body.recipients, h.pageMode, curPage),
                        hasMore: true,
                        nextCursor: 'ignored-raw-cursor',
                    }
                }
                const start = body.cursor ? allPool.findIndex((id) => id > body.cursor!) : 0
                const offset = start < 0 ? allPool.length : start
                const step = body.limit ?? 100
                const chunk = allPool.slice(offset, offset + step)
                const hasMore = offset + chunk.length < allPool.length
                return {
                    results: buildResultsForChunk(chunk, h.pageMode, curPage),
                    hasMore,
                    nextCursor: hasMore ? (h.pageMode === 'more-null-cursor' ? null : chunk.at(-1)!) : null,
                }
            }

            let onPageCount = 0
            const onPageFn =
                h.onPage === 'none'
                    ? undefined
                    : async () => {
                          onPageCount++
                          if (h.onPage === 'throw') throw new Error('onPage-boom')
                      }

            const filterFn = h.withFilter ? () => true : undefined
            const input = {
                recipients: h.target === 'array' ? [...resolveRawRecipients(h.recipientsKind)] : ('all' as const),
                notification: { type: 'alert' },
                idempotencyKey: 'idem-key',
                ...(h.cursor !== null ? { cursor: h.cursor } : {}),
                ...(h.limit !== undefined ? { limit: h.limit } : {}),
                ...(filterFn ? { filter: filterFn } : {}),
            }
            const hasControl =
                h.abort !== 'none' || h.maxPages !== undefined || h.serial !== undefined || onPageFn !== undefined
            const control = hasControl
                ? {
                      ...(h.abort !== 'none' ? { signal: controller.signal } : {}),
                      ...(h.maxPages !== undefined ? { maxPages: h.maxPages } : {}),
                      ...(h.serial !== undefined ? { serial: h.serial } : {}),
                      ...(onPageFn ? { onPage: onPageFn } : {}),
                  }
                : undefined

            if (h.runner === 'iterate') {
                const yieldedPages: {
                    readonly count: number
                    readonly hasMore: boolean
                    readonly nextCursor: string | null
                }[] = []
                try {
                    const iter = iterateSendNotification(sendFn, input, control)
                    let broken = false
                    while (true) {
                        const step = await iter.next()
                        if (step.done) break
                        yieldedPages.push({
                            count: step.value.results.length,
                            hasMore: step.value.hasMore,
                            nextCursor: step.value.nextCursor,
                        })
                        if (h.earlyBreakAfter1) {
                            await iter.return(undefined)
                            broken = true
                            break
                        }
                    }
                    // Verify return value of drain vs iterate completion state accurately:
                    const hadArrayItems =
                        h.target === 'array' &&
                        resolveRawRecipients(h.recipientsKind).some(
                            (id) => h.cursor === null || specCompareId(id, h.cursor, h.serial ?? false) > 0,
                        )
                    const terminated = broken
                        ? 'broken'
                        : yieldedPages.length > 0 && !yieldedPages.at(-1)!.hasMore
                          ? 'completed'
                          : yieldedPages.length === 0 &&
                              h.target === 'array' &&
                              !hadArrayItems &&
                              h.abort !== 'pre-aborted'
                            ? 'completed'
                            : 'stopped'
                    observe('delivery', {
                        runner: 'iterate',
                        requests,
                        yieldedPages,
                        onPageCount,
                        terminated,
                    })
                } catch (error) {
                    const res = toOutcome(error)
                    observe('delivery', { ...res, calls: requests.length, onPageCount })
                }
                return
            }

            try {
                const summary = await drainSendNotification(sendFn, input, control)
                observe('delivery', {
                    runner: 'drain',
                    requests,
                    onPageCount,
                    summary,
                })
            } catch (error) {
                const res = toOutcome(error)
                observe('delivery', { ...res, calls: requests.length, onPageCount })
            }
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) => compareTrace('delivery/pagination-and-drain', observations, expected),
    calibrations: [
        {
            name: 'preserve-stale-cursor-on-empty',
            law: 'delivery/pagination-and-drain',
            history: { constructed: 'empty-with-cursor-clears-last-cursor' },
            corrupt: (trace) =>
                replaceAt(trace, 'delivery', (v) =>
                    typeof v === 'object' && v !== null
                        ? {
                              ...(v as Record<string, unknown>),
                              summary: {
                                  ...(v as { summary: Record<string, unknown> }).summary,
                                  lastCursor: 'u-2',
                              },
                          }
                        : v,
                ),
        },
        {
            name: 'complete-even-when-next-cursor-null',
            law: 'delivery/pagination-and-drain',
            history: { constructed: 'all-null-next-cursor-stops' },
            corrupt: (trace) =>
                replaceAt(trace, 'delivery', (v) =>
                    typeof v === 'object' && v !== null
                        ? {
                              ...(v as Record<string, unknown>),
                              summary: {
                                  ...(v as { summary: Record<string, unknown> }).summary,
                                  completed: true,
                              },
                          }
                        : v,
                ),
        },
    ],
})

type LifecycleHistory =
    | { readonly op: 'server-actor'; readonly withHeaders: boolean }
    | { readonly op: 'isolated'; readonly withRecipient: boolean }
    | { readonly op: 'report-hook-error'; readonly handlerMode: 'none' | 'ok' | 'throw-err' | 'throw-str' }
    | {
          readonly op: 'authorize'
          readonly managed: 'omitted' | boolean
          readonly policyMode: 'none' | 'true' | 'async-true' | 'false' | 'str' | 'undef' | 'throw-api' | 'throw-err'
      }
    | {
          readonly op: 'before'
          readonly hookMode:
              | 'none'
              | 'ok'
              | 'async-ok'
              | 'ret-true'
              | 'ret-false'
              | 'throw-api'
              | 'throw-err'
              | 'throw-str'
      }
    | {
          readonly op: 'after'
          readonly hookMode: 'none' | 'ok' | 'async-ok' | 'ret-true' | 'ret-false' | 'throw-err' | 'throw-str'
          readonly recordKind: 'with-id' | 'null' | 'undefined'
          readonly handlerMode: 'none' | 'ok' | 'throw-err' | 'throw-str'
      }
    | {
          readonly op: 'list-scope'
          readonly policyMode: 'none' | 'scope' | 'false' | 'throw-api' | 'throw-err'
      }

const lifecycleArb: Arbitrary<LifecycleHistory> = weighted(
    [1, fc.record({ op: fc.constant('server-actor' as const), withHeaders: fc.boolean() })],
    [1, fc.record({ op: fc.constant('isolated' as const), withRecipient: fc.boolean() })],
    [
        2,
        fc.record({
            op: fc.constant('report-hook-error' as const),
            handlerMode: fc.constantFrom<'none' | 'ok' | 'throw-err' | 'throw-str'>(
                'none',
                'ok',
                'throw-err',
                'throw-str',
            ),
        }),
    ],
    [
        3,
        fc.record({
            op: fc.constant('authorize' as const),
            managed: fc.constantFrom<'omitted' | boolean>('omitted', false, true),
            policyMode: fc.constantFrom<
                'none' | 'true' | 'async-true' | 'false' | 'str' | 'undef' | 'throw-api' | 'throw-err'
            >('none', 'true', 'async-true', 'false', 'str', 'undef', 'throw-api', 'throw-err'),
        }),
    ],
    [
        3,
        fc.record({
            op: fc.constant('before' as const),
            hookMode: fc.constantFrom<
                'none' | 'ok' | 'async-ok' | 'ret-true' | 'ret-false' | 'throw-api' | 'throw-err' | 'throw-str'
            >('none', 'ok', 'async-ok', 'ret-true', 'ret-false', 'throw-api', 'throw-err', 'throw-str'),
        }),
    ],
    [
        4,
        fc.record({
            op: fc.constant('after' as const),
            hookMode: fc.constantFrom<
                'none' | 'ok' | 'async-ok' | 'ret-true' | 'ret-false' | 'throw-err' | 'throw-str'
            >('none', 'ok', 'async-ok', 'ret-true', 'ret-false', 'throw-err', 'throw-str'),
            recordKind: fc.constantFrom<'with-id' | 'null' | 'undefined'>('with-id', 'null', 'undefined'),
            handlerMode: fc.constantFrom<'none' | 'ok' | 'throw-err' | 'throw-str'>(
                'none',
                'ok',
                'throw-err',
                'throw-str',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('list-scope' as const),
            policyMode: fc.constantFrom<'none' | 'scope' | 'false' | 'throw-api' | 'throw-err'>(
                'none',
                'scope',
                'false',
                'throw-api',
                'throw-err',
            ),
        }),
    ],
)

const LIFECYCLE_STATES = [
    'actor-copied',
    'event-isolated',
    'error-reported',
    'auth-allowed',
    'auth-denied',
    'before-passed',
    'before-rejected',
    'after-completed',
    'after-skipped',
    'after-failed',
    'scope-built',
    'scope-denied',
] as const
type LifecycleState = (typeof LIFECYCLE_STATES)[number]

function reachLifecycle(h: LifecycleHistory): readonly LifecycleState[] {
    switch (h.op) {
        case 'server-actor':
            return ['actor-copied']
        case 'isolated':
            return ['event-isolated']
        case 'report-hook-error':
            return ['error-reported']
        case 'authorize':
            if (
                h.managed === true ||
                h.policyMode === 'none' ||
                h.policyMode === 'true' ||
                h.policyMode === 'async-true'
            ) {
                return ['auth-allowed']
            }
            return ['auth-denied']
        case 'before':
            return h.hookMode === 'none' || h.hookMode === 'ok' || h.hookMode === 'async-ok'
                ? ['before-passed']
                : ['before-rejected']
        case 'after':
            return h.hookMode === 'none'
                ? ['after-skipped']
                : h.hookMode === 'ok' || h.hookMode === 'async-ok'
                  ? ['after-completed']
                  : ['after-failed']
        case 'list-scope':
            return h.policyMode === 'none' || h.policyMode === 'scope' ? ['scope-built'] : ['scope-denied']
        default: {
            const neverOp: never = h
            throw new Error(`Unexpected lifecycle op: ${String(neverOp)}`)
        }
    }
}

function modelLifecycle(h: LifecycleHistory): readonly Entry[] {
    switch (h.op) {
        case 'server-actor':
            return [
                [
                    'actor',
                    {
                        sessionNull: true,
                        isHeaders: true,
                        detached: true,
                        xTest: h.withHeaders ? 'v1' : null,
                    },
                ],
            ]
        case 'isolated':
            return [
                [
                    'isolated',
                    {
                        headersDetached: true,
                        headerMutIsolated: true,
                        headerPreserved: 'orig',
                        payloadCloned: true,
                        callerTagPreserved: 'init',
                        recipientDetached: h.withRecipient,
                        contextSameRef: h.withRecipient,
                    },
                ],
            ]
        case 'report-hook-error': {
            const called = h.handlerMode !== 'none'
            const errors =
                h.handlerMode === 'throw-err' || h.handlerMode === 'throw-str'
                    ? [
                          {
                              message: 'Notification hook error callback failed',
                              meta: {
                                  operation: 'create',
                                  hook: 'create.after',
                                  error: h.handlerMode === 'throw-err' ? 'cb-err' : 'Unknown error',
                              },
                          },
                      ]
                    : []
            return [['report', { called, errors }]]
        }
        case 'authorize': {
            if (h.managed === true || h.policyMode === 'none') {
                return [['auth', { ok: true, called: false, isolatedCheck: true }]]
            }
            if (h.policyMode === 'true' || h.policyMode === 'async-true') {
                return [['auth', { ok: true, called: true, isolatedCheck: true }]]
            }
            if (h.policyMode === 'throw-api') {
                return [
                    [
                        'auth',
                        {
                            threw: 'APIError',
                            statusCode: 401,
                            code: 'CUSTOM_AUTH',
                            message: 'Custom auth error',
                            called: true,
                        },
                    ],
                ]
            }
            return [
                [
                    'auth',
                    {
                        threw: 'APIError',
                        statusCode: 403,
                        code: 'NOTIFICATION_ACCESS_DENIED',
                        message: 'Notification operation denied',
                        called: true,
                    },
                ],
            ]
        }
        case 'before': {
            if (h.hookMode === 'none') return [['before', { ok: true, called: false, headerPreserved: 'orig' }]]
            if (h.hookMode === 'ok' || h.hookMode === 'async-ok') {
                return [['before', { ok: true, called: true, headerPreserved: 'orig' }]]
            }
            if (h.hookMode === 'throw-api') {
                return [
                    [
                        'before',
                        {
                            threw: 'APIError',
                            statusCode: 422,
                            code: 'BAD_HOOK',
                            message: 'Rejected in hook',
                            called: true,
                        },
                    ],
                ]
            }
            return [
                [
                    'before',
                    {
                        threw: 'APIError',
                        statusCode: 500,
                        code: 'NOTIFICATION_HOOK_FAILED',
                        message: 'Notification before hook failed',
                        called: true,
                    },
                ],
            ]
        }
        case 'after': {
            if (h.hookMode === 'none') {
                return [
                    [
                        'after',
                        {
                            result: { status: 'skipped', failed: [] },
                            reported: null,
                            errors: [],
                            headerPreserved: 'orig',
                        },
                    ],
                ]
            }
            if (h.hookMode === 'ok' || h.hookMode === 'async-ok') {
                return [
                    [
                        'after',
                        {
                            result: { status: 'completed', failed: [] },
                            reported: null,
                            errors: [],
                            headerPreserved: 'orig',
                        },
                    ],
                ]
            }
            const expectedErr =
                h.hookMode === 'throw-err'
                    ? 'after-boom'
                    : h.hookMode === 'ret-true' || h.hookMode === 'ret-false'
                      ? 'Unexpected hook result'
                      : 'Unknown error'
            const recordId = h.recordKind === 'with-id' ? 'rec-1' : null
            const errors: { message: string; meta: Record<string, unknown> }[] = [
                {
                    message: 'Notification after hook failed; the completed operation is not retried',
                    meta: { operation: 'setRead', hook: 'setRead.after', error: expectedErr },
                },
            ]
            if (h.handlerMode === 'throw-err' || h.handlerMode === 'throw-str') {
                errors.push({
                    message: 'Notification hook error callback failed',
                    meta: {
                        operation: 'setRead',
                        hook: 'setRead.after',
                        error: h.handlerMode === 'throw-err' ? 'cb-err' : 'Unknown error',
                    },
                })
            }
            return [
                [
                    'after',
                    {
                        result: { status: 'failed', failed: ['setRead.after'] },
                        reported:
                            h.handlerMode !== 'none'
                                ? {
                                      operation: 'setRead',
                                      id: recordId,
                                      userId: 'u-1',
                                      hook: 'setRead.after',
                                      isBoolErr: h.hookMode === 'ret-true' || h.hookMode === 'ret-false',
                                  }
                                : null,
                        errors,
                        headerPreserved: 'orig',
                    },
                ],
            ]
        }
        case 'list-scope': {
            if (h.policyMode === 'none') return [['scope', { res: [], scopeCalls: 0, headerPreserved: 'orig' }]]
            if (h.policyMode === 'scope') {
                return [
                    [
                        'scope',
                        {
                            res: [{ field: 'tag', operator: 'eq', value: 'x', connector: 'AND' }],
                            scopeCalls: 1,
                            headerPreserved: 'orig',
                        },
                    ],
                ]
            }
            if (h.policyMode === 'throw-api') {
                return [
                    [
                        'scope',
                        {
                            threw: 'APIError',
                            statusCode: 429,
                            code: 'RATE_LIMITED',
                            message: 'Slow down',
                            scopeCalls: 0,
                        },
                    ],
                ]
            }
            return [
                [
                    'scope',
                    {
                        threw: 'APIError',
                        statusCode: 403,
                        code: 'NOTIFICATION_ACCESS_DENIED',
                        message: 'Notification listing denied',
                        scopeCalls: 0,
                    },
                ],
            ]
        }
        default: {
            const neverOp: never = h
            throw new Error(`Unexpected lifecycle op: ${String(neverOp)}`)
        }
    }
}

oracleProperty<LifecycleHistory, readonly Entry[]>({
    id: 'lifecycle/isolation-guards-and-hooks',
    owns: ['packages/better-notif/src/lifecycle.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every serverActor, isolated, reportHookError, authorize, before, after, and listScope call, headers and nested payloads are deep-cloned without cloning live recipient.context references, managed or omitted guards succeed, strictly non-true authorize results deny with 403, boolean-returning before/after hooks fail with 500/failed status, APIError instances propagate untouched, and failing after/onHookError handlers are logged and never thrown.',
        authority: 'packages/better-notif/src/lifecycle.ts and test/integration/access.test.ts.',
        limits: 'Drives lifecycle helpers with in-memory context/logger doubles and a mock scopeWhere.',
    },
    histories: {
        arbitrary: lifecycleArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: LIFECYCLE_STATES,
        constructed: [
            {
                name: 'server-actor-copied',
                enters: ['actor-copied'],
                build: () => ({ op: 'server-actor', withHeaders: true }),
            },
            {
                name: 'isolated-preserves-context-ref',
                enters: ['event-isolated'],
                build: () => ({ op: 'isolated', withRecipient: true }),
            },
            {
                name: 'report-hook-callback-none',
                enters: ['error-reported'],
                build: () => ({ op: 'report-hook-error', handlerMode: 'none' }),
            },
            {
                name: 'report-hook-callback-error',
                enters: ['error-reported'],
                build: () => ({ op: 'report-hook-error', handlerMode: 'throw-err' }),
            },
            {
                name: 'auth-omitted-managed-denies',
                enters: ['auth-denied'],
                build: () => ({ op: 'authorize', managed: 'omitted', policyMode: 'false' }),
            },
            {
                name: 'auth-managed-allows',
                enters: ['auth-allowed'],
                build: () => ({ op: 'authorize', managed: true, policyMode: 'false' }),
            },
            {
                name: 'auth-string-not-strict-true',
                enters: ['auth-denied'],
                build: () => ({ op: 'authorize', managed: false, policyMode: 'str' }),
            },
            {
                name: 'before-async-ok',
                enters: ['before-passed'],
                build: () => ({ op: 'before', hookMode: 'async-ok' }),
            },
            {
                name: 'before-bool-rejected',
                enters: ['before-rejected'],
                build: () => ({ op: 'before', hookMode: 'ret-true' }),
            },
            {
                name: 'after-sync-completed',
                enters: ['after-completed'],
                build: () => ({ op: 'after', hookMode: 'ok', recordKind: 'with-id', handlerMode: 'none' }),
            },
            {
                name: 'after-missing-skipped',
                enters: ['after-skipped'],
                build: () => ({ op: 'after', hookMode: 'none', recordKind: 'null', handlerMode: 'none' }),
            },
            {
                name: 'after-bool-and-failing-callback',
                enters: ['after-failed'],
                build: () => ({
                    op: 'after',
                    hookMode: 'ret-false',
                    recordKind: 'undefined',
                    handlerMode: 'throw-err',
                }),
            },
            {
                name: 'after-non-error-with-id',
                enters: ['after-failed'],
                build: () => ({
                    op: 'after',
                    hookMode: 'throw-str',
                    recordKind: 'with-id',
                    handlerMode: 'ok',
                }),
            },
            {
                name: 'list-scope-valid',
                enters: ['scope-built'],
                build: () => ({ op: 'list-scope', policyMode: 'scope' }),
            },
            {
                name: 'list-scope-denied',
                enters: ['scope-denied'],
                build: () => ({ op: 'list-scope', policyMode: 'false' }),
            },
        ],
    },
    reached: reachLifecycle,
    model: modelLifecycle,
    driver: async (h, observe) => {
        try {
            if (h.op === 'server-actor') {
                const src = h.withHeaders ? new Headers({ 'x-test': 'v1' }) : undefined
                const actor = serverActor(src)
                src?.set('x-test', 'mutated-src')
                const initial = actor.headers.get('x-test')
                actor.headers.set('x-test', 'mutated-actor')
                observe('actor', {
                    sessionNull: actor.session === null,
                    isHeaders: actor.headers instanceof Headers,
                    detached: src
                        ? src.get('x-test') === 'mutated-src'
                        : actor.headers.get('x-test') === 'mutated-actor',
                    xTest: initial,
                })
                return
            }

            if (h.op === 'isolated') {
                const headers = new Headers({ 'x-h': 'orig' })
                const liveContext = { fn: () => 'live' }
                const recipientObj = {
                    user: { id: 'u1', tag: 'init' },
                    context: liveContext,
                }
                const event = h.withRecipient
                    ? { headers, payload: { tag: 'init' }, recipient: recipientObj }
                    : { headers, payload: { tag: 'init' } }
                const copy = isolated(event)
                copy.headers.set('x-h', 'mut')
                copy.payload.tag = 'changed'
                if ('recipient' in copy && copy.recipient) copy.recipient.user.tag = 'changed-user'
                observe('isolated', {
                    headersDetached: copy.headers !== headers,
                    headerMutIsolated: copy.headers.get('x-h') === 'mut',
                    headerPreserved: headers.get('x-h'),
                    payloadCloned: copy.payload !== event.payload,
                    callerTagPreserved: event.payload.tag,
                    recipientDetached:
                        h.withRecipient && 'recipient' in copy
                            ? copy.recipient !== recipientObj && recipientObj.user.tag === 'init'
                            : false,
                    contextSameRef:
                        h.withRecipient && 'recipient' in copy && copy.recipient
                            ? copy.recipient.context === liveContext
                            : false,
                })
                return
            }

            const { logger, errors } = createTestLogger()
            const ctx = { logger } as unknown as NotificationContext

            if (h.op === 'report-hook-error') {
                let called = false
                const handler =
                    h.handlerMode === 'none'
                        ? undefined
                        : () => {
                              called = true
                              if (h.handlerMode === 'throw-err') throw new Error('cb-err')
                              if (h.handlerMode === 'throw-str') throw 'raw-str'
                          }
                await reportHookError(ctx, handler, {
                    operation: 'create',
                    id: 'n1',
                    userId: 'u1',
                    hook: 'create.after',
                    error: new Error('orig'),
                })
                observe('report', {
                    called,
                    errors: errors.map((e) => ({ message: e.message, meta: e.args[0] })),
                })
                return
            }

            if (h.op === 'authorize') {
                let called = false
                let isolatedOk = false
                const headers = new Headers({ 'x-h': 'orig' })
                const event = { headers, payload: { v: 1 } }
                const policy =
                    h.policyMode === 'none'
                        ? undefined
                        : async (ev: { headers: Headers; payload: { v: number } }) => {
                              called = true
                              isolatedOk = ev.headers !== headers
                              ev.headers.set('x-h', 'mut')
                              if (h.policyMode === 'true') return true
                              if (h.policyMode === 'async-true') {
                                  await Promise.resolve()
                                  return true
                              }
                              if (h.policyMode === 'false') return false
                              if (h.policyMode === 'str') return 'yes' as unknown as boolean
                              if (h.policyMode === 'undef') return undefined as unknown as boolean
                              if (h.policyMode === 'throw-api') {
                                  throw new APIError('UNAUTHORIZED', {
                                      code: 'CUSTOM_AUTH',
                                      message: 'Custom auth error',
                                  })
                              }
                              throw new Error('policy-boom')
                          }
                try {
                    if (h.managed === 'omitted') await authorize(policy, event)
                    else await authorize(policy, event, h.managed)
                    observe('auth', {
                        ok: true,
                        called,
                        isolatedCheck: !called || (isolatedOk && headers.get('x-h') === 'orig'),
                    })
                } catch (error) {
                    observe('auth', { ...toOutcome(error), called })
                }
                return
            }

            if (h.op === 'before') {
                let called = false
                const headers = new Headers({ 'x-h': 'orig' })
                const event = { headers, data: { x: 1 } }
                const hook =
                    h.hookMode === 'none'
                        ? undefined
                        : async (ev: { headers: Headers; data: { x: number } }) => {
                              called = true
                              ev.headers.set('x-h', 'mut')
                              if (h.hookMode === 'ok') return
                              if (h.hookMode === 'async-ok') {
                                  await Promise.resolve()
                                  return
                              }
                              if (h.hookMode === 'ret-true') return true as unknown as void
                              if (h.hookMode === 'ret-false') return false as unknown as void
                              if (h.hookMode === 'throw-api') {
                                  throw new APIError('UNPROCESSABLE_ENTITY', {
                                      code: 'BAD_HOOK',
                                      message: 'Rejected in hook',
                                  })
                              }
                              if (h.hookMode === 'throw-err') throw new Error('before-boom')
                              throw 'raw-before-str'
                          }
                try {
                    await before(hook, event)
                    observe('before', { ok: true, called, headerPreserved: headers.get('x-h') })
                } catch (error) {
                    observe('before', { ...toOutcome(error), called })
                }
                return
            }

            if (h.op === 'after') {
                const headers = new Headers({ 'x-h': 'orig' })
                const recPart =
                    h.recordKind === 'with-id'
                        ? { record: { id: 'rec-1' } }
                        : h.recordKind === 'null'
                          ? { record: null }
                          : {}
                const event = {
                    headers,
                    operation: 'setRead' as NotificationOperation,
                    userId: 'u-1',
                    ...recPart,
                }
                const hook =
                    h.hookMode === 'none'
                        ? undefined
                        : async (ev: typeof event) => {
                              ev.headers.set('x-h', 'mut')
                              if (h.hookMode === 'ok') return
                              if (h.hookMode === 'async-ok') {
                                  await Promise.resolve()
                                  return
                              }
                              if (h.hookMode === 'ret-true') return true as unknown as void
                              if (h.hookMode === 'ret-false') return false as unknown as void
                              if (h.hookMode === 'throw-err') throw new Error('after-boom')
                              throw 'after-non-err'
                          }
                let reported: Record<string, unknown> | null = null
                const onHookError =
                    h.handlerMode === 'none'
                        ? undefined
                        : (errEv: {
                              operation: string
                              id: string | null
                              userId: string
                              hook: string
                              error: unknown
                          }) => {
                              reported = {
                                  operation: errEv.operation,
                                  id: errEv.id,
                                  userId: errEv.userId,
                                  hook: errEv.hook,
                                  isBoolErr:
                                      errEv.error instanceof Error && errEv.error.message === 'Unexpected hook result',
                              }
                              if (h.handlerMode === 'throw-err') throw new Error('cb-err')
                              if (h.handlerMode === 'throw-str') throw 'raw-cb-err'
                          }
                const result = await after(ctx, hook, event, 'setRead.after', onHookError)
                observe('after', {
                    result,
                    reported,
                    errors: errors.map((e) => ({ message: e.message, meta: e.args[0] })),
                    headerPreserved: headers.get('x-h'),
                })
                return
            }

            const headers = new Headers({ 'x-h': 'orig' })
            const event = {
                headers,
                operation: 'list' as const,
                session: null,
                userId: 'u-1',
            } satisfies NotificationListContext
            let scopeCalls = 0
            const model = {
                scopeWhere: (scope: unknown) => {
                    scopeCalls++
                    return scope && typeof scope === 'object' && 'where' in scope
                        ? [{ field: 'tag', operator: 'eq' as const, value: 'x', connector: 'AND' as const }]
                        : []
                },
            }
            const policy =
                h.policyMode === 'none'
                    ? undefined
                    : (ev: NotificationListContext) => {
                          ev.headers.set('x-h', 'mut')
                          if (h.policyMode === 'scope') return { where: [{ field: 'tag', value: 'x' }] }
                          if (h.policyMode === 'false') return false
                          if (h.policyMode === 'throw-api') {
                              throw new APIError('TOO_MANY_REQUESTS', { code: 'RATE_LIMITED', message: 'Slow down' })
                          }
                          throw new Error('scope-boom')
                      }
            try {
                const res = await listScope(policy, event, model)
                observe('scope', { res, scopeCalls, headerPreserved: headers.get('x-h') })
            } catch (error) {
                observe('scope', { ...toOutcome(error), scopeCalls })
            }
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) =>
        compareTrace('lifecycle/isolation-guards-and-hooks', observations, expected),
    calibrations: [
        {
            name: 'clone-recipient-context',
            law: 'lifecycle/isolation-guards-and-hooks',
            history: { constructed: 'isolated-preserves-context-ref' },
            corrupt: (trace) =>
                replaceAt(trace, 'isolated', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...(v as Record<string, unknown>), contextSameRef: false }
                        : v,
                ),
        },
        {
            name: 'allow-before-boolean-return',
            law: 'lifecycle/isolation-guards-and-hooks',
            history: { constructed: 'before-bool-rejected' },
            corrupt: (trace) => replaceAt(trace, 'before', () => ({ ok: true, called: true, headerPreserved: 'orig' })),
        },
        {
            name: 'swallow-missing-record-id-in-after',
            law: 'lifecycle/isolation-guards-and-hooks',
            history: { constructed: 'after-bool-and-failing-callback' },
            corrupt: (trace) =>
                replaceAt(trace, 'after', (v) =>
                    typeof v === 'object' && v !== null
                        ? {
                              ...(v as Record<string, unknown>),
                              reported: {
                                  ...(v as { reported: Record<string, unknown> }).reported,
                                  id: 'wrong',
                              },
                          }
                        : v,
                ),
        },
    ],
})

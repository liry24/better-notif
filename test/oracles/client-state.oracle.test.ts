import { oracleProperty } from '@tanstack/oracles'
/*
This oracle owns client query atoms and pagination lifecycle (`packages/better-notif/src/client-query.ts`),
session-bound client plugin orchestration and atom listeners (`packages/better-notif/src/client.ts`), and
runtime notification type guards/matchers (`packages/better-notif/src/types.ts`).

```ts
const q = authClient.notification.createQuery({ type: 'alert', archived: 'unarchived' })
await q.refetch()
if (isCurrentNotification(item, 'alert')) { ... }
```

Suppose a component unmounts while `signOut()` or same-user re-login occurs, or multiple manual `refetch()` calls
race on the same query: stale responses must never resurrect an old user's list, superseded in-flight fetches
must wait only for same-epoch/same-revision replacements, `isRefetching` and request query params (`method: 'GET'`,
`fields`, `cursor`, `type`, `archived`) must remain accurate, and SSR (`typeof window === 'undefined'`) must suppress
mount listeners/fetches without disabling explicit `refetch()`.

Four independent state machines capture these promises:
1. `client-query/lifecycle-and-races`: For every environment, auth status, beforeRefetch gate, command sequence,
   and concurrent race, `createNotificationQuery` suppresses SSR mount fetches, avoids redundant store mutations when
   already unauthenticated-settled, preserves `data` on non-401 errors while clearing on 401, transmits exact GET
   query parameters, blocks superseded writes while awaiting `waitReplacement`, and makes `dispose()` idempotent.
2. `client-query/retry-equality-and-reset-dispose`: For every retry configuration/attempt count, mounted/unmounted
   JSON equality transition, and `resetPage()` racing with `dispose()` during `beforeRefetch`, `createNotificationQuery`
   suppresses intermediate retry errors until retries are exhausted, preserves equal JSON data references, aborts
   no-op state writes only while mounted, and keeps disposed views settled (`isPending: false`) with zero fetches.
3. `client/session-and-atoms`: For every environment (browser/SSR), session transition (including same-user
   different `session.id`, error states, and undefined session values), mounted/unmounted `$sessionSignal` emission,
   2-stage unmount cleanup, and default/custom view action, `notificationClient` maintains fail-closed `syncBeforeRefetch`,
   coalesced `pendingSync`, accurate `onSet`/`syncCachedAuth` transitions, query override reset vs preservation, active
   view tracking, and exact 6-route `atomListeners`.
4. `types/narrowing-and-matching`: For every notification schema status, type string (including `'legacy'` and
   `Object.prototype` keys), and handler map shape, `isCurrentNotification` and `matchNotification` dispatch
   strictly on `'current'` status and own non-undefined handler keys.

The models simulate state locally from the generated command trace without calling production helpers.

Limits: Uses synthetic nanostores atoms, Vitest fake timers for nanostores unmount delays, and mock `$fetch`
transport in Node Vitest; SQLite end-to-end client/react/vue integration is tested in `test/client/state.test.ts`.
*/
import type { BetterAuthClientPlugin } from 'better-auth'
import { atom, cleanStores, onSet, type WritableAtom } from 'nanostores'
import { vi } from 'vitest'

import { notificationClient } from '../../packages/better-notif/src/client'
import { createNotificationQuery, type AuthStatus } from '../../packages/better-notif/src/client-query'
import { isCurrentNotification, matchNotification } from '../../packages/better-notif/src/types'
import {
    compareTrace,
    fc,
    outcome,
    replaceAt,
    SEEDS,
    toOutcome,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
} from './support'

type ClientFetch = Parameters<NonNullable<BetterAuthClientPlugin['getAtoms']>>[0]

type EnvKind = 'browser' | 'ssr'
type FetchOutcomeKind = 'ok' | 'ok-no-req' | '401' | '503' | 'throw'
type RaceMode =
    | 'superseded-manual'
    | 'three-way-manual'
    | 'superseded-reset'
    | 'superseded-epoch'
    | 'superseded-dispose'
    | 'superseded-401'
    | 'superseded-throw'
    | 'superseded-late-request'
    | 'unauth-during-inflight'
    | 'next-page-during-inflight'
    | 'epoch-only-stale'

type QueryCmd =
    | { readonly kind: 'mount'; readonly abortBeforeMicrotask: boolean }
    | { readonly kind: 'unmount' }
    | { readonly kind: 'signal' }
    | { readonly kind: 'grace-signal' }
    | { readonly kind: 'refetch'; readonly fetchOutcome: FetchOutcomeKind; readonly cursor: string | null }
    | { readonly kind: 'unread-refetch'; readonly extra: string | null; readonly fetchOutcome: FetchOutcomeKind }
    | { readonly kind: 'list-atom-refetch'; readonly fetchOutcome: FetchOutcomeKind }
    | { readonly kind: 'next-page'; readonly fetchOutcome: FetchOutcomeKind; readonly cursor: string | null }
    | { readonly kind: 'reset-page'; readonly fetchOutcome: FetchOutcomeKind }
    | { readonly kind: 'bind-auth'; readonly status: AuthStatus; readonly before: 'unset' | 'ok' | 'deny' }
    | { readonly kind: 'flip-auth-only'; readonly status: AuthStatus }
    | {
          readonly kind: 'replace'
          readonly type: string
          readonly archived: 'all' | 'archived' | 'unarchived'
          readonly withFields: boolean
          readonly unsortedFields: boolean
          readonly withCursor: boolean
      }
    | { readonly kind: 'reset' }
    | { readonly kind: 'clear' }
    | { readonly kind: 'bump-epoch' }
    | { readonly kind: 'dispose' }
    | { readonly kind: 'race'; readonly mode: RaceMode }

interface ClientQueryHistory {
    readonly env: EnvKind
    readonly initialAuth: AuthStatus
    readonly initialBefore: 'ok' | 'deny' | 'none'
    readonly initialType: string
    readonly initialArchived: 'all' | 'archived' | 'unarchived'
    readonly withFields: boolean
    readonly mutateInputAfterCreate: boolean
    readonly commands: readonly QueryCmd[]
}

interface RequestSnapshot {
    readonly method: string
    readonly type: string
    readonly archived: string | null
    readonly cursor?: string | null
    readonly fields: string | null
}

interface QueryParamsSnapshot {
    readonly type: string
    readonly read?: string
    readonly archived: 'all' | 'archived' | 'unarchived'
    readonly limit?: number
    readonly cursor?: string
    readonly fields?: Record<string, string | boolean>
}

function withWindow(env: EnvKind, run: () => Promise<void>): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'window')
    if (env === 'ssr') {
        Reflect.deleteProperty(globalThis, 'window')
    } else if (!desc || desc.value === undefined) {
        Object.defineProperty(globalThis, 'window', {
            value: new EventTarget(),
            configurable: true,
            writable: true,
            enumerable: true,
        })
    }
    return run().finally(() => {
        vi.clearAllTimers()
        vi.useRealTimers()
        if (desc) Object.defineProperty(globalThis, 'window', desc)
        else Reflect.deleteProperty(globalThis, 'window')
    })
}

function readErrorTag(err: unknown): string | null {
    if (err === undefined) return 'MISSING'
    if (!err) return null
    if (typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number') {
        return `http-${String((err as { status: number }).status)}`
    }
    return 'net-throw'
}

async function waitSettled(done: () => boolean, limit = 40): Promise<boolean> {
    for (let t = 0; t < limit && !done(); t++) await Promise.resolve()
    return done()
}

async function awaitBoundedOrThrow(promise: Promise<unknown>, limit = 60): Promise<void> {
    let settledFlag = false
    let hasRejected = false
    let rejected: unknown
    void promise.then(
        () => {
            settledFlag = true
        },
        (error: unknown) => {
            hasRejected = true
            rejected = error
            settledFlag = true
        },
    )
    if (!(await waitSettled(() => settledFlag, limit))) throw new Error('wait-hang')
    if (hasRejected) throw rejected
}

const cmdArb: Arbitrary<QueryCmd> = weighted(
    [2, fc.record({ kind: fc.constant('mount' as const), abortBeforeMicrotask: fc.boolean() })],
    [1, fc.record({ kind: fc.constant('unmount' as const) })],
    [2, fc.record({ kind: fc.constant('signal' as const) })],
    [1, fc.record({ kind: fc.constant('grace-signal' as const) })],
    [
        3,
        fc.record({
            kind: fc.constant('refetch' as const),
            fetchOutcome: fc.constantFrom<FetchOutcomeKind>('ok', 'ok-no-req', '401', '503', 'throw'),
            cursor: fc.constantFrom<string | null>('c2', null),
        }),
    ],
    [
        2,
        fc.record({
            kind: fc.constant('unread-refetch' as const),
            extra: fc.constantFrom<string | null>('q1', null),
            fetchOutcome: fc.constantFrom<FetchOutcomeKind>('ok', '401', '503', 'throw'),
        }),
    ],
    [
        1,
        fc.record({
            kind: fc.constant('list-atom-refetch' as const),
            fetchOutcome: fc.constantFrom<FetchOutcomeKind>('ok', '401'),
        }),
    ],
    [
        2,
        fc.record({
            kind: fc.constant('next-page' as const),
            fetchOutcome: fc.constantFrom<FetchOutcomeKind>('ok', '401', '503'),
            cursor: fc.constantFrom<string | null>('c3', null),
        }),
    ],
    [
        2,
        fc.record({
            kind: fc.constant('reset-page' as const),
            fetchOutcome: fc.constantFrom<FetchOutcomeKind>('ok', '401'),
        }),
    ],
    [
        2,
        fc.record({
            kind: fc.constant('bind-auth' as const),
            status: fc.constantFrom<AuthStatus>('pending', 'authenticated', 'unauthenticated'),
            before: fc.constantFrom<'unset' | 'ok' | 'deny'>('unset', 'ok', 'deny'),
        }),
    ],
    [
        1,
        fc.record({
            kind: fc.constant('flip-auth-only' as const),
            status: fc.constantFrom<AuthStatus>('pending', 'authenticated', 'unauthenticated'),
        }),
    ],
    [
        2,
        fc.record({
            kind: fc.constant('replace' as const),
            type: fc.constantFrom('alert', 'digest'),
            archived: fc.constantFrom<'all' | 'archived' | 'unarchived'>('all', 'archived', 'unarchived'),
            withFields: fc.boolean(),
            unsortedFields: fc.boolean(),
            withCursor: fc.boolean(),
        }),
    ],
    [1, fc.record({ kind: fc.constant('reset' as const) })],
    [1, fc.record({ kind: fc.constant('clear' as const) })],
    [1, fc.record({ kind: fc.constant('bump-epoch' as const) })],
    [1, fc.record({ kind: fc.constant('dispose' as const) })],
    [
        2,
        fc.record({
            kind: fc.constant('race' as const),
            mode: fc.constantFrom<RaceMode>(
                'superseded-manual',
                'three-way-manual',
                'superseded-reset',
                'superseded-epoch',
                'superseded-dispose',
                'superseded-401',
                'superseded-throw',
                'superseded-late-request',
                'unauth-during-inflight',
                'next-page-during-inflight',
                'epoch-only-stale',
            ),
        }),
    ],
)

const queryHistoryArb: Arbitrary<ClientQueryHistory> = fc.record({
    env: fc.constantFrom<EnvKind>('browser', 'ssr'),
    initialAuth: fc.constantFrom<AuthStatus>('pending', 'authenticated', 'unauthenticated'),
    initialBefore: fc.constantFrom<'ok' | 'deny' | 'none'>('ok', 'deny', 'none'),
    initialType: fc.constantFrom('alert', 'digest'),
    initialArchived: fc.constantFrom<'all' | 'archived' | 'unarchived'>('unarchived', 'archived', 'all'),
    withFields: fc.boolean(),
    mutateInputAfterCreate: fc.boolean(),
    commands: fc.array(cmdArb, { minLength: 1, maxLength: 18 }),
})

const QUERY_STATES = [
    'browser-mounted-fetch',
    'ssr-no-auto-fetch',
    'unauth-settled',
    '401-clears-data',
    '503-preserves-data',
    'throw-preserves-data',
    'paged-and-reset',
    'superseded-wait',
    'disposed-idempotent',
] as const

type QueryState = (typeof QUERY_STATES)[number]

function reachClientQuery(h: ClientQueryHistory): readonly QueryState[] {
    const out = new Set<QueryState>()
    if (h.env === 'ssr') out.add('ssr-no-auto-fetch')
    if (h.initialAuth === 'unauthenticated') out.add('unauth-settled')

    let auth = h.initialAuth
    let before: 'ok' | 'deny' = h.initialBefore === 'deny' ? 'deny' : 'ok'
    let mounted = false
    let disposed = false
    let hasCursor = false

    for (const cmd of h.commands) {
        if (cmd.kind === 'bind-auth') {
            auth = cmd.status
            if (cmd.before !== 'unset') before = cmd.before
            if (!disposed && auth === 'unauthenticated') out.add('unauth-settled')
            continue
        }
        if (cmd.kind === 'flip-auth-only') {
            auth = cmd.status
            continue
        }
        if (cmd.kind === 'dispose') {
            disposed = true
            out.add('disposed-idempotent')
            continue
        }
        if (disposed) continue

        if (cmd.kind === 'mount') {
            if (h.env === 'browser' && !cmd.abortBeforeMicrotask && auth === 'authenticated') {
                out.add('browser-mounted-fetch')
                hasCursor = true
            }
            if (!cmd.abortBeforeMicrotask) mounted = true
        } else if (cmd.kind === 'unmount') {
            mounted = false
        } else if (cmd.kind === 'signal' || cmd.kind === 'grace-signal') {
            if (cmd.kind === 'signal' && h.env === 'browser' && mounted && auth === 'authenticated') {
                out.add('browser-mounted-fetch')
            }
        } else if (cmd.kind === 'refetch' || cmd.kind === 'unread-refetch' || cmd.kind === 'list-atom-refetch') {
            if (before === 'ok' && auth !== 'unauthenticated') {
                if (cmd.fetchOutcome === '401') {
                    out.add('401-clears-data')
                    if (cmd.kind === 'refetch') hasCursor = false
                } else if (cmd.fetchOutcome === '503') {
                    out.add('503-preserves-data')
                } else if (cmd.fetchOutcome === 'throw') {
                    out.add('throw-preserves-data')
                } else if (cmd.kind === 'refetch') {
                    hasCursor = Boolean(cmd.cursor)
                }
            }
        } else if (cmd.kind === 'next-page') {
            if (before === 'ok' && hasCursor && auth !== 'unauthenticated') {
                out.add('paged-and-reset')
                hasCursor = cmd.fetchOutcome === 'ok' && Boolean(cmd.cursor)
                if (cmd.fetchOutcome === '401') out.add('401-clears-data')
                else if (cmd.fetchOutcome === '503') out.add('503-preserves-data')
            }
        } else if (cmd.kind === 'reset-page') {
            if (before === 'ok') {
                out.add('paged-and-reset')
                if (auth !== 'unauthenticated') {
                    if (cmd.fetchOutcome === '401') out.add('401-clears-data')
                    hasCursor = cmd.fetchOutcome === 'ok'
                } else {
                    hasCursor = false
                }
            }
        } else if (cmd.kind === 'replace' || cmd.kind === 'reset' || cmd.kind === 'clear') {
            hasCursor = false
        } else if (cmd.kind === 'race') {
            if (cmd.mode === 'unauth-during-inflight' || cmd.mode === 'next-page-during-inflight') {
                if (before === 'ok' && auth !== 'unauthenticated') {
                    out.add('superseded-wait')
                    if (cmd.mode === 'unauth-during-inflight') out.add('unauth-settled')
                    else out.add('paged-and-reset')
                    hasCursor = true
                }
            } else if (before === 'ok' && auth !== 'unauthenticated') {
                out.add('superseded-wait')
                if (cmd.mode === 'superseded-dispose') {
                    disposed = true
                    out.add('disposed-idempotent')
                }
                if (cmd.mode === 'superseded-reset' || cmd.mode === 'superseded-dispose') hasCursor = false
                else if (cmd.mode !== 'epoch-only-stale') hasCursor = true
            }
        }
    }
    return [...out]
}

interface QueryModelState {
    auth: AuthStatus
    before: 'ok' | 'deny'
    query: QueryParamsSnapshot
    cursor: string | undefined
    disposed: boolean
    mounted: boolean
    listeners: number
    listSeq: number
    countSeq: number
    listData: string | null
    listError: string | null
    listPending: boolean
    listRefetching: boolean
    listNextCursor: string | null
    countData: number | null
    countError: string | null
    countPending: boolean
    countRefetching: boolean
    lastListReq: RequestSnapshot | null
    lastCountReq: RequestSnapshot | null
}

function canonicalKey(q: QueryParamsSnapshot): string {
    const fields = q.fields
        ? Object.fromEntries(Object.entries(q.fields).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : undefined
    return JSON.stringify({
        type: q.type,
        read: q.read ?? 'all',
        archived: q.archived,
        limit: q.limit ?? 20,
        cursor: q.cursor,
        fields,
    })
}

function recordListRequest(m: QueryModelState) {
    m.lastListReq = {
        method: 'GET',
        type: m.query.type,
        archived: m.query.archived,
        cursor: m.cursor ?? null,
        fields: m.query.fields ? JSON.stringify(m.query.fields) : null,
    }
}

function recordCountRequest(m: QueryModelState) {
    m.lastCountReq = {
        method: 'GET',
        type: m.query.type,
        archived: m.query.archived,
        fields: m.query.fields ? JSON.stringify(m.query.fields) : null,
    }
}

function snapshotModel(m: QueryModelState) {
    return {
        listData: m.listData,
        listError: m.listError,
        listPending: m.listPending,
        listRefetching: m.listRefetching,
        countData: m.countData,
        countError: m.countError,
        countPending: m.countPending,
        countRefetching: m.countRefetching,
        lastListReq: m.lastListReq,
        lastCountReq: m.lastCountReq,
    }
}

function applyFetchToList(m: QueryModelState, outcomeKind: FetchOutcomeKind, nextCursor: string | null) {
    recordListRequest(m)
    if (outcomeKind === 'ok' || outcomeKind === 'ok-no-req') {
        m.listSeq++
        m.listData = `page-${m.listSeq}`
        m.listNextCursor = nextCursor
        m.listError = null
        m.listPending = false
        m.listRefetching = false
        return
    }
    if (outcomeKind === '401') {
        m.listData = null
        m.listNextCursor = null
        m.listError = 'http-401'
        m.listPending = false
        m.listRefetching = false
        return
    }
    if (outcomeKind === '503') {
        m.listError = 'http-503'
        m.listPending = false
        m.listRefetching = false
        return
    }
    m.listError = 'net-throw'
    m.listPending = false
    m.listRefetching = false
}

function applyFetchToCount(m: QueryModelState, outcomeKind: FetchOutcomeKind) {
    recordCountRequest(m)
    if (outcomeKind === 'ok' || outcomeKind === 'ok-no-req') {
        m.countSeq++
        m.countData = m.countSeq
        m.countError = null
        m.countPending = false
        m.countRefetching = false
        return
    }
    if (outcomeKind === '401') {
        m.countData = null
        m.countError = 'http-401'
        m.countPending = false
        m.countRefetching = false
        return
    }
    m.countError = outcomeKind === '503' ? 'http-503' : 'net-throw'
    m.countPending = false
    m.countRefetching = false
}

function settleModel(m: QueryModelState, pending: boolean) {
    m.listData = null
    m.listNextCursor = null
    m.listError = null
    m.listPending = pending
    m.listRefetching = false
    m.countData = null
    m.countError = null
    m.countPending = pending
    m.countRefetching = false
}

function isModelDirty(m: QueryModelState): boolean {
    return m.listPending || m.listData !== null || m.listError !== null || m.listRefetching
}

function modelClientQuery(h: ClientQueryHistory): readonly Entry[] {
    const initialQuery: QueryParamsSnapshot = {
        type: h.initialType,
        archived: h.initialArchived,
        ...(h.withFields ? { fields: { zed: 'last', alpha: true } } : {}),
    }
    const m: QueryModelState = {
        auth: h.initialAuth,
        before: h.initialBefore === 'deny' ? 'deny' : 'ok',
        query: initialQuery,
        cursor: undefined,
        disposed: false,
        mounted: false,
        listeners: 0,
        listSeq: 0,
        countSeq: 0,
        listData: null,
        listError: null,
        listPending: h.initialAuth !== 'unauthenticated',
        listRefetching: false,
        listNextCursor: null,
        countData: null,
        countError: null,
        countPending: h.initialAuth !== 'unauthenticated',
        countRefetching: false,
        lastListReq: null,
        lastCountReq: null,
    }
    const entries: Entry[] = [
        [
            'init',
            {
                key: canonicalKey(m.query),
                authQueryList: true,
                authQueryCount: true,
                ...snapshotModel(m),
            },
        ],
    ]

    for (const [index, cmd] of h.commands.entries()) {
        if (cmd.kind === 'mount') {
            if (cmd.abortBeforeMicrotask) {
                entries.push([`step-${index}`, { kind: cmd.kind, key: canonicalKey(m.query), ...snapshotModel(m) }])
                continue
            }
            const firstMount = !m.mounted
            m.listeners++
            m.mounted = true
            if (h.env === 'browser' && !m.disposed && firstMount) {
                if (m.auth === 'unauthenticated') {
                    settleModel(m, false)
                } else if (m.auth === 'authenticated') {
                    applyFetchToList(m, 'ok', 'c1')
                    applyFetchToCount(m, 'ok')
                }
            }
            entries.push([`step-${index}`, { kind: cmd.kind, key: canonicalKey(m.query), ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'unmount') {
            if (m.listeners > 0) m.listeners--
            if (m.listeners === 0) m.mounted = false
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'signal') {
            if (!m.disposed && h.env === 'browser' && m.mounted && m.listeners > 0) {
                if (m.auth === 'unauthenticated') {
                    settleModel(m, false)
                } else if (m.auth === 'authenticated') {
                    applyFetchToList(m, 'ok', m.listNextCursor)
                    applyFetchToCount(m, 'ok')
                }
            }
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'grace-signal') {
            entries.push([`step-${index}`, { kind: cmd.kind, graceFetches: 0, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'bind-auth') {
            m.auth = cmd.status
            if (cmd.before !== 'unset') {
                m.before = cmd.before
            }
            if (m.auth === 'unauthenticated') settleModel(m, false)
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'flip-auth-only') {
            m.auth = cmd.status
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'replace') {
            m.query = {
                type: cmd.type,
                archived: cmd.archived,
                ...(cmd.withCursor ? { cursor: 'c-rep' } : {}),
                ...(cmd.withFields
                    ? { fields: cmd.unsortedFields ? { b: 'two', a: 'one' } : { a: 'one', b: 'two' } }
                    : {}),
            }
            m.cursor = m.query.cursor
            settleModel(m, m.auth !== 'unauthenticated')
            entries.push([`step-${index}`, { kind: cmd.kind, key: canonicalKey(m.query), ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'reset') {
            m.cursor = m.query.cursor
            settleModel(m, true)
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'clear') {
            m.cursor = m.query.cursor
            settleModel(m, false)
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'bump-epoch') {
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'dispose') {
            const firstDispose = !m.disposed
            m.disposed = true
            if (firstDispose) {
                m.cursor = m.query.cursor
                settleModel(m, false)
            }
            entries.push([`step-${index}`, { kind: cmd.kind, disposed: true, ...snapshotModel(m) }])
            continue
        }
        if (m.disposed) {
            entries.push([
                `step-${index}`,
                { kind: cmd.kind, skippedDisposed: true, beforeUnchanged: true, ...snapshotModel(m) },
            ])
            continue
        }
        if (m.before === 'deny') {
            entries.push([`step-${index}`, { kind: cmd.kind, blockedBefore: true, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'refetch') {
            if (m.auth === 'unauthenticated') {
                const preservedRef = !isModelDirty(m)
                settleModel(m, false)
                entries.push([`step-${index}`, { kind: cmd.kind, preservedRef, ...snapshotModel(m) }])
            } else {
                const inFlightPending = cmd.fetchOutcome === 'ok-no-req' ? m.listPending : m.listData === null
                const inFlightRefetching = cmd.fetchOutcome === 'ok-no-req' ? m.listRefetching : true
                const inFlightErrorNull = cmd.fetchOutcome === 'ok-no-req' ? m.listError === null : true
                applyFetchToList(m, cmd.fetchOutcome, cmd.cursor)
                applyFetchToCount(m, cmd.fetchOutcome)
                entries.push([
                    `step-${index}`,
                    {
                        kind: cmd.kind,
                        inFlightPending,
                        inFlightRefetching,
                        inFlightErrorNull,
                        ...snapshotModel(m),
                    },
                ])
            }
            continue
        }
        if (cmd.kind === 'unread-refetch') {
            if (m.auth === 'unauthenticated') {
                m.countData = null
                m.countError = null
                m.countPending = false
                m.countRefetching = false
                entries.push([`step-${index}`, { kind: cmd.kind, extra: null, ...snapshotModel(m) }])
            } else {
                applyFetchToCount(m, cmd.fetchOutcome)
                entries.push([`step-${index}`, { kind: cmd.kind, extra: cmd.extra, ...snapshotModel(m) }])
            }
            continue
        }
        if (cmd.kind === 'list-atom-refetch') {
            if (m.auth === 'unauthenticated') {
                m.listData = null
                m.listNextCursor = null
                m.listError = null
                m.listPending = false
                m.listRefetching = false
            } else {
                applyFetchToList(m, cmd.fetchOutcome, null)
            }
            entries.push([`step-${index}`, { kind: cmd.kind, ...snapshotModel(m) }])
            continue
        }
        if (cmd.kind === 'next-page') {
            let preFetchState: {
                dataNull: boolean
                errorNull: boolean
                isPending: boolean
                isRefetching: boolean
            } | null = null
            if (m.listNextCursor) {
                m.cursor = m.listNextCursor
                m.listData = null
                m.listNextCursor = null
                m.listError = null
                m.listPending = true
                m.listRefetching = false
                if (m.auth === 'unauthenticated') {
                    m.listPending = false
                } else {
                    preFetchState = { dataNull: true, errorNull: true, isPending: true, isRefetching: false }
                    applyFetchToList(m, cmd.fetchOutcome, cmd.cursor)
                }
            }
            entries.push([
                `step-${index}`,
                { kind: cmd.kind, cursor: m.listNextCursor, preFetchState, ...snapshotModel(m) },
            ])
            continue
        }
        if (cmd.kind === 'reset-page') {
            m.cursor = undefined
            settleModel(m, m.auth !== 'unauthenticated')
            let preResetState: {
                listDataNull: boolean
                listErrorNull: boolean
                listPending: boolean
                listRefetching: boolean
                countErrorNull: boolean
                countRefetching: boolean
            } | null = null
            if (m.auth !== 'unauthenticated') {
                preResetState = {
                    listDataNull: true,
                    listErrorNull: true,
                    listPending: true,
                    listRefetching: false,
                    countErrorNull: true,
                    countRefetching: false,
                }
                applyFetchToList(m, cmd.fetchOutcome, 'r1')
                applyFetchToCount(m, cmd.fetchOutcome)
            }
            entries.push([
                `step-${index}`,
                { kind: cmd.kind, cursor: null, preResetState, sawPendingWhileUnauth: false, ...snapshotModel(m) },
            ])
            continue
        }
        if (cmd.kind === 'race') {
            if (m.auth === 'unauthenticated') {
                settleModel(m, false)
                entries.push([
                    `step-${index}`,
                    { kind: 'race', mode: cmd.mode, waitedReplacement: true, ...snapshotModel(m) },
                ])
                continue
            }
            if (
                cmd.mode === 'superseded-manual' ||
                cmd.mode === 'superseded-401' ||
                cmd.mode === 'superseded-throw' ||
                cmd.mode === 'superseded-late-request'
            ) {
                const cursorId =
                    cmd.mode === 'superseded-401'
                        ? 'winner'
                        : cmd.mode === 'superseded-throw'
                          ? 'throw-win'
                          : cmd.mode === 'superseded-late-request'
                            ? 'late-req-win'
                            : 'race2'
                applyFetchToCount(m, 'ok')
                applyFetchToCount(m, 'ok')
                applyFetchToList(m, 'ok', cursorId)
                const midCheck =
                    cmd.mode === 'superseded-401' || cmd.mode === 'superseded-throw'
                        ? { midRaceError: null, midRaceRefetching: true }
                        : {}
                entries.push([
                    `step-${index}`,
                    {
                        kind: 'race',
                        mode: cmd.mode,
                        waitedReplacement: true,
                        settledCleanly: true,
                        ...midCheck,
                        ...snapshotModel(m),
                    },
                ])
            } else if (cmd.mode === 'three-way-manual') {
                applyFetchToCount(m, 'ok')
                applyFetchToCount(m, 'ok')
                applyFetchToCount(m, 'ok')
                applyFetchToList(m, 'ok', 'race3')
                entries.push([
                    `step-${index}`,
                    {
                        kind: 'race',
                        mode: cmd.mode,
                        waitedReplacement: true,
                        settledCleanly: true,
                        ...snapshotModel(m),
                    },
                ])
            } else if (cmd.mode === 'superseded-epoch') {
                const midRaceData = m.listData
                applyFetchToCount(m, 'ok')
                applyFetchToCount(m, 'ok')
                applyFetchToList(m, 'ok', 'epoch2')
                entries.push([
                    `step-${index}`,
                    {
                        kind: 'race',
                        mode: cmd.mode,
                        skippedWaitOnEpoch: true,
                        midRaceData,
                        settledCleanly: true,
                        ...snapshotModel(m),
                    },
                ])
            } else if (cmd.mode === 'unauth-during-inflight') {
                applyFetchToCount(m, 'ok')
                m.countData = null
                m.countError = null
                m.countPending = false
                m.countRefetching = false
                applyFetchToList(m, 'ok', 'unauth-race')
                entries.push([
                    `step-${index}`,
                    {
                        kind: 'race',
                        mode: cmd.mode,
                        midClearedError: null,
                        midClearedRefetching: false,
                        settledCleanly: true,
                        ...snapshotModel(m),
                    },
                ])
            } else if (cmd.mode === 'next-page-during-inflight') {
                applyFetchToCount(m, 'ok')
                applyFetchToCount(m, 'ok')
                applyFetchToList(m, 'ok', 'c-pre')
                m.cursor = 'c-pre'
                applyFetchToList(m, 'ok', 'np-win')
                entries.push([
                    `step-${index}`,
                    {
                        kind: 'race',
                        mode: cmd.mode,
                        skippedWaitOnRevision: true,
                        preFetchState: { dataNull: true, errorNull: true, isPending: true, isRefetching: false },
                        settledCleanly: true,
                        ...snapshotModel(m),
                    },
                ])
            } else if (cmd.mode === 'epoch-only-stale') {
                applyFetchToCount(m, 'ok')
                recordListRequest(m)
                m.listPending = m.listData === null
                m.listError = null
                m.listRefetching = true
                entries.push([
                    `step-${index}`,
                    {
                        kind: 'race',
                        mode: cmd.mode,
                        staleIgnored: true,
                        ...snapshotModel(m),
                    },
                ])
            } else if (cmd.mode === 'superseded-dispose') {
                applyFetchToCount(m, 'ok')
                recordListRequest(m)
                m.disposed = true
                m.cursor = m.query.cursor
                settleModel(m, false)
                entries.push([
                    `step-${index}`,
                    { kind: 'race', mode: cmd.mode, disposedImmediate: true, ...snapshotModel(m) },
                ])
            } else {
                applyFetchToCount(m, 'ok')
                recordListRequest(m)
                m.cursor = m.query.cursor
                settleModel(m, true)
                entries.push([
                    `step-${index}`,
                    {
                        kind: 'race',
                        mode: cmd.mode,
                        waitedReplacement: true,
                        settledCleanly: true,
                        ...snapshotModel(m),
                    },
                ])
            }
        }
    }
    return entries
}

oracleProperty<ClientQueryHistory, readonly Entry[]>({
    id: 'client-query/lifecycle-and-races',
    owns: ['packages/better-notif/src/client-query.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every environment, auth status, beforeRefetch gate, command sequence, and concurrent race, createNotificationQuery suppresses SSR mount fetches, preserves unauthenticated store references when settled, tracks isRefetching accurately, transmits GET query parameters, avoids overwriting newer writes during waitReplacement while exiting immediately on epoch/revision/dispose changes, and makes dispose() idempotent.',
        authority: 'packages/better-notif/src/client-query.ts and test/client/state.test.ts.',
        limits: 'Drives createNotificationQuery directly with nanostores atoms and scripted async $fetch.',
    },
    histories: {
        arbitrary: queryHistoryArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: QUERY_STATES,
        constructed: [
            {
                name: 'ssr-manual-only',
                enters: ['ssr-no-auto-fetch'],
                build: (): ClientQueryHistory => ({
                    env: 'ssr',
                    initialAuth: 'authenticated',
                    initialBefore: 'ok',
                    initialType: 'alert',
                    initialArchived: 'unarchived',
                    withFields: true,
                    mutateInputAfterCreate: true,
                    commands: [
                        { kind: 'mount', abortBeforeMicrotask: false },
                        { kind: 'refetch', fetchOutcome: 'ok', cursor: 'c2' },
                    ],
                }),
            },
            {
                name: 'browser-errors-and-pagination',
                enters: ['browser-mounted-fetch', '503-preserves-data', 'throw-preserves-data', 'paged-and-reset'],
                build: (): ClientQueryHistory => ({
                    env: 'browser',
                    initialAuth: 'authenticated',
                    initialBefore: 'ok',
                    initialType: 'alert',
                    initialArchived: 'archived',
                    withFields: false,
                    mutateInputAfterCreate: false,
                    commands: [
                        { kind: 'mount', abortBeforeMicrotask: false },
                        { kind: 'refetch', fetchOutcome: '503', cursor: 'c2' },
                        { kind: 'next-page', fetchOutcome: '503', cursor: 'c3' },
                        { kind: 'unread-refetch', extra: 'q1', fetchOutcome: 'throw' },
                        { kind: 'refetch', fetchOutcome: 'ok-no-req', cursor: 'c2' },
                        { kind: 'reset-page', fetchOutcome: 'ok' },
                        { kind: 'grace-signal' },
                        {
                            kind: 'replace',
                            type: 'digest',
                            archived: 'all',
                            withFields: false,
                            unsortedFields: false,
                            withCursor: true,
                        },
                        { kind: 'mount', abortBeforeMicrotask: false },
                        { kind: 'bind-auth', status: 'authenticated', before: 'deny' },
                        { kind: 'next-page', fetchOutcome: 'ok', cursor: 'c3' },
                    ],
                }),
            },
            {
                name: 'unauth-and-401',
                enters: ['unauth-settled', '401-clears-data', 'disposed-idempotent'],
                build: (): ClientQueryHistory => ({
                    env: 'browser',
                    initialAuth: 'unauthenticated',
                    initialBefore: 'none',
                    initialType: 'digest',
                    initialArchived: 'all',
                    withFields: true,
                    mutateInputAfterCreate: false,
                    commands: [
                        { kind: 'refetch', fetchOutcome: 'ok', cursor: null },
                        { kind: 'bind-auth', status: 'authenticated', before: 'ok' },
                        { kind: 'refetch', fetchOutcome: '503', cursor: 'c2' },
                        { kind: 'bind-auth', status: 'unauthenticated', before: 'ok' },
                        { kind: 'bind-auth', status: 'authenticated', before: 'ok' },
                        { kind: 'refetch', fetchOutcome: 'ok', cursor: 'c2' },
                        { kind: 'refetch', fetchOutcome: '401', cursor: null },
                        { kind: 'next-page', fetchOutcome: 'ok', cursor: 'c3' },
                        { kind: 'refetch', fetchOutcome: '503', cursor: 'c2' },
                        { kind: 'flip-auth-only', status: 'unauthenticated' },
                        { kind: 'reset-page', fetchOutcome: 'ok' },
                        { kind: 'refetch', fetchOutcome: 'ok', cursor: null },
                        { kind: 'bind-auth', status: 'unauthenticated', before: 'ok' },
                        { kind: 'reset-page', fetchOutcome: 'ok' },
                        { kind: 'dispose' },
                        { kind: 'dispose' },
                        { kind: 'next-page', fetchOutcome: 'ok', cursor: 'c3' },
                        { kind: 'reset-page', fetchOutcome: 'ok' },
                    ],
                }),
            },
            {
                name: 'concurrent-race-supersession',
                enters: ['superseded-wait', 'disposed-idempotent'],
                build: (): ClientQueryHistory => ({
                    env: 'browser',
                    initialAuth: 'authenticated',
                    initialBefore: 'ok',
                    initialType: 'alert',
                    initialArchived: 'unarchived',
                    withFields: true,
                    mutateInputAfterCreate: false,
                    commands: [
                        { kind: 'race', mode: 'superseded-manual' },
                        { kind: 'race', mode: 'three-way-manual' },
                        { kind: 'race', mode: 'superseded-401' },
                        { kind: 'race', mode: 'superseded-throw' },
                        { kind: 'race', mode: 'superseded-late-request' },
                        { kind: 'race', mode: 'superseded-reset' },
                        { kind: 'race', mode: 'superseded-epoch' },
                        { kind: 'race', mode: 'unauth-during-inflight' },
                        { kind: 'race', mode: 'next-page-during-inflight' },
                        { kind: 'race', mode: 'epoch-only-stale' },
                        { kind: 'mount', abortBeforeMicrotask: false },
                        { kind: 'race', mode: 'superseded-dispose' },
                        { kind: 'dispose' },
                        { kind: 'signal' },
                    ],
                }),
            },
        ],
    },
    reached: reachClientQuery,
    model: modelClientQuery,
    driver: async (h, observe) => {
        await withWindow(h.env, async () => {
            const signal = atom(false)
            const epoch = atom(0)
            let authStatus: AuthStatus = h.initialAuth
            let beforeMode: 'ok' | 'deny' = h.initialBefore === 'deny' ? 'deny' : 'ok'
            let beforeSet = h.initialBefore !== 'none'
            let listSeq = 0
            let countSeq = 0
            let beforeCalls = 0
            let nextOutcome: FetchOutcomeKind = 'ok'
            let nextCursor: string | null = null
            let disposeCount = 0
            let unmounts: (() => void)[] = []
            let lastListReq: RequestSnapshot | null = null
            let lastCountReq: RequestSnapshot | null = null
            let seenInFlightList: { isPending: boolean; isRefetching: boolean; errorNull: boolean } | null = null
            let capturedPreList: {
                dataNull: boolean
                errorNull: boolean
                isPending: boolean | string
                isRefetching: boolean | string
            } | null = null
            let capturedPreCount: { errorNull: boolean; isRefetching: boolean | string } | null = null

            interface FetchOptionsShape {
                method?: string
                query?: Record<string, unknown>
                onRequest?: () => void
                onSuccess?: (ev: { data: unknown }) => void
                onError?: (ev: { error: { status: number } }) => void
            }

            const captureReq = (path: string, opts?: FetchOptionsShape) => {
                const q = opts?.query ?? {}
                const snapBase = {
                    method: opts?.method ?? 'MISSING',
                    type: typeof q.type === 'string' ? q.type : '',
                    archived: typeof q.archived === 'string' ? q.archived : null,
                    fields: typeof q.fields === 'string' ? q.fields : null,
                }
                if (path === '/notification/unread-count') {
                    lastCountReq = snapBase
                } else {
                    lastListReq = { ...snapBase, cursor: typeof q.cursor === 'string' ? q.cursor : null }
                }
            }

            type CustomFetch = (path: string, opts?: FetchOptionsShape) => Promise<void>
            let customFetchImpl: CustomFetch = async (path, opts) => {
                captureReq(path, opts)
                if (path === '/notification/list') {
                    const pre = view?.api.notifications.value
                    if (pre) {
                        capturedPreList = {
                            dataNull: pre.data === null,
                            errorNull: pre.error === null,
                            isPending: Object.hasOwn(pre, 'isPending') ? pre.isPending : 'MISSING',
                            isRefetching: Object.hasOwn(pre, 'isRefetching') ? pre.isRefetching : 'MISSING',
                        }
                    }
                } else if (path === '/notification/unread-count') {
                    const pre = view?.api.unreadCount.value
                    if (pre) {
                        capturedPreCount = {
                            errorNull: pre.error === null,
                            isRefetching: Object.hasOwn(pre, 'isRefetching') ? pre.isRefetching : 'MISSING',
                        }
                    }
                }
                const cur = nextOutcome
                if (cur !== 'ok-no-req') opts?.onRequest?.()
                if (path === '/notification/list') {
                    const snap = view?.api.notifications.value
                    if (snap) {
                        seenInFlightList = {
                            isPending: snap.isPending,
                            isRefetching: snap.isRefetching,
                            errorNull: snap.error === null,
                        }
                    }
                }
                if (cur === 'throw') throw new Error('network-fail')
                if (cur === '401') {
                    opts?.onError?.({ error: { status: 401 } })
                    return
                }
                if (cur === '503') {
                    opts?.onError?.({ error: { status: 503 } })
                    return
                }
                if (path === '/notification/unread-count') {
                    countSeq++
                    opts?.onSuccess?.({ data: { count: countSeq } })
                    return
                }
                listSeq++
                opts?.onSuccess?.({
                    data: {
                        notifications: [{ id: `page-${listSeq}` }],
                        total: 1,
                        hasMore: nextCursor !== null,
                        nextCursor,
                    },
                })
            }

            const $fetch = ((path: string, opts?: FetchOptionsShape) =>
                customFetchImpl(path, opts)) as unknown as ClientFetch

            const initialFields: Record<string, string | boolean> | undefined = h.withFields
                ? { zed: 'last', alpha: true }
                : undefined
            const initialInput = {
                type: h.initialType,
                archived: h.initialArchived,
                ...(initialFields ? { fields: initialFields } : {}),
            }

            let view: ReturnType<typeof createNotificationQuery> | undefined
            try {
                const runBefore = () => {
                    beforeCalls++
                    return Promise.resolve(beforeMode === 'ok')
                }
                view = createNotificationQuery(
                    $fetch,
                    signal,
                    epoch,
                    initialInput,
                    () => {
                        disposeCount++
                    },
                    () => authStatus,
                    beforeSet ? runBefore : undefined,
                )

                if (h.mutateInputAfterCreate) {
                    initialInput.type = 'mutated-externally'
                    if (initialFields) initialFields.extra = 'mutated'
                }

                const readState = () => {
                    const lv = view!.api.notifications.value
                    const cv = view!.api.unreadCount.value
                    return {
                        listData: lv.data === undefined ? 'MISSING' : (lv.data?.notifications[0]?.id ?? null),
                        listError: readErrorTag(lv.error),
                        listPending: lv.isPending,
                        listRefetching: lv.isRefetching,
                        countData: cv.data === undefined ? 'MISSING' : (cv.data?.count ?? null),
                        countError: readErrorTag(cv.error),
                        countPending: cv.isPending,
                        countRefetching: cv.isRefetching,
                        lastListReq,
                        lastCountReq,
                    }
                }

                observe('init', {
                    key: view.api.key,
                    authQueryList: Reflect.get(view.api.notifications, Symbol.for('better-auth:auth-query')) === true,
                    authQueryCount: Reflect.get(view.api.unreadCount, Symbol.for('better-auth:auth-query')) === true,
                    ...readState(),
                })

                for (const [index, cmd] of h.commands.entries()) {
                    if (cmd.kind === 'mount') {
                        const unsubList = view.api.notifications.listen(() => {})
                        const unsubCount = view.api.unreadCount.listen(() => {})
                        if (cmd.abortBeforeMicrotask) {
                            unsubList()
                            unsubCount()
                            vi.advanceTimersByTime(1100)
                            await Promise.resolve()
                            await Promise.resolve()
                        } else {
                            unmounts.push(() => {
                                unsubList()
                                unsubCount()
                            })
                            nextOutcome = 'ok'
                            nextCursor = 'c1'
                            await Promise.resolve()
                            await Promise.resolve()
                        }
                        observe(`step-${index}`, { kind: cmd.kind, key: view.api.key, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'unmount') {
                        const u = unmounts.pop()
                        if (u) {
                            u()
                            vi.advanceTimersByTime(1100)
                        }
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'signal') {
                        nextOutcome = 'ok'
                        signal.set(!signal.get())
                        await Promise.resolve()
                        await Promise.resolve()
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'grace-signal') {
                        const startList = listSeq
                        if (unmounts.length > 0) {
                            const restoreCount = unmounts.length
                            while (unmounts.length > 0) unmounts.pop()!()
                            signal.set(!signal.get())
                            for (let t = 0; t < 4; t++) await Promise.resolve()
                            for (let r = 0; r < restoreCount; r++) {
                                const ul = view.api.notifications.listen(() => {})
                                const uc = view.api.unreadCount.listen(() => {})
                                unmounts.push(() => {
                                    ul()
                                    uc()
                                })
                            }
                        } else {
                            signal.set(!signal.get())
                            for (let t = 0; t < 4; t++) await Promise.resolve()
                        }
                        observe(`step-${index}`, {
                            kind: cmd.kind,
                            graceFetches: listSeq - startList,
                            ...readState(),
                        })
                        continue
                    }
                    if (cmd.kind === 'bind-auth') {
                        authStatus = cmd.status
                        if (cmd.before !== 'unset') {
                            beforeSet = true
                            beforeMode = cmd.before
                        }
                        view.bindAuth(() => authStatus, cmd.before !== 'unset' ? runBefore : undefined)
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'flip-auth-only') {
                        authStatus = cmd.status
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'replace') {
                        const nextFields: Record<string, string> | undefined = cmd.withFields
                            ? cmd.unsortedFields
                                ? { b: 'two', a: 'one' }
                                : { a: 'one', b: 'two' }
                            : undefined
                        view.replace({
                            type: cmd.type,
                            archived: cmd.archived,
                            ...(cmd.withCursor ? { cursor: 'c-rep' } : {}),
                            ...(nextFields ? { fields: nextFields } : {}),
                        })
                        observe(`step-${index}`, { kind: cmd.kind, key: view.api.key, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'reset') {
                        view.reset()
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'clear') {
                        view.clear()
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'bump-epoch') {
                        epoch.set(epoch.get() + 1)
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'dispose') {
                        view.api.dispose()
                        observe(`step-${index}`, {
                            kind: cmd.kind,
                            disposed: disposeCount === 1,
                            ...readState(),
                        })
                        continue
                    }
                    if (disposeCount > 0) {
                        const startBefore = beforeCalls
                        await awaitBoundedOrThrow(view.api.refetch())
                        await awaitBoundedOrThrow(view.api.nextPage())
                        await awaitBoundedOrThrow(view.api.resetPage())
                        await awaitBoundedOrThrow(view.api.notifications.value.refetch())
                        await awaitBoundedOrThrow(view.api.unreadCount.value.refetch())
                        observe(`step-${index}`, {
                            kind: cmd.kind,
                            skippedDisposed: true,
                            beforeUnchanged: beforeCalls === startBefore,
                            ...readState(),
                        })
                        continue
                    }
                    if (beforeMode === 'deny') {
                        const prevSeq = listSeq + countSeq
                        if (cmd.kind === 'unread-refetch') {
                            const q = cmd.extra
                                ? ({ query: { extra: cmd.extra } } as unknown as Parameters<
                                      typeof view.api.unreadCount.value.refetch
                                  >[0])
                                : undefined
                            await awaitBoundedOrThrow(view.api.unreadCount.value.refetch(q))
                        } else if (cmd.kind === 'list-atom-refetch') {
                            await awaitBoundedOrThrow(view.api.notifications.value.refetch())
                        } else if (cmd.kind === 'next-page') {
                            await awaitBoundedOrThrow(view.api.nextPage())
                        } else if (cmd.kind === 'reset-page') {
                            await awaitBoundedOrThrow(view.api.resetPage())
                        } else {
                            await awaitBoundedOrThrow(view.api.refetch())
                        }
                        observe(`step-${index}`, {
                            kind: cmd.kind,
                            blockedBefore: listSeq + countSeq === prevSeq,
                            ...readState(),
                        })
                        continue
                    }
                    if (cmd.kind === 'refetch') {
                        nextOutcome = cmd.fetchOutcome
                        nextCursor = cmd.cursor
                        const prevObj = view.api.notifications.value
                        seenInFlightList = null
                        await awaitBoundedOrThrow(view.api.refetch())
                        if (authStatus === 'unauthenticated') {
                            observe(`step-${index}`, {
                                kind: cmd.kind,
                                preservedRef: view.api.notifications.value === prevObj,
                                ...readState(),
                            })
                        } else {
                            observe(`step-${index}`, {
                                kind: cmd.kind,
                                inFlightPending: seenInFlightList
                                    ? (seenInFlightList as { isPending: boolean }).isPending
                                    : null,
                                inFlightRefetching: seenInFlightList
                                    ? (seenInFlightList as { isRefetching: boolean }).isRefetching
                                    : null,
                                inFlightErrorNull: seenInFlightList
                                    ? (seenInFlightList as { errorNull: boolean }).errorNull
                                    : null,
                                ...readState(),
                            })
                        }
                        continue
                    }
                    if (cmd.kind === 'unread-refetch') {
                        nextOutcome = cmd.fetchOutcome
                        let seenExtra: string | null = null
                        const origImpl = customFetchImpl
                        customFetchImpl = async (path, opts) => {
                            if (path === '/notification/unread-count' && typeof opts?.query?.extra === 'string') {
                                seenExtra = opts.query.extra
                            }
                            await origImpl(path, opts)
                        }
                        const q = cmd.extra
                            ? ({ query: { extra: cmd.extra } } as unknown as Parameters<
                                  typeof view.api.unreadCount.value.refetch
                              >[0])
                            : undefined
                        await awaitBoundedOrThrow(view.api.unreadCount.value.refetch(q))
                        customFetchImpl = origImpl
                        observe(`step-${index}`, { kind: cmd.kind, extra: seenExtra, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'list-atom-refetch') {
                        nextOutcome = cmd.fetchOutcome
                        nextCursor = null
                        await awaitBoundedOrThrow(view.api.notifications.value.refetch())
                        observe(`step-${index}`, { kind: cmd.kind, ...readState() })
                        continue
                    }
                    if (cmd.kind === 'next-page') {
                        nextOutcome = cmd.fetchOutcome
                        nextCursor = cmd.cursor
                        capturedPreList = null
                        await awaitBoundedOrThrow(view.api.nextPage())
                        observe(`step-${index}`, {
                            kind: cmd.kind,
                            cursor: view.api.notifications.value.data?.nextCursor ?? null,
                            preFetchState: capturedPreList,
                            ...readState(),
                        })
                        continue
                    }
                    if (cmd.kind === 'reset-page') {
                        nextOutcome = cmd.fetchOutcome
                        nextCursor = 'r1'
                        capturedPreList = null
                        capturedPreCount = null
                        let sawPendingWhileUnauth = false
                        const unlistenPending =
                            authStatus === 'unauthenticated'
                                ? onSet(view.api.notifications, ({ newValue }) => {
                                      if (newValue.isPending) sawPendingWhileUnauth = true
                                  })
                                : undefined
                        await awaitBoundedOrThrow(view.api.resetPage())
                        unlistenPending?.()
                        const preResetState =
                            capturedPreList && capturedPreCount
                                ? {
                                      listDataNull: (capturedPreList as { dataNull: boolean }).dataNull,
                                      listErrorNull: (capturedPreList as { errorNull: boolean }).errorNull,
                                      listPending: (capturedPreList as { isPending: boolean | string }).isPending,
                                      listRefetching: (capturedPreList as { isRefetching: boolean | string })
                                          .isRefetching,
                                      countErrorNull: (capturedPreCount as { errorNull: boolean }).errorNull,
                                      countRefetching: (capturedPreCount as { isRefetching: boolean | string })
                                          .isRefetching,
                                  }
                                : null
                        observe(`step-${index}`, {
                            kind: cmd.kind,
                            cursor: null,
                            preResetState,
                            sawPendingWhileUnauth,
                            ...readState(),
                        })
                        continue
                    }
                    if (cmd.kind === 'race') {
                        if (authStatus === 'unauthenticated') {
                            await awaitBoundedOrThrow(view.api.refetch())
                            observe(`step-${index}`, {
                                kind: 'race',
                                mode: cmd.mode,
                                waitedReplacement: true,
                                ...readState(),
                            })
                            continue
                        }
                        if (cmd.mode === 'next-page-during-inflight') {
                            nextOutcome = 'ok'
                            nextCursor = 'c-pre'
                            await awaitBoundedOrThrow(view.api.refetch())
                        }
                        const origImpl = customFetchImpl
                        const slots = [0, 1, 2].map(() => ({
                            started: Promise.withResolvers<void>(),
                            gate: Promise.withResolvers<void>(),
                        }))
                        const countSlot = {
                            started: Promise.withResolvers<void>(),
                            gate: Promise.withResolvers<void>(),
                        }
                        let listReqIndex = 0
                        let winnerDone = false
                        let p1Settled = false
                        let p2Settled = false
                        let p1ResolvedAfterWinner = false

                        customFetchImpl = async (path, opts) => {
                            captureReq(path, opts)
                            if (path === '/notification/list') {
                                const pre = view?.api.notifications.value
                                if (pre) {
                                    capturedPreList = {
                                        dataNull: pre.data === null,
                                        errorNull: pre.error === null,
                                        isPending: Object.hasOwn(pre, 'isPending') ? pre.isPending : 'MISSING',
                                        isRefetching: Object.hasOwn(pre, 'isRefetching') ? pre.isRefetching : 'MISSING',
                                    }
                                }
                                const idx = listReqIndex++
                                const slot = slots[idx]
                                const lastHoldIdx =
                                    cmd.mode === 'superseded-reset' ||
                                    cmd.mode === 'superseded-dispose' ||
                                    cmd.mode === 'unauth-during-inflight' ||
                                    cmd.mode === 'epoch-only-stale'
                                        ? 0
                                        : cmd.mode === 'three-way-manual'
                                          ? 2
                                          : 1
                                if (slot && idx <= lastHoldIdx) {
                                    const delayReq = cmd.mode === 'superseded-late-request' && idx === 0
                                    if (!delayReq) opts?.onRequest?.()
                                    slot.started.resolve()
                                    await slot.gate.promise
                                    if (delayReq) {
                                        opts?.onRequest?.()
                                        throw new Error('late-req-fail')
                                    }
                                    if (cmd.mode === 'unauth-during-inflight') {
                                        listSeq++
                                        opts?.onSuccess?.({
                                            data: {
                                                notifications: [{ id: `page-${listSeq}` }],
                                                total: 1,
                                                hasMore: true,
                                                nextCursor: 'unauth-race',
                                            },
                                        })
                                        return
                                    }
                                    if (
                                        idx === lastHoldIdx &&
                                        cmd.mode !== 'superseded-reset' &&
                                        cmd.mode !== 'superseded-dispose' &&
                                        cmd.mode !== 'epoch-only-stale'
                                    ) {
                                        listSeq++
                                        const cursorId =
                                            cmd.mode === 'superseded-401'
                                                ? 'winner'
                                                : cmd.mode === 'three-way-manual'
                                                  ? 'race3'
                                                  : cmd.mode === 'superseded-throw'
                                                    ? 'throw-win'
                                                    : cmd.mode === 'superseded-late-request'
                                                      ? 'late-req-win'
                                                      : cmd.mode === 'superseded-epoch'
                                                        ? 'epoch2'
                                                        : cmd.mode === 'next-page-during-inflight'
                                                          ? 'np-win'
                                                          : 'race2'
                                        opts?.onSuccess?.({
                                            data: {
                                                notifications: [{ id: `page-${listSeq}` }],
                                                total: 1,
                                                hasMore: true,
                                                nextCursor: cursorId,
                                            },
                                        })
                                        winnerDone = true
                                        return
                                    }
                                    if (cmd.mode === 'superseded-throw') {
                                        throw new Error('late-boom')
                                    }
                                    if (cmd.mode === 'superseded-401') {
                                        opts?.onError?.({ error: { status: 401 } })
                                    } else {
                                        opts?.onSuccess?.({
                                            data: {
                                                notifications: [{ id: 'stale-page' }],
                                                total: 1,
                                                hasMore: false,
                                                nextCursor: null,
                                            },
                                        })
                                    }
                                    return
                                }
                            }
                            opts?.onRequest?.()
                            if (cmd.mode === 'superseded-reset' && path === '/notification/unread-count') {
                                countSlot.started.resolve()
                                await countSlot.gate.promise
                            }
                            countSeq++
                            opts?.onSuccess?.({ data: { count: countSeq } })
                        }

                        try {
                            if (cmd.mode === 'superseded-reset') {
                                let settledReset = false
                                void view.api.refetch().then(() => {
                                    settledReset = true
                                })
                                await Promise.all([slots[0]!.started.promise, countSlot.started.promise])
                                view.reset()
                                slots[0]!.gate.resolve()
                                countSlot.gate.resolve()
                                const settledCleanly = await waitSettled(() => settledReset)
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    waitedReplacement: true,
                                    settledCleanly,
                                    ...readState(),
                                })
                            } else if (cmd.mode === 'unauth-during-inflight') {
                                const savedAuth = authStatus
                                try {
                                    void view.api.refetch().then(() => {
                                        p1Settled = true
                                    })
                                    await slots[0]!.started.promise
                                    authStatus = 'unauthenticated'
                                    await awaitBoundedOrThrow(view.api.refetch())
                                    const midClearedError = readErrorTag(view.api.notifications.value.error)
                                    const midClearedRefetching = view.api.notifications.value.isRefetching
                                    authStatus = savedAuth
                                    slots[0]!.gate.resolve()
                                    const settledCleanly = await waitSettled(() => p1Settled)
                                    observe(`step-${index}`, {
                                        kind: 'race',
                                        mode: cmd.mode,
                                        midClearedError,
                                        midClearedRefetching,
                                        settledCleanly,
                                        ...readState(),
                                    })
                                } finally {
                                    authStatus = savedAuth
                                }
                            } else if (cmd.mode === 'next-page-during-inflight') {
                                void view.api.refetch().then(() => {
                                    p1Settled = true
                                })
                                await slots[0]!.started.promise
                                capturedPreList = null
                                const p2 = view.api.nextPage()
                                await slots[1]!.started.promise
                                const capturedNextPre = capturedPreList
                                slots[0]!.gate.resolve()
                                for (let t = 0; t < 15; t++) await Promise.resolve()
                                const settledWhileP2Held = p1Settled
                                slots[1]!.gate.resolve()
                                await awaitBoundedOrThrow(p2)
                                const settledCleanly = await waitSettled(() => p1Settled)
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    skippedWaitOnRevision: settledWhileP2Held,
                                    preFetchState: capturedNextPre,
                                    settledCleanly,
                                    ...readState(),
                                })
                            } else if (cmd.mode === 'superseded-dispose') {
                                void view.api.refetch().then(() => {
                                    p1Settled = true
                                })
                                await slots[0]!.started.promise
                                view.api.dispose()
                                slots[0]!.gate.resolve()
                                for (let t = 0; t < 15; t++) await Promise.resolve()
                                const disposedImmediate = p1Settled
                                if (!disposedImmediate) await waitSettled(() => p1Settled)
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    disposedImmediate,
                                    ...readState(),
                                })
                            } else if (cmd.mode === 'epoch-only-stale') {
                                const beforeData = view.api.notifications.value.data?.notifications[0]?.id ?? null
                                const p1 = view.api.refetch()
                                await slots[0]!.started.promise
                                epoch.set(epoch.get() + 1)
                                slots[0]!.gate.resolve()
                                await awaitBoundedOrThrow(p1)
                                const afterData = view.api.notifications.value.data?.notifications[0]?.id ?? null
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    staleIgnored: afterData === beforeData,
                                    ...readState(),
                                })
                            } else if (cmd.mode === 'superseded-epoch') {
                                void view.api.refetch().then(() => {
                                    p1Settled = true
                                })
                                await slots[0]!.started.promise
                                epoch.set(epoch.get() + 1)
                                const p2 = view.api.refetch()
                                await slots[1]!.started.promise
                                slots[0]!.gate.resolve()
                                for (let t = 0; t < 15; t++) await Promise.resolve()
                                const settledWhileP2Held = p1Settled
                                const midLv = view.api.notifications.value
                                const midRaceData =
                                    midLv.data === undefined ? 'MISSING' : (midLv.data?.notifications[0]?.id ?? null)
                                slots[1]!.gate.resolve()
                                await awaitBoundedOrThrow(p2)
                                const settledCleanly = await waitSettled(() => p1Settled)
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    skippedWaitOnEpoch: settledWhileP2Held,
                                    midRaceData,
                                    settledCleanly,
                                    ...readState(),
                                })
                            } else if (cmd.mode === 'three-way-manual') {
                                void view.api.refetch().then(() => {
                                    p1Settled = true
                                    p1ResolvedAfterWinner = winnerDone
                                })
                                await slots[0]!.started.promise
                                void view.api.refetch().then(() => {
                                    p2Settled = true
                                })
                                await slots[1]!.started.promise
                                slots[0]!.gate.resolve()
                                for (let t = 0; t < 6; t++) await Promise.resolve()
                                const p3 = view.api.refetch()
                                await slots[2]!.started.promise
                                slots[1]!.gate.resolve()
                                for (let t = 0; t < 15; t++) await Promise.resolve()
                                const heldBeforeWinner = !p1Settled && !p2Settled
                                slots[2]!.gate.resolve()
                                await awaitBoundedOrThrow(p3)
                                const settledCleanly = await waitSettled(() => p1Settled && p2Settled)
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    waitedReplacement: p1ResolvedAfterWinner && heldBeforeWinner,
                                    settledCleanly,
                                    ...readState(),
                                })
                            } else if (cmd.mode === 'superseded-late-request') {
                                void view.api.refetch().then(() => {
                                    p1Settled = true
                                    p1ResolvedAfterWinner = winnerDone
                                })
                                await slots[0]!.started.promise
                                const p2 = view.api.refetch()
                                await slots[1]!.started.promise
                                slots[1]!.gate.resolve()
                                await awaitBoundedOrThrow(p2)
                                for (let t = 0; t < 4; t++) await Promise.resolve()
                                const heldBeforeWinner = !p1Settled
                                slots[0]!.gate.resolve()
                                const settledCleanly = await waitSettled(() => p1Settled)
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    waitedReplacement: p1ResolvedAfterWinner && heldBeforeWinner,
                                    settledCleanly,
                                    ...readState(),
                                })
                            } else {
                                void view.api.refetch().then(() => {
                                    p1Settled = true
                                    p1ResolvedAfterWinner = winnerDone
                                })
                                await slots[0]!.started.promise
                                const p2 = view.api.refetch()
                                await slots[1]!.started.promise
                                slots[0]!.gate.resolve()
                                for (let t = 0; t < 15; t++) await Promise.resolve()
                                const heldBeforeWinner = !p1Settled
                                const midCheck =
                                    cmd.mode === 'superseded-401' || cmd.mode === 'superseded-throw'
                                        ? {
                                              midRaceError: readErrorTag(view.api.notifications.value.error),
                                              midRaceRefetching: view.api.notifications.value.isRefetching,
                                          }
                                        : {}
                                slots[1]!.gate.resolve()
                                await awaitBoundedOrThrow(p2)
                                const settledCleanly = await waitSettled(() => p1Settled)
                                observe(`step-${index}`, {
                                    kind: 'race',
                                    mode: cmd.mode,
                                    waitedReplacement: p1ResolvedAfterWinner && heldBeforeWinner,
                                    settledCleanly,
                                    ...midCheck,
                                    ...readState(),
                                })
                            }
                        } finally {
                            customFetchImpl = origImpl
                        }
                    }
                }
            } catch (error) {
                observe('crash', toOutcome(error))
            } finally {
                try {
                    for (const unsub of unmounts) unsub()
                    unmounts = []
                    if (view) {
                        epoch.set(epoch.get() + 1)
                        view.api.dispose()
                        cleanStores(signal, epoch, view.api.notifications, view.api.unreadCount)
                    }
                } catch (error) {
                    observe('crash', toOutcome(error))
                }
            }
        })
    },
    check: (_history, observations, expected) =>
        compareTrace('client-query/lifecycle-and-races', observations, expected),
    calibrations: [
        {
            name: 'preserve-401-data-bug',
            law: 'client-query/lifecycle-and-races',
            history: { constructed: 'unauth-and-401' },
            corrupt: (trace) =>
                replaceAt(trace, 'step-6', (v) =>
                    typeof v === 'object' && v !== null ? { ...(v as Record<string, unknown>), listData: 'stale' } : v,
                ),
        },
        {
            name: 'ignore-ssr-skip-bug',
            law: 'client-query/lifecycle-and-races',
            history: { constructed: 'ssr-manual-only' },
            corrupt: (trace) =>
                replaceAt(trace, 'step-0', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...(v as Record<string, unknown>), listData: 'unexpected-auto-fetch' }
                        : v,
                ),
        },
    ],
})

type RetryCaseKind =
    | 'none'
    | 'req-no-retry'
    | 'num-zero'
    | 'num-omitted'
    | 'num-mid'
    | 'num-final'
    | 'obj-zero'
    | 'obj-omitted'
    | 'obj-mid'
    | 'obj-final'

interface RetryEqualityHistory {
    readonly retryCase: RetryCaseKind
    readonly retryStatus: 401 | 503
    readonly countDelta: 0 | 1
    readonly disposeDuringResetSync: boolean
    readonly checkEqualityTransitions: boolean
}

const RETRY_EQUALITY_STATES = [
    'retry-suppressed',
    'retry-surfaced',
    'stable-json-ref',
    'mounted-equality-gate',
    'reset-dispose-race',
] as const

type RetryEqualityState = (typeof RETRY_EQUALITY_STATES)[number]

function retrySuppressedByModel(kind: RetryCaseKind): boolean {
    return kind === 'num-omitted' || kind === 'num-mid' || kind === 'obj-omitted' || kind === 'obj-mid'
}

const retryEqualityArb: Arbitrary<RetryEqualityHistory> = fc.record({
    retryCase: fc.constantFrom<RetryCaseKind>(
        'none',
        'req-no-retry',
        'num-zero',
        'num-omitted',
        'num-mid',
        'num-final',
        'obj-zero',
        'obj-omitted',
        'obj-mid',
        'obj-final',
    ),
    retryStatus: fc.constantFrom<401 | 503>(401, 503),
    countDelta: fc.constantFrom<0 | 1>(0, 1),
    disposeDuringResetSync: fc.boolean(),
    checkEqualityTransitions: fc.boolean(),
})

function reachRetryEquality(h: RetryEqualityHistory): readonly RetryEqualityState[] {
    const out = new Set<RetryEqualityState>()
    out.add(retrySuppressedByModel(h.retryCase) ? 'retry-suppressed' : 'retry-surfaced')
    if (h.countDelta === 0) out.add('stable-json-ref')
    if (h.checkEqualityTransitions) out.add('mounted-equality-gate')
    if (h.disposeDuringResetSync) out.add('reset-dispose-race')
    return [...out]
}

function modelRetryEquality(h: RetryEqualityHistory): readonly Entry[] {
    const entries: Entry[] = []
    const suppressed = retrySuppressedByModel(h.retryCase)
    entries.push([
        'retry',
        {
            suppressed,
            error: suppressed ? null : `http-${String(h.retryStatus)}`,
            dataCount: suppressed ? 1 : h.retryStatus === 401 ? null : 1,
            isPending: false,
            isRefetching: suppressed,
        },
    ])
    entries.push([
        'stable-unmounted',
        {
            preservedDataRef: h.countDelta === 0,
            count: 1 + h.countDelta,
        },
    ])
    if (h.checkEqualityTransitions) {
        entries.push([
            'equality',
            {
                clearNoopEmits: 0,
                clearNoopSameStateObj: true,
                pendingChangeEmits: 1,
                refetchingChangeEmits: 1,
                sameDataStableRef: true,
                sameDataEmits: 0,
                dataChangeEmits: 1,
                sameErrorEmits: 0,
                errorChangeEmits: 1,
                unmountedSetReplacedObj: true,
            },
        ])
    }
    if (h.disposeDuringResetSync) {
        entries.push([
            'reset-dispose',
            {
                listPendingAfterDispose: false,
                countPendingAfterDispose: false,
                listPendingAfterResolve: false,
                countPendingAfterResolve: false,
                fetchesAfterDispose: 0,
            },
        ])
    }
    return entries
}

function makeRequestMeta(
    kind: RetryCaseKind,
): { retry?: number | { attempts?: number }; retryAttempt?: number } | undefined {
    if (kind === 'none') return undefined
    if (kind === 'req-no-retry') return {}
    if (kind === 'num-zero') return { retry: 0 }
    if (kind === 'num-omitted') return { retry: 2 }
    if (kind === 'num-mid') return { retry: 2, retryAttempt: 1 }
    if (kind === 'num-final') return { retry: 2, retryAttempt: 2 }
    if (kind === 'obj-zero') return { retry: { attempts: 0 }, retryAttempt: 0 }
    if (kind === 'obj-omitted') return { retry: { attempts: 2 } }
    if (kind === 'obj-mid') return { retry: { attempts: 2 }, retryAttempt: 1 }
    return { retry: { attempts: 2 }, retryAttempt: 2 }
}

oracleProperty<RetryEqualityHistory, readonly Entry[]>({
    id: 'client-query/retry-equality-and-reset-dispose',
    owns: ['packages/better-notif/src/client-query.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every retry configuration and attempt counter, mounted or unmounted equal-JSON transition, and resetPage() interrupted by dispose() during beforeRefetch, createNotificationQuery suppresses intermediate retry errors, preserves equal JSON data references, aborts redundant state updates only while mounted, and never re-enters pending or fetches after concurrent disposal.',
        authority: 'packages/better-notif/src/client-query.ts and test/client/state.test.ts.',
        limits: 'Drives createNotificationQuery with scripted $fetch retry contexts, nanostores listeners, and deferred beforeRefetch gates.',
    },
    histories: {
        arbitrary: retryEqualityArb,
        runs: 60,
        fixedSeeds: SEEDS,
        states: RETRY_EQUALITY_STATES,
        constructed: [
            {
                name: 'retry-suppressed-equality-and-reset-dispose',
                enters: ['retry-suppressed', 'stable-json-ref', 'mounted-equality-gate', 'reset-dispose-race'],
                build: (): RetryEqualityHistory => ({
                    retryCase: 'obj-omitted',
                    retryStatus: 503,
                    countDelta: 0,
                    disposeDuringResetSync: true,
                    checkEqualityTransitions: true,
                }),
            },
            {
                name: 'retry-exhausted-final-attempt',
                enters: ['retry-surfaced', 'mounted-equality-gate', 'reset-dispose-race'],
                build: (): RetryEqualityHistory => ({
                    retryCase: 'num-final',
                    retryStatus: 401,
                    countDelta: 1,
                    disposeDuringResetSync: true,
                    checkEqualityTransitions: true,
                }),
            },
        ],
    },
    reached: reachRetryEquality,
    model: modelRetryEquality,
    driver: async (h, observe) => {
        await withWindow('browser', async () => {
            interface RetryFetchOpts {
                onRequest?: () => void
                onSuccess?: (ev: { data: unknown }) => void
                onError?: (ev: {
                    error: { status: number }
                    request?: { retry?: number | { attempts?: number }; retryAttempt?: number }
                }) => void
            }

            try {
                // 1. Retry suppression & unmounted JSON data stability.
                const signal1 = atom(false)
                const epoch1 = atom(0)
                let mode1: 'seed' | 'retry-err' | 'next-count' = 'seed'
                const fetch1 = (async (_path: string, opts?: RetryFetchOpts) => {
                    opts?.onRequest?.()
                    if (mode1 === 'seed') {
                        opts?.onSuccess?.({ data: { count: 1 } })
                        return
                    }
                    if (mode1 === 'retry-err') {
                        const req = makeRequestMeta(h.retryCase)
                        opts?.onError?.(
                            req === undefined
                                ? { error: { status: h.retryStatus } }
                                : { error: { status: h.retryStatus }, request: req },
                        )
                        return
                    }
                    opts?.onSuccess?.({ data: { count: 1 + h.countDelta } })
                }) as unknown as ClientFetch
                const view1 = createNotificationQuery(
                    fetch1,
                    signal1,
                    epoch1,
                    {},
                    () => {},
                    () => 'authenticated',
                )
                try {
                    await awaitBoundedOrThrow(view1.api.unreadCount.value.refetch())
                    mode1 = 'retry-err'
                    await awaitBoundedOrThrow(view1.api.unreadCount.value.refetch())
                    const afterRetry = view1.api.unreadCount.value
                    observe('retry', {
                        suppressed: afterRetry.error === null,
                        error: readErrorTag(afterRetry.error),
                        dataCount: afterRetry.data?.count ?? null,
                        isPending: afterRetry.isPending,
                        isRefetching: afterRetry.isRefetching,
                    })

                    mode1 = 'seed'
                    await awaitBoundedOrThrow(view1.api.unreadCount.value.refetch())
                    const seededRef = view1.api.unreadCount.value.data
                    mode1 = 'next-count'
                    await awaitBoundedOrThrow(view1.api.unreadCount.value.refetch())
                    observe('stable-unmounted', {
                        preservedDataRef: view1.api.unreadCount.value.data === seededRef,
                        count: view1.api.unreadCount.value.data?.count ?? null,
                    })
                } finally {
                    view1.api.dispose()
                    cleanStores(signal1, epoch1, view1.api.notifications, view1.api.unreadCount)
                }

                // 2. Mounted equality gate and unmount cleanup.
                if (h.checkEqualityTransitions) {
                    const signal2 = atom(false)
                    const epoch2 = atom(0)
                    let stepMode: 'idle' | 'req-only' | 'data-1' | 'data-2' | 'err-a' | 'err-b' = 'idle'
                    const errA = { status: 503 }
                    const errB = { status: 500 }
                    const fetch2 = (async (_path: string, opts?: RetryFetchOpts) => {
                        if (stepMode === 'req-only') {
                            opts?.onRequest?.()
                            return
                        }
                        if (stepMode === 'data-1') {
                            opts?.onSuccess?.({ data: { count: 1 } })
                            return
                        }
                        if (stepMode === 'data-2') {
                            opts?.onSuccess?.({ data: { count: 2 } })
                            return
                        }
                        if (stepMode === 'err-a') {
                            opts?.onError?.({ error: errA })
                            return
                        }
                        if (stepMode === 'err-b') {
                            opts?.onError?.({ error: errB })
                        }
                    }) as unknown as ClientFetch
                    const view2 = createNotificationQuery(
                        fetch2,
                        signal2,
                        epoch2,
                        {},
                        () => {},
                        () => 'unauthenticated',
                    )
                    let unsub: (() => void) | undefined
                    try {
                        let emits = 0
                        unsub = view2.api.unreadCount.listen(() => {
                            emits++
                        })
                        await Promise.resolve()
                        await Promise.resolve()

                        // Identical settled state while mounted -> aborted by withEquality.
                        emits = 0
                        const objBeforeClear = view2.api.unreadCount.value
                        view2.clear()
                        const clearNoopEmits = emits
                        const clearNoopSameStateObj = view2.api.unreadCount.value === objBeforeClear

                        // Only isPending changes (false -> true).
                        emits = 0
                        view2.reset()
                        const pendingChangeEmits = emits

                        // Authenticate and seed data = { count: 1 } with isPending=false, isRefetching=false.
                        view2.bindAuth(() => 'authenticated')
                        stepMode = 'data-1'
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())

                        // Only isRefetching changes (false -> true via onRequest without completing).
                        emits = 0
                        stepMode = 'req-only'
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())
                        const refetchingChangeEmits = emits

                        // Re-seed data = { count: 1 } cleanly, then refetch identical JSON without onRequest.
                        stepMode = 'data-1'
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())
                        const stableRef = view2.api.unreadCount.value.data
                        emits = 0
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())
                        const sameDataStableRef = view2.api.unreadCount.value.data === stableRef
                        const sameDataEmits = emits

                        // Only data changes ({ count: 1 } -> { count: 2 }).
                        emits = 0
                        stepMode = 'data-2'
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())
                        const dataChangeEmits = emits

                        // Error identical reference vs changed error reference (only error changes).
                        stepMode = 'err-a'
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())
                        emits = 0
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())
                        const sameErrorEmits = emits
                        emits = 0
                        stepMode = 'err-b'
                        await awaitBoundedOrThrow(view2.api.unreadCount.value.refetch())
                        const errorChangeEmits = emits

                        // Unmount -> unlistenEquality() runs, so identical clear() replaces the state object.
                        unsub()
                        unsub = undefined
                        vi.advanceTimersByTime(1100)
                        view2.clear()
                        const unmountedObjBefore = view2.api.unreadCount.value
                        view2.clear()
                        const unmountedSetReplacedObj = view2.api.unreadCount.value !== unmountedObjBefore

                        observe('equality', {
                            clearNoopEmits,
                            clearNoopSameStateObj,
                            pendingChangeEmits,
                            refetchingChangeEmits,
                            sameDataStableRef,
                            sameDataEmits,
                            dataChangeEmits,
                            sameErrorEmits,
                            errorChangeEmits,
                            unmountedSetReplacedObj,
                        })
                    } finally {
                        unsub?.()
                        view2.api.dispose()
                        cleanStores(signal2, epoch2, view2.api.notifications, view2.api.unreadCount)
                    }
                }

                // 3. Dispose racing with resetPage() during pending beforeRefetch sync.
                if (h.disposeDuringResetSync) {
                    const signal3 = atom(false)
                    const epoch3 = atom(0)
                    let fetchesAfterDispose = 0
                    let resolveSync: ((value: boolean) => void) | undefined
                    const syncPromise = new Promise<boolean>((resolve) => {
                        resolveSync = resolve
                    })
                    const fetch3 = (async () => {
                        fetchesAfterDispose++
                    }) as unknown as ClientFetch
                    const view3 = createNotificationQuery(
                        fetch3,
                        signal3,
                        epoch3,
                        {},
                        () => {},
                        () => 'authenticated',
                        () => syncPromise,
                    )
                    try {
                        const pendingReset = view3.api.resetPage()
                        view3.api.dispose()
                        const listPendingAfterDispose = view3.api.notifications.value.isPending
                        const countPendingAfterDispose = view3.api.unreadCount.value.isPending
                        resolveSync!(true)
                        await awaitBoundedOrThrow(pendingReset)
                        observe('reset-dispose', {
                            listPendingAfterDispose,
                            countPendingAfterDispose,
                            listPendingAfterResolve: view3.api.notifications.value.isPending,
                            countPendingAfterResolve: view3.api.unreadCount.value.isPending,
                            fetchesAfterDispose,
                        })
                    } finally {
                        view3.api.dispose()
                        cleanStores(signal3, epoch3, view3.api.notifications, view3.api.unreadCount)
                    }
                }
            } catch (error) {
                observe('crash', toOutcome(error))
            }
        })
    },
    check: (_history, observations, expected) =>
        compareTrace('client-query/retry-equality-and-reset-dispose', observations, expected),
    calibrations: [
        {
            name: 'expose-intermediate-retry-error-bug',
            law: 'client-query/retry-equality-and-reset-dispose',
            history: { constructed: 'retry-suppressed-equality-and-reset-dispose' },
            corrupt: (trace) =>
                replaceAt(trace, 'retry', (v) =>
                    typeof v === 'object' && v !== null ? { ...(v as Record<string, unknown>), suppressed: false } : v,
                ),
        },
        {
            name: 'reset-page-resurrect-pending-after-dispose-bug',
            law: 'client-query/retry-equality-and-reset-dispose',
            history: { constructed: 'retry-suppressed-equality-and-reset-dispose' },
            corrupt: (trace) =>
                replaceAt(trace, 'reset-dispose', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...(v as Record<string, unknown>), listPendingAfterResolve: true }
                        : v,
                ),
        },
    ],
})

type SessionStatusState =
    | 'pending'
    | 'refetching'
    | 'error'
    | 'signed-out'
    | 'err-null'
    | 'undefined-atom'
    | 'missing-user'
    | 'refetch-to-u2'

type ClientCmd =
    | { readonly kind: 'mount-default' }
    | { readonly kind: 'unmount-default' }
    | { readonly kind: 'set-session-status'; readonly state: SessionStatusState }
    | {
          readonly kind: 'set-session-user'
          readonly userId: 'u1' | 'u2'
          readonly sessionId: string
          readonly hasSessionId: boolean
          readonly withError: boolean
      }
    | { readonly kind: 'session-signal' }
    | { readonly kind: 'refetch-default'; readonly nextType: string | null }
    | { readonly kind: 'create-view'; readonly type: string }
    | { readonly kind: 'refetch-view' }
    | { readonly kind: 'dispose-view' }
    | { readonly kind: 'concurrent-stale-refetch' }

type RefreshOutcomeKind = 'same-user-new-sid' | 'signed-out' | 'fail-closed' | 'fail-with-u2'

interface ClientSessionHistory {
    readonly env: EnvKind
    readonly useDefaultQuery: boolean
    readonly refreshOutcome: RefreshOutcomeKind
    readonly commands: readonly ClientCmd[]
}

const clientCmdArb: Arbitrary<ClientCmd> = weighted(
    [2, fc.record({ kind: fc.constant('mount-default' as const) })],
    [2, fc.record({ kind: fc.constant('unmount-default' as const) })],
    [
        2,
        fc.record({
            kind: fc.constant('set-session-status' as const),
            state: fc.constantFrom<SessionStatusState>(
                'pending',
                'refetching',
                'error',
                'signed-out',
                'err-null',
                'undefined-atom',
                'missing-user',
                'refetch-to-u2',
            ),
        }),
    ],
    [
        3,
        fc.record({
            kind: fc.constant('set-session-user' as const),
            userId: fc.constantFrom<'u1' | 'u2'>('u1', 'u2'),
            sessionId: fc.constantFrom('s1', 's2'),
            hasSessionId: fc.boolean(),
            withError: fc.boolean(),
        }),
    ],
    [2, fc.record({ kind: fc.constant('session-signal' as const) })],
    [
        2,
        fc.record({
            kind: fc.constant('refetch-default' as const),
            nextType: fc.constantFrom<string | null>(null, 'override'),
        }),
    ],
    [1, fc.record({ kind: fc.constant('create-view' as const), type: fc.constantFrom('v1', 'v2') })],
    [1, fc.record({ kind: fc.constant('refetch-view' as const) })],
    [1, fc.record({ kind: fc.constant('dispose-view' as const) })],
    [1, fc.record({ kind: fc.constant('concurrent-stale-refetch' as const) })],
)

const clientSessionArb: Arbitrary<ClientSessionHistory> = fc.record({
    env: fc.constantFrom<EnvKind>('browser', 'ssr'),
    useDefaultQuery: fc.boolean(),
    refreshOutcome: fc.constantFrom<RefreshOutcomeKind>(
        'same-user-new-sid',
        'signed-out',
        'fail-closed',
        'fail-with-u2',
    ),
    commands: fc.array(clientCmdArb, { minLength: 1, maxLength: 12 }),
})

const CLIENT_STATES = [
    'atom-listeners',
    'same-user-new-session-reset',
    'signout-restores-default',
    'unmounted-stale-sync-ok',
    'unmounted-stale-fail-closed',
    'ssr-skips-mount-listener',
    'custom-view-pruned',
] as const

type ClientState = (typeof CLIENT_STATES)[number]

function reachClientSession(h: ClientSessionHistory): readonly ClientState[] {
    const out = new Set<ClientState>(['atom-listeners'])
    if (h.env === 'ssr') out.add('ssr-skips-mount-listener')

    let stale = false
    let prevKey: string | null = null
    let lastUserId: string | null = null
    let hasView = false

    for (const cmd of h.commands) {
        if (cmd.kind === 'session-signal') {
            stale = true
        } else if (cmd.kind === 'set-session-status') {
            if (cmd.state === 'signed-out' || cmd.state === 'missing-user') {
                stale = false
                if (prevKey !== null) out.add('signout-restores-default')
                prevKey = null
                lastUserId = null
            } else if (cmd.state === 'err-null') {
                stale = false
            }
        } else if (cmd.kind === 'set-session-user') {
            if (!cmd.withError) {
                stale = false
                const nextKey = `${cmd.userId}\0${cmd.hasSessionId ? cmd.sessionId : ''}`
                if (prevKey !== null && lastUserId === cmd.userId && prevKey !== nextKey) {
                    out.add('same-user-new-session-reset')
                }
                prevKey = nextKey
                lastUserId = cmd.userId
            }
        } else if (
            cmd.kind === 'refetch-default' ||
            cmd.kind === 'refetch-view' ||
            cmd.kind === 'concurrent-stale-refetch'
        ) {
            if (stale) {
                if (h.refreshOutcome === 'fail-closed' || h.refreshOutcome === 'fail-with-u2') {
                    out.add('unmounted-stale-fail-closed')
                } else {
                    out.add('unmounted-stale-sync-ok')
                    stale = false
                    if (h.refreshOutcome === 'signed-out') {
                        if (prevKey !== null) out.add('signout-restores-default')
                        prevKey = null
                        lastUserId = null
                    } else if (prevKey !== null && lastUserId === 'u1') {
                        out.add('same-user-new-session-reset')
                    }
                }
            }
        } else if (cmd.kind === 'create-view') {
            hasView = true
        } else if (cmd.kind === 'dispose-view' && hasView) {
            out.add('custom-view-pruned')
            hasView = false
        }
    }
    return [...out]
}

interface SessionSpecState {
    signalMounted: boolean
    refreshingSession: boolean
    staleUnmountedSession: boolean
    cachedAuthKey: string | null | undefined
    lastSessionKey: string | null
    currentSessionKey: string | null
    atomUndefined: boolean
    pendingState: boolean
    refetchingState: boolean
    errorState: boolean
    epoch: number
    defaultType: string | null
    defaultPending: boolean
    defaultHasData: boolean
    customPending: boolean | null
    customHasData: boolean | null
    viewExists: boolean
    viewCount: number
    fetchCount: number
    sessionRefetches: number
}

const EXPECTED_MUTATION_PATHS = new Set([
    '/notification/set-read',
    '/notification/set-archived',
    '/notification/set-read-many',
    '/notification/set-archived-many',
    '/notification/delete',
    '/notification/delete-many',
])

function modelClientSession(h: ClientSessionHistory): readonly Entry[] {
    const paths = [
        '/notification/set-read',
        '/notification/set-archived',
        '/notification/set-read-many',
        '/notification/set-archived-many',
        '/notification/delete',
        '/notification/delete-many',
        '/notification/list',
        '/notification/unread-count',
        '/notification/send',
        '/sign-in/email',
        '',
    ]
    const listenerReport = Object.fromEntries(paths.map((p) => [p, EXPECTED_MUTATION_PATHS.has(p)]))
    const entries: Entry[] = [
        [
            'pluginMeta',
            {
                id: 'notification',
                hasInferServerPlugin: true,
                fetchPlugins: ['notification-transport'],
                initialSignal: false,
                hasUnreadAtom: true,
            },
        ],
        ['listeners', listenerReport],
    ]

    const baseDefaultType: string | null = h.useDefaultQuery ? 'default-type' : null
    const m: SessionSpecState = {
        signalMounted: false,
        refreshingSession: false,
        staleUnmountedSession: false,
        cachedAuthKey: undefined,
        lastSessionKey: null,
        currentSessionKey: null,
        atomUndefined: false,
        pendingState: true,
        refetchingState: false,
        errorState: false,
        epoch: 0,
        defaultType: baseDefaultType,
        defaultPending: true,
        defaultHasData: false,
        customPending: null,
        customHasData: null,
        viewExists: false,
        viewCount: 1,
        fetchCount: 0,
        sessionRefetches: 0,
    }

    const activeAuth = (): string | null | undefined => {
        if (m.atomUndefined || m.pendingState || m.refreshingSession || m.staleUnmountedSession) return undefined
        return m.currentSessionKey
    }

    const snapshotStep = () => ({
        epoch: m.epoch,
        defaultType: m.defaultType,
        defaultPending: m.defaultPending,
        defaultHasData: m.defaultHasData,
        customHasData: m.customHasData,
        fetches: m.fetchCount,
        views: m.viewCount,
        sessionRefetches: m.sessionRefetches,
    })

    const replaceDefaultQuery = () => {
        m.defaultType = baseDefaultType
        m.defaultHasData = false
        m.defaultPending = activeAuth() !== null
    }
    const resetViews = () => {
        m.epoch++
        const pend = activeAuth() !== null
        m.defaultPending = pend
        m.defaultHasData = false
        if (m.viewExists) {
            m.customPending = pend
            m.customHasData = false
        }
    }
    const clearViews = () => {
        m.epoch++
        m.defaultPending = false
        m.defaultHasData = false
        if (m.viewExists) {
            m.customPending = false
            m.customHasData = false
        }
    }
    const syncCachedAuth = () => {
        const activeKey = activeAuth()
        if (activeKey === undefined || activeKey === m.cachedAuthKey) return
        const switched = m.cachedAuthKey !== undefined
        m.cachedAuthKey = activeKey
        if (activeKey === null) {
            if (m.lastSessionKey !== null) {
                m.lastSessionKey = null
                replaceDefaultQuery()
            }
            if (switched) clearViews()
            return
        }
        if (m.lastSessionKey !== null && m.lastSessionKey !== activeKey) {
            replaceDefaultQuery()
        }
        m.lastSessionKey = activeKey
        if (switched) resetViews()
    }

    let listeners = 0

    const applyRawSession = (
        opts:
            | { readonly kind: 'status'; readonly state: SessionStatusState }
            | {
                  readonly kind: 'user'
                  readonly userId: 'u1' | 'u2'
                  readonly sessionId: string
                  readonly hasSessionId: boolean
                  readonly withError: boolean
              },
    ) => {
        if (opts.kind === 'status') {
            m.atomUndefined = opts.state === 'undefined-atom'
            m.pendingState = opts.state === 'pending'
            m.refetchingState = opts.state === 'refetching' || opts.state === 'refetch-to-u2'
            m.errorState = opts.state === 'error' || opts.state === 'err-null'
            if (opts.state === 'signed-out' || opts.state === 'err-null' || opts.state === 'missing-user') {
                m.currentSessionKey = null
            } else if (opts.state === 'undefined-atom') {
                m.currentSessionKey = null
            } else if (opts.state === 'refetch-to-u2') {
                m.currentSessionKey = 'u2\0s-r2'
            }
        } else {
            m.atomUndefined = false
            m.pendingState = false
            m.refetchingState = false
            m.errorState = opts.withError
            m.currentSessionKey = `${opts.userId}\0${opts.hasSessionId ? opts.sessionId : ''}`
        }

        const nextKey = m.atomUndefined ? null : m.currentSessionKey
        const skipOnSet = m.atomUndefined || m.pendingState || m.refetchingState || m.errorState

        if (!skipOnSet) {
            m.staleUnmountedSession = false
            if (!m.signalMounted) {
                if (nextKey === null) {
                    if (m.lastSessionKey !== null) {
                        m.lastSessionKey = null
                        replaceDefaultQuery()
                    }
                    if (m.cachedAuthKey !== null) {
                        m.cachedAuthKey = null
                        clearViews()
                    }
                } else {
                    if (m.lastSessionKey !== null && m.lastSessionKey !== nextKey) {
                        m.lastSessionKey = nextKey
                        replaceDefaultQuery()
                    }
                    if (m.cachedAuthKey !== undefined && nextKey !== m.cachedAuthKey) {
                        m.cachedAuthKey = undefined
                        resetViews()
                    }
                }
            }
        }

        if (m.signalMounted) {
            if (
                m.atomUndefined ||
                m.pendingState ||
                m.staleUnmountedSession ||
                (m.refreshingSession && m.refetchingState)
            ) {
                return
            }
            const wasRefreshing = m.refreshingSession
            m.refreshingSession = false
            if (nextKey === null) {
                if (m.cachedAuthKey !== null || wasRefreshing) {
                    if (m.lastSessionKey !== null) {
                        m.lastSessionKey = null
                        replaceDefaultQuery()
                    }
                    m.cachedAuthKey = null
                    clearViews()
                }
                return
            }
            if (nextKey !== m.cachedAuthKey || wasRefreshing) {
                const switched = m.cachedAuthKey !== undefined || wasRefreshing
                if (m.lastSessionKey !== null && m.lastSessionKey !== nextKey) {
                    replaceDefaultQuery()
                }
                m.lastSessionKey = nextKey
                m.cachedAuthKey = nextKey
                if (switched) resetViews()
                if (listeners > 0 && h.env === 'browser') {
                    m.fetchCount++
                    m.defaultPending = false
                    m.defaultHasData = true
                }
            }
        }
    }

    const runSyncBeforeRefetch = (): boolean => {
        if (!m.staleUnmountedSession) {
            syncCachedAuth()
            return true
        }
        if (m.atomUndefined) {
            syncCachedAuth()
            return !m.staleUnmountedSession
        }
        m.sessionRefetches++
        if (h.refreshOutcome === 'fail-closed') {
            applyRawSession({ kind: 'status', state: 'error' })
            syncCachedAuth()
            return !m.staleUnmountedSession
        }
        if (h.refreshOutcome === 'fail-with-u2') {
            applyRawSession({
                kind: 'user',
                userId: 'u2',
                sessionId: 's-u2',
                hasSessionId: true,
                withError: true,
            })
            syncCachedAuth()
            return !m.staleUnmountedSession
        }
        if (h.refreshOutcome === 'signed-out') {
            applyRawSession({ kind: 'status', state: 'signed-out' })
        } else {
            applyRawSession({
                kind: 'user',
                userId: 'u1',
                sessionId: 's-refreshed',
                hasSessionId: true,
                withError: false,
            })
        }
        syncCachedAuth()
        return !m.staleUnmountedSession
    }

    for (const [index, cmd] of h.commands.entries()) {
        if (cmd.kind === 'mount-default') {
            listeners++
            if (h.env === 'browser' && !m.signalMounted) {
                m.signalMounted = true
                if (m.staleUnmountedSession) m.refreshingSession = true
                if (
                    !m.atomUndefined &&
                    !m.pendingState &&
                    !m.staleUnmountedSession &&
                    !(m.refreshingSession && m.refetchingState)
                ) {
                    const wasRefreshing = m.refreshingSession
                    m.refreshingSession = false
                    const nextKey = m.currentSessionKey
                    if (nextKey === null) {
                        if (m.cachedAuthKey !== null || wasRefreshing) {
                            if (m.lastSessionKey !== null) {
                                m.lastSessionKey = null
                                replaceDefaultQuery()
                            }
                            m.cachedAuthKey = null
                            clearViews()
                        }
                    } else if (nextKey !== m.cachedAuthKey || wasRefreshing) {
                        const switched = m.cachedAuthKey !== undefined || wasRefreshing
                        if (m.lastSessionKey !== null && m.lastSessionKey !== nextKey) {
                            replaceDefaultQuery()
                        }
                        m.lastSessionKey = nextKey
                        m.cachedAuthKey = nextKey
                        if (switched) resetViews()
                    }
                }
                const key = activeAuth()
                if (key === null) {
                    m.defaultPending = false
                    m.defaultHasData = false
                } else if (key !== undefined) {
                    m.fetchCount++
                    m.defaultPending = false
                    m.defaultHasData = true
                }
            }
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'unmount-default') {
            if (listeners > 0) listeners--
            if (h.env === 'browser' && listeners === 0 && m.signalMounted) {
                m.signalMounted = false
                m.refreshingSession = false
            }
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'set-session-status') {
            applyRawSession({ kind: 'status', state: cmd.state })
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'set-session-user') {
            applyRawSession({
                kind: 'user',
                userId: cmd.userId,
                sessionId: cmd.sessionId,
                hasSessionId: cmd.hasSessionId,
                withError: cmd.withError,
            })
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'session-signal') {
            if (m.signalMounted) m.refreshingSession = true
            else m.staleUnmountedSession = true
            m.cachedAuthKey = undefined
            resetViews()
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'refetch-default') {
            const ok = runSyncBeforeRefetch()
            if (ok) {
                if (cmd.nextType) {
                    m.defaultType = cmd.nextType
                    m.defaultPending = activeAuth() !== null
                    m.defaultHasData = false
                }
                if (activeAuth() === null) {
                    m.defaultPending = false
                    m.defaultHasData = false
                } else {
                    m.fetchCount++
                    m.defaultPending = false
                    m.defaultHasData = true
                }
            }
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'create-view') {
            if (!m.viewExists) {
                m.viewExists = true
                m.viewCount++
                m.customPending = activeAuth() !== null
                m.customHasData = false
            }
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'refetch-view') {
            if (m.viewExists) {
                const ok = runSyncBeforeRefetch()
                if (ok) {
                    if (activeAuth() === null) {
                        m.customPending = false
                        m.customHasData = false
                    } else {
                        m.fetchCount++
                        m.customPending = false
                        m.customHasData = true
                    }
                }
            }
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'dispose-view') {
            if (m.viewExists) {
                m.viewExists = false
                m.viewCount--
                m.customPending = null
                m.customHasData = null
            }
            entries.push([`step-${index}`, snapshotStep()])
            continue
        }
        if (cmd.kind === 'concurrent-stale-refetch') {
            const ok = runSyncBeforeRefetch()
            if (ok) {
                if (activeAuth() === null) {
                    m.defaultPending = false
                    m.defaultHasData = false
                } else {
                    m.fetchCount += 2
                    m.defaultPending = false
                    m.defaultHasData = true
                }
            }
            entries.push([`step-${index}`, snapshotStep()])
        }
    }
    return entries
}

oracleProperty<ClientSessionHistory, readonly Entry[]>({
    id: 'client/session-and-atoms',
    owns: ['packages/better-notif/src/client.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every environment, session state sequence (including same-user new sessionId, error/undefined atoms, and sign-out), mounted/unmounted $sessionSignal trigger, 2-hop unmount cleanup, defaultQuery override, and custom query view, notificationClient detects composite user+session switches, coalesces stale unmounted session refreshes fail-closed before mutating defaultQuery, prunes disposed views, and exposes notification atoms and 6 mutation atomListeners.',
        authority: 'packages/better-notif/src/client.ts and test/client/state.test.ts.',
        limits: 'Uses nanostores atoms mirroring Better Auth vanilla store semantics; framework hooks are tested in test/client/state.test.ts.',
    },
    histories: {
        arbitrary: clientSessionArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: CLIENT_STATES,
        constructed: [
            {
                name: 'same-user-new-session',
                enters: ['atom-listeners', 'same-user-new-session-reset', 'signout-restores-default'],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'same-user-new-sid',
                    commands: [
                        { kind: 'mount-default' },
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'refetch-default', nextType: 'override' },
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's2',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'refetch-default', nextType: 'override' },
                        { kind: 'set-session-status', state: 'signed-out' },
                    ],
                }),
            },
            {
                name: 'unmounted-switch-and-signout',
                enters: ['atom-listeners', 'signout-restores-default'],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'same-user-new-sid',
                    commands: [
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'refetch-default', nextType: 'override' },
                        {
                            kind: 'set-session-user',
                            userId: 'u2',
                            sessionId: 's2',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'refetch-default', nextType: null },
                        { kind: 'set-session-status', state: 'signed-out' },
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'mount-default' },
                    ],
                }),
            },
            {
                name: 'unmounted-error-sync',
                enters: ['atom-listeners', 'unmounted-stale-fail-closed'],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'fail-with-u2',
                    commands: [
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'refetch-default', nextType: 'override' },
                        { kind: 'set-session-status', state: 'err-null' },
                        { kind: 'refetch-default', nextType: null },
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'refetch-default', nextType: 'override' },
                        { kind: 'set-session-status', state: 'refetch-to-u2' },
                        { kind: 'refetch-default', nextType: null },
                        { kind: 'set-session-status', state: 'missing-user' },
                        { kind: 'session-signal' },
                        { kind: 'refetch-default', nextType: null },
                    ],
                }),
            },
            {
                name: 'stale-remount-refreshing',
                enters: ['atom-listeners', 'same-user-new-session-reset'],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'same-user-new-sid',
                    commands: [
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'session-signal' },
                        { kind: 'mount-default' },
                        { kind: 'set-session-status', state: 'refetching' },
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's2',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'unmount-default' },
                        {
                            kind: 'set-session-user',
                            userId: 'u2',
                            sessionId: 's1',
                            hasSessionId: false,
                            withError: false,
                        },
                    ],
                }),
            },
            {
                name: 'unmounted-stale-fail-closed',
                enters: ['atom-listeners', 'unmounted-stale-fail-closed'],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'fail-closed',
                    commands: [
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'session-signal' },
                        { kind: 'refetch-default', nextType: 'override' },
                    ],
                }),
            },
            {
                name: 'unmounted-stale-concurrent-sync',
                enters: [
                    'atom-listeners',
                    'unmounted-stale-sync-ok',
                    'same-user-new-session-reset',
                    'custom-view-pruned',
                ],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'same-user-new-sid',
                    commands: [
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'create-view', type: 'v1' },
                        { kind: 'refetch-view' },
                        { kind: 'session-signal' },
                        { kind: 'concurrent-stale-refetch' },
                        {
                            kind: 'set-session-user',
                            userId: 'u2',
                            sessionId: 's2',
                            hasSessionId: false,
                            withError: false,
                        },
                        { kind: 'dispose-view' },
                    ],
                }),
            },
            {
                name: 'ssr-custom-view',
                enters: ['atom-listeners', 'ssr-skips-mount-listener'],
                build: (): ClientSessionHistory => ({
                    env: 'ssr',
                    useDefaultQuery: false,
                    refreshOutcome: 'signed-out',
                    commands: [
                        { kind: 'mount-default' },
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'session-signal' },
                        { kind: 'refetch-default', nextType: 'override' },
                        { kind: 'session-signal' },
                        { kind: 'set-session-status', state: 'undefined-atom' },
                        { kind: 'refetch-default', nextType: null },
                    ],
                }),
            },
            {
                name: 'unmounted-sync-clears-sibling',
                enters: ['atom-listeners', 'custom-view-pruned'],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'signed-out',
                    commands: [
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: true,
                            withError: false,
                        },
                        { kind: 'refetch-default', nextType: 'override' },
                        { kind: 'create-view', type: 'v1' },
                        { kind: 'set-session-status', state: 'err-null' },
                        { kind: 'refetch-view' },
                        { kind: 'dispose-view' },
                    ],
                }),
            },
            {
                name: 'unmounted-onset-after-err-null',
                enters: ['atom-listeners', 'signout-restores-default'],
                build: (): ClientSessionHistory => ({
                    env: 'browser',
                    useDefaultQuery: true,
                    refreshOutcome: 'same-user-new-sid',
                    commands: [
                        { kind: 'mount-default' },
                        {
                            kind: 'set-session-user',
                            userId: 'u1',
                            sessionId: 's1',
                            hasSessionId: false,
                            withError: false,
                        },
                        { kind: 'unmount-default' },
                        { kind: 'set-session-status', state: 'err-null' },
                        { kind: 'session-signal' },
                        {
                            kind: 'set-session-user',
                            userId: 'u2',
                            sessionId: 's1',
                            hasSessionId: false,
                            withError: false,
                        },
                        { kind: 'set-session-status', state: 'signed-out' },
                        { kind: 'refetch-default', nextType: null },
                    ],
                }),
            },
        ],
    },
    reached: reachClientSession,
    model: modelClientSession,
    driver: async (h, observe) => {
        await withWindow(h.env, async () => {
            interface SessionPayload {
                user?: { id?: string | null } | null
                session?: { id?: string | null } | null
            }
            interface SessionState {
                data: SessionPayload | null
                error: Error | null
                isPending: boolean
                isRefetching: boolean
                refetch: () => Promise<void>
            }

            let fetchCalls = 0
            let sessionRefetchCalls = 0
            let sessionValueSnapshot: SessionState | undefined = {
                data: null,
                error: null,
                isPending: true,
                isRefetching: false,
                refetch: async () => {},
            }

            const sessionAtom: WritableAtom<SessionState | undefined> = atom<SessionState | undefined>(
                sessionValueSnapshot,
            )
            const sessionSignalAtom = atom(false)

            const setSession = (next: SessionState | undefined) => {
                sessionValueSnapshot = next
                sessionAtom.set(next)
            }

            const sessionRefetch: SessionState['refetch'] = async () => {
                sessionRefetchCalls++
                if (h.refreshOutcome === 'fail-closed') {
                    setSession({
                        data: sessionValueSnapshot?.data ?? null,
                        error: new Error('fail'),
                        isPending: false,
                        isRefetching: false,
                        refetch: sessionRefetch,
                    })
                    throw new Error('session-refresh-failed')
                }
                if (h.refreshOutcome === 'fail-with-u2') {
                    setSession({
                        data: { user: { id: 'u2' }, session: { id: 's-u2' } },
                        error: new Error('fail-u2'),
                        isPending: false,
                        isRefetching: false,
                        refetch: sessionRefetch,
                    })
                    return
                }
                if (h.refreshOutcome === 'signed-out') {
                    setSession({
                        data: null,
                        error: null,
                        isPending: false,
                        isRefetching: false,
                        refetch: sessionRefetch,
                    })
                    return
                }
                setSession({
                    data: { user: { id: 'u1' }, session: { id: 's-refreshed' } },
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    refetch: sessionRefetch,
                })
            }
            sessionValueSnapshot = { ...sessionValueSnapshot, refetch: sessionRefetch }
            sessionAtom.set(sessionValueSnapshot)

            const $fetch = (async (
                path: string,
                opts?: {
                    query?: Record<string, unknown>
                    onRequest?: () => void
                    onSuccess?: (ev: { data: unknown }) => void
                },
            ) => {
                opts?.onRequest?.()
                if (path === '/notification/list') {
                    fetchCalls++
                    opts?.onSuccess?.({
                        data: {
                            notifications: [{ id: 'item', type: opts.query?.type ?? null }],
                            total: 1,
                            hasMore: false,
                            nextCursor: null,
                        },
                    })
                    return
                }
                opts?.onSuccess?.({ data: { count: 1 } })
            }) as unknown as ClientFetch

            const paths = [
                '/notification/set-read',
                '/notification/set-archived',
                '/notification/set-read-many',
                '/notification/set-archived-many',
                '/notification/delete',
                '/notification/delete-many',
                '/notification/list',
                '/notification/unread-count',
                '/notification/send',
                '/sign-in/email',
                '',
            ]
            const unsubs: (() => void)[] = []
            let customView:
                | ReturnType<
                      ReturnType<
                          NonNullable<ReturnType<typeof notificationClient>['getActions']>
                      >['notification']['createQuery']
                  >
                | undefined
            let storesToClean: WritableAtom<unknown>[] = [sessionAtom, sessionSignalAtom]

            try {
                const plugin = h.useDefaultQuery
                    ? notificationClient({ defaultQuery: { type: 'default-type' } })
                    : notificationClient()
                if (!plugin.getAtoms || !plugin.getActions) throw new Error('missing plugin hooks')
                const atoms = plugin.getAtoms($fetch)
                const epochAtom = atoms.$notificationEpoch
                const defaultNotifications = atoms.notifications
                const unreadAtom = atoms.unreadNotificationCount
                const defaultViewAtom = atoms.$notificationDefault as WritableAtom<{
                    api: { key: string; unreadCount: unknown }
                }>
                const viewsAtom = atoms.$notificationViews as WritableAtom<Set<unknown>>
                const signalAtom = atoms.$notificationSignal
                storesToClean.push(epochAtom, defaultNotifications, unreadAtom, signalAtom)

                observe('pluginMeta', {
                    id: plugin.id,
                    hasInferServerPlugin: Object.hasOwn(plugin, '$InferServerPlugin'),
                    fetchPlugins: plugin.fetchPlugins?.map((p) => p.id) ?? [],
                    initialSignal: signalAtom.get(),
                    hasUnreadAtom: unreadAtom === defaultViewAtom.get().api.unreadCount,
                })
                observe(
                    'listeners',
                    Object.fromEntries(
                        paths.map((p) => [
                            p,
                            plugin.atomListeners?.some((l) => l.signal === '$notificationSignal' && l.matcher(p)) ??
                                false,
                        ]),
                    ),
                )

                const allAtoms: Record<string, WritableAtom<unknown>> = {
                    ...atoms,
                    session: sessionAtom,
                    $sessionSignal: sessionSignalAtom,
                }
                const store = {
                    atoms: allAtoms,
                    notify: (signalName: string) => {
                        const target = allAtoms[signalName] as WritableAtom<boolean> | undefined
                        if (target) target.set(!target.get())
                    },
                    listen: (signalName: string, cb: (value: unknown) => void) => {
                        const target = allAtoms[signalName]
                        if (target) target.subscribe(cb)
                    },
                }
                const actions = plugin.getActions($fetch, store)

                const readStepState = () => ({
                    epoch: epochAtom.get(),
                    defaultType: (JSON.parse(defaultViewAtom.get().api.key) as { type?: string }).type ?? null,
                    defaultPending: defaultNotifications.value.isPending,
                    defaultHasData: defaultNotifications.value.data !== null,
                    customHasData: customView ? customView.notifications.value.data !== null : null,
                    fetches: fetchCalls,
                    views: viewsAtom.get().size,
                    sessionRefetches: sessionRefetchCalls,
                })

                for (const [index, cmd] of h.commands.entries()) {
                    if (cmd.kind === 'mount-default') {
                        const unsubList = defaultNotifications.listen(() => {})
                        const unsubSignal = signalAtom.listen(() => {})
                        unsubs.push(() => {
                            unsubList()
                            unsubSignal()
                        })
                        await Promise.resolve()
                        await Promise.resolve()
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'unmount-default') {
                        const u = unsubs.pop()
                        if (u) {
                            u()
                            // Two nanostore unmount cleanup delays: notifications -> $notificationSignal.
                            vi.advanceTimersByTime(2200)
                        }
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'set-session-status') {
                        if (cmd.state === 'undefined-atom') {
                            setSession(undefined)
                        } else if (cmd.state === 'missing-user') {
                            setSession({
                                data: {},
                                error: null,
                                isPending: false,
                                isRefetching: false,
                                refetch: sessionRefetch,
                            })
                        } else if (cmd.state === 'refetch-to-u2') {
                            setSession({
                                data: { user: { id: 'u2' }, session: { id: 's-r2' } },
                                error: null,
                                isPending: false,
                                isRefetching: true,
                                refetch: sessionRefetch,
                            })
                        } else {
                            setSession({
                                data:
                                    cmd.state === 'signed-out' || cmd.state === 'err-null'
                                        ? null
                                        : (sessionValueSnapshot?.data ?? null),
                                error: cmd.state === 'error' || cmd.state === 'err-null' ? new Error('err') : null,
                                isPending: cmd.state === 'pending',
                                isRefetching: cmd.state === 'refetching',
                                refetch: sessionRefetch,
                            })
                        }
                        await Promise.resolve()
                        await Promise.resolve()
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'set-session-user') {
                        setSession({
                            data: {
                                user: { id: cmd.userId },
                                ...(cmd.hasSessionId ? { session: { id: cmd.sessionId } } : {}),
                            },
                            error: cmd.withError ? new Error('stale-err') : null,
                            isPending: false,
                            isRefetching: false,
                            refetch: sessionRefetch,
                        })
                        await Promise.resolve()
                        await Promise.resolve()
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'session-signal') {
                        store.notify('$sessionSignal')
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'refetch-default') {
                        await awaitBoundedOrThrow(
                            actions.notification.refetch(cmd.nextType ? { type: cmd.nextType } : undefined),
                        )
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'create-view') {
                        if (!customView) customView = actions.notification.createQuery({ type: cmd.type })
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'refetch-view') {
                        if (customView) await awaitBoundedOrThrow(customView.refetch())
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'dispose-view') {
                        if (customView) {
                            customView.dispose()
                            customView = undefined
                        }
                        observe(`step-${index}`, readStepState())
                        continue
                    }
                    if (cmd.kind === 'concurrent-stale-refetch') {
                        await awaitBoundedOrThrow(
                            Promise.all([actions.notification.refetch(), actions.notification.refetch()]),
                        )
                        observe(`step-${index}`, readStepState())
                    }
                }
            } catch (error) {
                observe('crash', toOutcome(error))
            } finally {
                for (const u of unsubs) u()
                customView?.dispose()
                cleanStores(...storesToClean)
            }
        })
    },
    check: (_history, observations, expected) => compareTrace('client/session-and-atoms', observations, expected),
    calibrations: [
        {
            name: 'drop-same-user-session-id-switch',
            law: 'client/session-and-atoms',
            history: { constructed: 'same-user-new-session' },
            corrupt: (trace) =>
                replaceAt(trace, 'step-3', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...(v as Record<string, unknown>), defaultType: 'override' }
                        : v,
                ),
        },
        {
            name: 'apply-override-when-fail-closed',
            law: 'client/session-and-atoms',
            history: { constructed: 'unmounted-stale-fail-closed' },
            corrupt: (trace) =>
                replaceAt(trace, 'step-2', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...(v as Record<string, unknown>), defaultType: 'override' }
                        : v,
                ),
        },
    ],
})

interface TypesHistory {
    readonly schemaStatus: 'current' | 'legacy'
    readonly type: 'alert' | 'digest' | 'legacy' | 'toString' | 'unknown'
    readonly callForm: 'single-arg' | 'type-arg-alert' | 'type-arg-digest' | 'array-filter'
    readonly handlerMode: 'complete' | 'missing-digest' | 'undef-alert'
}

const typesArb: Arbitrary<TypesHistory> = fc.record({
    schemaStatus: fc.constantFrom<'current' | 'legacy'>('current', 'legacy'),
    type: fc.constantFrom<'alert' | 'digest' | 'legacy' | 'toString' | 'unknown'>(
        'alert',
        'digest',
        'legacy',
        'toString',
        'unknown',
    ),
    callForm: fc.constantFrom<'single-arg' | 'type-arg-alert' | 'type-arg-digest' | 'array-filter'>(
        'single-arg',
        'type-arg-alert',
        'type-arg-digest',
        'array-filter',
    ),
    handlerMode: fc.constantFrom<'complete' | 'missing-digest' | 'undef-alert'>(
        'complete',
        'missing-digest',
        'undef-alert',
    ),
})

const TYPE_STATES = ['guard-true', 'guard-false', 'match-own', 'match-legacy-fallback'] as const
type TypeState = (typeof TYPE_STATES)[number]

function reachTypes(h: TypesHistory): readonly TypeState[] {
    const guardTrue =
        h.schemaStatus === 'current' &&
        (h.callForm === 'single-arg' ||
            h.callForm === 'array-filter' ||
            (h.callForm === 'type-arg-alert' && h.type === 'alert') ||
            (h.callForm === 'type-arg-digest' && h.type === 'digest'))

    const ownHandler =
        h.schemaStatus === 'current' &&
        h.type !== 'legacy' &&
        ((h.type === 'alert' && h.handlerMode !== 'undef-alert') ||
            (h.type === 'digest' && h.handlerMode !== 'missing-digest'))

    return [guardTrue ? 'guard-true' : 'guard-false', ownHandler ? 'match-own' : 'match-legacy-fallback']
}

function modelTypes(h: TypesHistory): readonly Entry[] {
    const guard =
        h.schemaStatus === 'current' &&
        (h.callForm === 'single-arg' ||
            h.callForm === 'array-filter' ||
            (h.callForm === 'type-arg-alert' && h.type === 'alert') ||
            (h.callForm === 'type-arg-digest' && h.type === 'digest'))

    const matched =
        h.schemaStatus === 'current' && h.type === 'alert' && h.handlerMode !== 'undef-alert'
            ? `alert:${h.type}`
            : h.schemaStatus === 'current' && h.type === 'digest' && h.handlerMode !== 'missing-digest'
              ? `digest:${h.type}`
              : `legacy:${h.type}`

    return [
        ['guard', guard],
        ['matched', { returned: matched }],
    ]
}

oracleProperty<TypesHistory, readonly Entry[]>({
    id: 'types/narrowing-and-matching',
    owns: ['packages/better-notif/src/types.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every schemaStatus, notification type (including legacy and Object.prototype keys), guard call form (1-arg, 2-arg type literal, Array.filter), and handler table shape, isCurrentNotification checks schemaStatus and optional string type while matchNotification invokes own non-legacy handlers and routes everything else to handlers.legacy.',
        authority: 'packages/better-notif/src/types.ts and test/types.ts.',
        limits: 'Verifies runtime dispatch directly on representative notification shapes; compile-time inference is verified in test/types.ts.',
    },
    histories: {
        arbitrary: typesArb,
        runs: 100,
        fixedSeeds: SEEDS,
        states: TYPE_STATES,
        constructed: [
            {
                name: 'proto-key-routes-to-legacy',
                enters: ['guard-true', 'match-legacy-fallback'],
                build: (): TypesHistory => ({
                    schemaStatus: 'current',
                    type: 'toString',
                    callForm: 'single-arg',
                    handlerMode: 'complete',
                }),
            },
            {
                name: 'literal-legacy-type',
                enters: ['guard-false', 'match-legacy-fallback'],
                build: (): TypesHistory => ({
                    schemaStatus: 'current',
                    type: 'legacy',
                    callForm: 'type-arg-alert',
                    handlerMode: 'complete',
                }),
            },
            {
                name: 'own-handler-alert',
                enters: ['guard-true', 'match-own'],
                build: (): TypesHistory => ({
                    schemaStatus: 'current',
                    type: 'alert',
                    callForm: 'array-filter',
                    handlerMode: 'complete',
                }),
            },
        ],
    },
    reached: reachTypes,
    model: modelTypes,
    driver: (h, observe) => {
        const item:
            | { schemaStatus: 'current'; type: 'alert' | 'digest' | 'legacy' | 'toString' | 'unknown' }
            | { schemaStatus: 'legacy'; type: 'alert' | 'digest' | 'legacy' | 'toString' | 'unknown' } =
            h.schemaStatus === 'current'
                ? { schemaStatus: 'current', type: h.type }
                : { schemaStatus: 'legacy', type: h.type }
        const guard =
            h.callForm === 'single-arg'
                ? isCurrentNotification(item)
                : h.callForm === 'array-filter'
                  ? [item].filter(isCurrentNotification).length === 1
                  : h.callForm === 'type-arg-alert'
                    ? isCurrentNotification(item, 'alert')
                    : isCurrentNotification(item, 'digest')
        observe('guard', guard)

        const baseHandlers: Record<string, ((n: { type: string }) => string) | undefined> = {
            alert: (n) => `alert:${n.type}`,
            digest: (n) => `digest:${n.type}`,
            legacy: (n) => `legacy:${n.type}`,
        }
        if (h.handlerMode === 'missing-digest') delete baseHandlers.digest
        if (h.handlerMode === 'undef-alert') baseHandlers.alert = undefined

        const matched = outcome(() =>
            matchNotification(
                item as { schemaStatus: 'current' | 'legacy'; type: string },
                baseHandlers as unknown as {
                    legacy: (n: never) => string
                } & Record<string, (n: never) => string>,
            ),
        )
        observe('matched', matched)
    },
    check: traceCheck('types/narrowing-and-matching'),
    calibrations: [
        {
            name: 'allow-inherited-toString-handler',
            law: 'types/narrowing-and-matching',
            history: { constructed: 'proto-key-routes-to-legacy' },
            corrupt: (trace) => replaceAt(trace, 'matched', () => ({ returned: 'not-legacy' })),
        },
        {
            name: 'reject-array-filter-index-arg',
            law: 'types/narrowing-and-matching',
            history: { constructed: 'own-handler-alert' },
            corrupt: (trace) => replaceAt(trace, 'guard', () => false),
        },
    ],
})

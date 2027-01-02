/* oxlint-disable typescript/no-unsafe-type-assertion -- Atom state callbacks narrow untyped Better Fetch error/data payloads. */
import type { BetterAuthClientPlugin } from 'better-auth'
import { isJsonEqual, withEquality } from 'better-auth/client'
import type { AuthQueryAtom, AuthQueryState } from 'better-auth/client'
import { atom, onMount } from 'nanostores'
import type { WritableAtom } from 'nanostores'

import type { NotificationFields, NotificationTypes, NotificationFieldsOf } from './fields'
import type { NotificationListQuery } from './schema'
import type { NotificationList, NotificationCount } from './types'

export type AuthStatus = 'pending' | 'authenticated' | 'unauthenticated'
export type SyncBeforeRefetch = () => Promise<boolean> | undefined

type ClientFetch = Parameters<NonNullable<BetterAuthClientPlugin['getAtoms']>>[0]
export interface NotificationQuery<F extends NotificationFields = {}, K extends NotificationTypes = {}> {
    readonly key: string
    readonly notifications: AuthQueryAtom<NotificationList<F, K>>
    readonly unreadCount: AuthQueryAtom<NotificationCount>
    refetch: () => Promise<void>
    nextPage: () => Promise<void>
    resetPage: () => Promise<void>
    dispose: () => void
}

const isServer = () => typeof window === 'undefined'
const defaultSyncBeforeRefetch: SyncBeforeRefetch = () => undefined

function isQueryStateEqual<T>(a: AuthQueryState<T>, b: AuthQueryState<T>): boolean {
    return (
        a.isPending === b.isPending &&
        a.isRefetching === b.isRefetching &&
        a.error === b.error &&
        isJsonEqual(a.data, b.data)
    )
}

function cloneQuery<F extends NotificationFields>(input: NotificationListQuery<F>): NotificationListQuery<F> {
    return {
        ...input,
        ...(input.fields === undefined ? {} : { fields: { ...input.fields } }),
    }
}

export function createNotificationQuery<F extends NotificationFields, K extends NotificationTypes>(
    $fetch: ClientFetch,
    signal: WritableAtom<boolean>,
    epoch: WritableAtom<number>,
    initial: NotificationListQuery<NotificationFieldsOf<F, K>>,
    onDispose: () => void = () => {},
    auth: () => AuthStatus = () => 'pending',
    beforeRefetch: SyncBeforeRefetch = defaultSyncBeforeRefetch,
) {
    let query = cloneQuery(initial)
    let cursor = query.cursor
    let revision = 0
    let disposed = false
    let getAuthStatus = auth
    let syncBeforeRefetch = beforeRefetch
    const requests = new Map<string, number>()

    const encodeFields = () => (query.fields === undefined ? {} : { fields: JSON.stringify(query.fields) })

    const createQueryAtom = <T>(path: string, buildQuery: () => Record<string, unknown>) => {
        let inFlight: Promise<void> | undefined

        const waitReplacement = async (started: number, generation: number, request: number): Promise<void> => {
            if (
                disposed ||
                started !== epoch.get() ||
                generation !== revision ||
                requests.get(path) === request ||
                !inFlight
            ) {
                return
            }
            await inFlight
            await waitReplacement(started, generation, request)
        }

        const runFetch = async (
            isManual: boolean,
            queryParams?: Parameters<AuthQueryState<T>['refetch']>[0],
        ): Promise<void> => {
            if (disposed) return
            const status = getAuthStatus()
            if (status === 'unauthenticated') {
                const cur = store.value
                if (cur.isPending || cur.data !== null || cur.error !== null || cur.isRefetching) {
                    store.set({ ...cur, data: null, error: null, isPending: false, isRefetching: false })
                }
                return
            }
            if (status === 'pending' && !isManual) return

            const started = epoch.get()
            const generation = revision
            const request = (requests.get(path) ?? 0) + 1
            requests.set(path, request)
            const current = () =>
                !disposed && started === epoch.get() && generation === revision && requests.get(path) === request

            const execute = (async () => {
                try {
                    await $fetch(path, {
                        method: 'GET',
                        query: { ...buildQuery(), ...queryParams?.query },
                        onRequest: () => {
                            if (!current()) return
                            const cur = store.value
                            store.set({ ...cur, isPending: cur.data === null, error: null, isRefetching: true })
                        },
                        onSuccess: (event) => {
                            if (!current()) return
                            const cur = store.value
                            const data = isJsonEqual(cur.data, event.data) ? cur.data : (event.data as T)
                            store.set({
                                ...cur,
                                data,
                                error: null,
                                isPending: false,
                                isRefetching: false,
                            })
                        },
                        onError: (event) => {
                            const req = event.request
                            if (req) {
                                const retry = req.retry
                                const retryAttempts = typeof retry === 'number' ? retry : retry?.attempts
                                if (retryAttempts && (req.retryAttempt ?? 0) < retryAttempts) return
                            }
                            if (!current()) return
                            const cur = store.value
                            store.set({
                                ...cur,
                                error: event.error,
                                data: event.error.status === 401 ? null : cur.data,
                                isPending: false,
                                isRefetching: false,
                            })
                        },
                    })
                } catch (error: unknown) {
                    if (!current()) return
                    store.set({
                        ...store.value,
                        error: error as AuthQueryState<T>['error'],
                        isPending: false,
                        isRefetching: false,
                    })
                }
            })()
            inFlight = execute
            try {
                await execute
            } finally {
                if (inFlight === execute) inFlight = undefined
            }
            await waitReplacement(started, generation, request)
        }

        const refetchAtom: AuthQueryState<T>['refetch'] = async (queryParams) => {
            if (disposed) return
            const ready = syncBeforeRefetch()
            if (ready instanceof Promise && !(await ready)) return
            await runFetch(true, queryParams)
        }

        const store: AuthQueryAtom<T> = atom<AuthQueryState<T>>({
            data: null,
            error: null,
            isPending: true,
            isRefetching: false,
            refetch: refetchAtom,
        })
        Object.defineProperty(store, Symbol.for('better-auth:auth-query'), { value: true })

        onMount(store, () => {
            if (isServer()) return undefined
            let mounted = true
            const mountedCounter = requests.get(path) ?? 0
            const unlistenEquality = withEquality(store, isQueryStateEqual)
            const unlisten = signal.listen(() => {
                if (!disposed && store.lc > 0) void runFetch(false)
            })
            queueMicrotask(() => {
                if (!disposed && mounted && (requests.get(path) ?? 0) === mountedCounter) {
                    void runFetch(false)
                }
            })
            return () => {
                mounted = false
                unlisten()
                unlistenEquality()
            }
        })

        return { store, runFetch }
    }

    const listQuery = createQueryAtom<NotificationList<F, K>>('/notification/list', () => ({
        ...query,
        ...encodeFields(),
        cursor,
    }))
    const countQuery = createQueryAtom<NotificationCount>('/notification/unread-count', () => ({
        type: query.type,
        archived: query.archived,
        ...encodeFields(),
    }))
    const notifications = listQuery.store
    const unreadCount = countQuery.store

    const settle = (pending: boolean) => {
        revision++
        // Reading .value avoids mounting inactive query atoms and starting unwanted requests.
        notifications.set({ ...notifications.value, data: null, error: null, isPending: pending, isRefetching: false })
        unreadCount.set({ ...unreadCount.value, data: null, error: null, isPending: pending, isRefetching: false })
    }
    if (getAuthStatus() === 'unauthenticated') settle(false)

    const refetch = async () => {
        if (disposed) return
        const ready = syncBeforeRefetch()
        if (ready instanceof Promise && !(await ready)) return
        await Promise.all([listQuery.runFetch(true), countQuery.runFetch(true)])
    }

    const api: NotificationQuery<F, K> = {
        get key() {
            return JSON.stringify({
                type: query.type,
                read: query.read ?? 'all',
                archived: query.archived ?? 'unarchived',
                limit: query.limit ?? 20,
                cursor: query.cursor,
                fields:
                    query.fields === undefined
                        ? undefined
                        : Object.fromEntries(
                              Object.entries(query.fields).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
                          ),
            })
        },
        notifications,
        unreadCount,
        refetch,
        async nextPage() {
            if (disposed) return
            const ready = syncBeforeRefetch()
            if (ready instanceof Promise && !(await ready)) return
            const next = notifications.value.data?.nextCursor
            if (disposed || !next) return
            cursor = next
            revision++
            notifications.set({ ...notifications.value, data: null, error: null, isPending: true, isRefetching: false })
            await listQuery.runFetch(true)
        },
        async resetPage() {
            if (disposed) return
            const ready = syncBeforeRefetch()
            if (ready instanceof Promise && !(await ready)) return
            if (disposed) return
            cursor = undefined
            settle(getAuthStatus() !== 'unauthenticated')
            await Promise.all([listQuery.runFetch(true), countQuery.runFetch(true)])
        },
        dispose() {
            if (disposed) return
            disposed = true
            cursor = query.cursor
            settle(false)
            onDispose()
        },
    }
    return {
        api,
        bindAuth(next: () => AuthStatus, nextBeforeRefetch?: SyncBeforeRefetch) {
            getAuthStatus = next
            if (nextBeforeRefetch !== undefined) syncBeforeRefetch = nextBeforeRefetch
            if (getAuthStatus() === 'unauthenticated') settle(false)
        },
        reset() {
            cursor = query.cursor
            settle(true)
        },
        clear() {
            cursor = query.cursor
            settle(false)
        },
        replace(next: NotificationListQuery<NotificationFieldsOf<F, K>>) {
            query = cloneQuery(next)
            cursor = query.cursor
            settle(getAuthStatus() !== 'unauthenticated')
        },
    }
}

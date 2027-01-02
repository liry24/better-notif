/* oxlint-disable typescript/no-unsafe-type-assertion -- Better Auth inference markers and its untyped client store require narrowing. */
import type { BetterAuthClientPlugin, BetterAuthPlugin, ClientStore } from 'better-auth'
import type { AuthQueryState } from 'better-auth/client'
import { atom, onMount, onSet } from 'nanostores'
import type { WritableAtom } from 'nanostores'

import { createNotificationQuery } from './client-query'
import type { AuthStatus, NotificationQuery, SyncBeforeRefetch } from './client-query'
import { notificationFetchPlugin } from './client-transport'
import type { NotificationFields, NotificationTypes, NotificationFieldsOf } from './fields'
import type { notification } from './index'
import type { NotificationListQuery } from './schema'

export type { NotificationListQuery } from './schema'
export { notificationDateHeader } from './transport'
export type {
    NotificationInput,
    NotificationFields,
    NotificationFieldFilters,
    NotificationFieldTransform,
    NotificationTypes,
} from './fields'
export { isCurrentNotification, matchNotification } from './types'
export type {
    CurrentNotification,
    InferCurrentNotification,
    InferLegacyNotification,
    InferNotification,
    InferNotificationInput,
    LegacyNotification,
    NotificationHookResult,
    NotificationHookStatus,
    Notification,
    NotificationList,
    NotificationCount,
} from './types'
export type { NotificationQuery } from './client-query'
export type { NotificationBatchResult, NotificationMutation } from './management'

export interface NotificationClientOptions<F extends NotificationFields = {}> {
    defaultQuery?: NotificationListQuery<F> | undefined
}

type DefaultAuth = { options: { plugins: [ReturnType<typeof notification<undefined, {}, {}>>] } }
type AuthConstraint = { options: { plugins?: readonly BetterAuthPlugin[] | undefined } }
type ServerPlugin<A extends AuthConstraint> = Extract<
    NonNullable<A['options']['plugins']>[number],
    { id: 'notification' }
>
type FieldsOf<A extends AuthConstraint> =
    ServerPlugin<A> extends {
        options: { fields?: infer F }
    }
        ? [NonNullable<F>] extends [never]
            ? {}
            : NonNullable<F> extends NotificationFields
              ? NonNullable<F>
              : {}
        : {}
type KindsOf<A extends AuthConstraint> =
    ServerPlugin<A> extends {
        options: { types?: infer K }
    }
        ? [NonNullable<K>] extends [never]
            ? {}
            : NonNullable<K> extends NotificationTypes
              ? NonNullable<K>
              : {}
        : {}

type ClientFetch = Parameters<NonNullable<BetterAuthClientPlugin['getAtoms']>>[0]
type NotificationView<A extends AuthConstraint> = ReturnType<typeof createNotificationQuery<FieldsOf<A>, KindsOf<A>>>

// A named return type keeps generic factory extraction concrete in emitted declarations.
interface NotificationClientPlugin<A extends AuthConstraint> {
    id: 'notification'
    $InferServerPlugin: ServerPlugin<A>
    getAtoms: ($fetch: ClientFetch) => {
        $notificationSignal: WritableAtom<boolean>
        $notificationEpoch: WritableAtom<number>
        $notificationDefault: WritableAtom<NotificationView<A>>
        $notificationViews: WritableAtom<Set<NotificationView<A>>>
        notifications: NotificationQuery<FieldsOf<A>, KindsOf<A>>['notifications']
        unreadNotificationCount: NotificationQuery<FieldsOf<A>, KindsOf<A>>['unreadCount']
    }
    getActions: (
        $fetch: ClientFetch,
        store: ClientStore,
    ) => {
        notification: {
            readonly $InferServerPlugin?: ServerPlugin<A> | undefined
            refetch: (nextQuery?: NotificationListQuery<NotificationFieldsOf<FieldsOf<A>, KindsOf<A>>>) => Promise<void>
            createQuery: (
                query?: NotificationListQuery<NotificationFieldsOf<FieldsOf<A>, KindsOf<A>>>,
            ) => NotificationQuery<FieldsOf<A>, KindsOf<A>>
        }
    }
    atomListeners: { matcher: (path: string) => boolean; signal: '$notificationSignal' }[]
    fetchPlugins: (typeof notificationFetchPlugin)[]
}

export function notificationClient<A extends AuthConstraint = DefaultAuth>(
    options?: NotificationClientOptions<NotificationFieldsOf<FieldsOf<A>, KindsOf<A>>>,
): NotificationClientPlugin<A> {
    type F = FieldsOf<A>
    type K = KindsOf<A>
    type View = ReturnType<typeof createNotificationQuery<F, K>>
    const defaultQuery: NotificationListQuery<NotificationFieldsOf<F, K>> = options?.defaultQuery ?? {}
    return {
        id: 'notification',
        $InferServerPlugin: {} as ServerPlugin<A>,
        fetchPlugins: [notificationFetchPlugin],
        getAtoms($fetch) {
            const signal = atom(false)
            const epoch = atom(0)
            const view = createNotificationQuery<F, K>($fetch, signal, epoch, defaultQuery)
            return {
                $notificationSignal: signal,
                $notificationEpoch: epoch,
                $notificationDefault: atom(view),
                $notificationViews: atom(new Set([view])),
                notifications: view.api.notifications,
                unreadNotificationCount: view.api.unreadCount,
            }
        },
        getActions($fetch, store) {
            type SessionAtomState = AuthQueryState<{
                user?: { id?: string | null } | null
                session?: { id?: string | null } | null
            }>

            const authKeyOf = (state: SessionAtomState): string | null => {
                const data = state.data
                if (!data?.user?.id) return null
                const sessionId = data.session?.id
                return `${data.user.id}\0${typeof sessionId === 'string' ? sessionId : ''}`
            }

            const epoch = store.atoms.$notificationEpoch as WritableAtom<number>
            const signal = store.atoms.$notificationSignal as WritableAtom<boolean>
            const defaults = (store.atoms.$notificationDefault as WritableAtom<View>).get()
            const views = (store.atoms.$notificationViews as WritableAtom<Set<View>>).get()
            const session = store.atoms.session as WritableAtom<SessionAtomState | undefined>
            let signalMounted = false
            let refreshingSession = false
            let staleUnmountedSession = false
            let cachedAuthKey: string | null | undefined
            let lastSessionKey: string | null = null
            let pendingSync: Promise<boolean> | undefined
            let incomingSession: SessionAtomState | undefined

            const activeAuth = (): string | null | undefined => {
                const state = incomingSession === undefined ? session.value : incomingSession
                if (!state || state.isPending || refreshingSession || staleUnmountedSession) return undefined
                return authKeyOf(state)
            }
            const authStatus = (): AuthStatus => {
                const key = activeAuth()
                return key === undefined ? 'pending' : key ? 'authenticated' : 'unauthenticated'
            }
            const reset = () => {
                epoch.set(epoch.get() + 1)
                for (const view of views) view.reset()
            }
            const clear = () => {
                epoch.set(epoch.get() + 1)
                for (const view of views) view.clear()
            }
            const syncCachedAuth = (): void => {
                const activeKey = activeAuth()
                if (activeKey === undefined || activeKey === cachedAuthKey) return
                const switched = cachedAuthKey !== undefined
                cachedAuthKey = activeKey
                if (lastSessionKey !== null && lastSessionKey !== activeKey) {
                    defaults.replace(defaultQuery)
                }
                lastSessionKey = activeKey
                if (switched) {
                    if (activeKey === null) clear()
                    else reset()
                }
            }
            const syncBeforeRefetch: SyncBeforeRefetch = () => {
                if (!staleUnmountedSession) {
                    syncCachedAuth()
                    return undefined
                }
                if (pendingSync) return pendingSync
                const current = session.value
                if (!current) return Promise.resolve(false)
                const runRefresh = current.refetch.bind(current)
                pendingSync = (async () => {
                    try {
                        await runRefresh()
                    } catch {
                        // Fail closed if refreshing a stale unmounted session fails.
                    } finally {
                        pendingSync = undefined
                    }
                    syncCachedAuth()
                    return !staleUnmountedSession
                })()
                return pendingSync
            }
            defaults.bindAuth(authStatus, syncBeforeRefetch)
            onSet(session, ({ newValue }) => {
                if (!newValue || newValue.isPending || newValue.isRefetching || newValue.error) return
                staleUnmountedSession = false
                if (signalMounted) return
                const nextKey = authKeyOf(newValue)
                incomingSession = newValue
                try {
                    if (nextKey === null) {
                        if (lastSessionKey !== null) {
                            lastSessionKey = null
                            defaults.replace(defaultQuery)
                        }
                        if (cachedAuthKey !== null) {
                            cachedAuthKey = null
                            clear()
                        }
                        return
                    }
                    if (lastSessionKey !== null && lastSessionKey !== nextKey) {
                        lastSessionKey = nextKey
                        defaults.replace(defaultQuery)
                    }
                    if (cachedAuthKey !== undefined && nextKey !== cachedAuthKey) {
                        cachedAuthKey = undefined
                        reset()
                    }
                } finally {
                    incomingSession = undefined
                }
            })
            onMount(signal, () => {
                if (typeof window === 'undefined') return undefined
                signalMounted = true
                if (staleUnmountedSession) refreshingSession = true
                const unsubscribe = session.subscribe((state) => {
                    if (
                        !state ||
                        state.isPending ||
                        staleUnmountedSession ||
                        (refreshingSession && state.isRefetching)
                    ) {
                        return
                    }
                    const wasRefreshing = refreshingSession
                    refreshingSession = false
                    const nextKey = authKeyOf(state)
                    if (nextKey === null) {
                        if (cachedAuthKey !== null || wasRefreshing) {
                            if (lastSessionKey !== null) {
                                lastSessionKey = null
                                defaults.replace(defaultQuery)
                            }
                            cachedAuthKey = null
                            clear()
                        }
                        return
                    }
                    if (nextKey !== cachedAuthKey || wasRefreshing) {
                        const switched = cachedAuthKey !== undefined || wasRefreshing
                        if (lastSessionKey !== null && lastSessionKey !== nextKey) {
                            defaults.replace(defaultQuery)
                        }
                        lastSessionKey = nextKey
                        cachedAuthKey = nextKey
                        if (switched) reset()
                        store.notify('$notificationSignal')
                    }
                })
                return () => {
                    signalMounted = false
                    refreshingSession = false
                    unsubscribe()
                }
            })
            let initializedSessionSignal = false
            store.listen('$sessionSignal', () => {
                if (!initializedSessionSignal) {
                    initializedSessionSignal = true
                    return
                }
                if (signalMounted) refreshingSession = true
                else staleUnmountedSession = true
                cachedAuthKey = undefined
                reset()
            })
            return {
                notification: {
                    async refetch(nextQuery?: NotificationListQuery<NotificationFieldsOf<F, K>>) {
                        if (nextQuery) {
                            const ready = syncBeforeRefetch()
                            if (ready instanceof Promise && !(await ready)) return
                            defaults.replace(nextQuery)
                        }
                        await defaults.api.refetch()
                    },
                    createQuery(
                        query: NotificationListQuery<NotificationFieldsOf<F, K>> = {},
                    ): NotificationQuery<F, K> {
                        const view = createNotificationQuery<F, K>(
                            $fetch,
                            signal,
                            epoch,
                            query,
                            () => {
                                views.delete(view)
                            },
                            authStatus,
                            syncBeforeRefetch,
                        )
                        views.add(view)
                        return view.api
                    },
                },
            }
        },
        atomListeners: [
            {
                matcher: (path) =>
                    [
                        '/notification/set-read',
                        '/notification/set-archived',
                        '/notification/set-read-many',
                        '/notification/set-archived-many',
                        '/notification/delete',
                        '/notification/delete-many',
                    ].includes(path),
                signal: '$notificationSignal',
            },
        ],
    } satisfies BetterAuthClientPlugin
}

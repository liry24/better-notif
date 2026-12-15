import type { Account, AuthContext, Session, User } from 'better-auth'

import type {
    NotificationContent,
    NotificationChanges,
    NotificationFields,
    NotificationFieldsOf,
    NotificationFilterField,
    NotificationInput,
    NotificationTypes,
    NotificationSchema,
} from './fields'
import type { BaseContent } from './schema'

// Depend on the capabilities used here, not unrelated plugin-registry inference.
export type NotificationContext = Pick<AuthContext, 'adapter' | 'logger'> & {
    options: Pick<AuthContext['options'], 'secondaryStorage' | 'advanced'>
    internalAdapter: Pick<AuthContext['internalAdapter'], 'listSessions'>
}
interface NotificationRecord {
    id: string
    userId: string
    createdAt: Date
    readAt: Date | null
    archivedAt: Date | null
}
export type CurrentNotification<
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> = NotificationRecord & NotificationContent<F, K> & { schemaStatus: 'current' }
export type LegacyNotification<
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> = NotificationRecord &
    BaseContent & { schemaStatus: 'legacy' } & {
        [
            N in keyof NotificationFieldsOf<F, K> as NotificationFieldsOf<F, K>[N]['returned'] extends false ? never : N
        ]?: unknown
    }
export type Notification<F extends NotificationFields = {}, K extends NotificationTypes = {}> =
    | CurrentNotification<F, K>
    | LegacyNotification<F, K>

type PluginFields<P> = [P] extends [never]
    ? {}
    : P extends { options: { fields?: infer F } }
      ? [NonNullable<F>] extends [never]
          ? {}
          : NonNullable<F> extends NotificationFields
            ? NonNullable<F>
            : {}
      : {}
type PluginTypes<P> = [P] extends [never]
    ? {}
    : P extends { options: { types?: infer K } }
      ? [NonNullable<K>] extends [never]
          ? {}
          : NonNullable<K> extends NotificationTypes
            ? NonNullable<K>
            : {}
      : {}
type ExtractNotificationPlugin<TSource> = TSource extends { id: 'notification' }
    ? TSource extends { $InferServerPlugin: infer ServerPlugin }
        ? ServerPlugin
        : TSource extends { $InferServerPlugin?: infer ServerPlugin }
          ? NonNullable<ServerPlugin>
          : TSource
    : TSource extends { $InferServerPlugin: infer ServerPlugin }
      ? ServerPlugin
      : TSource extends { options: { plugins?: readonly (infer P)[] | undefined } }
        ? Extract<P, { id: 'notification' }>
        : TSource extends { notification: { $InferServerPlugin?: infer ServerPlugin } }
          ? Extract<NonNullable<ServerPlugin>, { id: 'notification' }>
          : never

export type InferNotification<TSource> = [ExtractNotificationPlugin<TSource>] extends [never]
    ? TSource extends {
          notification: {
              createQuery: (...args: never[]) => {
                  notifications: {
                      get: () => {
                          data: {
                              notifications: readonly (infer N extends {
                                  schemaStatus: 'current' | 'legacy'
                                  type: string
                              })[]
                          } | null
                      }
                  }
              }
          }
      }
        ? N
        : TSource extends {
                notification: {
                    list: (...args: never[]) => Promise<{
                        data: {
                            notifications: readonly (infer N extends {
                                schemaStatus: 'current' | 'legacy'
                                type: string
                            })[]
                        } | null
                    }>
                }
            }
          ? N
          : Notification
    : Notification<PluginFields<ExtractNotificationPlugin<TSource>>, PluginTypes<ExtractNotificationPlugin<TSource>>>

type CurrentByType<T, TType extends string> = (Extract<T, { schemaStatus: 'current' }> & {
    type: string
})['type'] extends TType
    ? Extract<T, { schemaStatus: 'current' }>
    : | Extract<T, { schemaStatus: 'current'; type: TType }>
      | (string extends (Extract<T, { schemaStatus: 'current' }> & { type: string })['type']
            ? Extract<T, { schemaStatus: 'current' }> & { type: TType }
            : never)

export type InferCurrentNotification<
    TSource,
    TType extends (Extract<InferNotification<TSource>, { schemaStatus: 'current' }> & { type: string })['type'] =
        (Extract<InferNotification<TSource>, { schemaStatus: 'current' }> & { type: string })['type'],
> = CurrentByType<InferNotification<TSource>, TType>

export type InferLegacyNotification<TSource> = Extract<InferNotification<TSource>, { schemaStatus: 'legacy' }>

export type InferNotificationInput<TSource> = [ExtractNotificationPlugin<TSource>] extends [never]
    ? NotificationInput
    : NotificationInput<
          PluginFields<ExtractNotificationPlugin<TSource>>,
          PluginTypes<ExtractNotificationPlugin<TSource>>
      >

export function isCurrentNotification<
    T extends { schemaStatus: 'current' | 'legacy'; type?: string | undefined },
    const TType extends (Extract<T, { schemaStatus: 'current' }> & { type: string })['type'] = (Extract<
        T,
        { schemaStatus: 'current' }
    > & { type: string })['type'],
>(
    notification: T,
    ...rest: [] | [type: TType] | [index: number, array: readonly T[]]
): notification is CurrentByType<T, TType> {
    const type = rest[0]
    return notification.schemaStatus === 'current' && (typeof type === 'string' ? notification.type === type : true)
}

export function matchNotification<
    T extends { schemaStatus: 'current' | 'legacy'; type: string },
    THandlers extends {
        [K in (Extract<T, { schemaStatus: 'current' }> & { type: string })['type']]: (
            item: Extract<T, { schemaStatus: 'current'; type: K }>,
        ) => unknown
    } & {
        legacy: (item: Extract<T, { schemaStatus: 'legacy' }>) => unknown
    },
>(
    notification: string extends (Extract<T, { schemaStatus: 'current' }> & { type: string })['type'] ? never : T,
    handlers: THandlers,
): THandlers[keyof THandlers] extends (...args: never[]) => infer R ? R : never
export function matchNotification<
    T extends { schemaStatus: 'current' | 'legacy'; type: string },
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- K captures the caller's object literal keys for per-key contextual typing.
    const K extends string,
    R = never,
>(
    notification: string extends (Extract<T, { schemaStatus: 'current' }> & { type: string })['type'] ? T : never,
    handlers: {
        [P in K]: (item: P extends 'legacy' ? Extract<T, { schemaStatus: 'legacy' }> : CurrentByType<T, P>) => R
    } & {
        legacy: (item: Extract<T, { schemaStatus: 'legacy' }>) => R
    },
): R
export function matchNotification<T extends { schemaStatus: 'current' | 'legacy'; type: string }, R>(
    notification: T,
    handlers: {
        legacy: (item: Extract<T, { schemaStatus: 'legacy' }>) => R
    } & Record<string, (item: never) => R>,
): R {
    if (
        notification.schemaStatus === 'current' &&
        notification.type !== 'legacy' &&
        Object.hasOwn(handlers, notification.type)
    ) {
        const handler = handlers[notification.type]
        if (handler) {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Current branch and own-key handler were checked at runtime.
            return (handler as (item: T) => R)(notification)
        }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Non-current or unmatched notifications route to the legacy handler.
    return handlers.legacy(notification as Extract<T, { schemaStatus: 'legacy' }>)
}
export type RecipientAccount = Pick<
    Account,
    | 'id'
    | 'userId'
    | 'accountId'
    | 'providerId'
    | 'scope'
    | 'createdAt'
    | 'updatedAt'
    | 'accessTokenExpiresAt'
    | 'refreshTokenExpiresAt'
>
export type RecipientSession = Omit<Session, 'token'>
export interface RecipientData {
    user: User & Record<string, unknown>
    accounts: RecipientAccount[]
    sessions: RecipientSession[]
}
export type RecipientContext<TContext = undefined> = RecipientData & { context: TContext | undefined }
export type RecipientFilter<TContext = undefined> = (
    recipient: RecipientContext<TContext>,
) => boolean | Promise<boolean>
export type NotificationHookStatus = 'completed' | 'failed' | 'skipped'
export interface NotificationHookResult {
    status: NotificationHookStatus
    failed: string[]
}

export type NotificationOperation = 'create' | 'list' | 'setRead' | 'setArchived' | 'delete'
export type NotificationAfterHook = `${NotificationOperation}.after`
export interface NotificationSession {
    user: User & Record<string, unknown>
    session: Session
}
export interface NotificationActor {
    session: NotificationSession | null
    headers: Headers
    managed?: boolean | undefined
}
interface OperationContext<O extends NotificationOperation> {
    operation: O
    session: NotificationSession | null
    headers: Headers
    userId: string
}
export type NotificationCreateContext<
    TContext = undefined,
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> = OperationContext<'create'> & {
    record: Notification<F, K> | null
    changes: NotificationChanges<F, K>
    recipient: RecipientContext<TContext>
    idempotencyKey: string
}
export type NotificationMutationContext<
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
    O extends 'setRead' | 'setArchived' | 'delete' = 'setRead' | 'setArchived' | 'delete',
> = OperationContext<O> & {
    record: Notification<F, K>
    changes: O extends 'setRead'
        ? { readAt: Date | null }
        : O extends 'setArchived'
          ? { archivedAt: Date | null }
          : Record<string, never>
}
export type NotificationListContext = OperationContext<'list'>
type Awaitable<T> = T | Promise<T>
type Policy<E> = (event: E) => Awaitable<boolean>
export interface NotificationScope<F extends NotificationFields = {}> {
    where: readonly {
        field: (keyof F & string) | 'id' | 'userId' | 'type' | 'createdAt' | 'readAt' | 'archivedAt'
        operator?: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | undefined
        value: string | number | boolean | Date | null | readonly string[] | readonly number[]
    }[]
}
export interface NotificationAccess<
    TContext = undefined,
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> {
    create?: Policy<NotificationCreateContext<TContext, F, K>> | undefined
    list?:
        | ((event: NotificationListContext) => Awaitable<false | NotificationScope<NotificationFieldsOf<F, K>>>)
        | undefined
    setRead?: Policy<NotificationMutationContext<F, K, 'setRead'>> | undefined
    setArchived?: Policy<NotificationMutationContext<F, K, 'setArchived'>> | undefined
    delete?: Policy<NotificationMutationContext<F, K, 'delete'>> | undefined
}
export interface NotificationLifecycle<Before, After = Before> {
    before?: ((event: Before) => void | Promise<void>) | undefined
    after?: ((event: After) => void | Promise<void>) | undefined
}
export interface NotificationHooks<
    TContext = undefined,
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> {
    create?:
        | NotificationLifecycle<
              NotificationCreateContext<TContext, F, K> & { previous: null },
              NotificationCreateContext<TContext, F, K> & { record: Notification<F, K>; previous: null }
          >
        | undefined
    list?: NotificationLifecycle<NotificationListContext> | undefined
    setRead?:
        | NotificationLifecycle<NotificationMutationContext<F, K, 'setRead'> & { previous: Notification<F, K> }>
        | undefined
    setArchived?:
        | NotificationLifecycle<NotificationMutationContext<F, K, 'setArchived'> & { previous: Notification<F, K> }>
        | undefined
    delete?:
        | NotificationLifecycle<NotificationMutationContext<F, K, 'delete'> & { previous: Notification<F, K> }>
        | undefined
}
export interface NotificationOptions<
    TContext = undefined,
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> {
    fields?: F | undefined
    types?: K | undefined
    schema?: NotificationSchema | undefined
    list?: { filters?: readonly NotificationFilterField<NotificationFieldsOf<F, K>>[] | undefined } | undefined
    loadContext?: ((recipient: RecipientData) => TContext | Promise<TContext>) | undefined
    access?: NotificationAccess<TContext, NoInfer<F>, NoInfer<K>> | undefined
    hooks?: NotificationHooks<TContext, NoInfer<F>, NoInfer<K>> | undefined
    onHookError?:
        | ((event: {
              operation: NotificationOperation
              id: string | null
              userId: string
              hook: NotificationAfterHook
              error: unknown
          }) => void | Promise<void>)
        | undefined
    recipient?:
        | {
              accounts?: boolean | undefined
              sessions?: boolean | undefined
          }
        | undefined
}
export type RecipientResult<F extends NotificationFields = {}, K extends NotificationTypes = {}> =
    | {
          userId: string
          status: 'created' | 'duplicate'
          notification: Notification<F, K>
          hooks: NotificationHookResult
      }
    | { userId: string; status: 'skipped' }
    | { userId: string; status: 'failed'; error: { code: string; message: string } }
export interface SendNotificationResult<F extends NotificationFields = {}, K extends NotificationTypes = {}> {
    results: RecipientResult<F, K>[]
    nextCursor: string | null
    hasMore: boolean
}
export interface NotificationCount {
    count: number
    hooks: NotificationHookResult
}
export interface NotificationList<F extends NotificationFields = {}, K extends NotificationTypes = {}> {
    hooks: NotificationHookResult
    notifications: Notification<F, K>[]
    total: number
    nextCursor: string | null
    hasMore: boolean
}
export type StoredNotification = BaseContent &
    NotificationRecord &
    Record<string, unknown> & { idempotencyKey: string; contentHash?: string | null | undefined }

import type { BetterAuthPlugin } from 'better-auth'
import { createAuthEndpoint, sessionMiddleware } from 'better-auth/api'
import * as z from 'zod'

import { before, after, listScope, serverActor } from './lifecycle'
import {
    listUserNotifications,
    mutateNotifications,
    ownBatchSchema,
    notificationFilterSchema,
    unreadCount,
    userTargetSchema,
} from './management'
import { listNotifications, notificationWhere } from './query'
import { identifier, listQuerySchema } from './schema'
import { send, setState, deleteRecord } from './server'
import { notificationTransport } from './server-transport'
import type { NotificationActor, NotificationContext, NotificationListContext } from './types'
export type {
    NotificationFilter,
    UserNotificationQuery,
    NotificationPage,
    NotificationMutation,
    NotificationBatchResult,
} from './management'
import { createNotificationModel } from './fields'
import type {
    NotificationInput,
    NotificationFields,
    NotificationFieldFilters,
    NotificationTypes,
    NotificationFieldsOf,
} from './fields'
export type {
    NotificationInput,
    NotificationContent,
    NotificationFields,
    NotificationField,
    NotificationFieldTransform,
    NotificationFieldsOf,
    NotificationChanges,
    NotificationTypes,
    NotificationSchema,
    NotificationFieldFilters,
    NotificationFilterField,
} from './fields'
import type { NotificationOptions, RecipientFilter } from './types'

export type { NotificationListQuery } from './schema'
export { notificationDateHeader } from './transport'
export { allowAllScope, scopeIn } from './fields'
export {
    iterateSendNotification,
    drainSendNotification,
    type DrainSendSummary,
    type SendIterationControl,
    type SendNotificationBody,
    type SendNotificationCallInput,
} from './delivery'
export { isCurrentNotification, matchNotification } from './types'
export type {
    CurrentNotification,
    InferCurrentNotification,
    InferLegacyNotification,
    InferNotification,
    InferNotificationInput,
    LegacyNotification,
    NotificationAfterHook,
    NotificationHookResult,
    NotificationHookStatus,
    Notification,
    NotificationList,
    NotificationCount,
    NotificationOptions,
    NotificationAccess,
    NotificationHooks,
    NotificationLifecycle,
    NotificationCreateContext,
    NotificationMutationContext,
    NotificationListContext,
    NotificationScope,
    NotificationSession,
    NotificationOperation,
    RecipientAccount,
    RecipientContext,
    RecipientData,
    RecipientFilter,
    RecipientResult,
    RecipientSession,
    SendNotificationResult,
} from './types'

function sessionActor(ctx: {
    context: { session: NonNullable<NotificationActor['session']> }
    headers?: Headers | undefined
}): NotificationActor {
    return { session: ctx.context.session, headers: new Headers(ctx.headers) }
}

type TypedFilterSchema<F extends NotificationFields, K extends NotificationTypes> = z.ZodObject<
    Omit<(typeof notificationFilterSchema)['shape'], 'fields'> & {
        fields: z.ZodOptional<z.ZodType<NotificationFieldFilters<NotificationFieldsOf<F, K>>>>
    },
    typeof notificationFilterSchema extends z.ZodObject<z.core.$ZodShape, infer C> ? C : never
>

type TypedTargetSchema<F extends NotificationFields, K extends NotificationTypes> = z.ZodObject<
    Omit<(typeof userTargetSchema)['shape'], 'filter'> & {
        filter: z.ZodOptional<TypedFilterSchema<F, K>>
    },
    typeof userTargetSchema extends z.ZodObject<z.core.$ZodShape, infer C> ? C : never
>

export function notification<
    TContext = undefined,
    const F extends NotificationFields = {},
    const K extends NotificationTypes = {},
>(options: NotificationOptions<TContext, F, K> = {}) {
    const model = createNotificationModel(options.fields, options.types, options.schema, options.list?.filters)
    const querySchema = listQuerySchema.extend({
        fields: z.custom<NotificationFieldFilters<NotificationFieldsOf<F, K>>>().optional(),
    })
    const countQuerySchema = querySchema.omit({ cursor: true, limit: true, read: true }).optional()
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Refines filter.fields statically while preserving userTargetSchema validation at runtime.
    const targetSchema = userTargetSchema as unknown as TypedTargetSchema<F, K>
    const withList = async <R extends object>(
        ctx: NotificationContext,
        userId: string,
        actor: NotificationActor,
        run: (where: import('@better-auth/core/db/adapter').Where[]) => Promise<R>,
    ): Promise<R & { hooks: import('./types').NotificationHookResult }> => {
        const event: NotificationListContext = {
            operation: 'list',
            userId,
            session: actor.session,
            headers: actor.headers,
        }
        const where = await listScope(options.access?.list, event, model)
        await before(options.hooks?.list?.before, event)
        const result = await run(where)
        const hooks = await after(ctx, options.hooks?.list?.after, event, 'list.after', options.onHookError)
        return { ...result, hooks }
    }
    return {
        id: 'notification',
        ...notificationTransport,
        schema: model.schema,
        endpoints: {
            sendNotification: createAuthEndpoint.serverOnly(
                {
                    method: 'POST',
                    body: z.object({
                        recipients: z.union([z.array(identifier).max(10_000), z.literal('all')]),
                        notification: z.custom<NotificationInput<F, K>>(),
                        idempotencyKey: identifier,
                        cursor: identifier.optional(),
                        limit: z.number().int().min(1).max(100).default(100),
                        filter: z.custom<RecipientFilter<TContext>>((value) => typeof value === 'function').optional(),
                    }),
                },
                async (ctx) => {
                    const prepared = await model.prepare(ctx.body.notification)
                    return send(
                        ctx.context,
                        options,
                        model,
                        {
                            ...ctx.body,
                            notification: prepared.content,
                            contentHash: prepared.contentHash,
                        },
                        serverActor(ctx.headers),
                    )
                },
            ),

            deleteNotification: createAuthEndpoint(
                '/notification/delete',
                {
                    method: 'POST',
                    body: z.strictObject({ id: identifier }),
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    deleteRecord(
                        ctx.context,
                        options,
                        model,
                        ctx.context.session.user.id,
                        ctx.body.id,
                        [],
                        sessionActor(ctx),
                    ),
            ),
            deleteNotifications: createAuthEndpoint(
                '/notification/delete-many',
                {
                    method: 'POST',
                    body: ownBatchSchema,
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    mutateNotifications(
                        ctx.context,
                        options,
                        model,
                        { ...ctx.body, userIds: [ctx.context.session.user.id] },
                        { field: 'delete' },
                        sessionActor(ctx),
                    ),
            ),
            setNotificationsRead: createAuthEndpoint(
                '/notification/set-read-many',
                {
                    method: 'POST',
                    body: ownBatchSchema.extend({ read: z.boolean() }),
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    mutateNotifications(
                        ctx.context,
                        options,
                        model,
                        { ...ctx.body, userIds: [ctx.context.session.user.id] },
                        { field: 'readAt', value: ctx.body.read },
                        sessionActor(ctx),
                    ),
            ),
            setNotificationsArchived: createAuthEndpoint(
                '/notification/set-archived-many',
                {
                    method: 'POST',
                    body: ownBatchSchema.extend({ archived: z.boolean() }),
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    mutateNotifications(
                        ctx.context,
                        options,
                        model,
                        { ...ctx.body, userIds: [ctx.context.session.user.id] },
                        { field: 'archivedAt', value: ctx.body.archived },
                        sessionActor(ctx),
                    ),
            ),
            listUserNotifications: createAuthEndpoint.serverOnly({ method: 'GET', query: targetSchema }, async (ctx) =>
                listUserNotifications(ctx.context, model, ctx.query),
            ),
            getUserUnreadNotificationCount: createAuthEndpoint.serverOnly(
                { method: 'GET', query: targetSchema.pick({ userIds: true, filter: true }) },
                async (ctx) => unreadCount(ctx.context, model, ctx.query),
            ),
            setUserNotificationsRead: createAuthEndpoint.serverOnly(
                { method: 'POST', body: targetSchema.extend({ read: z.boolean() }) },
                async (ctx) =>
                    mutateNotifications(ctx.context, options, model, ctx.body, {
                        field: 'readAt',
                        value: ctx.body.read,
                    }),
            ),
            setUserNotificationsArchived: createAuthEndpoint.serverOnly(
                { method: 'POST', body: targetSchema.extend({ archived: z.boolean() }) },
                async (ctx) =>
                    mutateNotifications(ctx.context, options, model, ctx.body, {
                        field: 'archivedAt',
                        value: ctx.body.archived,
                    }),
            ),
            deleteUserNotifications: createAuthEndpoint.serverOnly(
                { method: 'POST', body: targetSchema },
                async (ctx) => mutateNotifications(ctx.context, options, model, ctx.body, { field: 'delete' }),
            ),
            listNotifications: createAuthEndpoint(
                '/notification/list',
                {
                    method: 'GET',
                    query: querySchema,
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    withList(ctx.context, ctx.context.session.user.id, sessionActor(ctx), (where) =>
                        listNotifications(ctx.context, model, ctx.context.session.user.id, ctx.query, where),
                    ),
            ),
            getUnreadNotificationCount: createAuthEndpoint(
                '/notification/unread-count',
                {
                    method: 'GET',
                    query: countQuerySchema,
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    withList(ctx.context, ctx.context.session.user.id, sessionActor(ctx), async (where) => ({
                        count: await ctx.context.adapter.count({
                            model: 'notification',
                            where: [
                                ...where,
                                ...notificationWhere(
                                    ctx.context.session.user.id,
                                    { archived: 'unarchived', ...ctx.query, read: 'unread' },
                                    model,
                                ),
                            ],
                        }),
                    })),
            ),
            setNotificationRead: createAuthEndpoint(
                '/notification/set-read',
                {
                    method: 'POST',
                    body: z.strictObject({ id: identifier, read: z.boolean() }),
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    setState(
                        ctx.context,
                        options,
                        model,
                        ctx.context.session.user.id,
                        ctx.body.id,
                        'readAt',
                        ctx.body.read,
                        [],
                        sessionActor(ctx),
                    ),
            ),
            setNotificationArchived: createAuthEndpoint(
                '/notification/set-archived',
                {
                    method: 'POST',
                    body: z.strictObject({ id: identifier, archived: z.boolean() }),
                    use: [sessionMiddleware],
                    metadata: { noStore: true },
                },
                async (ctx) =>
                    setState(
                        ctx.context,
                        options,
                        model,
                        ctx.context.session.user.id,
                        ctx.body.id,
                        'archivedAt',
                        ctx.body.archived,
                        [],
                        sessionActor(ctx),
                    ),
            ),
        },
        options,
    } satisfies BetterAuthPlugin
}

declare module '@better-auth/core' {
    interface BetterAuthPluginRegistry<AuthOptions, Options> {
        notification: { creator: typeof notification }
    }
}

/* oxlint-disable no-await-in-loop -- Bounded sequential writes keep hook and adapter load predictable. */
import type { Where } from '@better-auth/core/db/adapter'
import { APIError } from 'better-auth/api'
import * as z from 'zod'

import type { NotificationFields, NotificationFieldFilters, NotificationTypes, NotificationModel } from './fields'
import { serverActor } from './lifecycle'
import { filterConditions, pageIds } from './query'
import { identifier } from './schema'
import { setState, deleteRecord } from './server'
import type { NotificationActor } from './types'
import type {
    Notification,
    NotificationContext,
    NotificationHookResult,
    NotificationOptions,
    StoredNotification,
} from './types'

const ids = z.array(identifier).min(1).max(100)
const page = { limit: z.number().int().min(1).max(100).default(100), cursor: identifier.optional() }
export const notificationFilterSchema = z.strictObject({
    type: z.string().min(1).max(100).optional(),
    read: z.enum(['all', 'read', 'unread']).optional(),
    archived: z.enum(['all', 'archived', 'unarchived']).optional(),
    createdBefore: z.coerce.date<Date | string>().optional(),
    fields: z.unknown().optional(),
})
export const userTargetSchema = z.strictObject({
    userIds: z.union([ids, z.literal('all')]),
    ids: ids.optional(),
    filter: notificationFilterSchema.optional(),
    ...page,
})
export const ownBatchSchema = z.strictObject({ ids, ...page })
export interface NotificationFilter<F extends NotificationFields = {}> {
    type?: string | undefined
    read?: 'all' | 'read' | 'unread' | undefined
    archived?: 'all' | 'archived' | 'unarchived' | undefined
    createdBefore?: Date | string | undefined
    fields?: NotificationFieldFilters<F> | undefined
}
export interface UserNotificationQuery<F extends NotificationFields = {}> {
    userIds: string[] | 'all'
    ids?: string[] | undefined
    filter?: NotificationFilter<F> | undefined
    limit?: number | undefined
    cursor?: string | undefined
}
type Target = z.output<typeof userTargetSchema>

export interface NotificationPage<F extends NotificationFields = {}, K extends NotificationTypes = {}> {
    notifications: Notification<F, K>[]
    nextCursor: string | null
    hasMore: boolean
}
export type NotificationMutation<F extends NotificationFields = {}, K extends NotificationTypes = {}> =
    | { id: string; status: 'updated' | 'unchanged'; notification: Notification<F, K>; hooks: NotificationHookResult }
    | { id: string; status: 'deleted'; hooks: NotificationHookResult }
    | { id: string; status: 'not_found' }
    | { id: string; status: 'failed'; error: { code: string; message: string } }
export interface NotificationBatchResult<F extends NotificationFields = {}, K extends NotificationTypes = {}> {
    results: NotificationMutation<F, K>[]
    nextCursor: string | null
    hasMore: boolean
}

function scope(target: Target, model: { filterWhere: (input: unknown) => Where[] }): Where[] {
    return [
        ...(target.userIds === 'all'
            ? []
            : [{ field: 'userId', operator: 'in' as const, value: [...new Set(target.userIds)] }]),
        ...filterConditions(target.filter, model),
    ]
}

export async function listUserNotifications<F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    model: NotificationModel<F, K>,
    target: Target,
): Promise<NotificationPage<F, K>> {
    const rows = await ctx.adapter.findMany<StoredNotification>({
        model: 'notification',
        where: [
            ...scope(target, model),
            ...(target.ids ? [{ field: 'id', operator: 'in' as const, value: target.ids }] : []),
            ...(target.cursor ? [{ field: 'id', operator: 'gt' as const, value: target.cursor }] : []),
        ],
        sortBy: { field: 'id', direction: 'asc' },
        limit: target.limit + 1,
    })
    const hasMore = rows.length > target.limit
    return {
        notifications: await Promise.all(rows.slice(0, target.limit).map((row) => model.present(row))),
        hasMore,
        nextCursor: hasMore ? rows[target.limit - 1]!.id : null,
    }
}

export async function unreadCount(
    ctx: NotificationContext,
    model: { filterWhere: (input: unknown) => Where[] },
    target: Pick<Target, 'userIds' | 'filter'>,
) {
    return {
        count: await ctx.adapter.count({
            model: 'notification',
            where: scope(
                { ...target, limit: 100, filter: { archived: 'unarchived', ...target.filter, read: 'unread' } },
                model,
            ),
        }),
    }
}

export async function mutateNotifications<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    target: Target,
    operation: { field: 'readAt' | 'archivedAt'; value: boolean } | { field: 'delete' },
    actor: NotificationActor = { ...serverActor(), managed: true },
): Promise<NotificationBatchResult<F, K>> {
    const where = scope(target, model)
    const serial = ctx.options.advanced?.database?.generateId === 'serial'
    // Explicit IDs also produce results for missing/foreign records without distinguishing them.
    let candidates: string[]
    let pageTargetIds: string[]
    let prefetched: Map<string, StoredNotification>
    if (target.ids) {
        candidates = pageIds(target.ids, target.cursor, target.limit, serial)
        pageTargetIds = candidates.slice(0, target.limit)
        const rows =
            pageTargetIds.length > 0
                ? await ctx.adapter.findMany<StoredNotification>({
                      model: 'notification',
                      where: [...where, { field: 'id', operator: 'in' as const, value: pageTargetIds }],
                  })
                : []
        prefetched = new Map(rows.map((row) => [row.id, row]))
    } else {
        const rows = await ctx.adapter.findMany<StoredNotification>({
            model: 'notification',
            where: [
                ...where,
                ...(target.cursor ? [{ field: 'id', operator: 'gt' as const, value: target.cursor }] : []),
            ],
            sortBy: { field: 'id', direction: 'asc' },
            limit: target.limit + 1,
        })
        candidates = rows.map((row) => row.id)
        pageTargetIds = candidates.slice(0, target.limit)
        prefetched = new Map(rows.slice(0, target.limit).map((row) => [row.id, row]))
    }
    const results: NotificationMutation<F, K>[] = []
    for (const id of pageTargetIds) {
        try {
            const row = prefetched.get(id)
            if (!row) {
                results.push({ id, status: 'not_found' })
                continue
            }
            if (operation.field === 'delete') {
                const result = await deleteRecord(ctx, options, model, row.userId, id, where, actor, row)
                results.push(
                    result.deleted ? { id, status: 'deleted', hooks: result.hooks } : { id, status: 'not_found' },
                )
                continue
            }
            const result = await setState(
                ctx,
                options,
                model,
                row.userId,
                id,
                operation.field,
                operation.value,
                where,
                actor,
                row,
            )
            results.push({
                id,
                status: result.changed ? 'updated' : 'unchanged',
                notification: result.notification,
                hooks: result.hooks,
            })
        } catch (error) {
            if (error instanceof APIError && error.body?.code === 'NOTIFICATION_NOT_FOUND') {
                results.push({ id, status: 'not_found' })
                continue
            }
            const known = error instanceof APIError && error.body?.code?.startsWith('NOTIFICATION_')
            if (!known) ctx.logger.error('Notification batch item failed', { id })
            results.push({
                id,
                status: 'failed',
                error: {
                    code: known ? error.body!.code! : 'NOTIFICATION_MUTATION_FAILED',
                    message: known ? error.body!.message! : 'Notification operation failed; retry this ID',
                },
            })
        }
    }
    const hasMore = candidates.length > target.limit
    return { results, hasMore, nextCursor: hasMore ? candidates[target.limit - 1]! : null }
}

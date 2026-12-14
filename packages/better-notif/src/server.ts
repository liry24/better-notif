/* oxlint-disable no-await-in-loop -- Pagination depends on the previous cursor; sequential recipient writes bound database and hook load. */
import type { Where } from '@better-auth/core/db/adapter'
import { APIError } from 'better-auth/api'

import type { NotificationChanges } from './fields'
import type { NotificationFields, NotificationTypes, NotificationModel } from './fields'
import { authorize, before, after, reportHookError, serverActor } from './lifecycle'
import { pageIds } from './query'
import type {
    NotificationActor,
    NotificationCreateContext,
    NotificationMutationContext,
    NotificationLifecycle,
} from './types'
import type {
    Notification,
    NotificationContext,
    NotificationHookResult,
    NotificationOptions,
    RecipientAccount,
    RecipientContext,
    RecipientData,
    RecipientFilter,
    RecipientResult,
    RecipientSession,
    SendNotificationResult,
    StoredNotification,
} from './types'

const uniqueCodes = new Set([
    'SQLITE_CONSTRAINT_UNIQUE',
    'SQLITE_CONSTRAINT',
    '23505',
    '1062',
    'ER_DUP_ENTRY',
    'P2002',
    '2067',
    '1555',
])

function isUniqueConstraintError(error: unknown, depth = 0): boolean {
    if (!error || typeof error !== 'object' || depth > 4) return false
    const code = String(
        Reflect.get(error, 'code') ?? Reflect.get(error, 'errcode') ?? Reflect.get(error, 'errno') ?? '',
    )
    if (uniqueCodes.has(code)) return true
    if (error instanceof Error && /unique|duplicate/iu.test(error.message)) return true
    return isUniqueConstraintError(Reflect.get(error, 'cause'), depth + 1)
}

async function related<T extends { id: string }>(
    adapter: NotificationContext['adapter'],
    model: string,
    where: Where[],
    select: string[],
): Promise<T[]> {
    const rows: T[] = []
    let cursor: string | undefined
    for (let pages = 0; pages < 100; pages++) {
        const page = await adapter.findMany<T>({
            model,
            select,
            limit: 100,
            sortBy: { field: 'id', direction: 'asc' },
            where: [
                ...where,
                ...(cursor === undefined ? [] : [{ field: 'id', operator: 'gt' as const, value: cursor }]),
            ],
        })
        rows.push(...page)
        const next = page.at(-1)?.id
        if (page.length < 100 || !next || next === cursor) return rows
        cursor = next
    }
    return rows
}

const accountFields = [
    'id',
    'userId',
    'accountId',
    'providerId',
    'scope',
    'createdAt',
    'updatedAt',
    'accessTokenExpiresAt',
    'refreshTokenExpiresAt',
] as const
const sessionFields = ['id', 'userId', 'createdAt', 'updatedAt', 'expiresAt', 'ipAddress', 'userAgent'] as const

function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every key in K is copied from source.
    return Object.fromEntries(keys.map((key) => [key, source[key]])) as Pick<T, K>
}

async function recipientData(
    ctx: NotificationContext,
    recipientId: string,
    includeRelated: boolean,
): Promise<RecipientData> {
    const user = await ctx.adapter.findOne<RecipientData['user']>({
        model: 'user',
        where: [{ field: 'id', value: recipientId }],
    })
    if (!user)
        throw new APIError('NOT_FOUND', { code: 'NOTIFICATION_USER_NOT_FOUND', message: 'Recipient does not exist' })
    if (!includeRelated) return { user, accounts: [], sessions: [] }
    const where: Where[] = [{ field: 'userId', value: recipientId }]
    const [accounts, sessions] = await Promise.all([
        related<RecipientAccount>(ctx.adapter, 'account', where, [...accountFields]),
        ctx.options.secondaryStorage
            ? ctx.internalAdapter.listSessions(recipientId, { onlyActiveSessions: true })
            : related<RecipientSession>(
                  ctx.adapter,
                  'session',
                  [...where, { field: 'expiresAt', operator: 'gt', value: new Date() }],
                  [...sessionFields],
              ),
    ])
    // Adapter output transforms can reintroduce unselected fields; project before calling app code.
    return {
        user,
        accounts: accounts.map((row) => pick(row, accountFields)),
        sessions: sessions.map((row) => pick(row, sessionFields)),
    }
}

export interface SendInput<TContext> {
    recipients: string[] | 'all'
    notification: Record<string, unknown>
    contentHash: string
    idempotencyKey: string
    limit: number
    cursor?: string | undefined
    filter?: RecipientFilter<TContext> | undefined
}

export async function send<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    input: SendInput<TContext>,
    actor: NotificationActor = serverActor(),
): Promise<SendNotificationResult<F, K>> {
    const serial = ctx.options.advanced?.database?.generateId === 'serial'
    const ids =
        input.recipients === 'all'
            ? (
                  await ctx.adapter.findMany<{ id: string }>({
                      model: 'user',
                      select: ['id'],
                      limit: input.limit + 1,
                      sortBy: { field: 'id', direction: 'asc' },
                      where: input.cursor === undefined ? [] : [{ field: 'id', operator: 'gt', value: input.cursor }],
                  })
              ).map((user) => user.id)
            : pageIds(input.recipients, input.cursor, input.limit, serial)
    const results: RecipientResult<F, K>[] = []
    // Scan at most 100 candidates per call; use application jobs and ID batches for large audiences.
    for (const userId of ids.slice(0, input.limit)) {
        try {
            results.push(await sendOne(ctx, options, model, input, userId, actor))
        } catch (error) {
            const known = error instanceof APIError && error.body?.code?.startsWith('NOTIFICATION_')
            if (!known) ctx.logger.error('Notification recipient processing failed', { userId })
            results.push({
                userId,
                status: 'failed',
                error: {
                    code: known ? error.body!.code! : 'NOTIFICATION_SEND_FAILED',
                    message: known ? error.body!.message! : 'Recipient processing failed; retry this user ID',
                },
            })
        }
    }
    const hasMore = ids.length > input.limit
    return { results, hasMore, nextCursor: hasMore ? ids[input.limit - 1]! : null }
}

async function sendOne<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    input: SendInput<TContext>,
    userId: string,
    actor: NotificationActor,
): Promise<RecipientResult<F, K>> {
    const where: Where[] = [
        { field: 'userId', value: userId },
        { field: 'idempotencyKey', value: input.idempotencyKey },
    ]
    const existing = await ctx.adapter.findOne<StoredNotification>({ model: 'notification', where })
    let pendingRecipient: Promise<RecipientContext<TContext>> | undefined
    const getRecipient = () =>
        (pendingRecipient ??= (async () => {
            const data = await recipientData(ctx, userId, true)
            return { ...data, context: await options.loadContext?.(data) }
        })())
    const event = async (
        row: StoredNotification | null,
        presented?: Notification<F, K>,
    ): Promise<NotificationCreateContext<TContext, F, K>> => ({
        operation: 'create',
        session: actor.session,
        headers: actor.headers,
        userId,
        record: presented ?? (row ? await model.present(row) : null),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- prepare validated this type and changes removes private/foreign fields.
        changes: model.changes(input.notification) as NotificationChanges<F, K>,
        recipient: await getRecipient(),
        idempotencyKey: input.idempotencyKey,
    })
    if (options.access?.create) await authorize(options.access.create, await event(existing))
    if (existing) return duplicate(existing, input.contentHash, model)
    // Check the recipient even when no application callback needs related data.
    if (!pendingRecipient) await recipientData(ctx, userId, false)
    if (options.loadContext) await getRecipient()
    if (input.filter) {
        const matches = await input.filter(await getRecipient())
        if (typeof matches !== 'boolean')
            throw new APIError('BAD_REQUEST', {
                code: 'NOTIFICATION_INVALID_FILTER_RESULT',
                message: 'The filter must return a boolean',
            })
        if (!matches) return { userId, status: 'skipped' }
    }
    if (options.hooks?.create?.before)
        await before(options.hooks.create.before, { ...(await event(null)), previous: null })
    let created: StoredNotification
    try {
        created = await ctx.adapter.create<StoredNotification>({
            model: 'notification',
            data: {
                ...structuredClone(input.notification),
                contentHash: input.contentHash,
                userId,
                idempotencyKey: input.idempotencyKey,
                createdAt: new Date(),
                readAt: null,
                archivedAt: null,
            },
        })
    } catch (error) {
        if (isUniqueConstraintError(error)) {
            const winner = await ctx.adapter.findOne<StoredNotification>({ model: 'notification', where })
            if (winner) {
                if (options.access?.create) await authorize(options.access.create, await event(winner))
                return duplicate(winner, input.contentHash, model)
            }
        }
        throw error
    }
    const notification = await model.present(created)
    let hooks: NotificationHookResult = { status: 'skipped', failed: [] }
    if (options.hooks?.create?.after) {
        try {
            hooks = await after(
                ctx,
                options.hooks.create.after,
                {
                    ...(await event(created, notification)),
                    record: notification,
                    previous: null,
                },
                'create.after',
                options.onHookError,
            )
        } catch (error) {
            ctx.logger.error('Notification after hook context failed')
            await reportHookError(ctx, options.onHookError, {
                operation: 'create',
                id: notification.id,
                userId,
                hook: 'create.after',
                error,
            })
            hooks = { status: 'failed', failed: ['create.after'] }
        }
    }
    return { userId, status: 'created', notification, hooks }
}
async function duplicate<F extends NotificationFields, K extends NotificationTypes>(
    existing: StoredNotification,
    contentHash: string,
    model: NotificationModel<F, K>,
): Promise<RecipientResult<F, K>> {
    if (existing.contentHash !== contentHash)
        throw new APIError('CONFLICT', {
            code: 'NOTIFICATION_IDEMPOTENCY_CONFLICT',
            message:
                'This recipient and key identify different content or a legacy record without a content fingerprint',
        })
    return {
        userId: existing.userId,
        status: 'duplicate',
        notification: await model.present(existing),
        hooks: { status: 'skipped', failed: [] },
    }
}
export async function setState<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    userId: string,
    id: string,
    field: 'readAt' | 'archivedAt',
    value: boolean,
    conditions: Where[] = [],
    actor: NotificationActor = serverActor(),
    prefetched?: StoredNotification,
) {
    // Filters guard selection and the write; the saved state may no longer match them.
    const where: Where[] = [
        { field: 'id', value: id },
        { field: 'userId', value: userId },
    ]
    const previous =
        prefetched ??
        (await ctx.adapter.findOne<StoredNotification>({
            model: 'notification',
            where: [...where, ...conditions],
        }))
    if (!previous)
        throw new APIError('NOT_FOUND', { code: 'NOTIFICATION_NOT_FOUND', message: 'Notification not found' })
    const record = await model.present(previous)
    const timestamp = value ? new Date() : null
    let hooks: NotificationHookResult = { status: 'skipped', failed: [] }
    let updated: Notification<F, K> | undefined
    const apply = async <O extends 'setRead' | 'setArchived'>(
        operation: O,
        changes: NotificationMutationContext<F, K, O>['changes'],
        policy: ((event: NotificationMutationContext<F, K, O>) => boolean | Promise<boolean>) | undefined,
        lifecycle:
            | NotificationLifecycle<NotificationMutationContext<F, K, O> & { previous: typeof record }>
            | undefined,
    ) => {
        const event = {
            operation,
            changes,
            record,
            userId,
            headers: actor.headers,
            session: actor.session,
            previous: record,
        }
        await authorize(policy, event, actor.managed)
        if ((previous[field] !== null) === value) return 0
        await before(lifecycle?.before, event)
        const changed = await ctx.adapter.updateMany({
            model: 'notification',
            where: [...where, ...conditions, { field, operator: value ? 'eq' : 'ne', value: null }],
            update: { [field]: timestamp },
        })
        if (changed) {
            updated = await model.present({ ...previous, [field]: timestamp })
            hooks = await after(
                ctx,
                lifecycle?.after,
                { ...event, record: updated },
                `${operation}.after`,
                options.onHookError,
            )
        }
        return changed
    }
    const changed =
        field === 'readAt'
            ? await apply('setRead', { readAt: timestamp }, options.access?.setRead, options.hooks?.setRead)
            : await apply(
                  'setArchived',
                  { archivedAt: timestamp },
                  options.access?.setArchived,
                  options.hooks?.setArchived,
              )
    if (changed > 0 && updated) return { notification: updated, changed: true, hooks }
    if ((previous[field] !== null) === value) return { notification: record, changed: false, hooks }
    const row = await ctx.adapter.findOne<StoredNotification>({ model: 'notification', where })
    if (!row) throw new APIError('NOT_FOUND', { code: 'NOTIFICATION_NOT_FOUND', message: 'Notification not found' })
    return { notification: await model.present(row), changed: false, hooks }
}
export async function deleteRecord<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    userId: string,
    id: string,
    conditions: Where[] = [],
    actor: NotificationActor = serverActor(),
    prefetched?: StoredNotification,
) {
    const where: Where[] = [{ field: 'id', value: id }, { field: 'userId', value: userId }, ...conditions]
    const row = prefetched ?? (await ctx.adapter.findOne<StoredNotification>({ model: 'notification', where }))
    if (!row) return { deleted: false, hooks: { status: 'skipped', failed: [] } satisfies NotificationHookResult }
    const record = await model.present(row)
    const event: NotificationMutationContext<F, K, 'delete'> & { previous: typeof record } = {
        operation: 'delete',
        record,
        previous: record,
        changes: {},
        userId,
        session: actor.session,
        headers: actor.headers,
    }
    await authorize(options.access?.delete, event, actor.managed)
    await before(options.hooks?.delete?.before, event)
    const deleted = (await ctx.adapter.deleteMany({ model: 'notification', where })) > 0
    const hooks: NotificationHookResult = deleted
        ? await after(ctx, options.hooks?.delete?.after, event, 'delete.after', options.onHookError)
        : { status: 'skipped', failed: [] }
    return { deleted, hooks }
}

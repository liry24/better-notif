import type { Where } from '@better-auth/core/db/adapter'
import { APIError } from 'better-auth/api'
import * as z from 'zod'

import type { NotificationFields, NotificationFieldsOf, NotificationTypes, NotificationModel } from './fields'
import { identifier } from './schema'
import type { NotificationListQuery } from './schema'
import type { NotificationContext, NotificationList, StoredNotification } from './types'

const cursorSchema = z.tuple([z.iso.datetime(), identifier])
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function encodeBase64Url(text: string): string {
    let binary = ''
    for (const byte of encoder.encode(text)) binary += String.fromCharCode(byte)
    return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

function decodeBase64Url(encoded: string): string {
    if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) throw new TypeError('Invalid base64url')
    const padded = encoded.replace(/-/gu, '+').replace(/_/gu, '/').padEnd(Math.ceil(encoded.length / 4) * 4, '=')
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return decoder.decode(bytes)
}

export function compareUtf8(a: string, b: string): number {
    const left = encoder.encode(a)
    const right = encoder.encode(b)
    const len = Math.min(left.length, right.length)
    for (let i = 0; i < len; i++) {
        if (left[i] !== right[i]) return left[i]! - right[i]!
    }
    return left.length - right.length
}

export function compareId(a: string, b: string, serial: boolean): number {
    return serial ? Number(a) - Number(b) : compareUtf8(a, b)
}

function decodeCursor(cursor?: string) {
    if (!cursor) return undefined
    try {
        const [date, id] = cursorSchema.parse(JSON.parse(decodeBase64Url(cursor)))
        return { createdAt: new Date(date), id }
    } catch {
        throw new APIError('BAD_REQUEST', {
            code: 'NOTIFICATION_INVALID_CURSOR',
            message: 'Invalid notification cursor',
        })
    }
}

export function notificationWhere(
    userId: string,
    query: { type?: string | undefined; read?: string | undefined; archived?: string | undefined; fields?: unknown },
    model: { filterWhere: (input: unknown) => Where[] },
): Where[] {
    const where: Where[] = [{ field: 'userId', value: userId }, ...model.filterWhere(query.fields)]
    if (query.type !== undefined) where.push({ field: 'type', value: query.type })
    if (query.read && query.read !== 'all')
        where.push({ field: 'readAt', operator: query.read === 'unread' ? 'eq' : 'ne', value: null })
    if (query.archived && query.archived !== 'all')
        where.push({ field: 'archivedAt', operator: query.archived === 'unarchived' ? 'eq' : 'ne', value: null })
    return where
}

async function pageRows(ctx: NotificationContext, where: Where[], limit: number, cursor?: string) {
    const anchor = decodeCursor(cursor)
    const fetch = (conditions: Where[], field: 'createdAt' | 'id', size: number) =>
        ctx.adapter.findMany<StoredNotification>({
            model: 'notification',
            where: [...where, ...conditions],
            limit: size,
            sortBy: { field, direction: 'desc' },
        })
    const tied = anchor
        ? await fetch(
              [
                  { field: 'createdAt', value: anchor.createdAt },
                  { field: 'id', operator: 'lt', value: anchor.id },
              ],
              'id',
              limit + 1,
          )
        : []
    if (tied.length === limit + 1) return tied
    const older = await fetch(
        anchor ? [{ field: 'createdAt', operator: 'lt', value: anchor.createdAt }] : [],
        'createdAt',
        limit + 1 - tied.length,
    )
    if (!older.length) return tied
    // The adapter supports one sort field. Complete only the boundary timestamp's tie group,
    // then sort the already complete groups locally; each native query remains bounded.
    const boundary = older.at(-1)!.createdAt
    // Better Auth returns serial IDs as strings but compares cursor IDs as numbers.
    const serial = ctx.options.advanced?.database?.generateId === 'serial'
    const complete = older
        .filter((row) => row.createdAt.getTime() > boundary.getTime())
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || compareId(b.id, a.id, serial))
    const boundaryRows = await fetch(
        [{ field: 'createdAt', value: boundary }],
        'id',
        limit + 1 - tied.length - complete.length,
    )
    return [...tied, ...complete, ...boundaryRows]
}

export async function listNotifications<F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    model: NotificationModel<F, K>,
    userId: string,
    query: NotificationListQuery<NotificationFieldsOf<F, K>>,
    accessWhere: Where[] = [],
): Promise<Omit<NotificationList<F, K>, 'hook'>> {
    const limit = query.limit ?? 20
    const where = [...notificationWhere(userId, query, model), ...accessWhere]
    const [rows, total] = await Promise.all([
        pageRows(ctx, where, limit, query.cursor),
        ctx.adapter.count({ model: 'notification', where }),
    ])
    const hasMore = rows.length > limit
    const last = rows[limit - 1]
    return {
        notifications: await Promise.all(rows.slice(0, limit).map((row) => model.present(row))),
        total,
        hasMore,
        nextCursor:
            hasMore && last
                ? encodeBase64Url(JSON.stringify([last.createdAt.toISOString(), last.id]))
                : null,
    }
}

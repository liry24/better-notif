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
    const padded = encoded
        .replace(/-/gu, '+')
        .replace(/_/gu, '/')
        .padEnd(Math.ceil(encoded.length / 4) * 4, '=')
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return decoder.decode(bytes)
}

export function compareUtf8(a: string, b: string): number {
    const len = Math.min(a.length, b.length)
    for (let i = 0; i < len; i++) {
        const ca = a.charCodeAt(i)
        const cb = b.charCodeAt(i)
        if (ca !== cb) {
            if (ca < 0xd800 && cb < 0xd800) return ca - cb
            const left = encoder.encode(a)
            const right = encoder.encode(b)
            const byteLen = Math.min(left.length, right.length)
            for (let j = 0; j < byteLen; j++) {
                if (left[j] !== right[j]) return left[j]! - right[j]!
            }
            return left.length - right.length
        }
    }
    return a.length - b.length
}

const unsignedInt = /^(?:0|[1-9]\d*)$/u

export function compareId(a: string, b: string, serial: boolean): number {
    if (!serial) return compareUtf8(a, b)
    const aNum = unsignedInt.test(a)
    const bNum = unsignedInt.test(b)
    if (aNum && bNum) return a.length !== b.length ? a.length - b.length : compareUtf8(a, b)
    if (aNum !== bNum) return aNum ? -1 : 1
    return compareUtf8(a, b)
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

export function pageIds(ids: readonly string[], cursor: string | undefined, limit: number, serial: boolean): string[] {
    return [...new Set(ids)]
        .toSorted((a, b) => compareId(a, b, serial))
        .filter((id) => cursor === undefined || compareId(id, cursor, serial) > 0)
        .slice(0, limit + 1)
}

export function filterConditions(
    filter:
        | {
              type?: string | undefined
              read?: string | undefined
              archived?: string | undefined
              createdBefore?: Date | undefined
              fields?: unknown
          }
        | undefined,
    model: { filterWhere: (input: unknown) => Where[] },
): Where[] {
    if (!filter) return []
    const where: Where[] = [...model.filterWhere(filter.fields)]
    if (filter.type !== undefined) where.push({ field: 'type', value: filter.type })
    if (filter.createdBefore) where.push({ field: 'createdAt', operator: 'lt', value: filter.createdBefore })
    if (filter.read && filter.read !== 'all')
        where.push({ field: 'readAt', operator: filter.read === 'unread' ? 'eq' : 'ne', value: null })
    if (filter.archived && filter.archived !== 'all')
        where.push({ field: 'archivedAt', operator: filter.archived === 'unarchived' ? 'eq' : 'ne', value: null })
    return where
}

export function notificationWhere(
    userId: string,
    query: { type?: string | undefined; read?: string | undefined; archived?: string | undefined; fields?: unknown },
    model: { filterWhere: (input: unknown) => Where[] },
): Where[] {
    return [{ field: 'userId', value: userId }, ...filterConditions(query, model)]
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
        .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || compareId(b.id, a.id, serial))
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
): Promise<Omit<NotificationList<F, K>, 'hooks'>> {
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
        nextCursor: hasMore && last ? encodeBase64Url(JSON.stringify([last.createdAt.toISOString(), last.id])) : null,
    }
}

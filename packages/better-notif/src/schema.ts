import type { BetterAuthPluginDBSchema } from '@better-auth/core/db'
import * as z from 'zod'

import type { NotificationFields, NotificationFieldFilters } from './fields'

export const identifier = z.string().min(1).max(256)

function isSafeHref(value: string) {
    // oxlint-disable-next-line no-control-regex -- Reject URL controls before the URL parser normalizes them.
    if (value !== value.trim() || /[\u0000-\u0020\\]/u.test(value)) return false
    if (value.startsWith('/')) return !value.startsWith('//')
    if (!/^https?:\/\//iu.test(value)) return false
    try {
        const authority = value.slice(value.indexOf('://') + 3).split(/[/?#]/u)[0] ?? ''
        if (authority.includes('@')) return false
        const url = new URL(value)
        return !url.username && !url.password
    } catch {
        return false
    }
}

export const actionSchema = z.strictObject({
    id: identifier,
    label: z.string().min(1).max(200),
    href: z.string().max(2048).refine(isSafeHref, 'Use an app path or an HTTP(S) URL').optional(),
})

export const contentSchema = z.object({
    type: z.string().min(1).max(100),
    title: z.string().min(1).max(500),
    body: z.string().max(10_000).nullable().default(null),
    actions: z
        .array(actionSchema)
        .max(10)
        .default([])
        .refine(
            (actions) => new Set(actions.map((action) => action.id)).size === actions.length,
            'Action IDs must be unique within a notification',
        ),
})

export const listQuerySchema = z.strictObject({
    limit: z.coerce.number<number>().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(1024).optional(),
    type: z.string().min(1).max(100).optional(),
    read: z.enum(['all', 'read', 'unread']).default('all'),
    archived: z.enum(['all', 'archived', 'unarchived']).default('unarchived'),
})

export const schema = {
    notification: {
        fields: {
            userId: { type: 'string', required: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
            idempotencyKey: { type: 'string', required: true, returned: false },
            type: { type: 'string', required: true },
            title: { type: 'string', required: true },
            body: { type: 'string', required: false },
            contentHash: { type: 'string', required: false, returned: false },
            actions: { type: 'json', required: true },
            createdAt: { type: 'date', required: true },
            readAt: { type: 'date', required: false },
            archivedAt: { type: 'date', required: false },
        },
        indexes: [{ fields: ['userId', 'idempotencyKey'], unique: true }, { fields: ['userId', 'createdAt'] }],
    },
} satisfies BetterAuthPluginDBSchema

export type NotificationAction = z.infer<typeof actionSchema>
export type BaseInput = z.input<typeof contentSchema>
export type BaseContent = z.output<typeof contentSchema>
export type NotificationListQuery<F extends NotificationFields = {}> = z.input<typeof listQuerySchema> & {
    fields?: NotificationFieldFilters<F> | undefined
}

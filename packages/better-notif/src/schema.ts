import type { BetterAuthPluginDBSchema } from '@better-auth/core/db'
import * as z from 'zod'

import type { NotificationFields, NotificationFieldFilters } from './fields'

export const identifier = z.string().min(1).max(256)

export const contentSchema = z.object({
    type: z.string().min(1).max(100),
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
            contentHash: { type: 'string', required: false, returned: false },
            createdAt: { type: 'date', required: true },
            readAt: { type: 'date', required: false },
            archivedAt: { type: 'date', required: false },
        },
        indexes: [{ fields: ['userId', 'idempotencyKey'], unique: true }, { fields: ['userId', 'createdAt'] }],
    },
} satisfies BetterAuthPluginDBSchema

export type BaseInput = z.input<typeof contentSchema>
export type BaseContent = z.output<typeof contentSchema>
export interface NotificationListQuery<F extends NotificationFields = {}> {
    limit?: number | undefined
    cursor?: string | undefined
    type?: string | undefined
    read?: 'all' | 'read' | 'unread' | undefined
    archived?: 'all' | 'archived' | 'unarchived' | undefined
    fields?: NotificationFieldFilters<F> | undefined
}

import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'

import { encodeNotificationDates, isNotificationPath, notificationDateHeader } from './transport'

function mutationOutcome(value: unknown): Record<string, unknown> | undefined {
    const data: Record<string, unknown> = Object.assign<Record<string, unknown>, unknown>({}, value)
    if (Array.isArray(data.results)) {
        const mutationResults = data.results.map((result: Record<string, unknown>) => {
            const { notification: _, ...outcome } = result
            return outcome
        })
        return {
            mutationResults,
            ...('nextCursor' in data ? { nextCursor: data.nextCursor } : {}),
            ...('hasMore' in data ? { hasMore: data.hasMore } : {}),
        }
    }
    if (data.notification !== null && typeof data.notification === 'object') {
        return {
            mutationResults: [
                {
                    ...('id' in data.notification ? { id: data.notification.id } : {}),
                    status: 'changed' in data && data.changed ? 'updated' : 'unchanged',
                    ...('hooks' in data ? { hooks: data.hooks } : {}),
                },
            ],
        }
    }
    return undefined
}

export const notificationTransport = {
    hooks: {
        after: [
            {
                matcher: (ctx) => !!ctx.request && isNotificationPath(ctx.path),
                handler: createAuthMiddleware(async (ctx) => {
                    const value: unknown = ctx.context.returned
                    if (value instanceof APIError || value instanceof Response || value === undefined) return
                    let metadata: string
                    try {
                        metadata = encodeNotificationDates(value)
                    } catch (error) {
                        if (!(error instanceof RangeError)) throw error
                        throw new APIError('INTERNAL_SERVER_ERROR', {
                            code: 'NOTIFICATION_TRANSPORT_LIMIT',
                            message:
                                'Notification date metadata exceeds 8 KiB. Mutations are not rolled back; inspect mutationResults. Use a smaller page or batch, or reduce date fields.',
                            ...mutationOutcome(value),
                        })
                    }
                    ctx.setHeader(notificationDateHeader, metadata)
                    const exposed = ctx.context.responseHeaders?.get('access-control-expose-headers')
                    const items = exposed
                        ? exposed
                              .split(',')
                              .map((header) => header.trim())
                              .filter(Boolean)
                        : []
                    if (!items.some((header) => header.toLowerCase() === notificationDateHeader)) {
                        ctx.setHeader(
                            'access-control-expose-headers',
                            items.length ? `${items.join(', ')}, ${notificationDateHeader}` : notificationDateHeader,
                        )
                    }
                }),
            },
        ],
    },
} satisfies Pick<BetterAuthPlugin, 'hooks'>

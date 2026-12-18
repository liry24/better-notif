import type { Where } from '@better-auth/core/db/adapter'
import { APIError } from 'better-auth/api'

import type {
    NotificationActor,
    NotificationAfterHook,
    NotificationContext,
    NotificationHookResult,
    NotificationListContext,
    NotificationOperation,
    NotificationOptions,
} from './types'

export function serverActor(headers?: Headers): NotificationActor {
    return { session: null, headers: new Headers(headers) }
}
export function isolated<T extends { headers: Headers }>(event: T): T {
    const data = { ...event } as Record<string, unknown>
    delete data.headers
    if (data.recipient && typeof data.recipient === 'object') {
        const recipient = { ...data.recipient }
        const context = Reflect.get(recipient, 'context')
        Reflect.deleteProperty(recipient, 'context')
        data.recipient = recipient
        const copied = structuredClone(data)
        // `copied.recipient` was cloned from the plain object created above.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Cloned recipient object preserves object shape.
        Reflect.set(copied.recipient as object, 'context', context)
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Copy the same callback fields while rebuilding Headers.
        return { ...copied, headers: new Headers(event.headers) } as T
    }
    const copied = structuredClone(data)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Copy the same callback fields while rebuilding Headers.
    return { ...copied, headers: new Headers(event.headers) } as T
}
export async function reportHookError(
    ctx: NotificationContext,
    onHookError: NotificationOptions['onHookError'],
    event: {
        operation: NotificationOperation
        id: string | null
        userId: string
        hook: NotificationAfterHook
        error: unknown
    },
) {
    if (!onHookError) return
    try {
        await onHookError(event)
    } catch (handlerError) {
        ctx.logger.error('Notification hook error callback failed', {
            operation: event.operation,
            hook: event.hook,
            error: handlerError instanceof Error ? handlerError.message : 'Unknown error',
        })
    }
}
export async function authorize<E extends { headers: Headers }>(
    policy: ((event: E) => boolean | Promise<boolean>) | undefined,
    event: E,
    managed = false,
) {
    if (managed || !policy) return
    let allowed: unknown
    try {
        allowed = await policy(isolated(event))
    } catch (error) {
        if (error instanceof APIError) throw error
        allowed = false
    }
    if (allowed !== true)
        throw new APIError('FORBIDDEN', {
            code: 'NOTIFICATION_ACCESS_DENIED',
            message: 'Notification operation denied',
        })
}
export async function before<E extends { headers: Headers }>(
    hook: ((event: E) => void | Promise<void>) | undefined,
    event: E,
) {
    if (!hook) return
    try {
        const result: unknown = await hook(isolated(event))
        if (typeof result === 'boolean') throw new Error('Unexpected hook result')
    } catch (error) {
        if (error instanceof APIError) throw error
        throw new APIError('INTERNAL_SERVER_ERROR', {
            code: 'NOTIFICATION_HOOK_FAILED',
            message: 'Notification before hook failed',
        })
    }
}
export async function after<
    E extends { headers: Headers; operation: NotificationOperation; userId: string; record?: { id: string } | null },
>(
    ctx: NotificationContext,
    hook: ((event: E) => void | Promise<void>) | undefined,
    event: E,
    hookName: NotificationAfterHook,
    onHookError?: NotificationOptions['onHookError'],
): Promise<NotificationHookResult> {
    if (!hook) return { status: 'skipped', failed: [] }
    try {
        const result: unknown = await hook(isolated(event))
        if (typeof result === 'boolean') throw new Error('Unexpected hook result')
        return { status: 'completed', failed: [] }
    } catch (error) {
        ctx.logger.error('Notification after hook failed; the completed operation is not retried', {
            operation: event.operation,
            hook: hookName,
            error: error instanceof Error ? error.message : 'Unknown error',
        })
        await reportHookError(ctx, onHookError, {
            operation: event.operation,
            id: event.record?.id ?? null,
            userId: event.userId,
            hook: hookName,
            error,
        })
        return { status: 'failed', failed: [hookName] }
    }
}
export async function listScope(
    policy: ((event: NotificationListContext) => unknown) | undefined,
    event: NotificationListContext,
    model: { scopeWhere: (scope: unknown) => Where[] },
): Promise<Where[]> {
    if (!policy) return []
    let allowed: unknown
    try {
        allowed = await policy(isolated(event))
    } catch (error) {
        if (error instanceof APIError) throw error
        allowed = false
    }
    if (allowed === false)
        throw new APIError('FORBIDDEN', { code: 'NOTIFICATION_ACCESS_DENIED', message: 'Notification listing denied' })
    return model.scopeWhere(allowed)
}

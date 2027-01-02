/* oxlint-disable no-await-in-loop -- Pages are processed sequentially by cursor and caller backpressure. */
import type { NotificationFields, NotificationInput, NotificationTypes } from './fields'
import { compareId } from './query'
import type { RecipientFilter, SendNotificationResult } from './types'

export interface SendNotificationBody<
    TContext = undefined,
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> {
    recipients: string[] | 'all'
    notification: NotificationInput<F, K>
    idempotencyKey: string
    cursor?: string | undefined
    limit?: number | undefined
    filter?: RecipientFilter<TContext> | undefined
}

export interface SendNotificationCallInput<
    TContext = undefined,
    F extends NotificationFields = {},
    K extends NotificationTypes = {},
> {
    recipients: readonly string[] | 'all'
    notification: NotificationInput<F, K>
    idempotencyKey: string
    cursor?: string | undefined
    limit?: number | undefined
    filter?: RecipientFilter<TContext> | undefined
}

export interface SendIterationControl<F extends NotificationFields = {}, K extends NotificationTypes = {}> {
    signal?: AbortSignal | undefined
    maxPages?: number | undefined
    serial?: boolean | undefined
    onPage?: ((page: SendNotificationResult<F, K>) => void | Promise<void>) | undefined
}

export interface DrainSendSummary {
    counts: {
        created: number
        duplicate: number
        skipped: number
        hookFailed: number
        failed: number
    }
    failures: { userId: string; code: string; message: string }[]
    pages: number
    lastCursor: string | null
    completed: boolean
}

function validateLimit(limit: number | undefined): number {
    if (limit === undefined) return 100
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new RangeError('Notification batch limit must be an integer between 1 and 100')
    }
    return limit
}

function validateMaxPages(maxPages: number | undefined): number | undefined {
    if (maxPages === undefined) return undefined
    if (!Number.isFinite(maxPages) || maxPages < 0 || !Number.isInteger(maxPages))
        throw new RangeError('maxPages must be a non-negative integer')
    return maxPages
}

function prepareRecipients(recipients: readonly string[], cursor: string | undefined, serial: boolean): string[] {
    const sorted = [...new Set(recipients)].toSorted((a, b) => compareId(a, b, serial))
    return cursor === undefined ? sorted : sorted.filter((id) => compareId(id, cursor, serial) > 0)
}

async function* iteratePages<TContext, F extends NotificationFields, K extends NotificationTypes>(
    sendFn: (args: { body: SendNotificationBody<TContext, F, K> }) => Promise<SendNotificationResult<F, K>>,
    input: SendNotificationCallInput<TContext, F, K>,
    control?: SendIterationControl<F, K>,
): AsyncGenerator<SendNotificationResult<F, K>, boolean> {
    const limit = validateLimit(input.limit)
    const maxPages = validateMaxPages(control?.maxPages)
    const serial = control?.serial ?? false
    let pages = 0

    if (Array.isArray(input.recipients)) {
        const remaining = prepareRecipients(input.recipients, input.cursor, serial)
        if (remaining.length === 0) return !control?.signal?.aborted
        for (let offset = 0; ; offset += limit) {
            if (control?.signal?.aborted) return false
            if (maxPages !== undefined && pages >= maxPages) return false
            const chunk = remaining.slice(offset, offset + limit)
            const hasMore = offset + chunk.length < remaining.length
            const nextCursor = hasMore ? chunk.at(-1)! : null
            const raw = await sendFn({
                body: {
                    recipients: chunk,
                    notification: input.notification,
                    idempotencyKey: input.idempotencyKey,
                    limit,
                    ...(input.filter === undefined ? {} : { filter: input.filter }),
                },
            })
            const page: SendNotificationResult<F, K> = {
                results: raw.results,
                hasMore,
                nextCursor,
            }
            pages++
            await control?.onPage?.(page)
            yield page
            if (!hasMore) return true
        }
    }

    let cursor = input.cursor
    while (true) {
        if (control?.signal?.aborted) return false
        if (maxPages !== undefined && pages >= maxPages) return false
        const page = await sendFn({
            body: {
                recipients: 'all',
                notification: input.notification,
                idempotencyKey: input.idempotencyKey,
                limit,
                ...(cursor === undefined ? {} : { cursor }),
                ...(input.filter === undefined ? {} : { filter: input.filter }),
            },
        })
        pages++
        await control?.onPage?.(page)
        yield page
        if (!page.hasMore) return true
        if (!page.nextCursor) return false
        cursor = page.nextCursor
    }
}

export async function* iterateSendNotification<TContext, F extends NotificationFields, K extends NotificationTypes>(
    sendFn: (args: { body: SendNotificationBody<TContext, F, K> }) => Promise<SendNotificationResult<F, K>>,
    input: SendNotificationCallInput<TContext, F, K>,
    control?: SendIterationControl<F, K>,
): AsyncGenerator<SendNotificationResult<F, K>, void> {
    yield* iteratePages(sendFn, input, control)
}

export async function drainSendNotification<TContext, F extends NotificationFields, K extends NotificationTypes>(
    sendFn: (args: { body: SendNotificationBody<TContext, F, K> }) => Promise<SendNotificationResult<F, K>>,
    input: SendNotificationCallInput<TContext, F, K>,
    control?: SendIterationControl<F, K>,
): Promise<DrainSendSummary> {
    const counts = {
        created: 0,
        duplicate: 0,
        skipped: 0,
        hookFailed: 0,
        failed: 0,
    }
    const failures: { userId: string; code: string; message: string }[] = []
    let pages = 0
    let lastCursor: string | null = input.cursor ?? null

    const iterator = iteratePages(sendFn, input, control)
    while (true) {
        const step = await iterator.next()
        if (step.done) {
            return {
                counts,
                failures,
                pages,
                lastCursor: step.value && pages === 0 ? null : lastCursor,
                completed: step.value,
            }
        }
        const page = step.value
        pages++
        lastCursor = page.nextCursor
        for (const result of page.results) {
            switch (result.status) {
                case 'created':
                    counts.created++
                    if (result.hooks.status === 'failed') counts.hookFailed++
                    break
                case 'duplicate':
                    counts.duplicate++
                    break
                case 'skipped':
                    counts.skipped++
                    break
                case 'failed':
                    counts.failed++
                    failures.push({
                        userId: result.userId,
                        code: result.error.code,
                        message: result.error.message,
                    })
                    break
            }
        }
    }
}

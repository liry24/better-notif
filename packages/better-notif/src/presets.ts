import type { StandardSchemaV1 } from '@standard-schema/spec'
import * as z from 'zod'

export interface NotificationAction {
    label: string
    href: string
}

export interface InboxFieldsOptions {
    titleMaxLength?: number | undefined
    bodyMaxLength?: number | undefined
}

export function isSafeNotificationHref(value: string): boolean {
    if (typeof value !== 'string') return false
    if (!value.length || value.length > 2048 || value !== value.trim()) return false
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i)
        if (code <= 0x1f || code === 0x7f || code === 0x5c) return false
    }
    if (value.startsWith('/')) {
        if (value.startsWith('//')) return false
        try {
            return new URL(value, 'https://notification.invalid').origin === 'https://notification.invalid'
        } catch {
            return false
        }
    }
    if (!/^https?:\/\//iu.test(value)) return false
    try {
        const parsed = new URL(value)
        return (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            parsed.hostname.length > 0 &&
            !parsed.username &&
            !parsed.password &&
            !/^https?:\/\/[^/?#]*@/iu.test(value)
        )
    } catch {
        return false
    }
}

const zodSafeHrefSchema = z.string().trim().refine(isSafeNotificationHref, 'Invalid notification href')

export const safeHrefSchema: StandardSchemaV1<string, string> = zodSafeHrefSchema

export function inboxFields(options?: InboxFieldsOptions) {
    const titleMaxLength = options?.titleMaxLength ?? 200
    const bodyMaxLength = options?.bodyMaxLength ?? 2000
    if (!Number.isInteger(titleMaxLength) || titleMaxLength < 1)
        throw new RangeError('titleMaxLength must be a positive integer')
    if (!Number.isInteger(bodyMaxLength) || bodyMaxLength < 1)
        throw new RangeError('bodyMaxLength must be a positive integer')
    const titleValidate: StandardSchemaV1<string, string> = z.string().trim().min(1).max(titleMaxLength)
    const bodyValidate: StandardSchemaV1<string | null, string | null> = z
        .string()
        .trim()
        .min(1)
        .max(bodyMaxLength)
        .nullable()
    const hrefValidate: StandardSchemaV1<string | null, string | null> = zodSafeHrefSchema.nullable()
    return {
        title: { type: 'string', required: true, validate: titleValidate },
        body: { type: 'string', required: false, validate: bodyValidate },
        href: { type: 'string', required: false, validate: hrefValidate },
    } as const
}

export function inboxActionField(maxItems = 5) {
    if (!Number.isInteger(maxItems) || maxItems < 1) throw new RangeError('maxItems must be a positive integer')
    const actionValidate: StandardSchemaV1<NotificationAction[], NotificationAction[]> = z
        .array(
            z.strictObject({
                label: z.string().trim().min(1).max(80),
                href: zodSafeHrefSchema,
            }),
        )
        .max(maxItems)
    return {
        actions: {
            type: 'json',
            defaultValue: (): NotificationAction[] => [],
            validate: actionValidate,
        },
    } as const
}

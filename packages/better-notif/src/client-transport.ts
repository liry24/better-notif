import type { BetterFetchPlugin } from '@better-fetch/fetch'

import {
    decodeNotificationDates,
    isNotificationPath,
    notificationDateHeader,
    parseNotificationTransport,
} from './transport'

function isNotificationRequest(request: { url: string | URL; baseURL?: string | undefined }): boolean {
    const hasOrigin =
        typeof location !== 'undefined' && typeof location.origin === 'string' && location.origin !== 'null'
    const origin = hasOrigin ? location.origin : 'http://notification.invalid'
    let url: URL
    try {
        url = new URL(request.url, origin)
    } catch {
        return false
    }
    const pathname = url.pathname.replace(/\/$/u, '')
    if (request.baseURL !== undefined && request.baseURL !== '') {
        let base: URL
        try {
            base = new URL(request.baseURL, origin)
        } catch {
            return false
        }
        const prefix = base.pathname.replace(/\/$/u, '')
        const isAbsoluteBase = /^[a-zA-Z][a-zA-Z\d+.-]*:|^\/\//u.test(request.baseURL.trim())
        if (isAbsoluteBase || hasOrigin) {
            return (
                url.origin === base.origin &&
                pathname.startsWith(prefix) &&
                isNotificationPath(pathname.slice(prefix.length))
            )
        }
        if (typeof request.url === 'string' && request.url.trimStart().startsWith('//')) return false
        return pathname.startsWith(prefix) && isNotificationPath(pathname.slice(prefix.length))
    }
    if (url.origin !== origin) return false
    const index = pathname.lastIndexOf('/notification/')
    return index >= 0 && isNotificationPath(pathname.slice(index))
}

export const notificationFetchPlugin = {
    id: 'notification-transport',
    name: 'Notification transport',
    hooks: {
        onResponse({ request, response }) {
            if (!response.ok || !isNotificationRequest(request)) return
            const paths = decodeNotificationDates(response.headers.get(notificationDateHeader))
            // This public hook runs before validation, success callbacks, and atom updates in both supported peers.
            request.jsonParser = (text) => parseNotificationTransport(text, paths)
        },
    },
} satisfies BetterFetchPlugin

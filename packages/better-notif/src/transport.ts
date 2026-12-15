export const notificationDateHeader = 'x-better-notif-date-paths'
export const notificationDateLimit = 8192
export const notificationDateDepthLimit = 32
export const notificationDatePathLimit = 512
export const notificationDateNodeLimit = 100_000

const routes = new Set([
    '/notification/list',
    '/notification/unread-count',
    '/notification/set-read',
    '/notification/set-archived',
    '/notification/set-read-many',
    '/notification/set-archived-many',
    '/notification/delete',
    '/notification/delete-many',
])

export function isNotificationPath(path: string | undefined): boolean {
    return path !== undefined && routes.has(path)
}

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object'
}

function isDate(value: unknown): value is Date {
    return value instanceof Date || Object.prototype.toString.call(value) === '[object Date]'
}

function safeKey(key: unknown): key is string {
    return typeof key === 'string' && !['__proto__', 'prototype', 'constructor'].includes(key)
}

function isCompatiblePath(target: unknown, path: readonly string[], index = 0): boolean {
    if (index === path.length) return target === null || isDate(target)
    const key = path[index]!
    if (key === '*') return Array.isArray(target) && target.every((item) => isCompatiblePath(item, path, index + 1))
    if (!record(target)) return false
    if (!Object.hasOwn(target, key)) return true
    return isCompatiblePath(target[key], path, index + 1)
}

export function notificationDatePaths(value: unknown): string[][] {
    const ancestors = new Set<object>()
    const budget = { count: 0 }

    function visit(node: unknown, depth: number): string[][] {
        if (depth > notificationDateDepthLimit) throw new RangeError('Notification date metadata exceeds depth limit')
        budget.count++
        if (budget.count > notificationDateNodeLimit)
            throw new RangeError('Notification date metadata exceeds node limit')
        if (isDate(node)) return Number.isFinite(node.getTime()) ? [[]] : []
        if (!record(node)) return []
        if (ancestors.has(node)) throw new RangeError('Notification date metadata contains cyclic reference')
        ancestors.add(node)
        try {
            if (!Array.isArray(node)) {
                const paths: string[][] = []
                for (const [key, child] of Object.entries(node)) {
                    const childPaths = visit(child, depth + 1)
                    if (childPaths.length > 0 && (key === '*' || !safeKey(key)))
                        throw new RangeError('Invalid notification date path key')
                    for (const path of childPaths) paths.push([key, ...path])
                }
                return paths
            }
            const children = Object.entries(node).map(([key, child]) => ({ key, paths: visit(child, depth + 1) }))
            // A full 100-item page exceeds the header budget without coalescing repeated array paths.
            // Only merge existing Date/null suffixes; missing batch-result branches are skipped, ISO strings never qualify.
            const merged = new Map<string, string[]>()
            const checked = new Set<string>()
            for (const { paths } of children) {
                for (const path of paths) {
                    const identity = JSON.stringify(path)
                    if (checked.has(identity)) continue
                    checked.add(identity)
                    if (node.every((child: unknown) => isCompatiblePath(child, path))) merged.set(identity, path)
                }
            }
            return [
                ...[...merged.values()].map((path) => ['*', ...path]),
                ...children.flatMap(({ key, paths }) =>
                    paths.filter((path) => !merged.has(JSON.stringify(path))).map((path) => [key, ...path]),
                ),
            ]
        } finally {
            ancestors.delete(node)
        }
    }

    const paths = visit(value, 0)
    if (paths.length > notificationDatePathLimit) throw new RangeError('Notification date metadata exceeds path limit')
    return paths
}

export function encodeNotificationDates(value: unknown): string {
    const metadata = JSON.stringify({ v: 1, paths: notificationDatePaths(value) }).replace(
        /[^\x20-\x7e]/gu,
        (characters) =>
            characters
                .split('')
                .map((character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
                .join(''),
    )
    if (metadata.length > notificationDateLimit) throw new RangeError('Notification date metadata exceeds 8 KiB')
    return metadata
}

export function decodeNotificationDates(header: string | null): string[][] {
    if (header === null || header === '')
        throw new TypeError(
            `Missing notification date metadata (${notificationDateHeader}). If calling cross-origin, ensure Access-Control-Expose-Headers includes ${notificationDateHeader}.`,
        )
    if (header.length > notificationDateLimit || /[^\x20-\x7e]/u.test(header))
        throw new TypeError('Missing or oversized notification date metadata')
    const metadata: unknown = JSON.parse(header)
    if (
        !record(metadata) ||
        Array.isArray(metadata) ||
        metadata.v !== 1 ||
        !Array.isArray(metadata.paths) ||
        Object.keys(metadata).some((key) => key !== 'v' && key !== 'paths')
    )
        throw new TypeError('Invalid notification date metadata')
    const paths: unknown[] = metadata.paths
    if (paths.length > notificationDatePathLimit) throw new TypeError('Invalid notification date metadata')
    if (
        !paths.every(
            (path): path is string[] =>
                Array.isArray(path) &&
                path.length > 0 &&
                path.length <= notificationDateDepthLimit &&
                path.every(safeKey),
        )
    )
        throw new TypeError('Invalid notification date path')
    return paths
}

export function parseNotificationTransport(text: string, paths: readonly (readonly string[])[]): unknown {
    if (paths.length > notificationDatePathLimit) throw new TypeError('Invalid notification date path')
    let data: unknown = JSON.parse(text)
    const targets: { parent: Record<string, unknown> | undefined; key: string | undefined; date: Date }[] = []
    const seen = new Set<string>()
    function visit(
        value: unknown,
        path: readonly string[],
        resolved: string[],
        parent?: Record<string, unknown>,
        nullable = false,
    ) {
        const key = path[0]
        if (key !== undefined) {
            if (key === '*') {
                if (!record(value) || !Array.isArray(value)) throw new TypeError('Invalid notification date path')
                for (const [index, child] of value.entries())
                    visit(child, path.slice(1), [...resolved, String(index)], value, true)
                return
            }
            if (nullable && record(value) && !Object.hasOwn(value, key)) return
            if (!record(value) || !Object.hasOwn(value, key) || (Array.isArray(value) && !/^(0|[1-9]\d*)$/u.test(key)))
                throw new TypeError('Invalid notification date path')
            visit(value[key], path.slice(1), [...resolved, key], value, nullable)
            return
        }
        const identity = JSON.stringify(resolved)
        if (seen.has(identity)) throw new TypeError('Invalid notification date path')
        seen.add(identity)
        if (nullable && value === null) return
        if (typeof value !== 'string') throw new TypeError('Invalid notification date value')
        const date = new Date(value)
        if (!Number.isFinite(date.getTime()) || date.toISOString() !== value)
            throw new TypeError('Invalid notification date value')
        targets.push({ parent, key: resolved.at(-1), date })
    }
    for (const path of paths) {
        if (path.length === 0 || path.length > notificationDateDepthLimit || !path.every(safeKey))
            throw new TypeError('Invalid notification date path')
        const count = targets.length
        visit(data, path, [])
        if (targets.length === count) throw new TypeError('Notification date path has no dates')
    }
    // Validate every path before applying any conversion.
    for (const { parent, key, date } of targets) {
        if (parent && key !== undefined)
            Object.defineProperty(parent, key, { value: date, enumerable: true, configurable: true, writable: true })
        else data = date
    }
    return data
}

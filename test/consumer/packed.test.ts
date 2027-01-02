import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vite-plus/test'

const root = fileURLToPath(new URL('../../', import.meta.url))
const packageDirectory = join(root, 'packages/better-notif')

function run(program: string, args: string[], cwd: string, env = process.env) {
    try {
        if (process.platform === 'win32' && program === 'npm') {
            return execFileSync(
                process.execPath,
                [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args],
                { cwd, env, encoding: 'utf8', stdio: 'pipe' },
            )
        }
        if (process.platform === 'win32' && program === 'pnpm') {
            return run('npm', ['exec', '--yes', '--package=pnpm@10.25.0', '--', 'pnpm', ...args], cwd, env)
        }
        return execFileSync(program, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' })
    } catch (error) {
        if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string') {
            throw new Error(`${error.message}\n${error.stdout}`, { cause: error })
        }
        throw error
    }
}

it('installs and exercises the actual tarball in an isolated consumer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'notification-consumer-'))
    try {
        let tarball = process.env.NOTIFICATION_TARBALL
        if (!tarball) {
            run(process.execPath, [join(root, 'node_modules/vite-plus/dist/bin.js'), 'run', 'build'], root)
            const packDirectory = join(directory, 'pack')
            await mkdir(packDirectory)
            run('bun', ['pm', 'pack', '--destination', packDirectory, '--ignore-scripts'], packageDirectory)
            const archives = (await readdir(packDirectory)).filter((name) => name.endsWith('.tgz'))
            assert.equal(archives.length, 1, 'Expected exactly one packed archive')
            tarball = join(packDirectory, archives[0]!)
        }
        const before = createHash('sha256')
            .update(await readFile(tarball))
            .digest('hex')
        const entries = run('tar', ['-tzf', tarball], directory).trim().split(/\r?\n/u)
        expect(
            entries.every((entry) => /^package\/(?:dist(?:\/.*)?|package.json|README.md|LICENSE)$/u.test(entry)),
        ).toBe(true)
        expect(entries.some((entry) => entry.endsWith('.map'))).toBe(false)
        expect(entries).toContain('package/LICENSE')
        const license = run('tar', ['-xOf', tarball, 'package/LICENSE'], directory)
        expect(license).toBe(await readFile(join(root, 'LICENSE'), 'utf8'))
        expect(license.split(/\r?\n/u)[2]).toBe('Copyright (c) 2026 Liry24')
        const packedManifest = JSON.parse(run('tar', ['-xOf', tarball, 'package/package.json'], directory)) as {
            name: string
            version: string
            license?: string
        }
        expect(packedManifest.name).toBe('better-notif')
        expect(packedManifest.version).toEqual(expect.any(String))
        expect(packedManifest.license).toBe('MIT')
        const archiveName = `better-notif-${before}.tgz`
        await copyFile(tarball, join(directory, archiveName))
        const version = process.env.NOTIFICATION_BETTER_AUTH_VERSION ?? '1.7.0'
        const manager = process.env.NOTIFICATION_PACKAGE_MANAGER ?? 'bun'
        assert(['bun', 'npm', 'pnpm'].includes(manager), 'Unsupported consumer package manager')
        await writeFile(
            join(directory, 'package.json'),
            JSON.stringify({
                name: 'notification-consumer',
                private: true,
                type: 'module',
                dependencies: {
                    'better-notif': `file:./${archiveName}`,
                    'better-auth': version,
                    '@better-auth/core': version,
                    zod: '^4.5.4',
                    valibot: '^1.5.0',
                },
                devDependencies: { typescript: '^7.0.2', '@types/node': '^26.6.3', auth: '1.7.7' },
            }),
        )
        // Bun can share file-tarball cache entries across independent consumers.
        run(manager, ['install', '--ignore-scripts'], directory, {
            ...process.env,
            BUN_INSTALL_CACHE_DIR: join(directory, 'bun-cache'),
        })
        const installedDirectory = join(directory, 'node_modules/better-notif')
        const installedManifest: unknown = JSON.parse(await readFile(join(installedDirectory, 'package.json'), 'utf8'))
        expect(installedManifest).toEqual(packedManifest)
        const installedAuth = JSON.parse(
            await readFile(join(directory, 'node_modules/better-auth/package.json'), 'utf8'),
        ) as { version: string }
        const installedCore = JSON.parse(
            await readFile(join(directory, 'node_modules/@better-auth/core/package.json'), 'utf8'),
        ) as { version: string }
        expect(installedAuth.version).toBe(installedCore.version)
        if (/^\d+\.\d+\.\d+$/u.test(version)) assert.equal(installedAuth.version, version)
        for (const entry of entries.filter((name) => !name.endsWith('/') && name !== 'package/dist')) {
            const relativePath = entry.slice('package/'.length)
            const installedPath = resolve(installedDirectory, relativePath)
            assert(installedPath.startsWith(resolve(installedDirectory) + sep))
            const packedBytes = execFileSync('tar', ['-xOf', tarball, entry], { cwd: directory })
            if (relativePath.startsWith('dist/'))
                assert.doesNotMatch(packedBytes.toString('utf8'), /(?:sourceMappingURL|declarationMap)\s*[:=]/u)
            expect(await readFile(installedPath), `Installed ${relativePath} must match the archive`).toEqual(
                packedBytes,
            )
        }
        await writeFile(
            join(directory, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    module: 'NodeNext',
                    moduleResolution: 'NodeNext',
                    target: 'ES2022',
                    types: ['node'],
                    strict: true,
                    exactOptionalPropertyTypes: true,
                    skipLibCheck: true,
                    noEmit: true,
                    allowImportingTsExtensions: true,
                },
                include: ['consumer.ts', 'client.ts'],
            }),
        )
        await writeFile(
            join(directory, 'consumer.ts'),
            `import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import { getMigrations } from 'better-auth/db/migration'
import { testUtils } from 'better-auth/plugins'
import { allowAllScope, drainSendNotification, isCurrentNotification, iterateSendNotification, matchNotification, notification, notificationDateHeader, scopeIn, type CurrentNotification, type InferCurrentNotification, type InferLegacyNotification, type InferNotification, type InferNotificationInput, type LegacyNotification, type NotificationAfterHook, type NotificationFieldFilters, type NotificationFields, type NotificationFilter, type NotificationListQuery, type NotificationTypes, type UserNotificationQuery } from 'better-notif'
import { isCurrentNotification as clientIsCurrentNotification, matchNotification as clientMatchNotification, notificationClient, notificationDateHeader as clientDateHeader, type CurrentNotification as ClientCurrentNotification, type InferNotification as ClientInferNotification, type LegacyNotification as ClientLegacyNotification } from 'better-notif/client'
import { inboxActionField, inboxFields, isSafeNotificationHref, safeHrefSchema, type NotificationAction } from 'better-notif/presets'
import * as z from 'zod'
import * as v from 'valibot'
export type IsAny<T> = 0 extends 1 & T ? true : false
export type Concrete<T> = IsAny<T> extends true ? false : unknown extends T ? false : true
export type Equal<T, U> = (<V>() => V extends T ? 1 : 2) extends <V>() => V extends U ? 1 : 2 ? true : false
function assertType<T extends true>(proof: T) { return proof }
function configure<const F extends NotificationFields, const K extends NotificationTypes>(fields: F, types: K) {
  return notification({ fields, types })
}
assertType<Concrete<typeof notification>>(true)
assertType<Concrete<ReturnType<typeof notification>>>(true)
assertType<Concrete<typeof notificationClient>>(true)
assertType<Concrete<ReturnType<typeof notificationClient>>>(true)
type GenericClientPlugin = ReturnType<typeof notificationClient>
assertType<Equal<GenericClientPlugin['id'], 'notification'>>(true)
assertType<Concrete<ReturnType<GenericClientPlugin['getAtoms']>>>(true)
assertType<Concrete<ReturnType<GenericClientPlugin['getActions']>>>(true)
assertType<Concrete<ReturnType<ReturnType<GenericClientPlugin['getActions']>['notification']['createQuery']>>>(true)
const requestedNode = process.env.NOTIFICATION_NODE_VERSION
if (requestedNode) assert(requestedNode.includes('.') ? process.versions.node === requestedNode : process.versions.node.startsWith(requestedNode + '.'))
export const additionalFields = {
  nativeAmount: { type: 'number', required: false, validate: z.string(), transform: { input: (value: unknown) => value === null ? null : Number(value) } },
  summary: { type: 'string', required: false, validator: { output: z.string().transform((value) => value.length) } },
  note: { type: 'string', required: false, validate: z.string().trim().min(1) },
  label: { type: 'string', required: false },
  metadata: { type: 'json', required: false, validator: { input: z.object({ values: z.array(z.string()) }) } },
  timestamps: { type: 'string[]', required: false },
  dueAt: { type: 'date', required: false },
  displayDate: { type: 'date', required: false, validator: { output: z.date().transform((date) => date.toISOString()) } },
  computedDate: { type: 'string', required: false, validator: { output: v.pipe(v.string(), v.transform((value) => new Date(value))) } },
  ...inboxFields(),
  ...inboxActionField(),
} as const
export const types = { invoice: { fields: { amount: { type: 'number', validate: z.string().transform(Number) } } }, post: { fields: { slug: { type: 'string', validate: v.pipe(v.string(), v.trim()) } } } } as const
const database = new DatabaseSync(':memory:')
export const auth = betterAuth({ database, baseURL: 'http://localhost:3000', secret: 'packed-consumer-secret-more-than-thirty-two-characters', emailAndPassword: { enabled: true }, advanced: { disableOriginCheck: false, disableCSRFCheck: false }, plugins: [notification({ fields: additionalFields, types, list: { filters: ['amount', 'slug'] }, loadContext: () => ({ scope: 'example' }), access: { create: ({ changes, record }) => { assertType<Concrete<typeof record>>(true); assertType<Concrete<typeof changes>>(true); if (changes.type === 'invoice') assertType<Equal<typeof changes.amount, number>>(true); return true }, list: () => ({ where: [] }) }, hooks: { create: { before: ({ changes, record, previous }) => { assertType<Concrete<typeof changes>>(true); assertType<Concrete<typeof record>>(true); assertType<Equal<typeof previous, null>>(true); assertType<Equal<typeof changes.summary, string | null>>(true); assertType<Equal<typeof changes.nativeAmount, string | null>>(true); if (changes.type === 'invoice') assertType<Equal<typeof changes.amount, number>>(true) }, after: ({ record: item, recipient }) => { assertType<Concrete<typeof item>>(true); assertType<Concrete<typeof recipient>>(true); assertType<Equal<typeof recipient.context, { scope: string } | undefined>>(true); if (item.schemaStatus === 'current' && item.type === 'invoice') { assertType<Equal<typeof item.amount, number>>(true); assertType<Equal<typeof item.summary, number | null>>(true); assertType<Equal<typeof item.nativeAmount, number | null>>(true); const amount: number = item.amount; assert.equal(amount, 42) } } } } })], logger: { disabled: true } })
assertType<Concrete<typeof auth.api.sendNotification>>(true)
assertType<Concrete<Parameters<typeof auth.api.sendNotification>[0]>>(true)
assertType<Concrete<Awaited<ReturnType<typeof auth.api.sendNotification>>>>(true)
assertType<Concrete<typeof auth.api.listUserNotifications>>(true)
await (await getMigrations(auth.options)).runMigrations()
const registered = await auth.api.signUpEmail({ body: { name: 'Consumer', email: 'consumer@example.com', password: 'a-long-consumer-password' }, asResponse: true })
assert.equal(registered.status, 200)
const signup = await registered.json() as { user: { id: string } }
const iso = '2026-01-01T00:00:00.000Z'
const precise = '2026-01-01T00:00:00.123456Z'
const strings = [iso, precise, '2026-01-01T09:00:00+09:00']
const body = { recipients: [signup.user.id], notification: { type: 'invoice' as const, amount: '42', nativeAmount: '7', note: null, title: 'Invoice ready', body: null, href: '/invoices/42', label: precise, metadata: { values: strings }, timestamps: strings, dueAt: new Date(iso), displayDate: new Date(iso), computedDate: iso }, idempotencyKey: 'packed' }
assert.equal((await auth.api.sendNotification({ body })).results[0]?.status, 'created')
assert.equal((await auth.api.sendNotification({ body })).results[0]?.status, 'duplicate')
const cookie = registered.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
const response = await auth.handler(new Request('http://localhost:3000/api/auth/notification/list', { headers: { cookie } }))
assert.equal(response.status, 200)
const rawResponse = await response.json()
assert.equal(rawResponse.notifications[0].amount, 42)
assert.equal(rawResponse.notifications[0].nativeAmount, 7)
const packedClient = createAuthClient({ baseURL: 'http://localhost:3000', plugins: [notificationClient<typeof auth>()], fetchOptions: { customFetchImpl: (input, init) => {
  const request = new Request(input, init)
  request.headers.set('cookie', cookie)
  request.headers.set('origin', 'http://localhost:3000')
  return auth.handler(request)
} } })
let transportCallbacks = 0
const responseSchema = z.object({ notifications: z.array(z.object({ label: z.string(), dueAt: z.date(), displayDate: z.string(), computedDate: z.date(), metadata: z.object({ values: z.array(z.string()) }) }).passthrough()) }).passthrough()
await packedClient.notification.list({ query: {} }, { output: responseSchema, onSuccess: ({ data }) => { responseSchema.parse(data); transportCallbacks++ } })
assert.equal(transportCallbacks, 1)
const invoiceView = packedClient.notification.createQuery({ fields: { amount: 42 }, type: 'invoice' })
assertType<Concrete<typeof invoiceView>>(true)
assertType<Concrete<typeof packedClient.notification.createQuery>>(true)
await invoiceView.refetch()
assert.equal(invoiceView.notifications.get().data?.total, 1)
const transported = invoiceView.notifications.get().data!.notifications[0]!
if (isCurrentNotification(transported)) {
  assertType<Equal<typeof transported, ClientCurrentNotification<typeof additionalFields, typeof types>>>(true)
  assertType<Equal<typeof transported.label, string | null>>(true)
  assertType<Equal<typeof transported.metadata, { values: string[] } | null>>(true)
  assertType<Equal<typeof transported.timestamps, string[] | null>>(true)
  assertType<Equal<typeof transported.dueAt, Date | null>>(true)
  assertType<Equal<typeof transported.displayDate, string | null>>(true)
  assertType<Equal<typeof transported.computedDate, Date | null>>(true)
}
assert(clientIsCurrentNotification(transported))
assert.equal(transported.schemaStatus, 'current')
assert.equal(transported.label, precise)
assert.deepEqual(transported.metadata, { values: strings })
assert.deepEqual(transported.timestamps, strings)
assert.deepEqual(transported.dueAt, new Date(iso))
assert.deepEqual(transported.computedDate, new Date(iso))
assert.equal(transported.displayDate, iso)
assert(transported.createdAt instanceof Date)
assert.equal(invoiceView.unreadCount.get().data?.count, 1)
invoiceView.dispose()
const page = await auth.api.listUserNotifications({ query: { userIds: [signup.user.id] } })
const item = page.notifications[0]!
assertType<Concrete<typeof page>>(true)
assertType<Concrete<typeof item>>(true)
if (isCurrentNotification(item)) {
  assertType<Equal<typeof item, CurrentNotification<typeof additionalFields, typeof types>>>(true)
  if (item.type === 'invoice') { assertType<Equal<typeof item.amount, number>>(true); assertType<Equal<typeof item.summary, number | null>>(true); const amount: number = item.amount; assert.equal(amount, 42) }
}
if (!isCurrentNotification(item)) {
  assertType<Equal<typeof item, LegacyNotification<typeof additionalFields, typeof types>>>(true)
  assertType<Equal<typeof item.amount, unknown>>(true)
}
await assert.rejects(auth.api.sendNotification({ body: { ...body, idempotencyKey: 'bad', notification: { type: 'post', slug: 123 } } } as never))
const postNotification = { type: 'post' as const, slug: ' hello ', title: 'Post ready', actions: [{ label: 'Read', href: '/posts/1' }] }
const post = await auth.api.sendNotification({ body: { ...body, idempotencyKey: 'post', notification: postNotification } })
assert.equal(post.results[0]?.status, 'created')
if (post.results[0]?.status === 'created' && isCurrentNotification(post.results[0].notification, 'post')) assert.equal(post.results[0].notification.slug, 'hello')
assert.equal(notificationDateHeader, 'x-better-notif-date-paths')
assert.equal(clientDateHeader, 'x-better-notif-date-paths')
assert.equal(isSafeNotificationHref('/ok'), true)
assert.equal(isSafeNotificationHref('javascript:alert(1)'), false)
const res = await safeHrefSchema['~standard'].validate(' /ok ')
assert(!res.issues && res.value === '/ok')
assert.deepEqual(allowAllScope, { where: [] })
assert.deepEqual(scopeIn('type', ['post', 'post']), { where: [{ field: 'type', operator: 'in', value: ['post'] }] })
assert.equal(scopeIn('type', []), false)
assertType<Equal<InferNotification<typeof auth>, ReturnType<typeof notification<undefined, typeof additionalFields, typeof types>> extends never ? never : InferNotification<typeof auth>>>(true)
type AuthNotif = InferNotification<typeof auth>
type AuthCur = InferCurrentNotification<typeof auth, 'invoice'>
type AuthLeg = InferLegacyNotification<typeof auth>
type AuthInput = InferNotificationInput<typeof auth>
assertType<Equal<AuthCur, Extract<CurrentNotification<typeof additionalFields, typeof types>, { type: 'invoice' }>>>(true)
assertType<Equal<AuthLeg, LegacyNotification<typeof additionalFields, typeof types>>>(true)
assertType<Concrete<AuthInput>>(true)
const exactQuery: NotificationListQuery<typeof additionalFields> = { cursor: undefined, type: undefined, fields: undefined }
const exactFieldFilters: NotificationFieldFilters<typeof additionalFields> = { label: undefined }
const exactFilter: NotificationFilter<typeof additionalFields> = { type: undefined, read: undefined, archived: undefined, createdBefore: undefined, fields: undefined }
const exactUserQuery: UserNotificationQuery<typeof additionalFields> = { userIds: 'all', ids: undefined, cursor: undefined, limit: undefined, filter: undefined }
const hookUnion: NotificationAfterHook = 'create.after'
const optOutPlugin = notification({ recipient: { accounts: false, sessions: false }, access: { list: () => allowAllScope } })
const actionSample: NotificationAction = { label: 'Read', href: '/posts/1' }
void exactQuery; void exactFieldFilters; void exactFilter; void exactUserQuery; void hookUnion; void optOutPlugin; void actionSample
assert.equal(matchNotification(item, { invoice: (n) => n.amount, post: (n) => n.slug.length, legacy: () => -1 }), 42)
assert.equal(clientMatchNotification(transported, { invoice: (n) => n.amount, post: (n) => n.slug.length, legacy: () => -1 }), 42)
const drain = await drainSendNotification(auth.api.sendNotification, { recipients: [signup.user.id], idempotencyKey: 'post', notification: postNotification })
assert.equal(drain.counts.duplicate, 1)
let iterPages = 0
for await (const iterPage of iterateSendNotification(auth.api.sendNotification, { recipients: [signup.user.id], idempotencyKey: 'post', notification: postNotification })) { iterPages += iterPage.results.length }
assert.equal(iterPages, 1)
const removed = await auth.api.deleteUserNotifications({ body: { userIds: [signup.user.id] } })
assert.equal(removed.results.length, 2)
assert(removed.results.every((result) => result.status === 'deleted'))
if (false) {

  // @ts-expect-error Access requires an explicit Boolean decision.
  notification({ access: { create: () => {} } })
  // @ts-expect-error List access accepts false or a declarative scope.
  notification({ access: { list: () => true } })
  // @ts-expect-error Lifecycle before does not accept Boolean decisions.
  notification({ hooks: { create: { before: () => false } } })
  // @ts-expect-error Async lifecycle before does not accept Boolean decisions.
  notification({ hooks: { setRead: { before: async () => false } } })
  const configuredAuth = betterAuth({ plugins: [configure(additionalFields, types)] })
  assertType<Concrete<typeof configuredAuth.api.sendNotification>>(true)
  assertType<Concrete<Parameters<typeof configuredAuth.api.sendNotification>[0]>>(true)
  // @ts-expect-error Generic configuration factories preserve closed kinds.
  await configuredAuth.api.sendNotification({ body: { ...body, notification: { type: 'unknown' } } })
  // @ts-expect-error Writes consume schema input, not transformed output.
  await auth.api.sendNotification({ body: { ...body, notification: { type: 'invoice', amount: 42 } } })
  // @ts-expect-error Notification kinds are closed when schemas are configured.
  await auth.api.sendNotification({ body: { ...body, notification: { type: 'unknown' } } })
}
database.close()

const serialDatabase = new DatabaseSync(':memory:')
let stateHooks = 0
function fixtureTestUtils() {
  const plugin = testUtils()
  return { ...plugin, init(ctx: Parameters<typeof plugin.init>[0]) { const { options, ...rest } = plugin.init(ctx); return { ...rest, ...(options === undefined ? {} : { options }) } } }
}
const serialAuth = betterAuth({ database: serialDatabase, baseURL: 'http://localhost:3000', secret: 'serial-consumer-secret-more-than-thirty-two-characters', advanced: { database: { generateId: 'serial' }, disableOriginCheck: false, disableCSRFCheck: false }, plugins: [notification({ hooks: { setRead: { after: () => { stateHooks++ } }, setArchived: { after: () => { stateHooks++ } } } }), fixtureTestUtils()], logger: { disabled: true } })
await (await getMigrations(serialAuth.options)).runMigrations()
const serialContext = await serialAuth.$context
const serialUser = await serialContext.test.saveUser(serialContext.test.createUser())
const { headers: serialHeaders } = await serialContext.test.login({ userId: serialUser.id })
serialHeaders.set('origin', 'http://localhost:3000')
for (let index = 1; index <= 12; index++) {
  const sent = await serialAuth.api.sendNotification({ body: { recipients: [serialUser.id], idempotencyKey: 'serial-' + index, notification: { type: 'event' } } })
  const result = sent.results[0]!
  assert.equal(result.status, 'created')
  if (result.status !== 'created') throw new Error('Expected created serial notification')
  assert.equal(result.notification.id, String(index))
  await serialContext.adapter.update({ model: 'notification', where: [{ field: 'id', value: result.notification.id }], update: { createdAt: new Date(index === 2 || index === 10 ? '2026-02-01' : '2026-01-01') } })
}
const serialIds: string[] = []
let serialCursor: string | null = null
for (let pageIndex = 0; pageIndex < 7; pageIndex++) {
  const result: Awaited<ReturnType<typeof serialAuth.api.listNotifications>> = await serialAuth.api.listNotifications({ headers: serialHeaders, query: { limit: 2, ...(serialCursor ? { cursor: serialCursor } : {}) } })
  serialIds.push(...result.notifications.map((row) => row.id))
  serialCursor = result.nextCursor
  if (!result.hasMore) break
}
assert.equal(serialCursor, null)
assert.deepEqual(serialIds, ['10', '2', '12', '11', '9', '8', '7', '6', '5', '4', '3', '1'])
const read = await serialAuth.api.setUserNotificationsRead({ body: { userIds: [serialUser.id], filter: { read: 'unread' }, read: true } })
assert.equal(read.results.length, 12)
assert(read.results.every((result) => result.status === 'updated' && result.hooks.status === 'completed' && result.notification.readAt instanceof Date))
const archived = await serialAuth.api.setUserNotificationsArchived({ body: { userIds: [serialUser.id], filter: { archived: 'unarchived' }, archived: true } })
assert.equal(archived.results.length, 12)
assert(archived.results.every((result) => result.status === 'updated' && result.hooks.status === 'completed' && result.notification.archivedAt instanceof Date))
assert.equal(stateHooks, 24)
serialDatabase.close()
`,
        )
        await writeFile(
            join(directory, 'client.ts'),
            `import { createAuthClient } from 'better-auth/client'
import type { notification } from 'better-notif'
import { isCurrentNotification, matchNotification, notificationClient, notificationDateHeader, type CurrentNotification as ClientCurrentNotification, type InferNotification, type LegacyNotification as ClientLegacyNotification } from 'better-notif/client'
import type { additionalFields, auth, Concrete, Equal, types } from './consumer.ts'
function assertType<T extends true>(proof: T) { return proof }
export const client = createAuthClient({ plugins: [notificationClient<typeof auth>({ defaultQuery: { limit: 25, read: 'unread' } })] })
declare const readonlyAuth: { options: { plugins: readonly [ReturnType<typeof notification>] } }
export const readonlyClient = createAuthClient({ plugins: [notificationClient<typeof readonlyAuth>()] })
assertType<Concrete<typeof client.notification.list>>(true)
assertType<Concrete<Parameters<typeof client.notification.list>[0]>>(true)
assertType<Concrete<typeof client.notification.setRead>>(true)
assertType<Concrete<ReturnType<typeof client.notification.createQuery>>>(true)
const view = client.notification.createQuery({ fields: { amount: 42 }, read: 'unread', cursor: undefined, type: undefined })
const exactClientListQuery = client.notification.list({ query: { cursor: undefined, type: undefined, fields: { amount: undefined } } })
void exactClientListQuery
assertType<Equal<InferNotification<typeof client>, ReturnType<typeof notificationClient<typeof auth>> extends never ? never : InferNotification<typeof client>>>(true)
assertType<Equal<InferNotification<typeof client>, ClientCurrentNotification<typeof additionalFields, typeof types> | ClientLegacyNotification<typeof additionalFields, typeof types>>>(true)
void notificationDateHeader; void matchNotification
const queryItem = view.notifications.get().data?.notifications[0]
assertType<Concrete<typeof queryItem>>(true)
if (queryItem && isCurrentNotification(queryItem)) {
  assertType<Equal<typeof queryItem, ClientCurrentNotification<typeof additionalFields, typeof types>>>(true)
  if (queryItem.type === 'invoice') { assertType<Equal<typeof queryItem.amount, number>>(true); const amount: number = queryItem.amount; void amount }
}
if (queryItem && !isCurrentNotification(queryItem)) {
  assertType<Equal<typeof queryItem, ClientLegacyNotification<typeof additionalFields, typeof types>>>(true)
}
// @ts-expect-error Filters use native number values rather than validator input strings.
client.notification.createQuery({ fields: { amount: '42' } })
// @ts-expect-error Unknown additional fields cannot be queried.
client.notification.createQuery({ fields: { missing: 'value' } })
void client.notification.list({ query: {} }).then(({ data }) => {
  assertType<Concrete<typeof data>>(true)
  const item = data?.notifications[0]
  assertType<Concrete<typeof item>>(true)
  if (item && isCurrentNotification(item) && item.type === 'invoice') {
    assertType<Equal<typeof item.amount, number>>(true)
    assertType<Equal<typeof item.summary, number | null>>(true)
    const amount: number = item.amount
    // @ts-expect-error Reads expose the transformed schema output.
    const input: string = item.amount
    void amount; void input
  }
})
const hooks = view.unreadCount.get().data?.hooks
assertType<Equal<typeof hooks, { status: 'completed' | 'failed' | 'skipped'; failed: string[] } | undefined>>(true)
const state = client.useNotifications.get().data?.notifications[0]
assertType<Concrete<typeof state>>(true)
if (state && isCurrentNotification(state) && state.type === 'post') { assertType<Equal<typeof state.slug, string>>(true); const slug: string = state.slug; void slug }
void client.notification.setRead({ id: 'one', read: true }).then((response) => { assertType<Concrete<typeof response>>(true) })
void client.notification.deleteMany({ ids: ['one'] })
// @ts-expect-error Trusted target APIs are not client endpoints.
void client.listUserNotifications({ query: { userIds: 'all' } })
void client.notification.list({ query: { limit: 20 } })
void client.notification.setRead({ id: 'one', read: true })
void client.notification.refetch()
// @ts-expect-error The send API is server-only.
void client.sendNotification({})
`,
        )
        run(process.execPath, [join(directory, 'node_modules/typescript/bin/tsc'), '--noEmit'], directory)
        // Test the published JavaScript runtime without requiring Node's newer TypeScript loader.
        run(
            'bun',
            ['build', 'consumer.ts', '--target', 'node', '--packages', 'external', '--outfile', 'consumer.mjs'],
            directory,
        )
        const runtimeVersion = process.env.NOTIFICATION_NODE_VERSION
        if (runtimeVersion) {
            assert(/^(?:22|\d+\.\d+\.\d+)$/u.test(runtimeVersion), 'Expected an exact Node version or latest Node 22')
            run('npm', ['exec', '--yes', '--package=node@' + runtimeVersion, '--', 'node', 'consumer.mjs'], directory)
        } else {
            run(process.execPath, ['consumer.mjs'], directory)
        }
        await writeFile(
            join(directory, 'auth.ts'),
            `import { betterAuth } from 'better-auth'
import { notification } from 'better-notif'
export const auth = betterAuth({ plugins: [notification({ fields: { score: { type: 'number', required: true } }, schema: { fields: { userId: { fieldName: 'user_id' } } }, types: { post: { fields: { postId: { type: 'string' } } } } })] })
`,
        )
        run(
            process.execPath,
            [
                join(directory, 'node_modules/auth/dist/index.mjs'),
                'generate',
                '--config',
                './auth.ts',
                '--adapter',
                'drizzle',
                '--dialect',
                'sqlite',
                '--output',
                './generated-schema.ts',
                '--yes',
            ],
            directory,
        )
        const generated = await readFile(join(directory, 'generated-schema.ts'), 'utf8')
        expect(generated).toMatch(/userId:\s*text\(["']user_id["']\)/u)
        expect(generated).toMatch(/postId:\s*text\(["']post_id["']\)/u)
        expect(generated).toMatch(/score:\s*(?:integer|real|numeric)\(["']score["']\)\.notNull\(\)/u)
        expect(generated).not.toMatch(/postId:[^\n]*notNull/u)
        expect(generated).not.toMatch(/\b(?:title|body|actions)\b/u)
        run('bun', ['build', 'client.ts', '--target', 'browser', '--outdir', 'bundle'], directory)
        const bundle = await readFile(join(directory, 'bundle/client.js'), 'utf8')
        expect(bundle).not.toMatch(
            /createAuthEndpoint|createNotificationModel|Notification hook failed|node:sqlite|node:buffer|isSafeNotificationHref|inboxFields|inboxActionField|iterateSendNotification|drainSendNotification/u,
        )
        const after = createHash('sha256')
            .update(await readFile(tarball))
            .digest('hex')
        expect(after).toBe(before)
    } finally {
        // Only remove the exact temporary directory created by this test.
        assert.equal(dirname(resolve(directory)), resolve(tmpdir()))
        assert(directory.startsWith(join(tmpdir(), 'notification-consumer-')))
        await rm(directory, { recursive: true, force: true })
    }
})

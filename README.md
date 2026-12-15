# better-notif

Typed user notifications for Better Auth with read/unread state, archiving, deletion, and delivery hooks.

```sh
npm install better-notif
```

Requires `better-auth ^1.7.0` and `Node.js >= 22`. SQLite is the tested database.

- **Typed per-notification fields** validated with any Standard Schema library (Zod, Valibot, etc.)
- **Server-only sending** with idempotency keys, recipient filtering, and cursor pagination
- **Reactive client state** for React, Vue, and vanilla JS via Nanostores
- **Composable `access` policies and `hooks`** for authorization and external delivery queues

## Quick Start

### 1. Register the plugin and migrate

```ts
import { betterAuth } from 'better-auth'
import { notification } from 'better-notif'
import * as z from 'zod'

export const auth = betterAuth({
  plugins: [
    notification({
      fields: {
        title: { type: 'string', validate: z.string().min(1) },
        body: { type: 'string', required: false },
      },
      types: {
        'post.published': {
          fields: {
            postId: { type: 'string', validate: z.string().min(1) },
          },
        },
      },
      list: { filters: ['postId'] },
    }),
  ],
})
```

Generate and apply the schema with the [Better Auth CLI](https://better-auth.com/docs/concepts/cli) (keep the unique `(userId, idempotencyKey)` index for concurrent send safety):

```sh
npx auth@latest generate
npx auth@latest migrate # Built-in SQLite adapter
```

Built-in columns are headless (`id`, `userId`, `idempotencyKey`, `type`, `contentHash`, `createdAt`, `readAt`, `archivedAt`). Define your own payload fields such as `title`, `body`, or `actions` in root `fields` (shared across all types) or per type in `types`, or omit `types` to accept arbitrary type strings. Optional presets in `better-notif/presets` provide `inboxFields()`, `inboxActionField()` (validating optional unique `id` or unique `(label, href)` pairs), `isSafeNotificationHref()`, and `safeHrefSchema` with `http:`/`https:`/root-relative URL validation. Use `schema.modelName` and `schema.fields` to map the table name or built-in column names (for example `{ userId: { fieldName: 'user_id' } }`).

For `type: 'json'` fields, plain-object properties with `undefined` values are omitted on normalization so `{ a: 1, b: undefined }` stores and hashes identically to `{ a: 1 }`; `undefined` array elements, non-finite numbers, cycles, `Date`, `BigInt`, and `Symbol` values are rejected. Fields with `required: false` and a `validate` schema pass `null` through without invoking the input validator.

### 2. Send from your server

`sendNotification` is server-only (no HTTP route or browser method). Only `type` is required by the base schema; all other payload fields come from your configured `fields` and `types`.

```ts
const result = await auth.api.sendNotification({
  body: {
    recipients: ['user-1'], // Array of IDs (up to 10,000) or 'all'
    idempotencyKey: 'post:123:published',
    notification: {
      type: 'post.published',
      title: 'Your post is ready',
      body: 'Click below to view it.',
      postId: '123',
    },
  },
})
```

- Each call scans up to **100 recipients**; paginate manually with `limit` and `nextCursor`, or stream/drain large audiences with `iterateSendNotification(auth.api.sendNotification, input, control)` and `drainSendNotification(...)` (supporting `signal`, `maxPages`, `serial` when `generateId === 'serial'`, and `onPage`).
- Reusing an `idempotencyKey` with identical content returns `duplicate` without replaying hooks; different content returns `NOTIFICATION_IDEMPOTENCY_CONFLICT`.
- Optional `filter` and `loadContext` callbacks select recipients and attach server-only context. Set `recipient: { accounts: false, sessions: false }` in `notification(...)` options to skip unused relation queries when callbacks do not inspect accounts or sessions.

### 3. Use in the browser

```ts
import { createAuthClient } from 'better-auth/react' // Also /vue or /client
import { notificationClient } from 'better-notif/client'
import type { auth } from './auth'

export const authClient = createAuthClient({
  plugins: [
    notificationClient<typeof auth>({
      defaultQuery: { limit: 20, read: 'all' },
    }),
  ],
})
```

Use reactive hooks (`useNotifications()`, `useUnreadNotificationCount()`) or call the session-scoped client methods directly:

```ts
import { isCurrentNotification } from 'better-notif/client'

const { data } = await authClient.notification.list({ query: { limit: 20 } })
const item = data?.notifications[0]
if (item && isCurrentNotification(item) && item.type === 'post.published') {
  console.log(item.title, item.postId)
}

await authClient.notification.setRead({ id: 'notification-id', read: true })
await authClient.notification.setArchived({ id: 'notification-id', archived: true })
await authClient.notification.delete({ id: 'notification-id' })
// Bulk variants (up to 100 IDs): setReadMany, setArchivedMany, deleteMany
```

- Use `isCurrentNotification(item)` (or `isCurrentNotification(item, 'post.published')`) and `matchNotification(item, { ..., legacy })` (exported from both `better-notif` and `better-notif/client`, alongside `InferNotification`, `InferCurrentNotification`, `InferLegacyNotification`, `InferNotificationInput`, `CurrentNotification`, and `LegacyNotification`) to extract and narrow `Notification` types safely.
- Every browser route requires a session and scopes queries to the current user.
- Reactive hooks (`useNotifications()`, `useUnreadNotificationCount()`, `createQuery()`) wait for the Better Auth session and skip notification requests while unauthenticated or signed out, settling to `{ data: null, error: null, isPending: false }`.
- Pass `defaultQuery` to `notificationClient({ defaultQuery })` to customize the default `useNotifications()` / `useUnreadNotificationCount()` query.
- For independent filtered views, create a view with `authClient.notification.createQuery({ read: 'unread' })` and call `view.dispose()` on unmount.
- Proxies and CORS configs must preserve and expose `notificationDateHeader` (`x-better-notif-date-paths`, exported from `better-notif` and `better-notif/client`, e.g. in `Access-Control-Expose-Headers`; metadata is capped at 8 KiB) so the client can restore `Date` values.

## Access & Hooks

Use `access` for authorization and `hooks` (`before` / `after`) for side effects like enqueuing email or push delivery.

```ts
notification({
  access: {
    create: ({ recipient }) => recipient.user.emailVerified,
    list: () => ({ where: [{ field: 'type', value: 'post.published' }] }),
    delete: () => false,
  },
  hooks: {
    create: {
      after: async ({ record, recipient, idempotencyKey }) => {
        await enqueueDelivery(record, recipient.context, idempotencyKey)
      },
    },
  },
  onHookError: ({ operation, id, userId, hook, error }) => {
    reportError(error, { operation, id, userId, hook })
  },
})
```

- **`access.list`** returns `false` or `{ where: [...] }` (use `allowAllScope` / `{ where: [] }` to allow all, or `scopeIn(field, values)` to restrict to a deduplicated value list of up to **100** unique values—larger lists fail scope validation with `403`, and empty lists return `false`; returning `true` denies access). Other policies return a `boolean`. Policies that throw `APIError` rethrow it directly; any other error fails closed (`403 NOTIFICATION_ACCESS_DENIED`).
- **`hooks`** must not return a `boolean` (use `access` for authorization). `before` hooks rethrow `APIError` directly and map any other error or `boolean` return to `500 NOTIFICATION_HOOK_FAILED`.
- **`after` hook results** are reported on operations via `hooks: { status, failed }` (`NotificationHookResult`, where `status` is `'completed' | 'failed' | 'skipped'` (`NotificationHookStatus`) and `failed` lists failed hook names (`NotificationAfterHook`) such as `'create.after'`). Failures never roll back saved writes and invoke `onHookError`.

## Trusted Server Management

Sessionless, server-only APIs for background jobs and cleanup (bypass `access` policies; deletion is physical):

- `auth.api.listUserNotifications({ query: { userIds, filter, limit, cursor } })`
- `auth.api.getUserUnreadNotificationCount({ query: { userIds, filter } })`
- `auth.api.setUserNotificationsRead` / `setUserNotificationsArchived` / `deleteUserNotifications`

## Development

```sh
vp install --frozen-lockfile
vp run check
```

## License

[MIT](LICENSE), Copyright (c) 2026 Liry24.

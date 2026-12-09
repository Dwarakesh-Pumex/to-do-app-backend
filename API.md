# TaskFlow REST API

Base path: `/api`. JSON errors have the shape `{ "error": { "code": "...", "message": "...", "details": [] } }`. Resource endpoints other than health and auth require `Authorization: Bearer <accessToken>`.

## Workspaces and invitations

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/workspaces` | List workspaces the current user belongs to, including their role |
| POST | `/workspaces` | Create a team workspace; creator becomes OWNER |
| GET | `/workspaces/:id/members` | List workspace members |
| POST | `/workspaces/:id/invitations` | Create a manual email invitation (OWNER/ADMIN only) |
| POST | `/invitations/accept` | Accept an invitation while authenticated as the invited email |

Create workspace body: `{ "name": "Design team" }`. Invitation body: `{ "email": "teammate@example.com" }`. The response returns a one-time token and `delivery: "manual"`; share the token with the invitee out of band. Tokens expire after seven days and are stored hashed. Accept with `{ "token": "..." }` while signed in to the matching email. Registration creates a private personal workspace automatically.

## Authentication

| Method | Endpoint | Description | Success |
| --- | --- | --- | --- |
| POST | `/auth/register` | Create an account | 201 |
| POST | `/auth/login` | Sign in | 200 |
| POST | `/auth/refresh` | Rotate refresh session cookie and issue a new access token | 200 |
| POST | `/auth/logout` | Revoke refresh session and clear cookie | 204 |
| GET | `/auth/me` | Get the authenticated account | 200 |

Register body:

```json
{ "name": "Alex Morgan", "email": "alex@example.com", "password": "at-least-8-characters" }
```

Login body:

```json
{ "email": "alex@example.com", "password": "at-least-8-characters" }
```

Register/login return `{ "data": { "user": { "id", "name", "email", "createdAt" }, "accessToken": "..." } }`. The refresh token is only set as an HttpOnly cookie named `taskflow_refresh`; the database stores only its SHA-256 hash. Access tokens expire after `ACCESS_TOKEN_MINUTES` (default 15). Refresh tokens rotate on refresh and are revocable on logout.

## Projects

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/projects` | List projects in the current user's workspaces, including task counts |
| GET | `/projects/:id` | Get a project in a workspace the user belongs to and its tasks |
| POST | `/projects` | Create in the personal workspace by default, or pass `workspaceId` |
| PUT | `/projects/:id` | Update a project (creator, workspace owner, or admin) |
| DELETE | `/projects/:id` | Delete a project and its tasks (creator, workspace owner, or admin) |

Create/update body fields: `name` (1–120 characters) and `description` (up to 2,000 characters). Delete requires a JSON body that explicitly confirms cascading task deletion:

```json
{ "confirmCascade": true }
```

Without confirmation the API returns 409 `confirmation_required`. Inaccessible project IDs return 404.

## Tasks

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/tasks` | List/search/filter/page assigned tasks or workspace team tasks |
| GET | `/tasks/:id` | Get a task in a workspace the user belongs to |
| POST | `/tasks` | Create a task, optionally assigned to a workspace member |
| PUT | `/tasks/:id` | Update a task, including its assignee |
| DELETE | `/tasks/:id` | Delete task and attachments (creator, assignee, owner/admin) |

Create/update fields: `title` (1–200 characters), `description` (up to 5,000), `status` (`TODO`, `IN_PROGRESS`, `COMPLETED`), `priority` (`LOW`, `MEDIUM`, `HIGH`), `dueDate` (`YYYY-MM-DD` or `null`), and `projectId` (UUID or `null`). Create defaults are `TODO`, `MEDIUM`, and an empty description. `ownerId` is never accepted from the client. A selected project must be owned by the authenticated user.

List query parameters:

- `page`: 1-based page, default 1
- `limit`: 1–100, default 20
- `search`: case-insensitive title/description match, up to 100 characters
- `status`: task status enum
- `priority`: task priority enum
- `projectId`: project UUID
- `scope`: `mine` (default; assigned to signed-in user) or `team` (all visible workspace tasks)
- `workspaceId`: restrict to a workspace the user belongs to
- `assigneeId`: filter to a workspace member; available with `scope=team`

Response: `{ "data": [ ...tasks ], "pagination": { "page", "limit", "total", "totalPages" } }`.

## Attachments

| Method | Endpoint | Description |
| --- | --- | --- |
| POST | `/tasks/:id/attachments/presign` | Create attachment metadata and return a short-lived S3 upload URL |
| GET | `/tasks/:id/attachments` | List owned task attachments with expiring download URLs |
| DELETE | `/attachments/:id` | Delete an owned attachment and its S3 object |

Presign body:

```json
{ "fileName": "design.png", "mimeType": "image/png", "fileSize": 1048576 }
```

Allowed MIME types are JPEG, PNG, WebP, and GIF; maximum size is 10 MiB. The response contains the attachment `id`, an `uploadUrl`, method `PUT`, and `expiresIn`. Upload the file bytes directly to that URL with the matching `Content-Type`. The API creates metadata at presign time; if the browser upload fails, call `DELETE /attachments/:id` to clean up. S3 keys are generated server-side and never accepted for deletion. When `S3_BUCKET` is unset, the backend starts normally, but presign returns 503.

## Health

`GET /health` returns `200 { "status": "ok" }` when PostgreSQL is reachable and `503` otherwise.

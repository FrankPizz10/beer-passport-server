# Legacy admin reads

SEC-03 retains the legacy GET response shapes with restricted fields.
Firebase verifies identity. The current database grant and configured
`ADMIN_OWNER_UID` determine access on every request. A database profile is
required. Missing configuration and database failures deny access. Legacy
writes remain disabled.

| Route | Access and response |
| --- | --- |
| `GET /admin` | Granted admin or owner, existing success text |
| `GET /admin/users` | Granted admin or owner, array of operational fields |
| `GET /admin/users/:id` | Granted admin or owner, single operational record |
| `GET /admin/userbyuid/:uid` | Owner only, identity lookup |
| `GET /admin/firebaseusers` | Owner only, explicit Firebase identity fields |

Operational fields are ID, username, privacy flag and timestamps. Owners also
receive UID, email, age and avatar ID on database user reads. Notification
tokens and individual activity are excluded for every role.

The admin application uses its own `/admin-api/v1` user routes backed by its
server, including owner-only activity endpoints. Searches of the admin server,
mobile client and server sources found no direct callers of the legacy user
routes. The routes remain available for compatibility with other consumers.
Clients relying on previously exposed sensitive fields must use the
owner-authorized response where applicable. No artwork routes or lifecycle
operations are changed.

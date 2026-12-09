// The server half of "writes that wait".
//
// js/outbox.js keeps a write on the phone until the server confirms it, and sends the same
// Idempotency-Key each time it tries. An answer already given for that key is replayed instead
// of the write happening twice — so a farmer whose signal dies between the insert and the reply
// never ends up with two scans, two help requests or two alerts.
//
// A key belongs to one call: reusing it for a different route is a client bug and is refused
// (422) rather than answered with somebody else's result. Keys are per user, live for a week
// (housekeeping deletes older rows), and are only ever looked at on methods that change something.
import { one, query } from "./db.js";

export async function replay(user, key, route) {
  const row = await one(
    `SELECT method, path, response FROM idempotency
      WHERE user_id = $1 AND key = $2 AND created_at > now() - interval '7 days'`,
    [user.id, key]
  );
  if (!row) return null;
  return { response: row.response, same: `${row.method} ${row.path}` === route };
}

export async function remember(user, key, response, route) {
  const [method, path] = String(route).split(" ");
  await query(
    `INSERT INTO idempotency (user_id, key, method, path, response)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, key) DO NOTHING`,
    [user.id, key, method, path, JSON.stringify(response)]
  );
}

# Alarm snoozes

When `ALARM_SNOOZE_SHARING=on`, processes serving one Nightscout site share
acknowledgements in `MONGO_ALARMSNOOZE_COLLECTION` (default `alarmsnooze`).
See [deployment checks](../upgrade-to-v16.md#share-snoozes-across-server-processes).
Keep this collection separate from all data and authentication collections.

| Field | Meaning |
| --- | --- |
| `_id` | JSON string encoding the array of level, group and direction |
| `snoozeVersion` | Schema version 1 |
| `level` | 1 for warning or 2 for urgent |
| `group` | Alarm group, up to 64 characters |
| `direction` | `high`, `low` or `null` for other alarms |
| `lastAckTime` | Server time of acknowledgement in Unix milliseconds |
| `silenceTime` | Positive duration in milliseconds within the server's alarm limit and at most 24 hours |
| `expiresAt` | BSON date equal to the acknowledgement time plus the duration |

Only validated acknowledgements of active alarms are shared. Announcements,
automatic snoozes and recovery clears stay local. The record contains no
reading, message, user identity or delivery receipt. For simultaneous writes
to the same key, an atomic update keeps the later valid expiry. A new
acknowledgement replaces a malformed record or one that now exceeds the
configured duration for this alarm. An urgent snooze
also covers the corresponding warning, so one acknowledgement needs one write.

Each evaluation that could sound a shareable alarm batches the relevant keys
in one primary read. There is no background poll. A process remembers a
confirmed snooze until expiry, then checks again. Empty results are never
cached. An expiry index with `expireAfterSeconds: 0` applies only to version 1
documents. Nightscout ignores expired records even before MongoDB removes them.
Deleting a document by hand will not reset a timer already held in memory.

The default is off, with no collection, index or query required. When enabled,
a read failure or timeout leaves local alarm behaviour in place. A timed-out
write may still complete. HTTP and socket callers receive a failure indication
and the local timer continues. Check MongoDB connectivity, permissions, clocks
and the collection name on each process if an alarm repeats unexpectedly.

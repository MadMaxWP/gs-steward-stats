import logging
import threading
import time

import pymysql

from stats import db

# who has used the tool lately, kept in the `people` table on toolsdb.
# on purpose this keeps as little as possible: a username and the minute they
# were last here, overwritten each time. no login history, no counts, no ids.
# anyone gone for 15 days shows as "offline" with no time at all, and after
# 20 days the row is deleted. otherwise only a rough "x ago" is sent out

log = logging.getLogger("gs.people")

online_window = 5 * 60
offline_days = 15
keep_days = 20   # rows not touched for this long are deleted
purge_gap = 3600  # deletes old rows at most once an hour
write_gap = 60   # a worker writes the same user at most once a minute

table = """
CREATE TABLE IF NOT EXISTS people (
    name VARCHAR(255) NOT NULL PRIMARY KEY,
    last_seen DATETIME NOT NULL,
    hidden TINYINT(1) NOT NULL DEFAULT 0,
    KEY idx_last_seen (last_seen)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
"""

_written = {}
_state = {"table": False, "purged": 0}
_lock = threading.Lock()


def ensure_table():
    # made on first use, so an existing setup doesn't need backfill.py init again
    if not _state["table"]:
        db.run(table)
        # for older tables
        db.run("ALTER TABLE people ADD COLUMN IF NOT EXISTS hidden TINYINT(1) NOT NULL DEFAULT 0")
        _state["table"] = True


def seen(name):
    if not name:
        return
    now = time.time()
    with _lock:
        if now - _written.get(name, 0) < write_gap:
            return
        _written[name] = now
    # on its own thread, so pages don't wait when the primary is slow or down
    threading.Thread(target=save_seen, args=(name,), name="people-seen", daemon=True).start()


def save_seen(name):
    try:
        ensure_table()
        db.run(
            "INSERT INTO people (name, last_seen) VALUES (%s, DATE_FORMAT(UTC_TIMESTAMP(), '%%Y-%%m-%%d %%H:%%i:00')) "
            "ON DUPLICATE KEY UPDATE last_seen = VALUES(last_seen)",
            [name],
        )
    except Exception:
        log.exception("could not update the people table")


def purge(force=False):
    # delete everyone not seen for keep_days. the update job calls this every
    # run, the website at most once an hour when the people page is opened
    now = time.time()
    with _lock:
        if not force and now - _state["purged"] < purge_gap:
            return 0
        _state["purged"] = now
    ensure_table()
    return db.run("DELETE FROM people WHERE last_seen < UTC_TIMESTAMP() - INTERVAL %s DAY", [keep_days])


def hide(name, on):
    # show as anonymous on the people page
    ensure_table()
    db.run(
        "INSERT INTO people (name, last_seen, hidden) VALUES (%s, DATE_FORMAT(UTC_TIMESTAMP(), '%%Y-%%m-%%d %%H:%%i:00'), %s) "
        "ON DUPLICATE KEY UPDATE hidden = VALUES(hidden)",
        [name, 1 if on else 0],
    )


def ago(seconds):
    m = seconds / 60
    if m < 60:
        return f"{max(1, int(m))} min ago"
    h = m / 60
    if h < 24:
        return f"{int(h)} h ago"
    return f"{int(h / 24)} d ago"


def is_hidden(name, fresh=False):
    ensure_table()
    r = db.one("SELECT hidden FROM people WHERE name = %s", [name], fresh=fresh)
    return bool(r and r["hidden"])


def everyone(fresh=False):
    ensure_table()
    try:
        purge()
    except Exception:
        pass  # the list still works, the WHERE below keeps old rows out of it
    try:
        found = db.rows(
            "SELECT name, hidden, TIMESTAMPDIFF(SECOND, last_seen, UTC_TIMESTAMP()) AS age FROM people "
            "WHERE last_seen >= UTC_TIMESTAMP() - INTERVAL %s DAY ORDER BY last_seen DESC, name",
            [keep_days],
            fresh=fresh,
        )
    except pymysql.err.ProgrammingError:
        return []  # nobody has been seen since the table would have been made
    out = []
    for r in found:
        age = max(0, int(r["age"] or 0))
        offline = age >= offline_days * 86400
        out.append({
            "name": None if r["hidden"] else r["name"],
            "online": age < online_window,
            "offline": offline,
            "ago": None if offline else ago(age),  # no time at all past the cutoff
        })
    return out

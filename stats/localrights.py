import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import pymysql

from stats import db
from stats.localadmins import looks_staff
from stats.wikimedia import dec, replica

# who holds the privileged local groups on each gs wiki, for the "local rights"
# view on the projects page. read from the wiki replicas by the update job and
# kept in toolsdb, each wiki at most every max_age hours, so the website never
# touches the replicas for this

log = logging.getLogger("gs.localrights")

# only what the view shows: admins, interface admins, bureaucrats and bots
groups = ("sysop", "interface-admin", "bureaucrat", "bot")
# mediawiki's own system accounts (core and extensions). they can hold groups
# after a wiki is set up or imported, but nobody uses them, so they never count
# as people. the abuse filter's account goes under its own column
service_names = {
    "MediaWiki default", "Maintenance script", "MediaWiki message delivery", "Flow talk page manager",
    "MediaWiki spam cleanup", "Babel AutoCreate", "Global rename script", "Move page script",
    "Delete page script", "Template namespace initialisation script",
}
filter_names = {"Abuse filter", "Edit filter"}

max_age = 12          # hours before a wiki is read again
run_budget = 40 * 60  # seconds one update run may spend here, the rest waits for the next run
workers = 3           # replica connections at once, the same as wikimedia.replica allows

tables = [
    """
    CREATE TABLE IF NOT EXISTS gs_local_rights_wikis (
        wiki VARCHAR(64) NOT NULL PRIMARY KEY,
        fetched_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """,
    """
    CREATE TABLE IF NOT EXISTS gs_local_rights_users (
        wiki VARCHAR(64) NOT NULL,
        name VARCHAR(255) NOT NULL,
        grps VARCHAR(255) NOT NULL,
        last_edit DATETIME NULL,
        last_log DATETIME NULL,
        is_filter TINYINT(1) NOT NULL DEFAULT 0,
        PRIMARY KEY (wiki, name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """,
]
_state = {"tables": False}


def ensure_tables():
    if not _state["tables"]:
        for t in tables:
            db.run(t)
        _state["tables"] = True


def mw_time(v):
    v = dec(v)
    if not v:
        return None
    try:
        return datetime.strptime(v[:14], "%Y%m%d%H%M%S")
    except ValueError:
        return None


def fetch(dbname):
    # one wiki: the privileged group holders with their last edit and last log action
    now = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    marks = ", ".join(["%s"] * len(groups))
    # the analytics cluster is the one meant for background jobs like this. the
    # timeouts make sure a stuck connection gives up instead of holding a slot
    conn = replica(dbname + "_p", cluster="analytics", connect_timeout=10, read_timeout=180, write_timeout=60)
    try:
        with conn.cursor() as cur:
            cur.execute("SET SESSION max_statement_time = 120")
            # groups first, one row per user (ug_group index), so the two "latest"
            # lookups run once per user even when someone is in several groups.
            # each is a single seek on rev_actor_timestamp / log_actor_time
            cur.execute(
                "SELECT u.user_name, u.user_editcount, g.grps, "
                "(SELECT rev_timestamp FROM revision_userindex WHERE rev_actor = a.actor_id "
                " ORDER BY rev_timestamp DESC LIMIT 1) AS last_edit, "
                "(SELECT log_timestamp FROM logging_userindex WHERE log_actor = a.actor_id "
                " ORDER BY log_timestamp DESC LIMIT 1) AS last_log "
                "FROM (SELECT ug_user, GROUP_CONCAT(ug_group) AS grps FROM user_groups "
                f"      WHERE ug_group IN ({marks}) AND (ug_expiry IS NULL OR ug_expiry > %s) GROUP BY ug_user) g "
                "JOIN user u ON u.user_id = g.ug_user "
                "LEFT JOIN actor a ON a.actor_user = u.user_id",
                [*groups, now],
            )
            found = cur.fetchall()
    finally:
        conn.close()

    holders = []
    for name, edits, grps, last_edit, last_log in found:
        name = dec(name)
        gs = sorted(set(dec(grps or "").split(",")) & set(groups))
        last_edit = mw_time(last_edit)
        # a sysop that never edited is almost always the abuse filter account,
        # staff accounts often have no edits either, see looks_staff
        is_filter = name in filter_names or (
            "sysop" in gs and "bot" not in gs and not last_edit and not edits
            and not looks_staff(name) and name not in service_names
        )
        holders.append((dbname, name, ",".join(gs), last_edit, mw_time(last_log), 1 if is_filter else 0))
    return holders


def save(dbname, holders):
    def go(c):
        with c.cursor() as cur:
            cur.execute("DELETE FROM gs_local_rights_users WHERE wiki = %s", [dbname])
            if holders:
                cur.executemany(
                    "INSERT INTO gs_local_rights_users (wiki, name, grps, last_edit, last_log, is_filter) "
                    "VALUES (%s, %s, %s, %s, %s, %s)",
                    holders,
                )
            cur.execute(
                "INSERT INTO gs_local_rights_wikis (wiki, fetched_at) VALUES (%s, UTC_TIMESTAMP()) "
                "ON DUPLICATE KEY UPDATE fetched_at = VALUES(fetched_at)",
                [dbname],
            )
    db.write(go)


def refresh(force=False, only=None, budget=run_budget):
    # read the wikis that are due. returns (done, failed, left for next time)
    ensure_tables()
    # wikis that are no longer open gs wikis go away
    for t in ("gs_local_rights_users", "gs_local_rights_wikis"):
        db.run(f"DELETE FROM {t} WHERE wiki NOT IN (SELECT dbname FROM gs_wikis WHERE is_gs = 1 AND is_locked = 0)")
    due = db.rows(
        "SELECT w.dbname FROM gs_wikis w LEFT JOIN gs_local_rights_wikis r ON r.wiki = w.dbname "
        "WHERE w.is_gs = 1 AND w.is_locked = 0 "
        + ("" if force else "AND (r.fetched_at IS NULL OR r.fetched_at < UTC_TIMESTAMP() - INTERVAL %s HOUR) ")
        + "ORDER BY r.fetched_at IS NOT NULL, r.fetched_at, w.dbname",
        None if force else [max_age],
        fresh=True,
    )
    names = [r["dbname"] for r in due if not only or r["dbname"] in only]
    stop_at = time.time() + budget
    counts = {"done": 0, "failed": 0, "left": 0}
    lock = threading.Lock()

    def add(k):
        with lock:
            counts[k] += 1

    def one(dbname):
        if time.time() > stop_at:
            add("left")
            return
        try:
            save(dbname, fetch(dbname))
            add("done")
        except Exception as e:
            add("failed")
            log.warning("local rights for %s failed: %s", dbname, str(e)[:200])

    with ThreadPoolExecutor(max_workers=workers) as ex:
        list(ex.map(one, names))
    return counts["done"], counts["failed"], counts["left"]


# ------------------------------------------------------------------ the website side

def activity():
    # distinct stewards / global sysops with an admin action per wiki, in the
    # last 7, 30 and 90 days. from gs_actions, so only what this tool counts
    out = {}
    for r in db.rows(
        "SELECT a.wiki, u.role, "
        "COUNT(DISTINCT CASE WHEN a.log_timestamp >= UTC_TIMESTAMP() - INTERVAL 7 DAY THEN a.actor END) AS d7, "
        "COUNT(DISTINCT CASE WHEN a.log_timestamp >= UTC_TIMESTAMP() - INTERVAL 30 DAY THEN a.actor END) AS d30, "
        "COUNT(DISTINCT a.actor) AS d90 "
        "FROM gs_actions a JOIN gs_users u ON u.name = a.actor AND u.is_current = 1 "
        "WHERE a.log_timestamp >= UTC_TIMESTAMP() - INTERVAL 90 DAY GROUP BY a.wiki, u.role"
    ):
        role = "steward" if r["role"] == "steward" else "gs"
        out.setdefault(r["wiki"], {})[role] = [int(r["d7"] or 0), int(r["d30"] or 0), int(r["d90"] or 0)]
    return out


def overview():
    try:
        wikis = db.rows(
            "SELECT r.wiki, w.domain, r.fetched_at FROM gs_local_rights_wikis r "
            "JOIN gs_wikis w ON w.dbname = r.wiki AND w.is_gs = 1 AND w.is_locked = 0 ORDER BY r.wiki"
        )
        users = db.rows("SELECT wiki, name, grps, last_edit, last_log, is_filter FROM gs_local_rights_users ORDER BY wiki, name")
    except pymysql.err.ProgrammingError:
        return {"wikis": [], "oldest": None, "newest": None}  # nothing collected yet
    # current stewards and global sysops get their badge in the list
    team = {r["name"]: r["role"] for r in db.rows("SELECT name, role FROM gs_users WHERE is_current = 1")}
    held = {}
    for u in users:
        # only the groups above, rows saved by an older version may still hold others
        g = [x for x in u["grps"].split(",") if x in groups]
        if not g:
            continue
        # short keys, a few thousand of these go out in one answer
        h = {"n": u["name"], "g": g, "e": u["last_edit"], "l": u["last_log"]}
        if u["is_filter"] or u["name"] in filter_names:
            h["f"] = 1
        elif u["name"] in service_names:
            h["s"] = 1
        if u["name"] in team:
            h["r"] = team[u["name"]]
        held.setdefault(u["wiki"], []).append(h)
    act = activity()
    out = []
    for w in wikis:
        a = act.get(w["wiki"], {})
        out.append({
            "wiki": w["wiki"], "domain": w["domain"], "fetched_at": w["fetched_at"], "stewards": a.get("steward", [0, 0, 0]), "gs": a.get("gs", [0, 0, 0]),
            "holders": held.get(w["wiki"], []),
        })
    times = sorted(w["fetched_at"] for w in wikis if w["fetched_at"])
    return {"wikis": out, "oldest": times[0] if times else None, "newest": times[-1] if times else None}

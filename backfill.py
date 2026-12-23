"""fills and maintains the gs_actions database on toolsdb.

commands (python3 backfill.py <command> --help for the options):

  init       create the database and tables
  sync       refresh the list of current stewards/global sysops and the gs/closed wikis
  backfill   read admin logs from the wiki replicas into gs_actions
  prune      drop rows that shouldn't be counted (former members once their grace period
             is over, non-gs or private wikis, outside rights periods, while a local admin)
  update     sync + backfill of the last few days + prune. the scheduled job in toolforge.yaml runs this
  all        init + sync + full backfill + prune, for a fresh setup
  summary    work out the overview, users and project numbers into gs_summary

sync, backfill, prune, update and all finish with the summary step on their own,
so the web pages pick up the new numbers straight away.

every toolsdb query takes a connection from a small pool (stats/pool.py) and gives
it back straight away, nothing is held open while the replicas are being read.

on toolforge it runs from the built image, e.g. a one off job:
  toolforge jobs run --image tool-gs-steward-stats/web:latest \
      --command "backfill summary" --wait gs-summary
"""
import argparse
import hashlib
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pymysql
import toolforge

from stats import cache, db, localrights, logparams, people, pool, rights, settings, sync, toolsdb, wikimedia
from stats.wikimedia import dec

# log types we keep. revision/log deletion and undeletion are actions under "delete"
admin_types = ("delete", "block", "protect", "merge", "import", "abusefilter")

# someone who lost their rights stops counting at once, their rows go after this
grace = timedelta(hours=settings.removal_grace_hours)

# numbers the pages show, worked out once per sync. k is "overview",
# "projects" or "project:<dbname>", v is json
summary_table = """
    CREATE TABLE IF NOT EXISTS gs_summary (
        k VARCHAR(80) NOT NULL PRIMARY KEY,
        v LONGTEXT NOT NULL,
        updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """

# namespace names per wiki domain, so each wiki's api is only asked once.
# used to be a json file in the home folder, the build service has no home folder
namespace_table = """
    CREATE TABLE IF NOT EXISTS gs_namespaces (
        domain VARCHAR(255) NOT NULL PRIMARY KEY,
        names MEDIUMTEXT NOT NULL,
        updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """

schema = [
    """
    CREATE TABLE IF NOT EXISTS gs_users (
        name VARCHAR(255) NOT NULL PRIMARY KEY,
        first_granted DATETIME NULL,
        is_current TINYINT(1) NOT NULL DEFAULT 1,
        role VARCHAR(16) NOT NULL DEFAULT 'global-sysop',
        left_at DATETIME NULL,
        updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """,
    """
    CREATE TABLE IF NOT EXISTS gs_wikis (
        dbname VARCHAR(64) NOT NULL PRIMARY KEY,
        domain VARCHAR(255) NOT NULL DEFAULT '',
        is_gs TINYINT(1) NOT NULL DEFAULT 0,
        is_locked TINYINT(1) NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """,
    """
    CREATE TABLE IF NOT EXISTS gs_actions (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        wiki VARCHAR(64) NOT NULL,
        log_id BIGINT NOT NULL,
        actor VARCHAR(255) NOT NULL,
        log_type VARCHAR(32) NOT NULL,
        log_action VARCHAR(32) NOT NULL,
        log_timestamp DATETIME NOT NULL,
        namespace INT NOT NULL DEFAULT 0,
        title VARCHAR(512) NOT NULL DEFAULT '',
        comment TEXT NULL,
        params MEDIUMTEXT NULL,
        log_deleted TINYINT UNSIGNED NOT NULL DEFAULT 0,
        UNIQUE KEY uq_wiki_log (wiki, log_id),
        KEY idx_actor_ts (actor, log_timestamp),
        KEY idx_ts (log_timestamp),
        KEY idx_wiki_ts (wiki, log_timestamp),
        KEY idx_type (log_type)
    ) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """,
    """
    CREATE TABLE IF NOT EXISTS gs_meta (
        k VARCHAR(64) NOT NULL PRIMARY KEY,
        v VARCHAR(255) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    """,
    summary_table,
    namespace_table,
    people.table,
    *localrights.tables,
    # leftovers from older versions
    "DROP TABLE IF EXISTS gs_local_sysop",
    "DROP TABLE IF EXISTS gs_group_periods",
    "DROP TABLE IF EXISTS gs_local_periods",
]

# the replica is the real copy, so it overwrites whatever the listener saved first
insert_action = (
    "INSERT INTO gs_actions "
    "(wiki, log_id, actor, log_type, log_action, log_timestamp, namespace, title, comment, params, log_deleted) "
    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) "
    "ON DUPLICATE KEY UPDATE actor = VALUES(actor), log_type = VALUES(log_type), log_action = VALUES(log_action), "
    "log_timestamp = VALUES(log_timestamp), namespace = VALUES(namespace), title = VALUES(title), "
    "comment = VALUES(comment), params = VALUES(params), log_deleted = VALUES(log_deleted)"
)

# mediawiki's log_deleted bits. 8 only says the others were set by oversight
DELETED_ACTION, DELETED_COMMENT, DELETED_USER, DELETED_RESTRICTED = 1, 2, 4, 8


def scrub(bits, title, comment, params):
    # what was hidden on the wiki is not kept here either, not just not shown
    bits = int(bits or 0)
    if bits & DELETED_ACTION:
        title, params = "", None
    if bits & DELETED_COMMENT:
        comment = None
    return title, comment, params


def ensure_deleted_column():
    # instant on mariadb 10.3+, no table copy. for setups made before hiding was tracked
    with cursor() as cur:
        cur.execute("ALTER TABLE gs_actions ADD COLUMN IF NOT EXISTS log_deleted TINYINT UNSIGNED NOT NULL DEFAULT 0")


@contextmanager
def cursor():
    # a pooled toolsdb connection for one short bit of work
    with pool.writer().conn() as c, c.cursor() as cur:
        yield cur


def now_naive():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def init_schema(conn):
    with conn.cursor() as cur:
        for stmt in schema:
            cur.execute(stmt)
        try:  # tables from before roles were tracked
            cur.execute("ALTER TABLE gs_users ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT 'global-sysop'")
        except pymysql.err.OperationalError:
            pass  # already there
        # the listener keeps its place in the stream here, that's longer than 255
        cur.execute("ALTER TABLE gs_meta MODIFY v VARCHAR(1000) NOT NULL")
        cur.execute("ALTER TABLE gs_actions ADD COLUMN IF NOT EXISTS log_deleted TINYINT UNSIGNED NOT NULL DEFAULT 0")
        cur.execute("ALTER TABLE gs_users ADD COLUMN IF NOT EXISTS left_at DATETIME NULL")


def set_meta(key, value=None):
    pool.writer().retry(lambda c: sync.set_meta(c, key, value))
    if key in ("last_backfill", "last_update"):
        cache.bump_version(sync.iso_now())


def parse_ts(value):
    if not value:
        return None
    digits = re.sub(r"\D", "", str(value))[:14]
    if len(digits) < 8:
        return None
    try:
        return datetime.strptime(digits.ljust(14, "0"), "%Y%m%d%H%M%S")
    except ValueError:
        return None


def allowed(rules, actor, wiki, when):
    # keep it only if made as steward/gs, and not while a local admin on that wiki
    r = rules.get(actor)
    if not r:
        return True
    if r["groups"] and not rights.in_periods(r["groups"], when):
        return False
    return not rights.in_periods(r["local"].get(wiki, []), when)


# ------------------------------------------------------------------ catching up

# people and wikis whose whole history still has to be read, kept in gs_meta until
# that worked. a normal update only reads the last few days, so without this a run
# that stops halfway would leave a hole for good
max_tries = 8         # some closed wikis aren't on the replicas, stop asking after a day
too_many = 50         # this many wikis failing at once is an outage, not a missing wiki


def user_todo(name):
    # names can be longer than the key column
    return "todo:u:" + hashlib.md5(name.encode("utf-8")).hexdigest()


def forget(keys):
    if keys:
        with cursor() as cur:
            cur.execute("DELETE FROM gs_meta WHERE k IN (" + ",".join(["%s"] * len(keys)) + ")", list(keys))


def catch_up(workers):
    with cursor() as cur:
        cur.execute("SELECT k, v FROM gs_meta WHERE k LIKE 'todo:%'")
        todo = dict(cur.fetchall())
    users = {v for k, v in todo.items() if k.startswith("todo:u:")}
    wikis = {k[7:]: int(v) for k, v in todo.items() if k.startswith("todo:w:")}
    if users:
        print("Full backfill for new users:", ", ".join(sorted(users)))
        skipped = backfill(only_users=users, workers=workers)
        if len(skipped) < too_many:
            # the wikis that failed are read again next time, for everyone
            for w in set(skipped) - set(wikis):
                set_meta("todo:w:" + w, 0)
            forget([user_todo(n) for n in users])
    if wikis:
        print("Full backfill for wikis:", ", ".join(sorted(wikis)))
        skipped = set(backfill(only_wikis=set(wikis), workers=workers))
        if len(skipped) < too_many:
            again = {w for w in skipped if wikis[w] + 1 < max_tries}
            for w in again:
                set_meta("todo:w:" + w, wikis[w] + 1)
            forget(["todo:w:" + w for w in wikis if w not in again])


def days_missed(least):
    # normally `least`, more if the update job hasn't finished for a while
    last = parse_ts(sync.get_meta("last_update"))
    if not last:
        return least
    return max(least, min(90, (now_naive() - last).days + 2))


# ------------------------------------------------------------------ sync

def sync_wikis():
    private = wikimedia.fetch_private()
    gs = wikimedia.fetch_gs_wikis() - private
    closed = wikimedia.fetch_closed() - private
    with cursor() as cur:
        cur.execute("SELECT dbname, is_gs, is_locked FROM gs_wikis WHERE is_gs = 1 OR is_locked = 1")
        before = {r[0]: r[1] for r in cur.fetchall()}
    # prune deletes the rows of wikis that aren't in these lists, so never trust an empty
    # or half empty answer (the wiki set was renamed, the page was cut off and so on)
    if not gs or not closed or len(gs) < sum(before.values()) / 2:
        raise RuntimeError(f"only got {len(gs)} gs wikis and {len(closed)} closed ones, gs_wikis left as it is")
    meta = toolforge.connect("meta")
    try:
        with meta.cursor() as cur:
            cur.execute("SELECT dbname, url FROM wiki")
            found = cur.fetchall()
    finally:
        meta.close()
    now = now_naive()
    seen = set()
    data = []
    for dbname, url in found:
        dbname = dec(dbname)
        seen.add(dbname)
        if dbname in private:
            continue
        domain = re.sub(r"^https?://", "", dec(url) or "").strip("/")
        data.append((dbname, domain, 1 if dbname in gs else 0, 1 if dbname in closed else 0, now))
    seen |= private
    for dbname in gs - seen:
        data.append((dbname, "", 1, 1 if dbname in closed else 0, now))
    for dbname in closed - seen - gs:
        data.append((dbname, "", 0, 1, now))
    # wikis that start to count now: their older actions were never read
    added = (gs | closed) - set(before) if before else set()
    with cursor() as cur:
        if added:
            cur.executemany("INSERT IGNORE INTO gs_meta (k, v) VALUES (%s, '0')", [("todo:w:" + w,) for w in sorted(added)])
        # drop private wikis we might have saved before, prune then clears their rows
        cur.execute("DELETE FROM gs_wikis WHERE dbname IN (" + ", ".join(["%s"] * len(private)) + ")", sorted(private))
        cur.executemany(
            "INSERT INTO gs_wikis (dbname, domain, is_gs, is_locked, updated_at) VALUES (%s, %s, %s, %s, %s) "
            "ON DUPLICATE KEY UPDATE domain = VALUES(domain), is_gs = VALUES(is_gs), "
            "is_locked = VALUES(is_locked), updated_at = VALUES(updated_at)",
            data,
        )
    set_meta("last_wiki_sync")


def sync_users():
    # returns (new, back):
    #   new  - names that weren't current before and have no rows to build on, they need a full backfill
    #   back - {name: left_at} for those who got their rights back inside the grace period,
    #          their rows are still there so only the gap needs reading
    members = wikimedia.fetch_members()
    if not members:
        # an empty answer would mark everyone as gone and start their clocks
        raise RuntimeError("centralauth returned no stewards or global sysops, gs_users left as it is")
    sync.ensure_left_at()
    current = sorted(members)
    rules = rights.user_rules(wikimedia.fetch_config().get("users", {}), current)
    now = now_naive()
    with cursor() as cur:
        cur.execute("SELECT name, is_current, left_at FROM gs_users")
        before = {r[0]: (int(r[1]), r[2]) for r in cur.fetchall()}
    new, back = [], {}
    for name in current:
        was_current, left_at = before.get(name, (0, None))
        if was_current:
            continue
        if left_at and left_at >= now - grace:
            back[name] = left_at
        else:
            new.append(name)

    def save(c):
        # one transaction, so the pages never see everyone as not current
        with c.cursor() as cur:
            # whoever is current now and isn't in members below gets left_at = now
            cur.execute("UPDATE gs_users SET left_at = %s WHERE is_current = 1 AND left_at IS NULL", (now,))
            cur.execute("UPDATE gs_users SET is_current = 0")
            for name in current:
                firsts = [f for f, _ in rules[name]["groups"]]
                cur.execute(
                    "INSERT INTO gs_users (name, first_granted, is_current, role, left_at, updated_at) VALUES (%s, %s, 1, %s, NULL, %s) "
                    "ON DUPLICATE KEY UPDATE first_granted = VALUES(first_granted), is_current = 1, "
                    "role = VALUES(role), left_at = NULL, updated_at = VALUES(updated_at)",
                    (name, min(firsts) if firsts else None, members[name], now),
                )
        for name in new:
            sync.set_meta(c, user_todo(name), name)
    db.write(save)
    set_meta("last_user_sync")
    gone = sorted(n for n, (c, _) in before.items() if c and n not in members)
    if gone:
        print(f"Lost rights: {', '.join(gone)}. Not counted from now, rows kept for {settings.removal_grace_hours} h")
    if back:
        print("Rights back inside the grace period, rows kept:", ", ".join(back))
    return new, back


# ------------------------------------------------------------------ backfill

_ns_cache = {}
_ns_new = set()
_ns_lock = threading.Lock()


def load_ns():
    # everything we already know, read once before the wikis are fetched
    with cursor() as cur:
        cur.execute(namespace_table)  # for setups made before this table existed
        cur.execute("SELECT domain, names FROM gs_namespaces")
        rows = cur.fetchall()
    with _ns_lock:
        for domain, names in rows:
            try:
                _ns_cache[domain] = json.loads(names)
            except ValueError:
                pass


def save_ns():
    # only the domains we had to ask the api about this run
    with _ns_lock:
        found = [(d, json.dumps(_ns_cache[d], ensure_ascii=False)) for d in _ns_new if d in _ns_cache]
        _ns_new.clear()
    if not found:
        return
    now = now_naive().replace(microsecond=0)
    with cursor() as cur:
        cur.executemany(
            "REPLACE INTO gs_namespaces (domain, names, updated_at) VALUES (%s, %s, %s)",
            [(d, names, now) for d, names in found],
        )


def ns_names(domain):
    # worker threads call this, so it only touches memory. load_ns and
    # save_ns do the db part
    if not domain:
        return {}
    with _ns_lock:
        hit = _ns_cache.get(domain)
    if hit:
        return {int(k): v for k, v in hit.items()}
    try:
        data = wikimedia.get(
            f"https://{domain}/w/api.php",
            {"action": "query", "meta": "siteinfo", "siprop": "namespaces", "format": "json", "formatversion": 2},
            timeout=15,
        ).json()["query"]["namespaces"]
        items = data.values() if isinstance(data, dict) else data
        out = {int(n["id"]): n.get("name", "") for n in items}
    except Exception:
        return {}
    with _ns_lock:
        _ns_cache[domain] = {str(k): v for k, v in out.items()}
        _ns_new.add(domain)
    return out


def full_title(ns, title, names):
    t = (title or "").replace("_", " ")
    if ns == 0:
        return t
    prefix = names.get(ns)
    return f"{prefix if prefix is not None else 'ns' + str(ns)}:{t}"


def fetch_wiki(dbname, domain, rules, since):
    started = time.time()
    names = list(rules)
    type_ph = ",".join(["%s"] * len(admin_types))
    conn = toolforge.connect(dbname + "_p")
    try:
        with conn.cursor() as cur:
            # actor ids first, so the logging query can use the log_actor index
            cur.execute("SELECT actor_id, actor_name FROM actor WHERE actor_name IN (" + ",".join(["%s"] * len(names)) + ")", tuple(names))
            actors = {int(i): dec(n) for i, n in cur.fetchall()}
            if not actors:
                return [], time.time() - started
            id_ph = ",".join(["%s"] * len(actors))
            cur.execute(
                f"""
                SELECT l.log_id, l.log_actor, l.log_type, l.log_action, l.log_timestamp,
                       l.log_namespace, l.log_title, c.comment_text, l.log_params, l.log_deleted
                FROM logging_userindex l
                LEFT JOIN comment_logging c ON c.comment_id = l.log_comment_id
                WHERE l.log_actor IN ({id_ph})
                AND l.log_type IN ({type_ph})
                AND l.log_timestamp >= %s
                """,
                tuple(actors) + admin_types + (since,),
            )
            raw = cur.fetchall()
    finally:
        conn.close()  # closed before this worker moves on to the next wiki
    keep = []
    for log_id, actor_id, ltype, laction, lts, ns, title, comment, params, bits in raw:
        actor = actors.get(int(actor_id))
        ts = parse_ts(dec(lts))
        bits = int(bits or 0)
        if actor is None or ts is None or not allowed(rules, actor, dbname, ts) or bits & DELETED_USER:
            continue
        title, comment, params = scrub(bits, title, comment, params)
        keep.append((log_id, actor, ltype, laction, ts, int(ns or 0), title, comment, params, bits))
    # only ask the api for namespace names when a title actually needs a prefix
    names = ns_names(domain) if any(k[5] != 0 for k in keep) else {}
    out = [
        # the replica gives a null action when it was hidden on the wiki, the column wants a string
        (dbname, int(log_id), actor, dec(ltype), dec(laction) or "", ts, ns,
         full_title(ns, dec(title), names)[:512] if dec(title) else "", dec(comment),
         logparams.to_json(params) if params is not None else None, bits)
        for log_id, actor, ltype, laction, ts, ns, title, comment, params, bits in keep
    ]
    return out, time.time() - started


def save_rows(found):
    def go(c):
        with c.cursor() as cur:
            for i in range(0, len(found), 1000):
                cur.executemany(insert_action, found[i:i + 1000])
    pool.writer().retry(go)


def backfill(only_users=None, only_wikis=None, since=None, workers=4, resume=False, after=None, locked_only=False):
    # returns the wikis that could not be read
    ensure_deleted_column()
    with cursor() as cur:
        cur.execute("SELECT name FROM gs_users WHERE is_current = 1")
        users = [r[0] for r in cur.fetchall()]
        cur.execute("SELECT dbname, domain, is_locked FROM gs_wikis WHERE is_gs = 1 OR is_locked = 1 ORDER BY dbname")
        wiki_rows = cur.fetchall()
        cur.execute("SELECT k FROM gs_meta WHERE k LIKE 'bf:%'")
        finished = {r[0][3:] for r in cur.fetchall()}
    names = [n for n in users if not only_users or n in only_users]
    rules = rights.user_rules(wikimedia.fetch_config().get("users", {}), names)
    wikis = [(d, dom) for d, dom, lk in wiki_rows if (not only_wikis or d in only_wikis) and (lk or not locked_only)]

    # the bf:<wiki> markers are only for resuming a full backfill of everyone.
    # partial or incremental runs neither use nor touch them
    full_run = since is None and not only_users
    if resume:
        wikis = [(d, dom) for d, dom in wikis if d not in finished]
    elif full_run and not only_wikis:
        with cursor() as cur:
            cur.execute("DELETE FROM gs_meta WHERE k LIKE 'bf:%'")
    if after:
        wikis = [(d, dom) for d, dom in wikis if d > after]
    if not rules or not wikis:
        print("Nothing to do")
        return []

    if not since:
        # from the earliest grant we know of, or everything if someone has no history
        firsts = [min(f for f, _ in r["groups"]) for r in rules.values() if r["groups"]]
        since = "20010101000000" if len(firsts) < len(rules) else min(firsts).strftime("%Y%m%d%H%M%S")

    load_ns()
    total = done = 0
    skipped = []
    threads = workers
    workers = ThreadPoolExecutor(max_workers=threads)
    try:
        jobs = {workers.submit(fetch_wiki, d, dom, rules, since): d for d, dom in wikis}
        for job in as_completed(jobs):
            dbname = jobs[job]
            done += 1
            try:
                found, secs = job.result()
            except Exception as e:
                print(f"[{done}/{len(wikis)}] {dbname} skipped: {str(e)[:90]}", file=sys.stderr)
                skipped.append(dbname)
                continue
            t1 = time.time()
            save_rows(found)
            if full_run:
                set_meta("bf:" + dbname)
            total += len(found)
            print(f"[{done}/{len(wikis)}] {dbname}: {len(found)} rows (fetch {secs:.1f}s, insert {time.time() - t1:.1f}s)", flush=True)
    except KeyboardInterrupt:
        print(f"\nStopped after {done} wikis. Finished wikis are saved, carry on with: backfill --resume", flush=True)
        save_ns()
        workers.shutdown(wait=False, cancel_futures=True)
        os._exit(130)  # workers may be stuck in a db call, don't wait for them
    workers.shutdown(wait=True)
    save_ns()
    set_meta("last_backfill")
    print(f"Fetched {total} rows")
    return skipped


# ------------------------------------------------------------------ hidden log entries

hidden_live_key = "live-hidden"   # redis: recently hidden entries, so the live feed drops them too


def check_wiki_hidden(dbname, domain, since):
    # compare our copy of one wiki's entries with the replica, by log_id (primary key).
    # returns (dropped, hidden, restored, recent_keys)
    with cursor() as cur:
        sql = "SELECT log_id, log_deleted, log_timestamp FROM gs_actions WHERE wiki = %s AND log_type <> 'sr'"
        args = [dbname]
        if since:
            sql += " AND log_timestamp >= %s"
            args.append(since)
        cur.execute(sql, args)
        ours = {int(i): (int(b or 0), ts) for i, b, ts in cur.fetchall()}
    if not ours:
        return 0, 0, 0, {}
    theirs, unhidden = {}, []
    conn = toolforge.connect(dbname + "_p", "analytics", connect_timeout=10, read_timeout=180, write_timeout=60)
    try:
        with conn.cursor() as cur:
            cur.execute("SET SESSION max_statement_time = 120")
            ids = sorted(ours)
            for i in range(0, len(ids), 1000):
                chunk = ids[i:i + 1000]
                cur.execute(
                    "SELECT log_id, log_deleted FROM logging WHERE log_id IN (" + ",".join(["%s"] * len(chunk)) + ")",
                    chunk,
                )
                for log_id, bits in cur.fetchall():
                    theirs[int(log_id)] = int(bits or 0)
            # shown again on the wiki: read back what we had cleared
            unhidden = [i for i, b in theirs.items() if ours[i][0] & ~b & (DELETED_ACTION | DELETED_COMMENT)]
            back = {}
            for i in range(0, len(unhidden), 500):
                chunk = unhidden[i:i + 500]
                cur.execute(
                    "SELECT l.log_id, l.log_namespace, l.log_title, c.comment_text, l.log_params FROM logging l "
                    "LEFT JOIN comment_logging c ON c.comment_id = l.log_comment_id "
                    "WHERE l.log_id IN (" + ",".join(["%s"] * len(chunk)) + ")",
                    chunk,
                )
                for log_id, ns, title, comment, params in cur.fetchall():
                    back[int(log_id)] = (int(ns or 0), dec(title), dec(comment), params)
    finally:
        conn.close()

    # an entry missing from the replica (replication lag for a fresh one) is left alone
    changed = {i: b for i, b in theirs.items() if b != ours[i][0]}
    if not changed:
        return 0, 0, 0, {}
    names = ns_names(domain) if back else {}
    dropped = hidden = restored = 0
    recent = {}
    recent_from = now_naive() - timedelta(hours=13)

    def go(c):
        nonlocal dropped, hidden, restored
        with c.cursor() as cur:
            for log_id, bits in changed.items():
                if bits & DELETED_USER:
                    # who did it is hidden: not shown on the wiki, so not counted here
                    cur.execute("DELETE FROM gs_actions WHERE wiki = %s AND log_id = %s", (dbname, log_id))
                    dropped += 1
                else:
                    sets, args = ["log_deleted = %s"], [bits]
                    if bits & DELETED_ACTION:
                        sets += ["title = ''", "params = NULL"]
                    if bits & DELETED_COMMENT:
                        sets.append("comment = NULL")
                    old = ours[log_id][0]
                    if log_id in back:
                        ns, title, comment, params = back[log_id]
                        if old & DELETED_ACTION and not bits & DELETED_ACTION:
                            sets += ["title = %s", "params = %s"]
                            args += [full_title(ns, title, names)[:512], logparams.to_json(params)]
                        if old & DELETED_COMMENT and not bits & DELETED_COMMENT:
                            sets.append("comment = %s")
                            args.append(comment)
                    cur.execute(f"UPDATE gs_actions SET {', '.join(sets)} WHERE wiki = %s AND log_id = %s", args + [dbname, log_id])
                    if bits & ~old & (DELETED_ACTION | DELETED_COMMENT):
                        hidden += 1
                    else:
                        restored += 1
                if bits and ours[log_id][1] and ours[log_id][1] >= recent_from:
                    recent[f"{dbname}:{log_id}"] = bits
    pool.writer().retry(go)
    return dropped, hidden, restored, recent


def recheck_hidden(days=90, full=False, workers=4):
    # entries are often hidden on the wikis days after we saved them. every update
    # run checks the last `days`. full=True checks everything, only when run by hand
    ensure_deleted_column()
    since = None if full else days_ago(days)
    with cursor() as cur:
        sql = ("SELECT DISTINCT a.wiki, w.domain FROM gs_actions a LEFT JOIN gs_wikis w ON w.dbname = a.wiki "
               "WHERE a.log_type <> 'sr'")
        if since:
            cur.execute(sql + " AND a.log_timestamp >= %s ORDER BY a.wiki", [since])
        else:
            cur.execute(sql + " ORDER BY a.wiki")
        wikis = [(d, dom or "") for d, dom in cur.fetchall()]
    load_ns()
    totals = [0, 0, 0]
    recent = {}
    lock = threading.Lock()

    def one(item):
        dbname, domain = item
        try:
            d, h, r, rec = check_wiki_hidden(dbname, domain, since)
        except Exception as e:
            print(f"Hidden check for {dbname} failed: {str(e)[:120]}", file=sys.stderr)
            return
        with lock:
            totals[0] += d
            totals[1] += h
            totals[2] += r
            recent.update(rec)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        list(ex.map(one, wikis))
    save_ns()
    if recent:
        # the live feed is a separate copy, kept 12 hours. tell the website what to drop
        old = cache.get(hidden_live_key) or {}
        cache.put(hidden_live_key, {**old, **recent}, 13 * 3600)
    if any(totals):
        cache.bump_version(sync.iso_now())
    what = "all actions" if full else f"the last {days} days"
    print(f"Hidden entries ({what}): {totals[0]} removed (performer hidden), {totals[1]} newly hidden, {totals[2]} changed back")
    return totals


# ------------------------------------------------------------------ prune

def prune():
    with cursor() as cur:
        cur.execute("SELECT name FROM gs_users WHERE is_current = 1")
        names = [r[0] for r in cur.fetchall()]
        cur.execute("SELECT COUNT(*) FROM gs_wikis")
        have_wikis = cur.fetchone()[0] > 0
    if not names:
        print("No current users, run sync first")
        return
    rules = rights.user_rules(wikimedia.fetch_config().get("users", {}), names)
    gone = offwiki = outside = local = 0
    sync.ensure_left_at()
    cutoff = now_naive() - grace
    with cursor() as cur:
        # former members keep their rows until the grace period is over. a NULL
        # left_at on a former member is from before this was tracked, so it goes too
        cur.execute(
            "DELETE a FROM gs_actions a LEFT JOIN gs_users u ON u.name = a.actor "
            "AND (u.is_current = 1 OR u.left_at >= %s) WHERE u.name IS NULL",
            (cutoff,),
        )
        gone = cur.rowcount
        cur.execute("SELECT name, left_at FROM gs_users WHERE is_current = 0 AND left_at >= %s ORDER BY left_at", (cutoff,))
        waiting = cur.fetchall()
        if have_wikis:
            cur.execute(
                "DELETE a FROM gs_actions a LEFT JOIN gs_wikis w ON w.dbname = a.wiki "
                "WHERE COALESCE(w.is_gs, 0) = 0 AND COALESCE(w.is_locked, 0) = 0"
            )
            offwiki = cur.rowcount
        for name, r in rules.items():
            if r["groups"]:
                conds, par = [], [name]
                for f, t in r["groups"]:
                    if t is None:
                        conds.append("log_timestamp >= %s")
                        par.append(f)
                    else:
                        conds.append("(log_timestamp >= %s AND log_timestamp < %s)")
                        par += [f, t]
                cur.execute("DELETE FROM gs_actions WHERE actor = %s AND NOT (" + " OR ".join(conds) + ")", par)
                outside += cur.rowcount
            for wiki, periods in r["local"].items():
                for f, t in periods:
                    if t is None:
                        cur.execute("DELETE FROM gs_actions WHERE actor = %s AND wiki = %s AND log_timestamp >= %s", (name, wiki, f))
                    else:
                        cur.execute(
                            "DELETE FROM gs_actions WHERE actor = %s AND wiki = %s AND log_timestamp >= %s AND log_timestamp < %s",
                            (name, wiki, f, t),
                        )
                    local += cur.rowcount
    print(f"Pruned {gone} rows of former users, {offwiki} on non-gs wikis, {outside} outside rights periods, {local} as local admin")
    for name, left_at in waiting:
        print(f"Kept for now: {name}, lost rights {left_at:%Y-%m-%d %H:%M} UTC, rows go after {left_at + grace:%Y-%m-%d %H:%M} UTC")


# ------------------------------------------------------------------ summary

def summarize():
    # same queries the web app would run, done once here and stored, so pages load
    # from one row. the listener adds live actions on top until the next run
    n, secs = sync.rebuild()
    print(f"Summary written: {n} rows in {secs:.1f}s")


# ------------------------------------------------------------------ cli

def days_ago(n):
    return (datetime.now(timezone.utc) - timedelta(days=n)).strftime("%Y%m%d%H%M%S")


def hidden_check(days=90):
    # never lets the update fail, the actions themselves are already saved
    try:
        recheck_hidden(days=days)
    except Exception as e:
        print("Could not check for hidden log entries:", e)


def refresh_rights(force=False, only=None):
    # after the update itself, so a slow replica here never holds up the actions
    try:
        done, failed, left = localrights.refresh(force=force, only=only)
        print(f"Local rights: read {done} wikis, {failed} failed, {left} left for the next run")
    except Exception as e:
        print("Could not read local rights:", e)


def main():
    p = argparse.ArgumentParser(description="keeps the gs_actions database on toolsdb filled", epilog="see the readme for examples")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init", help="create the database and tables")
    sub.add_parser("sync", help="refresh current stewards/global sysops and the wiki list")
    sub.add_parser("prune", help="drop rows that shouldn't be counted")
    b = sub.add_parser("backfill", help="read admin logs from the replicas into gs_actions")
    b.add_argument("--user", action="append", help="only this user (can be given more than once)")
    b.add_argument("--wiki", action="append", help="only this wiki dbname (can be given more than once)")
    b.add_argument("--since", help="only actions from this date on, e.g. 2024-01-01")
    b.add_argument("--days", type=int, help="only actions from the last N days")
    b.add_argument("--workers", type=int, default=4, help="wikis read at the same time (default 4)")
    b.add_argument("--resume", action="store_true", help="skip wikis an earlier full backfill already finished")
    b.add_argument("--after", help="only wikis whose dbname sorts after this one")
    b.add_argument("--locked-only", action="store_true", help="only closed/locked wikis")
    u = sub.add_parser("update", help="sync, backfill the last few days, prune. run this from cron")
    u.add_argument("--days", type=int, default=3, help="how far back to look (default 3)")
    u.add_argument("--workers", type=int, default=4, help="wikis read at the same time (default 4)")
    r = sub.add_parser("rights", help="read local admins, crats, interface admins, bots etc from the replicas")
    r.add_argument("--force", action="store_true", help=f"read every wiki, not only those older than {localrights.max_age} hours")
    r.add_argument("--wiki", action="append", help="only this wiki dbname (can be given more than once)")
    h = sub.add_parser("hidden", help="clear log entries that were hidden (revision deleted or suppressed) on the wikis")
    h.add_argument("--days", type=int, default=90, help="check actions from the last N days (default 90)")
    h.add_argument("--all", action="store_true", help="check every action, not only recent ones (by hand, once)")
    sub.add_parser("all", help="init, sync, full backfill and prune, for a fresh setup")
    sub.add_parser("summary", help="work out the page numbers into gs_summary (the other commands do this at the end)")
    args = p.parse_args()

    # 2 toolsdb connections at most: one for the summary lock, one for queries
    pool.setup(read=0, write=2, wait=300)
    if args.cmd in ("init", "all"):
        conn = toolsdb.connect(create=True)
        try:
            init_schema(conn)
        finally:
            conn.close()
        print("Schema ready")
    if args.cmd in ("sync", "all"):
        new, _ = sync_users()
        sync_wikis()
        print(f"Synced users and wikis, new users: {', '.join(new) or '(none)'}")
    if args.cmd == "backfill":
        since = None
        if args.since:
            since = re.sub(r"\D", "", args.since).ljust(14, "0")[:14]
        elif args.days:
            since = days_ago(args.days)
        backfill(
            only_users=set(args.user) if args.user else None,
            only_wikis=set(args.wiki) if args.wiki else None,
            since=since,
            workers=args.workers,
            resume=args.resume,
            after=args.after,
            locked_only=args.locked_only,
        )
    if args.cmd == "all":
        backfill()
        with cursor() as cur:
            cur.execute("DELETE FROM gs_meta WHERE k LIKE 'todo:%'")  # that was everything
    if args.cmd == "update":
        _, back = sync_users()
        sync_wikis()
        catch_up(args.workers)
        if back:
            # their old rows are still there, read from a day before they left
            since = (min(back.values()) - timedelta(days=1)).strftime("%Y%m%d%H%M%S")
            backfill(only_users=set(back), since=since, workers=args.workers)
        backfill(since=days_ago(days_missed(args.days)), workers=args.workers)
        prune()
        hidden_check()
        try:
            gone = people.purge(force=True)
            print(f"People page: removed {gone} entries older than {people.keep_days} days")
        except Exception as e:
            print("Could not clean up the people table:", e)
        set_meta("last_update")
        refresh_rights(force=False)
    if args.cmd == "hidden":
        recheck_hidden(days=args.days, full=args.all)
    if args.cmd == "rights":
        refresh_rights(force=args.force, only=set(args.wiki) if args.wiki else None)
    if args.cmd in ("prune", "all"):
        prune()
    if args.cmd not in ("init", "rights"):
        summarize()
    pool.shutdown()


if __name__ == "__main__":
    main()

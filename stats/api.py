import csv
import io
import json
import re
import threading
import time
from datetime import datetime, timezone

import pymysql
from flask import Blueprint, Response, jsonify, request, stream_with_context

from stats import auth, db, gsaccess, health, live, localadmins, localrights, people, pool, queries, rights
from stats.cache import cached
from stats.wikimedia import fetch_config

bp = Blueprint("api", __name__, url_prefix="/api")

# csv exports stream straight from the db. one at a time per user, and capped
export_cap = 500000
export_max = 900  # after this long an export that never finished doesn't count any more
_exports = {}
_exports_lock = threading.Lock()


# for pages that only read a stored row or two. short, because the read only copy of
# toolsdb can be a bit behind, and then an old answer is kept under the new version
short = 300


def stamp(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def force():
    return request.args.get("refresh") == "1"


def int_arg(name, default, lo, hi):
    try:
        v = int(request.args.get(name, default))
    except ValueError:
        v = default
    return max(lo, min(hi, v))


def filters():
    return {k: request.args.get(k, "").strip() for k in queries.filter_keys}


@bp.after_request
def no_store(resp):
    resp.headers["Cache-Control"] = "no-store"
    return resp


@bp.route("/me")
def me():
    return jsonify({"username": auth.current_user(), "login_enabled": auth.oauth_ready()})


@bp.route("/people")
def people_list():
    # who's been here lately. only names and a rough "x ago", see people.py
    me = auth.current_user()
    return jsonify({"users": people.everyone(), "me_hidden": people.is_hidden(me), "online_minutes": people.online_window // 60, "offline_days": people.offline_days, "keep_days": people.keep_days})


@bp.route("/people/hide", methods=["POST"])
def people_hide():
    # json only, blocks plain form posts
    if not request.is_json:
        return jsonify({"error": "Expected JSON."}), 400
    me = auth.current_user()
    people.hide(me, bool((request.get_json(silent=True) or {}).get("hidden")))
    return jsonify({"users": people.everyone(fresh=True), "me_hidden": people.is_hidden(me, fresh=True), "online_minutes": people.online_window // 60, "offline_days": people.offline_days, "keep_days": people.keep_days})


@bp.route("/meta")
def meta():
    data, ts = cached(("meta", queries.data_version()), short, queries.meta, force())
    return jsonify({**data, "cached_at": stamp(ts)})


@bp.route("/overview")
def overview():
    ver, fresh = queries.data_version(), force()
    data, ts = cached(("overview", ver), short, queries.overview, fresh)
    recent, _ = cached(("recent", ver), short, lambda: queries.find_actions({}, 0, 15), fresh)
    # kept apart from the stored overview, and short lived, so nobody stays listed past their time
    removed, _ = cached(("removed", ver), short, queries.recently_removed, fresh)
    return jsonify({**data, "recent": recent, "removed": removed, "cached_at": stamp(ts)})


@bp.route("/period")
def period():
    start = queries.valid_date(request.args.get("from", ""))
    end = queries.valid_date(request.args.get("to", ""))
    key = ("period", start, end, queries.data_version())
    data, ts = cached(key, 3600, lambda: queries.period(start, end), force())
    return jsonify({**data, "cached_at": stamp(ts)})


@bp.route("/year")
def year():
    this_year = datetime.now(timezone.utc).year
    first = cached(("first_year", queries.data_version()), 3600, queries.first_year)[0]
    y = int_arg("year", this_year, first, this_year)
    name = request.args.get("user", "").strip() or None
    key = ("year", y, name, queries.data_version())
    data, ts = cached(key, 3600, lambda: queries.year_review(y, name), force())
    if data is None:
        return jsonify({"error": "User is not a current steward or global sysop"}), 404
    return jsonify({**data, "years": list(range(this_year, first - 1, -1)), "cached_at": stamp(ts)})


@bp.route("/user/<name>")
def user(name):
    data, ts = cached(("user", name, queries.data_version()), 3600, lambda: queries.user_detail(name), force())
    if data is None:
        return jsonify({"error": "User is not a current steward or global sysop"}), 404
    return jsonify({**data, "cached_at": stamp(ts)})


@bp.route("/user/<name>/periods")
def user_periods(name):
    fresh = force()
    cfg, ts = cached(("config",), 1800, fetch_config, fresh)
    wikis, _ = cached(("wikiinfo", queries.data_version()), 3600, queries.wiki_info, fresh)
    data = rights.history(cfg, wikis, name)
    return jsonify({**data, "cached_at": stamp(ts), "source_generated": cfg.get("generated_at")})


@bp.route("/projects")
def projects():
    data, ts = cached(("projects", queries.data_version()), short, queries.projects, force())
    return jsonify({"rows": data, "cached_at": stamp(ts)})


@bp.route("/project/<dbname>")
def project(dbname):
    data, ts = cached(("project", dbname, queries.data_version()), short, lambda: queries.project_detail(dbname), force())
    if data is None:
        return jsonify({"error": "Unknown project"}), 404
    return jsonify({**data, "cached_at": stamp(ts)})


@bp.route("/project/<dbname>/admins")
def project_admins(dbname):
    # live from the wiki's own replica, so keep it for half an hour
    if not db.one("SELECT dbname FROM gs_wikis WHERE dbname = %s", [dbname]):
        return jsonify({"error": "Unknown project"}), 404
    data, ts = cached(("admins", dbname), 1800, lambda: localadmins.fetch(dbname), force())
    return jsonify({**data, "cached_at": stamp(ts)})


@bp.route("/project/<dbname>/gs-access")
def project_gs_access(dbname):
    # the wiki set log is small and changes rarely, one read covers every wiki
    data, ts = cached(("gsaccess",), 6 * 3600, gsaccess.fetch, force())
    events = data["wikis"].get(dbname, [])
    return jsonify({"events": events, "opted_out": dbname in data["opted_out"], "cached_at": stamp(ts)})


@bp.route("/actions")
def actions():
    f = filters()
    if request.args.get("format") == "csv":
        return export(f)
    offset = int_arg("offset", 0, 0, 10 ** 9)
    limit = int_arg("limit", 50, 1, 2000)
    after = request.args.get("after") or None
    tail = request.args.get("tail") == "1"
    count = request.args.get("nocount") != "1"
    key = ("actions", tuple(sorted(f.items())), offset, limit, after, tail, count, queries.data_version())

    def run():
        total = queries.count_actions(f) if count else -1
        return {"total": total, "rows": queries.find_actions(f, offset, limit, after, tail)}

    data, ts = cached(key, 1800, run, force())
    return jsonify({**data, "cached_at": stamp(ts)})


def export(f):
    who = auth.current_user() or request.remote_addr
    with _exports_lock:
        if time.time() - _exports.get(who, 0) < export_max:
            return jsonify({"error": "Your last export is still running. Please wait for it to finish."}), 429
        _exports[who] = time.time()

    head = ["timestamp_utc", "wiki", "domain", "user", "role", "log_type", "log_action", "title", "locked_wiki", "comment", "params", "log_url"]

    # a read pool connection on an unbuffered cursor, rows go out as they come in.
    # it's closed afterwards rather than reused, a half read stream can't be.
    # taken here and not inside generate(), so a busy pool is a proper 503
    p = pool.reader()
    try:
        conn, born = p.take()
    except Exception:
        with _exports_lock:
            _exports.pop(who, None)
        raise

    def generate():
        try:
            buf = io.StringIO()
            w = csv.writer(buf)
            buf.write("﻿")
            w.writerow(head)
            n = 0
            # no "with" here, closing an unbuffered cursor would read the rest of the rows first
            cur = conn.cursor(pymysql.cursors.SSCursor)
            for r in queries.stream_actions(f, cur):
                params = queries.parse_json(r["params"])
                domain = r["domain"] or ""
                bits = int(r.get("log_deleted") or 0)
                w.writerow([
                    r["ts"], r["wiki"], domain, r["actor"], r["role"], r["log_type"], r["log_action"],
                    "(log details removed)" if bits & 1 else r["title"],
                    "yes" if r["locked"] else "no", "(reason removed)" if bits & 2 else (r["comment"] or ""),
                    "" if bits & 1 else json.dumps(params, ensure_ascii=False),
                    f"https://{domain}/wiki/Special:Redirect/logid/{r['log_id']}" if domain else "",
                ])
                n += 1
                if n % 500 == 0:
                    yield buf.getvalue()
                    buf.seek(0)
                    buf.truncate()
                if n >= export_cap:
                    break
            yield buf.getvalue()
        finally:
            done()

    given = []

    def done():
        # runs when the stream ends, and again when the response closes (covers a
        # download that never started). only the first one gives the connection back
        if given:
            return
        given.append(1)
        p.give(conn, born, broken=True)
        with _exports_lock:
            _exports.pop(who, None)

    name = re.sub(r"[^\w-]+", "_", f.get("user") or f.get("wiki") or "all")
    resp = Response(
        stream_with_context(generate()),
        mimetype="text/csv",
        headers={"Content-Disposition": f"attachment; filename=gs_actions_{name}.csv"},
    )
    resp.call_on_close(done)
    return resp


@bp.route("/live")
def live_feed():
    return jsonify(live.feed(int_arg("since", 0, 0, 10 ** 15)))


@bp.route("/local-rights")
def local_rights():
    # the update job reads the replicas, this only reads toolsdb. kept 15 minutes
    data, ts = cached(("local-rights",), 900, localrights.overview, force(), shared=False)
    return jsonify({**data, "cached_at": stamp(ts)})


@bp.route("/status")
def tool_status():
    # states and times only, see health.py
    return jsonify(health.status(force()))

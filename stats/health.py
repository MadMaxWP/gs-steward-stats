import threading
import time
from datetime import datetime, timezone

from stats import cache, db, live

# the status box on the about page. on purpose this only sends a state per
# part (ok / late / down / off) and a few times. no hostnames, no counts, no
# queue sizes, no error text: those stay in the logs

keep = 15                 # seconds one answer is reused, every open about page asks
stream_quiet = 90         # the stream always has events, this long without any is late
saver_stuck = 120         # actions waiting to be saved this long is late
backup_late = 7 * 3600    # the update job runs every 3 hours and may take a while

_last = {"at": 0, "data": None}
_lock = threading.Lock()
rank = {"ok": 0, "off": 0, "late": 1, "down": 2}


def iso_ms(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if ms else None


def age(iso):
    # seconds since a "YYYY-MM-DDTHH:MM:SSZ" time from gs_meta, None if unreadable
    try:
        return time.time() - datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()
    except (TypeError, ValueError):
        return None


def check():
    now = live.now_ms()
    feed = live.latest()
    st = feed.get("status") or {}
    connected = bool(st.get("connected"))

    # the listener: connected, and the stream still sending
    stream_ms = st.get("stream_ms")
    if not connected:
        listener = "down"
    elif (stream_ms and now - stream_ms > stream_quiet * 1000) or not st.get("context_ok", True):
        listener = "late"
    else:
        listener = "ok"

    # saving: only as good as the listener, then late if actions sit unsaved
    ok_ms = (feed.get("saver") or {}).get("ok_ms")
    if listener == "down":
        saving = "down"
    elif ok_ms and now - ok_ms > saver_stuck * 1000:
        saving = "late"
    else:
        saving = "ok"

    # the database, and two times kept in it
    meta = {}
    try:
        for r in db.rows("SELECT k, v FROM gs_meta WHERE k IN ('last_live', 'last_update')"):
            meta[r["k"]] = r["v"]
        database = "ok"
    except Exception:
        database = "down"

    backup_age = age(meta.get("last_update"))
    backup = "late" if backup_age is None or backup_age > backup_late else "ok"
    if database == "down":
        backup = "down"

    # newest of the listener's own note and the feed itself, so it's right even
    # when the listener was just restarted and only has the feed from redis
    last_event = max([st.get("last_event_ms") or 0] + [e.get("recv", 0) for e in feed.get("events") or []])

    parts = [
        {"id": "listener", "state": listener, "last_event": iso_ms(last_event)},
        {"id": "saving", "state": saving, "last_saved": meta.get("last_live")},
        {"id": "backup", "state": backup, "last_run": meta.get("last_update")},
        {"id": "database", "state": database},
        {"id": "cache", "state": cache.state()},
    ]
    overall = max((p["state"] for p in parts), key=lambda s: rank.get(s, 0))
    return {"overall": "ok" if overall == "off" else overall, "parts": parts, "checked": iso_ms(now)}


min_gap = 3  # the refresh button can force a new check, but not more often than this


def status(force=False):
    with _lock:
        since = time.time() - _last["at"]
        if _last["data"] is None or since >= keep or (force and since >= min_gap):
            _last["data"], _last["at"] = check(), time.time()
        return _last["data"]

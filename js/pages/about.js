import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '../api.js';
import { CdxButton, CdxIcon, icons } from '../codex.js';
import { ago } from '../format.js';
import { tick } from '../store.js';

// what each part is called and what its state means, the server only sends ok / late / down / off
const parts = {
  listener: { name: 'Live listener', icon: icons.live, ok: 'Connected', late: 'Connected, running behind', down: 'Not connected', sub: p => 'Last steward or GS action ' + ago(p.last_event) },
  saving: { name: 'Saving actions', icon: icons.download, ok: 'Real time', late: 'Delayed', down: 'Stopped', sub: p => 'Last action saved ' + ago(p.last_saved) },
  backup: { name: 'Backup check', icon: icons.refresh, ok: 'On schedule', late: 'Overdue', down: 'Unknown', sub: p => 'Checks the Wiki Replicas every 3 hours, last ran ' + ago(p.last_run) },
  database: { name: 'Database', icon: icons.table, ok: 'Reachable', late: 'Slow', down: 'Not reachable', sub: () => 'Stats and history pages read from here' },
  cache: { name: 'Cache', icon: icons.clock, ok: 'Up', late: 'Slow', down: 'Down, pages may be slower', off: 'Not in use', sub: () => 'Keeps pages fast, the tool works without it' }
};
const overallText = { ok: 'All systems working', late: 'Some parts are running behind', down: 'Something is down' };

export const StatusPanel = {
  components: { CdxButton, CdxIcon },
  setup() {
    const d = ref(null), err = ref(''), busy = ref(false);
    let timer = null;
    // fresh: the refresh button, asks the server to check again instead of
    // giving its last answer. it shows "Checking" for a moment so the click is seen
    async function load(fresh) {
      if (busy.value) return;
      busy.value = true;
      const started = Date.now();
      try { d.value = await api('status', { refresh: fresh === true ? '1' : '' }); err.value = ''; } catch (e) { err.value = e.message; }
      finally {
        const wait = fresh === true ? Math.max(0, 400 - (Date.now() - started)) : 0;
        setTimeout(() => { busy.value = false; }, wait);
      }
    }
    // every 30 seconds while the page is open and visible
    const onVisible = () => { if (!document.hidden) load(); };
    onMounted(() => {
      load();
      timer = setInterval(() => { if (!document.hidden) load(); }, 30000);
      document.addEventListener('visibilitychange', onVisible);
    });
    onBeforeUnmount(() => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); });
    const cards = computed(() => {
      tick.value;  // keeps the "x min ago" text moving
      return d.value ? d.value.parts.filter(p => parts[p.id]).map(p => {
        const m = parts[p.id];
        return { id: p.id, name: m.name, icon: m.icon, state: p.state, text: m[p.state] || p.state, sub: m.sub(p) };
      }) : [];
    });
    const checked = computed(() => { tick.value; return d.value ? ago(d.value.checked) : ''; });
    return { d, err, busy, load, cards, checked, overallText, icons };
  },
  template: `
<section class="panel status-panel" aria-labelledby="status-h">
  <div class="status-head">
    <h2 id="status-h"><cdx-icon :icon="!d || d.overall === 'ok' ? icons.check : icons.warn"/>System status</h2>
    <div class="status-tools">
      <span v-if="d" class="status-pill" :class="'s-' + d.overall" role="status">{{ overallText[d.overall] }}</span>
      <cdx-button size="small" :disabled="busy" @click="load(true)"><cdx-icon :icon="icons.refresh"/> {{ busy ? 'Checking' : 'Refresh' }}</cdx-button>
    </div>
  </div>
  <p v-if="err" class="muted">The status could not be loaded: {{ err }}</p>
  <p v-else-if="d" class="muted">Checked {{ checked }}. Updates every 30 seconds while this page is open.</p>
  <div v-if="d" class="status-grid">
    <div v-for="c in cards" :key="c.id" class="status-card">
      <div class="status-name"><cdx-icon :icon="c.icon" size="small"/> {{ c.name }}</div>
      <div class="status-val"><span class="status-dot" :class="'s-' + c.state" aria-hidden="true"></span>{{ c.text }}</div>
      <div class="status-sub">{{ c.sub }}</div>
    </div>
  </div>
</section>`
};

export const AboutPage = {
  components: { CdxIcon, StatusPanel },
  setup() { return { icons }; },
  template: `
<div>
  <div class="pagehead"><h1>About</h1></div>
  <status-panel/>
  <section class="panel about">
    <p>gs-steward-stats tracks admin actions by current stewards and global sysops on global sysop wikis: deletions and undeletions, revision and log deletion, blocks, protections, history merges, imports and AbuseFilter changes.</p>

    <h2><cdx-icon :icon="icons.contrib"/>Counting</h2>
    <p>An action is counted only if the user held steward or global sysop rights at the time. Actions on a wiki where the user was also a local admin are excluded. Closed wikis are listed separately and are not part of the main totals. Former stewards and global sysops are not tracked.</p>
    <p>Numbers for the last 7, 30, 90 and 365 days are for whole days in UTC, including today.</p>

    <h2><cdx-icon :icon="icons.userActive"/>Activity</h2>
    <p>Based on the date of a user's most recent counted action, including closed wikis.</p>
    <ul>
      <li><b>Active</b>: within the last month</li>
      <li><b>Moderate</b>: 1 to 2 months ago</li>
      <li><b>Low activity</b>: 2 to 6 months ago</li>
      <li><b>Inactive</b>: more than 6 months ago</li>
    </ul>
    <p>Global sysops without a counted action for 2 months also show the day they become inactive.</p>
    <p>Global locks, suppression and renames are not included in activity, so a steward shown as inactive on GS wikis may still be active in other steward work.</p>

    <h2><cdx-icon :icon="icons.live"/>Live feed</h2>
    <p>Shows actions from the Wikimedia event stream as they happen. On Meta it also includes steward logs (rights, global blocks, locks, renames) and steward edits on the request pages.</p>

    <h2><cdx-icon :icon="icons.star"/>Pins</h2>
    <p>Starred users are pinned to the top of the overview and users list. Pins are stored in your browser only.</p>

    <h2><cdx-icon :icon="icons.group"/>People</h2>
    <p>Lists users who have logged in recently. Only the username and the time of the last visit are stored, and they are deleted 20 days after the last visit.</p>

    <h2><cdx-icon :icon="icons.refresh"/>Data</h2>
    <p>Action history is read from the Wiki Replicas and stored in ToolsDB. New actions are saved from the event stream within seconds, and a full sync with the replicas runs every 3 hours. Rights history and local admin periods come from the GlobalSysopStats config.</p>

    <h2><cdx-icon :icon="icons.info"/>Notes</h2>
    <p>Counts are reliable for nearly all actions. Some closed wikis are not available on the replicas and are not queried, and actions performed right around the start or end of a rights period may sometimes be counted differently, so counts may differ very slightly. Every action links to its log entry so it can be verified.</p>

    <div class="aboutbtns">
      <a class="cdx-button cdx-button--fake-button cdx-button--fake-button--enabled cdx-button--action-progressive cdx-button--weight-normal cdx-button--size-medium" href="https://meta.wikimedia.org/wiki/User:DreamRimmer_bot/GlobalSysopStats/user-config.json" target="_blank" rel="noopener"><cdx-icon :icon="icons.ext"/> Source config (JSON)</a>
      <a class="cdx-button cdx-button--fake-button cdx-button--fake-button--enabled cdx-button--action-default cdx-button--weight-normal cdx-button--size-medium" href="https://phabricator.wikimedia.org/tag/tool-gs-steward-stats/" target="_blank" rel="noopener"><cdx-icon :icon="icons.ext"/> Report an issue</a>
    </div>
  </section>
</div>`
};

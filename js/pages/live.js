import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { api } from '../api.js';
import { CdxButton, CdxCheckbox, CdxField, CdxIcon, CdxMessage, CdxSelect, CdxTextInput, CdxToggleButtonGroup, icons } from '../codex.js';
import { ago, lsGet, lsJson, lsSet, num } from '../format.js';
import { liveCats } from '../logs.js';
import { ActionList, modeItems } from '../components/actions.js';
import { FilterToggle, Pager } from '../components/common.js';
import { alertFor, chime, every, liveFilters, markSeen, matchesFilters, startAudio, syncSince } from '../livewatch.js';

// the feed keeps up to this many actions in the browser, the listener holds 12 hours
const keep = 2000;

// events never change once they're in, so they're frozen: vue then leaves them
// alone instead of making every field reactive. _t is the time as a number, so
// sorting and the last hour count don't parse dates over and over
const prep = (e, isNew) => Object.freeze({ ...e, _new: isNew, _t: Date.parse(e.ts) || 0 });
const newestFirst = (a, b) => b._t - a._t || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);

// both lists newest first. one pass instead of sorting all 2000 on every poll
function mergeSorted(fresh, old) {
  const out = [];
  let i = 0, j = 0;
  while (out.length < keep && (i < fresh.length || j < old.length)) {
    if (j >= old.length || (i < fresh.length && newestFirst(fresh[i], old[j]) <= 0)) out.push(fresh[i++]);
    else out.push(old[j++]);
  }
  return out;
}

export const LivePage = {
  components: { ActionList, FilterToggle, Pager, CdxSelect, CdxTextInput, CdxToggleButtonGroup, CdxButton, CdxCheckbox, CdxIcon, CdxMessage, CdxField },
  setup() {
    // shallowRef: a new array is put in on each change, nothing inside is watched
    const items = shallowRef([]), pending = shallowRef([]);
    const status = ref(null), err = ref(''), loaded = ref(false);
    // filters are remembered so alerts on other pages follow them too
    const f0 = liveFilters();
    const paused = ref(false), mode = ref(lsGet('gs-live-mode', 'log')), role = ref(f0.role), cat = ref(f0.cat), q = ref(f0.q);
    const per = ref(lsGet('gs-live-per', '50')), page = ref(1);
    // typing in the search box waits a moment before the list is filtered again
    const qLive = ref(f0.q);
    let qTimer = null;
    watch(q, v => { clearTimeout(qTimer); qTimer = setTimeout(() => { qLive.value = v; }, 250); });
    watch([role, cat, q], () => lsSet('gs-live-filters', JSON.stringify({ role: role.value, cat: cat.value, q: q.value })));
    watch([role, cat, qLive, per], () => { page.value = 1; });
    watch(per, v => lsSet('gs-live-per', v));
    let since = 0, timer = null, busy = false;
    const seen = new Set();

    const matches = i => matchesFilters(i, { role: role.value, cat: cat.value, q: qLive.value });

    // alerts fire for new actions that match the filters above, on any page of the tool
    const alerts = ref(lsJson('gs-live-alerts', { sound: false, notify: false }));
    const permission = ref(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
    const askPermission = async () => { try { permission.value = await Notification.requestPermission(); } catch (e) {} };
    watch(alerts, v => lsSet('gs-live-alerts', JSON.stringify(v)), { deep: true });
    watch(() => alerts.value.sound, on => {
      // browsers only allow audio after a click, and ticking the box is one
      if (on) { startAudio(); chime(); }
    });
    watch(() => alerts.value.notify, async on => {
      // the notice inside the page always works, the browser one only if it's allowed
      if (on && permission.value === 'default') await askPermission();
    });
    if (alerts.value.sound) startAudio();

    // new actions go straight in on page 1. when paused, or when someone is
    // reading an older page, they wait so the list doesn't move under them
    const holding = computed(() => paused.value || page.value > 1);
    const showPending = () => {
      if (pending.value.length) items.value = mergeSorted(pending.value, items.value);
      pending.value = [];
    };
    const showNew = () => { showPending(); paused.value = false; page.value = 1; };
    watch(holding, h => { if (!h) showPending(); });

    async function poll() {
      if (busy) return;  // a slow answer shouldn't pile up requests behind it
      busy = true;
      try {
        const d = await api('live', { since });
        status.value = d.status; err.value = '';
        syncSince(d.now);
        const fresh = [];
        for (const e of d.events) {
          if (seen.has(e.key)) continue;
          seen.add(e.key);
          fresh.push(prep(e, since > 0));
        }
        if (fresh.length) {
          fresh.sort(newestFirst);
          if (since > 0 && holding.value) pending.value = mergeSorted(fresh, pending.value);
          else items.value = mergeSorted(fresh, items.value);
          // the seen set would grow forever otherwise
          if (seen.size > keep * 3) {
            seen.clear();
            for (const x of items.value) seen.add(x.key);
            for (const x of pending.value) seen.add(x.key);
          }
        }
        // the first answer is history, only later ones can alert
        if (since > 0) alertFor(fresh.filter(matches));
        markSeen();
        since = Math.max(0, d.now - 20000);
        loaded.value = true;
      } catch (e) { err.value = e.message; }
      finally { busy = false; }
    }
    onMounted(() => { markSeen(); poll(); timer = every(4000, poll); });
    onBeforeUnmount(() => { if (timer) timer.stop(); clearTimeout(qTimer); markSeen(); });
    watch(mode, v => lsSet('gs-live-mode', v));

    const catItems = [{ value: 'all', label: 'All actions' }, ...liveCats];
    const roleItems = [{ value: 'all', label: 'Stewards and global sysops' }, { value: 'steward', label: 'Stewards' }, { value: 'global-sysop', label: 'Global sysops' }];
    const perItems = [25, 50, 100].map(n => ({ value: String(n), label: n + ' per page' }));
    const filtered = computed(() => items.value.filter(matches));
    const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / Number(per.value))));
    // only this page is drawn, that is what keeps the browser responsive
    const pageRows = computed(() => {
      const n = Number(per.value), start = (Math.min(page.value, pages.value) - 1) * n;
      return filtered.value.slice(start, start + n);
    });
    watch(pages, n => { if (page.value > n) page.value = n; });
    const pendingMatching = computed(() => pending.value.filter(matches).length);
    const lastHour = computed(() => {
      const from = Date.now() - 3600000;
      let n = 0;
      for (const i of items.value) { if (i._t >= from) n++; else break; }  // newest first, stop at the first older one
      return n + pending.value.filter(i => i._t >= from).length;
    });
    const lastEvent = computed(() => (status.value && status.value.last_event_ms ? ago(new Date(status.value.last_event_ms).toISOString()) : 'not yet'));
    const more = ref(false);
    const filtersOn = computed(() => (role.value !== 'all') + (cat.value !== 'all') + (per.value !== '50') + !!alerts.value.sound + !!alerts.value.notify);
    const clear = () => { items.value = []; pending.value = []; page.value = 1; };
    // the pager sits under the list, bring the top of the list back into view
    const listTop = ref(null);
    watch(page, () => { const el = listTop.value; if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' }); });

    return {
      more, filtersOn, items, pending, status, err, loaded, paused, mode, role, cat, q, per, page, pages, pageRows, alerts, permission, askPermission,
      catItems, roleItems, perItems, modeItems, filtered, pendingMatching, lastHour, lastEvent, clear, showNew, listTop, icons, num
    };
  },
  template: `
<div>
  <div class="pagehead"><h1>Live feed</h1><p class="sub">Actions by stewards and global sysops as they happen, including steward only logs and steward request page edits on Meta.</p></div>
  <cdx-message v-if="err" type="error">{{ err }}</cdx-message>
  <cdx-message v-else-if="status && !status.connected" type="warning" inline>Connecting to the Wikimedia event stream.</cdx-message>
  <cdx-message v-else-if="status && !status.context_ok" type="warning" inline>Connected, but the list of stewards, global sysops or GS projects could not be loaded yet, so some actions may be missed. Retrying every minute.</cdx-message>
  <cdx-message v-else-if="status" type="success" inline>Connected. Tracking {{ status.stewards }} stewards, {{ status.global_sysops }} global sysops and {{ status.wikis }} projects. Last event {{ lastEvent }}.</cdx-message>
  <section class="panel mt">
    <div class="filters" :class="{ more }">
      <cdx-field class="wide"><template #label>Search</template><cdx-text-input v-model="q" clearable :start-icon="icons.search" placeholder="User, project, target or reason"/></cdx-field>
      <filter-toggle v-model="more" :count="filtersOn"/>
      <cdx-field><template #label>Role</template><cdx-select v-model:selected="role" :menu-items="roleItems"/></cdx-field>
      <cdx-field><template #label>Action</template><cdx-select v-model:selected="cat" :menu-items="catItems"/></cdx-field>
      <cdx-field><template #label>Page size</template><cdx-select v-model:selected="per" :menu-items="perItems"/></cdx-field>
      <cdx-field :is-fieldset="true" class="wide">
        <template #label>Alerts for new actions matching these filters, on any page of this tool</template>
        <cdx-checkbox v-model="alerts.sound" :inline="true">Play a sound</cdx-checkbox>
        <cdx-checkbox v-model="alerts.notify" :inline="true">Show a notification</cdx-checkbox>
        <template v-if="alerts.notify && permission === 'default'" #help-text>Your browser hasn't been asked yet, so you'll only see them while looking at the tool. <a href="#" @click.prevent="askPermission">Allow browser notifications</a></template>
        <template v-else-if="alerts.notify && permission === 'denied'" #help-text>Your browser blocks notifications for this site, so you'll only see them while looking at the tool. To change that, allow notifications in the site settings (the icon left of the address).</template>
        <template v-else-if="alerts.notify && permission === 'unsupported'" #help-text>This browser can't show notifications, so you'll only see them while looking at the tool.</template>
      </cdx-field>
    </div>
    <div class="toolbar" ref="listTop">
      <div class="grp"><cdx-toggle-button-group v-model="mode" :buttons="modeItems"/></div>
      <div class="grp">
        <span class="muted count">{{ num(filtered.length) }} shown, {{ num(lastHour) }} in the last hour</span>
        <cdx-button @click="paused = !paused"><cdx-icon :icon="paused ? icons.play : icons.pause"/> {{ paused ? 'Resume' : 'Pause' }}</cdx-button>
        <cdx-button @click="clear"><cdx-icon :icon="icons.clear"/> Clear</cdx-button>
      </div>
    </div>
    <div v-if="pending.length" class="live-pending">
      <span>{{ num(pendingMatching) }} new action{{ pendingMatching === 1 ? '' : 's' }} matching your filters{{ pending.length !== pendingMatching ? ' (' + num(pending.length) + ' in all)' : '' }} {{ paused ? 'while paused' : 'since you left the first page' }}.</span>
      <cdx-button action="progressive" weight="primary" size="small" @click="showNew"><cdx-icon :icon="icons.up"/> Show new actions</cdx-button>
    </div>
    <div v-if="!loaded && !err" class="loading"><cdx-progress-indicator>Loading</cdx-progress-indicator> Waiting for actions</div>
    <template v-else>
      <action-list :rows="pageRows" :mode="mode" :show-user="true"/>
      <pager v-model:page="page" :pages="pages" :total="filtered.length"/>
    </template>
  </section>
</div>`
};

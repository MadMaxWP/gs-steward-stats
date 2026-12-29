import { computed, onMounted, ref, watch } from 'vue';
import { api } from '../api.js';
import { CdxButton, CdxCheckbox, CdxIcon, CdxMessage, CdxSelect, CdxTable, CdxTextInput, icons } from '../codex.js';
import { ago, csvText, downloadText, fmtDate, fmtTs, num } from '../format.js';
import { actionLabel, activity, auditUrl, gsInactive, inactiveNote, roleName } from '../logs.js';
import { phone, pins, route, setQuery } from '../store.js';
import { CacheBar, FilterToggle, PeriodPicker, PinButton, periodRange, periodTitle } from '../components/common.js';

// cdx-table only says which column and direction, the sorting is ours
export const sortRows = (rows, sort) => {
  const [k, dir] = Object.entries(sort || {})[0] || [];
  if (!k || dir === 'none') return rows;
  const m = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[k] == null ? '' : a[k], y = b[k] == null ? '' : b[k];
    return (typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : x < y ? -1 : x > y ? 1 : 0) * m;
  });
};

export const UsersPage = {
  components: { CdxTextInput, CdxSelect, CdxButton, CdxCheckbox, CdxIcon, CdxMessage, CdxTable, CacheBar, FilterToggle, PeriodPicker, PinButton },
  setup() {
    const q0 = route.value.query;
    const d = ref(null), err = ref(''), busy = ref(false);
    const q = ref(q0.q || ''), level = ref(q0.level || 'all'), role = ref(q0.role || 'all'), pinnedOnly = ref(q0.pinned === '1');
    const per = ref({ period: q0.period || 'all', from: q0.from || '', to: q0.to || '' });
    const range = computed(() => periodRange(per.value));
    const ranged = ref(null);
    // phones have one number column: the chosen period, or the total for all time
    const mainCol = computed(() => (ranged.value ? 'inrange' : phone.value ? 'total' : 'c30'));
    const sort = ref({ [mainCol.value]: 'desc' });
    watch(mainCol, col => { sort.value = { [col]: 'desc' }; });

    async function load(fresh) {
      busy.value = true;
      try { d.value = await api('overview', { refresh: fresh ? '1' : '' }); err.value = ''; }
      catch (e) { err.value = e.message; }
      finally { busy.value = false; }
      loadRange(fresh);
    }
    async function loadRange(fresh) {
      if (!range.value) { ranged.value = null; return; }
      const asked = range.value, title = periodTitle(per.value);
      try {
        const found = await api('period', { from: asked.from, to: asked.to, refresh: fresh ? '1' : '' });
        // another period may have been picked while this one was loading
        if (range.value && range.value.from === asked.from && range.value.to === asked.to) ranged.value = { ...found, title };
      } catch (e) { err.value = e.message; }
    }
    onMounted(() => load(false));
    watch(per, () => loadRange(false), { deep: true });
    watch([q, level, role, pinnedOnly, per], () => setQuery({
      q: q.value, level: level.value === 'all' ? '' : level.value, role: role.value === 'all' ? '' : role.value, pinned: pinnedOnly.value ? '1' : '',
      period: per.value.period === 'all' ? '' : per.value.period,
      from: per.value.period === 'custom' ? per.value.from : '', to: per.value.period === 'custom' ? per.value.to : ''
    }), { deep: true });

    const more = ref(false);
    const filtersOn = computed(() => (role.value !== 'all') + (level.value !== 'all') + !!range.value + pinnedOnly.value);

    // on phones the role and activity go under the name, and the rest is on the user's page
    const cols = computed(() => (phone.value ? [
      { id: 'pin', label: '', width: '36px' }, { id: 'name', label: 'User', allowSort: true },
      ranged.value ? { id: 'inrange', label: ranged.value.title, allowSort: true, textAlign: 'number' } : { id: 'total', label: 'All time', allowSort: true, textAlign: 'number' },
      { id: 'last_ts', label: 'Last action', allowSort: true }
    ] : [
      { id: 'pin', label: '', width: '44px' },
      { id: 'name', label: 'User', allowSort: true }, { id: 'role', label: 'Role', allowSort: true },
      { id: 'role_since', label: 'Current role since', allowSort: true },
      ...(ranged.value ? [{ id: 'inrange', label: ranged.value.title, allowSort: true, textAlign: 'number' }] : []),
      { id: 'total', label: 'Actions', allowSort: true, textAlign: 'number' },
      // not a second time when it's the chosen period
      ...[['c30', '30 days'], ['c90', '90 days']].filter(c => !ranged.value || ranged.value.title !== 'Last ' + c[1]).map(([id, label]) => ({ id, label, allowSort: true, textAlign: 'number' })),
      { id: 'wikis', label: 'Projects', allowSort: true, textAlign: 'number' },
      { id: 'locked', label: 'Closed/Locked projects', allowSort: true, textAlign: 'number' },
      { id: 'last_ts', label: 'Last action', allowSort: true }, { id: 'activity', label: 'Activity' }
    ]));
    const roleItems = [{ value: 'all', label: 'Stewards and global sysops' }, { value: 'steward', label: 'Stewards' }, { value: 'global-sysop', label: 'Global sysops' }];
    const inactive = computed(() => (d.value ? d.value.users.filter(gsInactive) : []));
    // everything but the activity filter, so its counts are what choosing it will show
    const others = computed(() => {
      const text = q.value.toLowerCase();
      return (d.value ? d.value.users : []).filter(u => (!text || u.name.toLowerCase().includes(text))
        && (role.value === 'all' || u.role === role.value) && (!pinnedOnly.value || pins.value.includes(u.name)));
    });
    const levelItems = computed(() => [
      { value: 'all', label: 'All activity levels' },
      ...[['active', 'Active'], ['moderate', 'Moderate'], ['semi', 'Low activity'], ['inactive', 'Inactive'], ['new', 'No actions yet']]
        .map(([value, label]) => ({ value, label: label + ' (' + others.value.filter(u => activity(u).key === value).length + ')' }))
    ]);
    const rows = computed(() => {
      const counts = ranged.value ? ranged.value.users : {};
      const list = others.value.filter(u => level.value === 'all' || activity(u).key === level.value)
        .map(u => ({ ...u, inrange: counts[u.name] || 0 }));
      // pinned people stay on top, each group keeps the chosen column order
      const sorted = sortRows(list, sort.value);
      return [...sorted.filter(u => pins.value.includes(u.name)), ...sorted.filter(u => !pins.value.includes(u.name))];
    });
    const exportCsv = () => {
      const head = ['user', 'role', 'current_role_since', 'first_global_rights', ...(ranged.value ? ['in_period'] : []), 'actions', 'last_30_days', 'last_90_days', 'projects', 'locked_project_actions', 'last_action', 'activity', 'inactive'];
      downloadText('gs_users.csv', csvText(head, rows.value.map(u => [
        u.name, u.role, u.role_since, u.first_granted, ...(ranged.value ? [u.inrange] : []), u.total, u.c30, u.c90, u.wikis, u.locked, u.last_ts, activity(u).label, inactiveNote(u)
      ])));
    };
    // last action cell. "x ago" links to that one log entry, the exact time is in its tooltip.
    // summaries made before log_id was kept open the user's log of that kind instead, until the next rebuild
    const wikiLog = (name, l) => 'https://' + l.domain + '/wiki/Special:Log?type=' + encodeURIComponent(l.log_type)
      + '&subtype=' + encodeURIComponent(l.log_action || '') + '&user=' + encodeURIComponent(name);
    const entryUrl = (name, l) => (!l.domain ? null : l.log_id ? 'https://' + l.domain + '/wiki/Special:Redirect/logid/' + l.log_id : wikiLog(name, l));
    return { phone, d, err, busy, load, q, level, role, pinnedOnly, per, ranged, more, filtersOn, sort, cols, levelItems, roleItems, rows, inactive, exportCsv, auditUrl, actionLabel, entryUrl, roleName, icons, num, ago, fmtDate, fmtTs };
  },
  template: `
<div>
  <div class="pagehead"><h1>Stewards and global sysops</h1><p class="sub">All current stewards and global sysops and their activity on global sysop projects.<sync-note/></p></div>
  <cdx-message v-if="err" type="error">{{ err }}</cdx-message>
  <div v-if="!d && !err" class="loading"><cdx-progress-indicator>Loading</cdx-progress-indicator> Loading</div>
  <section class="panel" v-if="d">
    <cache-bar :at="d.cached_at" :busy="busy" @refresh="load(true)"/>
    <cdx-message v-if="inactive.length" type="warning" :allow-user-dismiss="false" class="mb">{{ inactive.length }} global sysop{{ inactive.length === 1 ? ' has' : 's have' }} no recorded action in the last 6 months on active or closed/locked GS projects, which meets the inactivity criterion for removal: <template v-for="(u, i) in inactive" :key="u.name">{{ i ? ', ' : '' }}<a :href="'#/user/' + encodeURIComponent(u.name)">{{ u.name }}</a></template>. Check <a :href="auditUrl + '?group=global-sysop'" target="_blank" rel="noopener">Global groups audit</a> before asking for removal, it counts activity differently.</cdx-message>
    <cdx-message v-if="d.removed && d.removed.length" type="notice" :allow-user-dismiss="false" class="mb">
      Recently removed, not counted in this list:
      <template v-for="(r, i) in d.removed" :key="r.name"><a :href="'#/user/' + encodeURIComponent(r.name)">{{ r.name }}</a><span class="muted">{{ ' ' }}({{ roleName(r.role) }}, rights removed {{ ago(r.left_at) }}, data deleted after {{ fmtTs(r.delete_after) }} UTC)</span><template v-if="i < d.removed.length - 1">, </template></template>
    </cdx-message>
    <div class="toolbar">
      <div class="grp fold" :class="{ more }">
        <cdx-text-input v-model="q" clearable :start-icon="icons.search" placeholder="Filter by username"/>
        <filter-toggle v-model="more" :count="filtersOn"/>
        <cdx-select v-model:selected="role" :menu-items="roleItems" aria-label="Role"/>
        <cdx-select v-model:selected="level" :menu-items="levelItems" aria-label="Activity"/>
        <period-picker v-model="per"/>
        <cdx-checkbox v-model="pinnedOnly" :inline="true">Pinned only</cdx-checkbox>
      </div>
      <div class="grp"><span class="muted count">{{ rows.length }} of {{ d.users.length }} users</span><cdx-button @click="exportCsv"><cdx-icon :icon="icons.download"/> CSV</cdx-button></div>
    </div>
    <cdx-table caption="Stewards and global sysops" hide-caption :columns="cols" :data="rows" v-model:sort="sort">
      <template #item-pin="{ row }"><pin-button :name="row.name"/></template>
      <template #item-name="{ row }"><a class="uname" :href="'#/user/' + encodeURIComponent(row.name)"><b>{{ row.name }}</b></a><span v-if="phone" class="under"><role-tag :role="row.role"/> <activity-tag :user="row"/></span></template>
      <template #item-role="{ row }"><role-tag :role="row.role"/></template>
      <template #item-role_since="{ row }">
        <span v-if="row.first_granted && fmtDate(row.first_granted) !== fmtDate(row.role_since)" class="nw muted" v-tooltip="'First global rights: ' + fmtDate(row.first_granted)">{{ fmtDate(row.role_since) || 'unknown' }}</span>
        <span v-else class="nw muted">{{ fmtDate(row.role_since) || 'unknown' }}</span>
      </template>
      <template #item-inrange="{ item }"><b>{{ num(item) }}</b></template>
      <template #item-total="{ item }">{{ num(item) }}</template>
      <template #item-c30="{ item }">{{ num(item) }}</template>
      <template #item-c90="{ item }">{{ num(item) }}</template>
      <template #item-wikis="{ item }">{{ num(item) }}</template>
      <template #item-locked="{ item }">{{ num(item) }}</template>
      <template #item-last_ts="{ row }">
        <template v-if="row.last">
          <div class="small nw">{{ actionLabel(row.last) }}</div>
          <div class="small nw">{{ row.last.wiki }} · <a v-if="entryUrl(row.name, row.last)" :href="entryUrl(row.name, row.last)" target="_blank" rel="noopener" v-tooltip="fmtTs(row.last.ts) + ' UTC'">{{ ago(row.last.ts) }}</a><span v-else v-tooltip="fmtTs(row.last.ts) + ' UTC'">{{ ago(row.last.ts) }}</span></div>
        </template>
        <span v-else class="muted">none</span>
      </template>
      <template #item-activity="{ row }"><activity-tag :user="row"/></template>
      <template #empty-state>No users match.</template>
    </cdx-table>
  </section>
</div>`
};

// "local rights" view on the projects page: per gs wiki, who holds the
// privileged local groups and when they were last active. one collapsed row
// per wiki, opened one by one or all at once
import { computed, onMounted, ref, watch } from 'vue';
import { api } from '../api.js';
import { CdxButton, CdxCheckbox, CdxField, CdxIcon, CdxMessage, CdxSelect, CdxTextInput, icons } from '../codex.js';
import { ago, fmtTs, num } from '../format.js';
import { CacheBar, FilterToggle, Pager } from './common.js';
import { phone, route, setQuery } from '../store.js';

const groupNames = { bureaucrat: 'bureaucrat', 'interface-admin': 'interface admin', sysop: 'admin', bot: 'bot' };
const groupOrder = ['bureaucrat', 'interface-admin', 'sysop', 'bot'];
const rank = h => Math.min(...h.g.map(g => { const i = groupOrder.indexOf(g); return i < 0 ? 99 : i; }));
const newest = h => [h.e, h.l].filter(Boolean).sort().pop() || '';

// numbers a wiki can be filtered and sorted on. a: "active / total" pairs
export const fields = [
  { id: 'admins', label: 'Admins', a: true }, { id: 'ia', label: 'Interface admins', a: true }, { id: 'crats', label: 'Bureaucrats', a: true },
  { id: 'adminBots', label: 'Admin bots' }, { id: 'bots', label: 'Bots' }, { id: 'filter', label: 'Abuse filter accounts' },
  { id: 'stewards', label: 'Stewards active' }, { id: 'gs', label: 'Global sysops active' }
];

export function countsFor(w, days) {
  const cut = new Date(Date.now() - days * 86400000).toISOString().slice(0, 19) + 'Z';
  const idx = days <= 7 ? 0 : days <= 30 ? 1 : 2;
  const c = { wiki: w.wiki, stewards: w.stewards[idx], gs: w.gs[idx] };
  const pair = list => ({ t: list.length, a: list.filter(h => newest(h) >= cut).length });
  const has = (h, ...g) => h.g.some(x => g.includes(x));
  // people only: bots, the abuse filter and mediawiki's service accounts left out
  const humans = w.holders.filter(h => !has(h, 'bot') && !h.f && !h.s);
  const admins = pair(humans.filter(h => has(h, 'sysop')));
  const ia = pair(humans.filter(h => has(h, 'interface-admin')));
  const crats = pair(humans.filter(h => has(h, 'bureaucrat')));
  Object.assign(c, {
    admins: admins.t, adminsA: admins.a, ia: ia.t, iaA: ia.a, crats: crats.t, cratsA: crats.a,
    bots: w.holders.filter(h => has(h, 'bot')).length,
    adminBots: w.holders.filter(h => has(h, 'sysop') && has(h, 'bot')).length,
    filter: w.holders.filter(h => h.f).length
  });
  return c;
}

const ops = { lt: (a, b) => a < b, le: (a, b) => a <= b, eq: (a, b) => a === b, ge: (a, b) => a >= b, gt: (a, b) => a > b };

export const LocalRights = {
  components: { CdxButton, CdxCheckbox, CdxField, CdxIcon, CdxMessage, CdxSelect, CdxTextInput, CacheBar, FilterToggle, Pager },
  setup() {
    const q0 = route.value.query;
    const d = ref(null), err = ref(''), busy = ref(false);
    const q = ref(q0.rq || ''), days = ref(q0.rdays || '30');
    const quick = ref((q0.rf || '').split(',').filter(Boolean));
    // one numeric rule, e.g. interface admins < 1. "who" picks active or total for the pairs
    const rule = ref({ field: q0.rfield || '', who: q0.rwho || 'all', op: q0.rop || 'lt', n: q0.rn || '' });
    const sort = ref({ key: q0.rsort || 'wiki', dir: q0.rdir || 'asc' });
    const page = ref(1), per = 50;
    const open = ref(new Set());

    async function load(fresh) {
      busy.value = true;
      try { d.value = await api('local-rights', { refresh: fresh ? '1' : '' }); err.value = ''; }
      catch (e) { err.value = e.message; }
      finally { busy.value = false; }
    }
    onMounted(() => load(false));

    watch([q, days, quick, rule, sort], () => {
      page.value = 1;
      const r = rule.value;
      setQuery({
        rq: q.value, rdays: days.value === '30' ? '' : days.value, rf: quick.value.join(','),
        rfield: r.field, rwho: r.field && r.who !== 'all' ? r.who : '', rop: r.field && r.op !== 'lt' ? r.op : '', rn: r.field ? r.n : '',
        rsort: sort.value.key === 'wiki' ? '' : sort.value.key, rdir: sort.value.dir === 'asc' ? '' : sort.value.dir
      });
    }, { deep: true });

    const all = computed(() => (d.value ? d.value.wikis.map(w => ({ w, c: countsFor(w, Number(days.value)) })) : []));
    const value = (c, f, who) => (who === 'active' && fields.find(x => x.id === f && x.a) ? c[f + 'A'] : c[f]);
    const rows = computed(() => {
      const t = q.value.trim().toLowerCase(), r = rule.value, n = Number(r.n);
      const list = all.value.filter(({ w, c }) => {
        if (t && !w.wiki.includes(t) && !(w.domain || '').includes(t) && !w.holders.some(h => h.n.toLowerCase().includes(t))) return false;
        for (const k of quick.value) {
          if (k === 'noIa' && c.ia) return false;
          if (k === 'noCrat' && c.crats) return false;
          if (k === 'noAdmin' && c.admins) return false;
          if (k === 'noActiveAdmin' && c.adminsA) return false;
        }
        if (r.field && r.n !== '' && !Number.isNaN(n) && !ops[r.op](value(c, r.field, r.who) ?? 0, n)) return false;
        return true;
      });
      const { key, dir } = sort.value, s = dir === 'asc' ? 1 : -1;
      return list.sort((a, b) => {
        if (key === 'wiki') return s * a.w.wiki.localeCompare(b.w.wiki);
        return s * ((a.c[key] ?? -1) - (b.c[key] ?? -1)) || a.w.wiki.localeCompare(b.w.wiki);
      });
    });
    const pages = computed(() => Math.max(1, Math.ceil(rows.value.length / per)));
    const pageRows = computed(() => rows.value.slice((page.value - 1) * per, page.value * per));
    const setSort = key => { sort.value = { key, dir: sort.value.key === key && sort.value.dir === 'desc' ? 'asc' : key === 'wiki' ? 'asc' : 'desc' }; };
    const ariaSort = key => (sort.value.key === key ? (sort.value.dir === 'asc' ? 'ascending' : 'descending') : 'none');

    const toggle = wiki => { const s = new Set(open.value); s.has(wiki) ? s.delete(wiki) : s.add(wiki); open.value = s; };
    const expandAll = () => { open.value = new Set(rows.value.map(r => r.w.wiki)); };
    const collapseAll = () => { open.value = new Set(); };
    const anyOpen = computed(() => open.value.size > 0);

    const cut = computed(() => new Date(Date.now() - Number(days.value) * 86400000).toISOString().slice(0, 19) + 'Z');
    // people first, then bots, the abuse filter and service accounts at the bottom
    const kind = h => (h.s ? 3 : h.f ? 2 : h.g.includes('bot') ? 1 : 0);
    const holders = w => [...w.holders].sort((a, b) => kind(a) - kind(b) || rank(a) - rank(b) || newest(b).localeCompare(newest(a)) || a.n.localeCompare(b.n));
    const groupLabel = g => groupNames[g] || g;
    const userLink = (w, n) => 'https://' + (w.domain || (w.wiki + '.org')) + '/wiki/User:' + encodeURIComponent(n.replace(/ /g, '_'));
    const caLink = n => 'https://meta.wikimedia.org/wiki/Special:CentralAuth/' + encodeURIComponent(n);
    const when = v => (v ? ago(v) : 'never');

    const dayItems = [7, 30, 90].map(n => ({ value: String(n), label: 'Last ' + n + ' days' }));
    const quickItems = [
      { id: 'noIa', label: 'No interface admin' }, { id: 'noCrat', label: 'No bureaucrat' },
      { id: 'noAdmin', label: 'No local admin' }, { id: 'noActiveAdmin', label: 'No active local admin' }
    ];
    const fieldItems = [{ value: '', label: 'No number filter' }, ...fields.map(f => ({ value: f.id, label: f.label }))];
    const whoItems = [{ value: 'all', label: 'total' }, { value: 'active', label: 'active' }];
    const opItems = [{ value: 'lt', label: 'less than' }, { value: 'le', label: 'at most' }, { value: 'eq', label: 'exactly' }, { value: 'ge', label: 'at least' }, { value: 'gt', label: 'more than' }];
    const ruleIsPair = computed(() => !!fields.find(f => f.id === rule.value.field && f.a));
    const more = ref(false);
    const filtersOn = computed(() => (days.value !== '30') + quick.value.length + !!rule.value.field);
    // phones have no table header to sort by, so a dropdown
    const sortItems = [
      { value: 'wiki', label: 'Project name' }, { value: 'admins', label: 'Local admins' }, { value: 'adminsA', label: 'Active local admins' },
      { value: 'ia', label: 'Interface admins' }, { value: 'crats', label: 'Bureaucrats' }, { value: 'bots', label: 'Bots' },
      { value: 'stewards', label: 'Stewards active' }, { value: 'gs', label: 'Global sysops active' }
    ].flatMap(x => (x.value === 'wiki' ? [{ value: 'wiki:asc', label: x.label }] : [{ value: x.value + ':desc', label: x.label + ', most first' }, { value: x.value + ':asc', label: x.label + ', fewest first' }]));
    const sortPick = computed({
      get: () => sort.value.key + ':' + sort.value.dir,
      set: v => { const [key, dir] = v.split(':'); sort.value = { key, dir }; }
    });
    const pairItems = [['admins', 'Local admins'], ['ia', 'Interface admins'], ['crats', 'Bureaucrats']];
    const reset = () => { q.value = ''; quick.value = []; rule.value = { field: '', who: 'all', op: 'lt', n: '' }; sort.value = { key: 'wiki', dir: 'asc' }; };

    return {
      phone, more, filtersOn, sortItems, sortPick, pairItems, d, err, busy, load, q, days, quick, rule, sort, page, pages, rows, pageRows, setSort, ariaSort, open, toggle, expandAll, collapseAll, anyOpen,
      cut, holders, groupLabel, newest, userLink, caLink, when, dayItems, quickItems, fieldItems, whoItems, opItems, ruleIsPair, reset,
      ago, fmtTs, num, icons
    };
  },
  template: `
<div>
  <cdx-message v-if="err" type="error">{{ err }}</cdx-message>
  <div v-if="!d && !err" class="loading"><cdx-progress-indicator>Loading</cdx-progress-indicator> Loading local rights</div>
  <template v-if="d">
    <cdx-message v-if="!d.wikis.length" type="notice">Local rights haven't been collected yet. They fill in after the next update run, which happens every 3 hours.</cdx-message>
    <template v-else>
      <p class="muted small lr-updated">Read from the Wiki Replicas every 12 hours. Last updated {{ ago(d.newest) }}.</p>
      <div class="filters" :class="{ more }">
        <cdx-field class="wide"><template #label>Search</template><cdx-text-input v-model="q" clearable :start-icon="icons.search" placeholder="Project, domain or user name"/></cdx-field>
        <filter-toggle v-model="more" :count="filtersOn"/>
        <cdx-field class="wide"><template #label>Activity period</template><cdx-select v-model:selected="days" :menu-items="dayItems"/></cdx-field>
        <cdx-field :is-fieldset="true" class="wide">
          <template #label>Only projects with</template>
          <cdx-checkbox v-for="f in quickItems" :key="f.id" v-model="quick" :input-value="f.id" :inline="true">{{ f.label }}</cdx-checkbox>
        </cdx-field>
        <cdx-field :is-fieldset="true" class="wide lr-rule">
          <template #label>And where</template>
          <cdx-select v-model:selected="rule.field" :menu-items="fieldItems"/>
          <cdx-select v-if="ruleIsPair" v-model:selected="rule.who" :menu-items="whoItems"/>
          <cdx-select v-if="rule.field" v-model:selected="rule.op" :menu-items="opItems"/>
          <cdx-text-input v-if="rule.field" v-model="rule.n" input-type="number" min="0" class="lr-num" aria-label="Number"/>
        </cdx-field>
      </div>
      <div class="toolbar">
        <div class="grp">
          <cdx-button @click="expandAll"><cdx-icon :icon="icons.down"/> Expand all</cdx-button>
          <cdx-button :disabled="!anyOpen" @click="collapseAll"><cdx-icon :icon="icons.up"/> Collapse all</cdx-button>
          <cdx-button weight="quiet" @click="reset"><cdx-icon :icon="icons.reset"/> Reset</cdx-button>
        </div>
        <cdx-select v-if="phone" v-model:selected="sortPick" :menu-items="sortItems" default-label="Sort by" aria-label="Sort by"/>
        <span class="muted count">{{ num(rows.length) }} of {{ num(d.wikis.length) }} projects</span>
      </div>
      <p class="lr-legend"><b>Total</b>: accounts holding the right. <b>Active</b>: of those, how many made an edit or log action in the last {{ days }} days. <b>Steward and GS activity</b>: how many stewards and global sysops made an admin action on the project in that time.</p>
      <ul v-if="phone" class="lr-cards">
        <li v-for="r in pageRows" :key="r.w.wiki">
          <div class="lr-cardhead">
            <a class="mono" :href="'#/project/' + encodeURIComponent(r.w.wiki)"><b>{{ r.w.wiki }}</b></a>
            <cdx-button weight="quiet" :aria-expanded="open.has(r.w.wiki) ? 'true' : 'false'" :aria-label="(open.has(r.w.wiki) ? 'Hide' : 'Show') + ' rights holders on ' + r.w.wiki" @click="toggle(r.w.wiki)"><cdx-icon :icon="open.has(r.w.wiki) ? icons.up : icons.down"/></cdx-button>
          </div>
          <dl>
            <div v-for="[k, name] in pairItems" :key="k"><dt>{{ name }}</dt><dd><span :class="{ 'lr-zero': !r.c[k] }">{{ r.c[k] || 'None' }}</span><span v-if="r.c[k]" :class="r.c[k + 'A'] ? 'muted' : 'lr-zero'">, {{ r.c[k + 'A'] }} active</span></dd></div>
            <div><dt>Bots</dt><dd>{{ r.c.bots || '–' }}<span v-if="r.c.adminBots" class="muted">, {{ r.c.adminBots }} with admin</span></dd></div>
            <div v-if="r.c.filter"><dt>Abuse filter</dt><dd>{{ r.c.filter }}</dd></div>
            <div><dt>Stewards active</dt><dd>{{ r.c.stewards || '–' }}</dd></div>
            <div><dt>Global sysops active</dt><dd>{{ r.c.gs || '–' }}</dd></div>
          </dl>
          <template v-if="open.has(r.w.wiki)">
            <p v-if="!r.w.holders.length" class="muted small">No one holds these groups on {{ r.w.wiki }}.</p>
            <ul v-else class="lr-people">
              <li v-for="h in holders(r.w)" :key="h.n">
                <div><a :href="userLink(r.w, h.n)" target="_blank" rel="noopener">{{ h.n }}</a> <a class="ca" :href="caLink(h.n)" target="_blank" rel="noopener" title="CentralAuth">CA</a></div>
                <span class="tags"><gs-tag v-if="h.f">abuse filter account</gs-tag><gs-tag v-else-if="h.s">service account</gs-tag><template v-else><gs-tag v-for="g in h.g" :key="g">{{ groupLabel(g) }}</gs-tag><role-tag v-if="h.r" :role="h.r"/></template></span>
                <div class="muted small">Last edit {{ when(h.e) }}, last log action {{ when(h.l) }}</div>
              </li>
            </ul>
          </template>
        </li>
        <li v-if="!pageRows.length" class="empty">No projects match these filters.</li>
      </ul>
      <div v-else class="lr-wrap">
        <table class="lr-table">
          <thead>
            <tr>
              <th rowspan="2" class="lr-x"><span class="sr-only">Expand</span></th>
              <th rowspan="2" :aria-sort="ariaSort('wiki')"><button class="lr-sort" @click="setSort('wiki')">Project</button></th>
              <th colspan="2" class="lr-group lr-gl">Local admins</th>
              <th colspan="2" class="lr-group lr-gl">Interface admins</th>
              <th colspan="2" class="lr-group lr-gl">Bureaucrats</th>
              <th colspan="3" class="lr-group lr-gl">Other accounts</th>
              <th colspan="2" class="lr-group lr-gl">Steward and GS activity</th>
            </tr>
            <tr class="lr-sub">
              <template v-for="k in ['admins', 'ia', 'crats']" :key="k">
                <th :aria-sort="ariaSort(k)" class="n lr-gl"><button class="lr-sort" @click="setSort(k)">Total</button></th>
                <th :aria-sort="ariaSort(k + 'A')" class="n"><button class="lr-sort" @click="setSort(k + 'A')">Active ({{ days }} d)</button></th>
              </template>
              <th :aria-sort="ariaSort('adminBots')" class="n lr-gl"><button class="lr-sort" @click="setSort('adminBots')">Admin bots</button></th>
              <th :aria-sort="ariaSort('bots')" class="n"><button class="lr-sort" @click="setSort('bots')">All bots</button></th>
              <th :aria-sort="ariaSort('filter')" class="n"><button class="lr-sort" @click="setSort('filter')">Abuse filter</button></th>
              <th :aria-sort="ariaSort('stewards')" class="n lr-gl"><button class="lr-sort" @click="setSort('stewards')">Stewards ({{ days }} d)</button></th>
              <th :aria-sort="ariaSort('gs')" class="n"><button class="lr-sort" @click="setSort('gs')">Global sysops ({{ days }} d)</button></th>
            </tr>
          </thead>
          <tbody>
            <template v-for="r in pageRows" :key="r.w.wiki">
              <tr class="lr-row" :class="{ open: open.has(r.w.wiki) }">
                <td class="lr-x"><button class="lr-toggle" :aria-expanded="open.has(r.w.wiki) ? 'true' : 'false'" :aria-label="(open.has(r.w.wiki) ? 'Hide' : 'Show') + ' rights holders on ' + r.w.wiki" @click="toggle(r.w.wiki)"><cdx-icon :icon="open.has(r.w.wiki) ? icons.up : icons.down" size="small"/></button></td>
                <td><a class="mono" :href="'#/project/' + encodeURIComponent(r.w.wiki)">{{ r.w.wiki }}</a></td>
                <template v-for="k in ['admins', 'ia', 'crats']" :key="k">
                  <td class="n lr-gl" :class="{ 'lr-zero': !r.c[k] }">{{ r.c[k] || 'None' }}</td>
                  <td class="n" :class="{ 'lr-zero': r.c[k] && !r.c[k + 'A'], 'lr-muted': !r.c[k] }">{{ r.c[k] ? r.c[k + 'A'] : '–' }}</td>
                </template>
                <td class="n lr-gl" :class="{ 'lr-muted': !r.c.adminBots }">{{ r.c.adminBots || '–' }}</td>
                <td class="n" :class="{ 'lr-muted': !r.c.bots }">{{ r.c.bots || '–' }}</td>
                <td class="n" :class="{ 'lr-muted': !r.c.filter }">{{ r.c.filter || '–' }}</td>
                <td class="n lr-gl" :class="{ 'lr-muted': !r.c.stewards }">{{ r.c.stewards || '–' }}</td>
                <td class="n" :class="{ 'lr-muted': !r.c.gs }">{{ r.c.gs || '–' }}</td>
              </tr>
              <tr v-if="open.has(r.w.wiki)" class="lr-detail">
                <td></td>
                <td colspan="13">
                  <div v-if="!r.w.holders.length" class="muted">No one holds these groups on {{ r.w.wiki }}.</div>
                  <table v-else class="lr-holders">
                    <thead><tr><th>User</th><th>Groups</th><th>Last edit</th><th>Last log action</th><th>Last active</th></tr></thead>
                    <tbody>
                      <tr v-for="h in holders(r.w)" :key="h.n">
                        <td class="nw"><a :href="userLink(r.w, h.n)" target="_blank" rel="noopener">{{ h.n }}</a> <a class="ca" :href="caLink(h.n)" target="_blank" rel="noopener" title="CentralAuth">CA</a></td>
                        <td><span class="tags"><gs-tag v-if="h.f">abuse filter account</gs-tag><gs-tag v-else-if="h.s">service account</gs-tag><template v-else><gs-tag v-for="g in h.g" :key="g">{{ groupLabel(g) }}</gs-tag><role-tag v-if="h.r" :role="h.r"/></template></span></td>
                        <td class="nw" :title="h.e ? fmtTs(h.e) + ' UTC' : ''">{{ when(h.e) }}</td>
                        <td class="nw" :title="h.l ? fmtTs(h.l) + ' UTC' : ''">{{ when(h.l) }}</td>
                        <td class="nw"><gs-tag v-if="h.f || h.s" status="notice">not a person</gs-tag><gs-tag v-else-if="newest(h) >= cut" status="success">active {{ ago(newest(h)) }}</gs-tag><gs-tag v-else status="warning">{{ newest(h) ? 'inactive, ' + ago(newest(h)) : 'never active' }}</gs-tag></td>
                      </tr>
                    </tbody>
                  </table>
                </td>
              </tr>
            </template>
            <tr v-if="!pageRows.length"><td colspan="14" class="empty">No projects match these filters.</td></tr>
          </tbody>
        </table>
      </div>
      <pager v-model:page="page" :pages="pages" :total="rows.length"/>
      <p class="muted small gsnote">Admin, interface admin and bureaucrat counts are people only: bots, abuse filter accounts and MediaWiki service accounts (such as Maintenance script or MediaWiki default) are left out. Someone in more than one group is counted in each. An abuse filter account is guessed: an admin account that has never edited, leaving out staff accounts.</p>
    </template>
  </template>
</div>`
};

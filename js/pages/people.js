import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '../api.js';
import { CdxCheckbox, CdxIcon, CdxMessage, icons } from '../codex.js';
import { metaUser } from '../logs.js';
import { store } from '../store.js';

// everyone who has used the tool lately in one list, online people first.
// the server only sends a name and a rough "x ago". anyone gone for 15 days
// or more comes back as offline with no time, and just gets an Offline badge.
// stewards and global sysops also get a Stats link to their page in this tool.
// hidden users show as Anonymous
export const PeoplePage = {
  components: { CdxCheckbox, CdxIcon, CdxMessage },
  setup() {
    const d = ref(null), err = ref('');
    let timer = null;
    async function load() {
      try { d.value = await api('people'); err.value = ''; }
      catch (e) { err.value = e.message; }
    }
    const busy = ref(false);
    async function setHidden(on) {
      busy.value = true;
      try {
        const r = await fetch('api/people/hide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden: on }), cache: 'no-store' });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'Request failed');
        d.value = j; err.value = '';
      } catch (e) { err.value = e.message; }
      busy.value = false;
    }
    onMounted(() => { load(); timer = setInterval(load, 60000); });
    onBeforeUnmount(() => clearInterval(timer));
    // same list the header uses for "my page": current stewards and global sysops
    const members = computed(() => new Set(((store.meta && store.meta.users) || []).map(u => u.name)));
    const statsLink = n => (members.value.has(n) ? '#/user/' + encodeURIComponent(n) : '');
    return { d, err, metaUser, statsLink, store, icons, busy, setHidden };
  },
  template: `
<div>
  <div class="pagehead"><h1>People</h1></div>
  <cdx-message v-if="err" type="error">{{ err }}</cdx-message>
  <div v-if="!d && !err" class="loading"><cdx-progress-indicator>Loading</cdx-progress-indicator></div>
  <section v-if="d" class="panel">
    <cdx-checkbox v-if="store.me" :model-value="d.me_hidden" :disabled="busy" @update:model-value="setHidden">Hide my name from this page<template #description>You will show as Anonymous in this list.</template></cdx-checkbox>
    <p class="muted">Only your username and the time you were last here are kept. Names are removed {{ d.keep_days || 20 }} days after the last visit.</p>
    <ul class="people">
      <li v-for="(p, i) in d.users" :key="p.name || 'anon-' + i">
        <span v-if="!p.name" class="who"><b>Anonymous</b></span>
        <span v-else class="who"><a :href="metaUser(p.name)" target="_blank" rel="noopener"><b>{{ p.name }}</b></a><cdx-icon v-if="store.me && p.name === store.me.username" class="you" :icon="icons.star" size="small" icon-label="You"></cdx-icon><a class="ca" :href="'https://meta.wikimedia.org/wiki/Special:CentralAuth/' + encodeURIComponent(p.name)" target="_blank" rel="noopener" title="CentralAuth">CA</a><template v-if="statsLink(p.name)"><span class="sep" aria-hidden="true">·</span><a class="ca" :href="statsLink(p.name)" title="Steward / GS stats">Stats</a></template></span>
        <span class="when"><template v-if="p.online"><span class="dot" aria-hidden="true"></span>Online</template><template v-else-if="p.offline"><span class="dot off" aria-hidden="true"></span>Offline</template><template v-else>{{ p.ago }}</template></span>
      </li>
    </ul>
  </section>
</div>`
};

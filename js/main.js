// app shell: header, router and footer. pages live in ./pages
import { computed, createApp, onMounted, ref, watch } from 'vue';
import { api } from './api.js';
import { CdxButton, CdxDialog, CdxIcon, CdxInfoChip, CdxMenuButton, CdxProgressIndicator, CdxToast, CdxTooltip, icons } from './codex.js';
import { lsSet } from './format.js';
import { navCount, route, store } from './store.js';
import { dropToast, startWatch, toast, unseen } from './livewatch.js';
import { ActivityTag, GsTag, RoleTag, StaleBanner, SyncNote } from './components/common.js';
import { AboutPage } from './pages/about.js';
import { ExplorerPage } from './pages/explorer.js';
import { HomePage } from './pages/home.js';
import { LivePage } from './pages/live.js';
import { PeoplePage } from './pages/people.js';
import { YearPage } from './pages/year.js';
import { ProjectPage, ProjectsPage } from './pages/projects.js';
import { UserPage } from './pages/user.js';
import { UsersPage } from './pages/users.js';

// left over from switching between mobile and desktop view
if (location.search) history.replaceState(null, '', location.pathname + location.hash);

// back to the page that was asked for before the login screen
try {
  const h = sessionStorage.getItem('gs-after-login');
  if (h) { sessionStorage.removeItem('gs-after-login'); if (!location.hash || location.hash === '#/') location.hash = h; }
} catch (e) {}

async function loadMe() {
  try { store.me = await api('me'); }
  catch (e) { store.me = { username: null, login_enabled: false }; }
}
// while the tab is visible, check in now and then so the people page stays right
setInterval(() => { if (document.visibilityState === 'visible') loadMe(); }, 2 * 60 * 1000);

async function loadMeta() {
  try { store.meta = await api('meta'); }
  catch (e) { store.error = e.message; }
}

// pages that read from the synced database, these get the stale data warning
const dataPages = ['home', 'users', 'user', 'explorer', 'projects', 'project', 'year'];

const App = {
  components: { HomePage, UsersPage, UserPage, ExplorerPage, ProjectsPage, ProjectPage, LivePage, PeoplePage, YearPage, AboutPage, StaleBanner, CdxDialog, CdxIcon, CdxButton, CdxMenuButton, CdxToast },
  setup() {
    onMounted(() => { loadMeta(); loadMe(); startWatch(); });
    // pick up a newer sync time when moving to another page
    watch(() => route.value.name + '/' + route.value.arg, () => loadMeta());
    watch(() => route.value.name, n => { if (!['user', 'project'].includes(n)) document.title = '#gs-steward-stats'; });

    const nav = computed(() => [
      ['home', 'Overview', icons.home], ['users', 'Users', icons.group], ['explorer', 'Explorer', icons.search],
      ['projects', 'Projects', icons.globe], ['live', 'Live feed', icons.live],
      ['people', 'People', icons.group], ['about', 'About', icons.info]
    ]);
    // phones get the same links in a menu
    const navItems = computed(() => nav.value.map(([id, label, icon]) => ({
      value: id, icon, url: '#/' + (id === 'home' ? '' : id),
      label: id === 'live' && unseen.value && current.value !== 'live' ? label + ' (' + (unseen.value > 99 ? '99+' : unseen.value) + ')' : label
    })));
    // a click follows the link by itself, the enter key only tells us what was picked
    const goTo = id => { const n = navItems.value.find(x => x.value === id); if (n) location.hash = n.url; };
    const current = computed(() => ({ user: 'users', project: 'projects', year: 'home' })[route.value.name] || route.value.name);
    const showStale = computed(() => dataPages.includes(route.value.name));
    // stewards and global sysops get a link to their own page from the header
    const myPage = computed(() => {
      const me = store.me && store.me.username;
      const members = (store.meta && store.meta.users) || [];
      return me && members.some(u => u.name === me) ? '#/user/' + encodeURIComponent(me) : '';
    });

    const theme = ref(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
    watch(theme, t => {
      document.documentElement.dataset.theme = t;
      const l = document.getElementById('gs-dark');
      if (l) l.media = t === 'dark' ? 'all' : 'not all';
      lsSet('gs-theme', t);
    });
    const toggleTheme = () => { theme.value = theme.value === 'dark' ? 'light' : 'dark'; };
    const { logo, source, commit } = document.getElementById('app').dataset;
    // real phones only, a narrow window on a computer has nothing to switch. index.html
    // sets the width. a plain reload would keep the old zoom, so open the page anew
    const canSwitch = Math.min(screen.width, screen.height) <= 720 && window.matchMedia('(pointer: coarse)').matches;
    const deskview = document.documentElement.classList.contains('deskview');
    const switchView = () => { const v = deskview ? 'mobile' : 'desktop'; lsSet('gs-view', v); location.replace(location.pathname + '?view=' + v + location.hash); };
    // on phones the name, theme and log out live in one menu so the header fits one row
    const acctSel = ref(null);
    // easy to hit by accident on a phone, so it asks first there
    const askLogout = ref(false);
    const logOut = () => { location.href = 'logout'; };
    const acctItems = computed(() => [
      { value: 'me', label: (store.me && store.me.username) || '', description: myPage.value ? 'Your page' : 'Logged in', icon: icons.user },
      { value: 'theme', label: theme.value === 'dark' ? 'Light mode' : 'Dark mode', icon: theme.value === 'dark' ? icons.sun : icons.moon },
      ...(canSwitch || deskview ? [{ value: 'view', label: deskview ? 'Mobile view' : 'Desktop view', icon: deskview ? icons.mobile : icons.desktop }] : []),
      { value: 'logout', label: 'Log out', icon: icons.logOut, action: 'destructive' }
    ]);
    function onAcct(v) {
      if (v === 'me' && myPage.value) location.hash = myPage.value.slice(1);
      else if (v === 'theme') toggleTheme();
      else if (v === 'view') switchView();
      else if (v === 'logout') { if (canSwitch || deskview) askLogout.value = true; else logOut(); }
      acctSel.value = null;
    }
    const viewLive = () => { dropToast(); location.hash = '#/live'; };
    return { navItems, goTo, toast, dropToast, viewLive, unseen, route, navCount, nav, current, showStale, myPage, store, theme, toggleTheme, icons, logo, source, commit, acctSel, acctItems, onAcct, askLogout, logOut };
  },
  template: `
<div class="shell">
  <header class="hdr"><div class="hdr-in">
    <div class="navmenu"><cdx-menu-button :selected="current" :menu-items="navItems" :menu-config="{ visibleItemLimit: 0 }" aria-label="Menu" @update:selected="goTo"><cdx-icon :icon="icons.menu"/></cdx-menu-button><span v-if="unseen && current !== 'live'" class="navdot" aria-hidden="true"></span></div>
    <a class="brand" href="#/"><img :src="logo" alt="">#gs-steward-stats</a>
    <nav class="nav"><a v-for="n in nav" :key="n[0]" :href="'#/' + (n[0] === 'home' ? '' : n[0])" :class="{ on: current === n[0] }"><cdx-icon :icon="n[2]" size="small"/>{{ n[1] }}<span v-if="n[0] === 'live' && unseen && current !== 'live'" class="navcount">{{ unseen > 99 ? '99+' : unseen }}</span></a></nav>
    <div class="acct" v-if="store.me && store.me.username">
      <a v-if="myPage" class="who" :href="myPage" v-tooltip="'Your page'"><cdx-icon :icon="icons.user" size="small"/>{{ store.me.username }}</a>
      <span v-else class="who" v-tooltip="'Logged in as ' + store.me.username"><cdx-icon :icon="icons.user" size="small"/>{{ store.me.username }}</span>
      <a class="cdx-button cdx-button--fake-button cdx-button--fake-button--enabled cdx-button--weight-quiet cdx-button--size-medium" href="logout"><cdx-icon :icon="icons.logOut"/> Log out</a>
    </div>
    <div class="acctmenu" v-if="store.me && store.me.username"><cdx-menu-button v-model:selected="acctSel" :menu-items="acctItems" :menu-config="{ visibleItemLimit: 0 }" aria-label="Account menu" @update:selected="onAcct"><cdx-icon :icon="icons.user"/></cdx-menu-button></div>
    <div class="themesw"><cdx-button weight="quiet" :aria-label="theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'" v-tooltip="theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'" @click="toggleTheme"><cdx-icon :icon="theme === 'dark' ? icons.sun : icons.moon"/></cdx-button></div>
  </div></header>
  <cdx-toast v-if="toast" :key="toast.id" type="subtle" standalone :auto-dismiss="6000" action-button-label="View" @action-button-click="viewLive" @user-dismissed="dropToast" @auto-dismissed="dropToast">{{ toast.text }}</cdx-toast>
  <cdx-dialog v-model:open="askLogout" title="Log out?" :use-close-button="true" :primary-action="{ label: 'Log out', actionType: 'destructive' }" :default-action="{ label: 'Cancel' }" @primary="logOut" @default="askLogout = false">You will need to log in again to use this tool.</cdx-dialog>
  <main>
    <stale-banner v-if="showStale"/>
    <home-page v-if="route.name === 'home'" :key="'home' + navCount"/>
    <users-page v-else-if="route.name === 'users'" :key="'users' + navCount"/>
    <user-page v-else-if="route.name === 'user'" :name="route.arg" :key="'user' + navCount"/>
    <explorer-page v-else-if="route.name === 'explorer'" :key="'explorer' + navCount"/>
    <projects-page v-else-if="route.name === 'projects'" :key="'projects' + navCount"/>
    <project-page v-else-if="route.name === 'project'" :name="route.arg" :key="'project' + navCount"/>
    <live-page v-else-if="route.name === 'live'"/>
    <people-page v-else-if="route.name === 'people'"/>
    <year-page v-else-if="route.name === 'year'" :key="'year' + navCount"/>
    <about-page v-else-if="route.name === 'about'"/>
    <div v-else class="empty">Page not found.</div>
  </main>
  <footer class="footer">
    <p>Brought to you by <a href="https://meta.wikimedia.org/wiki/User:Max">Max</a></p>
    <p><a :href="source">Source</a><template v-if="commit"> (<a class="mono" :href="source + '/commit/' + commit">{{ commit.slice(0, 7) }}</a>)</template> &middot; <a href="https://phabricator.wikimedia.org/tag/tool-gs-steward-stats/">Report an issue</a></p>
  </footer>
</div>`
};

const app = createApp(App);
app.component('ActivityTag', ActivityTag);
app.component('GsTag', GsTag);
app.component('RoleTag', RoleTag);
app.component('SyncNote', SyncNote);
app.component('CdxInfoChip', CdxInfoChip);
app.component('CdxProgressIndicator', CdxProgressIndicator);
app.directive('tooltip', CdxTooltip);
app.mount('#app');

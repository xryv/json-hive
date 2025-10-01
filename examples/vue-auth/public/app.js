import { createApp, ref, computed, onMounted } from 'https://unpkg.com/vue@3/dist/vue.esm-browser.prod.js';

const API = {
  async post(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'request failed');
    return data;
  },
  async get(path, token) {
    const res = await fetch(path, {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'request failed');
    return data;
  }
};

const App = {
  setup() {
    const view = ref('login'); // 'login' | 'register' | 'home'
    const email = ref('');
    const password = ref('');
    const status = ref('');
    const error = ref('');
    const accessToken = ref(localStorage.getItem('access_token') || '');
    const refreshToken = ref(localStorage.getItem('refresh_token') || '');
    const me = ref(null);

    const authed = computed(() => !!accessToken.value);

    async function doRegister() {
      status.value = 'Registering...'; error.value = '';
      try {
        await API.post('/api/register', { email: email.value, password: password.value });
        status.value = 'Registered. You can login now.';
        view.value = 'login';
      } catch (e) {
        error.value = e.message;
      } finally {
        password.value = '';
      }
    }

    async function doLogin() {
      status.value = 'Logging in...'; error.value = '';
      try {
        const { access_token, refresh_token } = await API.post('/api/login', { email: email.value, password: password.value });
        accessToken.value = access_token;
        refreshToken.value = refresh_token;
        localStorage.setItem('access_token', access_token);
        localStorage.setItem('refresh_token', refresh_token);
        await loadMe();
        view.value = 'home';
        status.value = 'Logged in.';
      } catch (e) {
        error.value = e.message;
      } finally {
        password.value = '';
      }
    }

    async function refresh() {
      if (!refreshToken.value) return;
      try {
        const { access_token } = await API.post('/api/refresh', { refresh_token: refreshToken.value });
        accessToken.value = access_token;
        localStorage.setItem('access_token', access_token);
        await loadMe();
      } catch (e) {
        error.value = 'Session expired. Please login again.';
        doLogout();
      }
    }

    async function loadMe() {
      if (!accessToken.value) { me.value = null; return; }
      try {
        const { user } = await API.get('/api/me', accessToken.value);
        me.value = user;
      } catch (e) {
        await refresh();
      }
    }

    async function doLogout() {
      try {
        if (refreshToken.value) {
          await API.post('/api/logout', { refresh_token: refreshToken.value }).catch(() => {});
        }
      } finally {
        accessToken.value = '';
        refreshToken.value = '';
        localStorage.removeItem('access_token');
        localStorage.removeItem('refresh_token');
        me.value = null;
        view.value = 'login';
        status.value = 'Logged out.';
      }
    }

    onMounted(loadMe);

    return { view, email, password, status, error, authed, me, doRegister, doLogin, doLogout, loadMe };
  },
  template: `
  <div class="topbar">
    <div><strong>json-hive</strong> • Vue Auth Example</div>
    <div v-if="authed" class="row">
      <span class="muted">Hello, {{ me?.email }}</span>
      <button @click="doLogout">Logout</button>
    </div>
  </div>

  <div class="wrap card">
    <template v-if="view==='register'">
      <h1>Create account</h1>
      <label>Email <input v-model="email" type="email" autocomplete="username" /></label>
      <label>Password <input v-model="password" type="password" autocomplete="new-password" /></label>
      <div class="row">
        <button @click="doRegister">Register</button>
        <button @click="view='login'">I have an account</button>
      </div>
      <p v-if="status" class="ok">{{ status }}</p>
      <p v-if="error" class="err">{{ error }}</p>
    </template>

    <template v-else-if="view==='login'">
      <h1>Login</h1>
      <label>Email <input v-model="email" type="email" autocomplete="username" /></label>
      <label>Password <input v-model="password" type="password" autocomplete="current-password" /></label>
      <div class="row">
        <button @click="doLogin">Login</button>
        <button @click="view='register'">Create account</button>
      </div>
      <p v-if="status" class="ok">{{ status }}</p>
      <p v-if="error" class="err">{{ error }}</p>
    </template>

    <template v-else>
      <h1>Dashboard</h1>
      <p class="muted">Authenticated as <strong>{{ me?.email }}</strong></p>
      <p class="muted">This example stores users & sessions in local JSON/JSONL via <b>json-hive</b>.</p>
      <pre>{{ me }}</pre>
    </template>
  </div>
  `
};

createApp(App).mount('#app');

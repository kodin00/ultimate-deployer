import { StrictMode, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes, useNavigate } from 'react-router-dom';
import './styles.css';

type User = { id: string; email: string; displayName: string; role: 'admin' | 'operator' };
type AuthStatus = { authMode: 'local' | 'identity_proxy'; needsBootstrap: boolean };
type Run = { id: string; status: string; kind: string; queued_at: string; error_summary?: string | null; project_id: string; target_id?: string | null };
type Project = { id: string; name: string; slug: string; status: string; targets: Array<{ id: string; name: string; kind: string; environment: string; enabled: boolean; latestRun?: { status: string } | null }> };
type ProviderConnection = { id: string; name: string; provider: 'github' | 'cloudflare'; config: { owner?: string; accountId?: string; baseDomain?: string }; enabled: boolean; credentialPurposes: string[] };
type AiProfile = { id: string; name: string; baseUrl: string; model: string; contextTokens?: number | null; isDefault: boolean };

async function api<T = Record<string, unknown>>(path: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers = new Headers(options.headers);
  if (method !== 'GET' && method !== 'HEAD') headers.set('x-csrf-token', document.cookie.match(/(?:^|; )ud_csrf=([^;]+)/)?.[1] ?? '');
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
  const body = await response.json().catch(() => ({})) as { message?: string } & T;
  if (!response.ok) throw new Error(body.message ?? `Request failed (${response.status})`);
  return body;
}

function json(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function Shell() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [status, setStatus] = useState<AuthStatus | undefined>();

  const refreshIdentity = async () => {
    const authStatus = await api<AuthStatus>('/api/v1/auth/status');
    setStatus(authStatus);
    if (authStatus.needsBootstrap) {
      setUser(null);
      return;
    }
    setUser(await api<{ user: User }>('/api/v1/auth/me').then((v) => v.user).catch(() => null));
  };

  useEffect(() => { void refreshIdentity(); }, []);
  if (!status || user === undefined) return <main className="center">Loading Ultimate Deployer…</main>;
  if (status.needsBootstrap) return <Bootstrap onReady={refreshIdentity} />;
  if (!user) return status.authMode === 'identity_proxy'
    ? <main className="center"><section className="card login"><h1>Access required</h1><p>Open this page through the configured identity proxy.</p></section></main>
    : <Login onLogin={setUser} />;

  return <div className="shell">
    <header>
      <Link to="/">Ultimate Deployer</Link>
      <nav><Link to="/projects">Projects</Link><Link to="/runs">Runs</Link><Link to="/settings">Settings</Link></nav>
      <span>{user.displayName}</span>
      <button className="secondary" onClick={() => void api('/api/v1/auth/session', { method: 'DELETE' }).then(() => setUser(null))}>Sign out</button>
    </header>
    <main><Routes>
      <Route path="/" element={<Dashboard />} />
      <Route path="/projects" element={<Projects />} />
      <Route path="/runs" element={<Runs />} />
      <Route path="/settings" element={<Settings user={user} />} />
      <Route path="*" element={<Dashboard />} />
    </Routes></main>
  </div>;
}

function Bootstrap({ onReady }: { onReady: () => Promise<void> }) {
  const [error, setError] = useState('');
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    const form = new FormData(event.currentTarget);
    const credentials = { email: form.get('email'), password: form.get('password') };
    try {
      await api('/api/v1/auth/bootstrap', json({ ...credentials, token: form.get('token'), displayName: form.get('displayName') }));
      await api('/api/v1/auth/session', json(credentials));
      await onReady();
    } catch (e) { setError(e instanceof Error ? e.message : 'Setup failed'); }
  };
  return <main className="center"><form className="card login" onSubmit={submit}>
    <p className="eyebrow">First-run setup</p><h1>Create your admin</h1>
    <p>Use the setup token printed by the installer. Provider credentials can be added from Settings after this step.</p>
    <label>Setup token<input name="token" autoComplete="one-time-code" required /></label>
    <label>Name<input name="displayName" autoComplete="name" required /></label>
    <label>Email<input name="email" type="email" autoComplete="email" required /></label>
    <label>Password<input name="password" type="password" minLength={10} autoComplete="new-password" required /></label>
    {error && <p className="error">{error}</p>}<button>Create admin</button>
  </form></main>;
}

function Login({ onLogin }: { onLogin: (user: User) => void }) {
  const [error, setError] = useState(''); const navigate = useNavigate();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    try {
      const r = await api<{ user: User }>('/api/v1/auth/session', json({ email: form.get('email'), password: form.get('password') }));
      onLogin(r.user); navigate('/');
    } catch (e) { setError(e instanceof Error ? e.message : 'Login failed'); }
  };
  return <main className="center"><form className="card login" onSubmit={submit}><h1>Ultimate Deployer</h1><p>Sign in to the deployment control plane.</p><label>Email<input name="email" type="email" required /></label><label>Password<input name="password" type="password" required /></label>{error && <p className="error">{error}</p>}<button>Sign in</button></form></main>;
}

function Dashboard() {
  const [projects, setProjects] = useState<Project[]>([]); const [runs, setRuns] = useState<Run[]>([]);
  useEffect(() => { void api<{ projects: Project[] }>('/api/v1/projects').then((x) => setProjects(x.projects)); void api<{ runs: Run[] }>('/api/v1/runs?limit=8').then((x) => setRuns(x.runs)); }, []);
  return <><section className="hero"><div><p className="eyebrow">Control plane</p><h1>Deploy with a trail you can trust.</h1><p>Authenticated projects, signed webhook delivery, durable runs, and isolated Workers builds.</p></div><Link className="primary" to="/settings">Connect providers</Link></section><section className="stats"><article><b>{projects.length}</b><span>projects</span></article><article><b>{runs.filter((r) => r.status === 'running' || r.status === 'queued').length}</b><span>active / queued</span></article><article><b>{runs.filter((r) => r.status === 'failed').length}</b><span>recent failures</span></article></section><section className="card"><h2>Recent runs</h2><RunTable runs={runs} /></section></>;
}

function Projects() {
  const [projects, setProjects] = useState<Project[]>([]); const [error, setError] = useState('');
  const refresh = () => void api<{ projects: Project[] }>('/api/v1/projects').then((x) => setProjects(x.projects)).catch((e) => setError(String(e)));
  useEffect(refresh, []);
  return <><div className="page-title"><div><p className="eyebrow">Applications</p><h1>Projects</h1></div></div>{error && <p className="error">{error}</p>}<section className="cards">{projects.map((p) => <article className="card" key={p.id}><div className="row"><div><h2>{p.name}</h2><p>{p.slug} · {p.status}</p></div><span className="badge">{p.targets.length} targets</span></div>{p.targets.map((t) => <div className="target" key={t.id}><div><b>{t.name}</b><small>{t.environment} · {t.kind}</small></div><span className={`status ${t.latestRun?.status ?? 'idle'}`}>{t.latestRun?.status ?? 'idle'}</span></div>)}</article>)}{!projects.length && <article className="card"><h2>No projects yet</h2><p>Add GitHub, Cloudflare, and AI credentials in Settings, then create a project through the API or conversion upload.</p></article>}</section></>;
}

function Runs() {
  const [runs, setRuns] = useState<Run[]>([]);
  useEffect(() => { void api<{ runs: Run[] }>('/api/v1/runs?limit=100').then((x) => setRuns(x.runs)); }, []);
  return <><div className="page-title"><div><p className="eyebrow">Operational history</p><h1>Runs</h1></div></div><section className="card"><RunTable runs={runs} /></section></>;
}

function Settings({ user }: { user: User }) {
  const [connections, setConnections] = useState<ProviderConnection[]>([]);
  const [profiles, setProfiles] = useState<AiProfile[]>([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const refresh = async () => {
    const [providerData, profileData] = await Promise.all([
      api<{ connections: ProviderConnection[] }>('/api/v1/provider-connections'),
      api<{ profiles: AiProfile[] }>('/api/v1/ai-profiles'),
    ]);
    setConnections(providerData.connections); setProfiles(profileData.profiles);
  };
  useEffect(() => { void refresh().catch((e) => setError(String(e))); }, []);

  const saved = async (work: () => Promise<void>) => {
    setError(''); setMessage('');
    try { await work(); await refresh(); setMessage('Saved.'); }
    catch (e) { setError(e instanceof Error ? e.message : 'Save failed'); }
  };

  const createProvider = (provider: 'github' | 'cloudflare') => async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = new FormData(event.currentTarget); const currentForm = event.currentTarget;
    await saved(async () => {
      const config = provider === 'github'
        ? { provider, owner: form.get('owner') }
        : { provider, accountId: form.get('accountId'), baseDomain: form.get('baseDomain') || undefined };
      const connection = await api<ProviderConnection>('/api/v1/provider-connections', json({ name: form.get('name'), config }));
      const credentials = provider === 'github'
        ? [['repo_token', form.get('repoToken')]]
        : [['deploy_token', form.get('deployToken')], ['workers_builds_token', form.get('buildsToken')]];
      for (const [purpose, value] of credentials) {
        if (value) await api(`/api/v1/provider-connections/${connection.id}/credentials/${purpose}`, { ...json({ value }), method: 'PUT' });
      }
      currentForm.reset();
    });
  };

  const createProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = new FormData(event.currentTarget); const currentForm = event.currentTarget;
    await saved(async () => {
      const contextRaw = String(form.get('contextTokens') ?? '').trim();
      await api('/api/v1/ai-profiles', json({ name: form.get('name'), baseUrl: form.get('baseUrl'), model: form.get('model'), apiKey: form.get('apiKey'), contextTokens: contextRaw ? Number(contextRaw) : undefined, isDefault: form.get('isDefault') === 'on' }));
      currentForm.reset();
    });
  };

  return <><div className="page-title"><div><p className="eyebrow">Configuration</p><h1>Settings</h1><p>Server settings live in <code>.env</code>. Provider and AI secrets are encrypted and configured here.</p></div></div>
    {message && <p className="notice">{message}</p>}{error && <p className="error">{error}</p>}
    <section className="settings-grid">
      <article className="card"><h2>Provider connections</h2>{connections.map((c) => <div className="setting-row" key={c.id}><div><b>{c.name}</b><small>{c.provider} · {c.enabled ? 'enabled' : 'disabled'}</small></div><span className="badge">{c.credentialPurposes.length} credentials</span></div>)}{!connections.length && <p>No providers connected.</p>}</article>
      <article className="card"><h2>AI profiles</h2>{profiles.map((p) => <div className="setting-row" key={p.id}><div><b>{p.name}</b><small>{p.model} · {p.baseUrl}</small></div>{p.isDefault && <span className="badge">default</span>}</div>)}{!profiles.length && <p>No AI profiles configured.</p>}</article>
    </section>
    {user.role === 'admin' && <section className="settings-grid forms">
      <form className="card" onSubmit={createProvider('github')}><h2>Add GitHub</h2><label>Connection name<input name="name" defaultValue="GitHub" required /></label><label>Default owner or organization<input name="owner" required /></label><label>Repository token<input name="repoToken" type="password" required /></label><button>Save GitHub</button></form>
      <form className="card" onSubmit={createProvider('cloudflare')}><h2>Add Cloudflare</h2><label>Connection name<input name="name" defaultValue="Cloudflare" required /></label><label>Account ID<input name="accountId" required /></label><label>Base domain<input name="baseDomain" placeholder="example.com" /></label><label>Deployment API token<input name="deployToken" type="password" required /></label><label>Workers Builds token <span>(optional)</span><input name="buildsToken" type="password" /></label><button>Save Cloudflare</button></form>
      <form className="card" onSubmit={createProfile}><h2>Add AI profile</h2><label>Profile name<input name="name" required /></label><label>Anthropic-compatible base URL<input name="baseUrl" type="url" placeholder="https://api.anthropic.com" required /></label><label>Model<input name="model" required /></label><label>API key<input name="apiKey" type="password" required /></label><label>Context tokens <span>(optional)</span><input name="contextTokens" type="number" min="10000" /></label><label className="check"><input name="isDefault" type="checkbox" /> Make default</label><button>Save AI profile</button></form>
    </section>}
  </>;
}

function RunTable({ runs }: { runs: Run[] }) {
  return <div className="table">{runs.map((r) => <div className="run" key={r.id}><span className={`status ${r.status}`}>{r.status}</span><b>{r.kind}</b><code>{r.id.slice(0, 8)}</code><time>{new Date(r.queued_at).toLocaleString()}</time>{r.error_summary && <small className="error">{r.error_summary}</small>}</div>)}{!runs.length && <p>No runs recorded.</p>}</div>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><Shell /></BrowserRouter></StrictMode>);

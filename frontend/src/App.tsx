import { FormEvent, useEffect, useState } from 'react';
import { ApiError, api, type AuthUser, type BranchItem, type UserRole } from './api';

const ROLE_LABELS_UZ: Record<UserRole, string> = {
  SYSTEM_ADMIN: 'Tizim administratori',
  TOP_MANAGER: 'Bosh menejer',
  MANAGER: 'Menejer',
  BRANCH_ADMIN: 'Filial administratori',
  TEACHER: 'O‘qituvchi',
};

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [branches, setBranches] = useState<BranchItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  useEffect(() => {
    let active = true;
    api
      .getMe()
      .then(async ({ user: currentUser }) => {
        if (!active) return;
        setUser(currentUser);
        const { items } = await api.listBranches();
        if (active) setBranches(items);
      })
      .catch(() => {
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleLogin(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const { user: loggedIn } = await api.login(email, password);
      setUser(loggedIn);
      setPassword('');
      const { items } = await api.listBranches();
      setBranches(items);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Server bilan bog‘lanishda xatolik yuz berdi.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    await api.logout().catch(() => undefined);
    setUser(null);
    setBranches([]);
  }

  if (loading) {
    return (
      <main className="login-shell">
        <p>Yuklanmoqda...</p>
      </main>
    );
  }

  if (!user) {
    return (
      <main className="login-shell">
        <section className="login-panel" aria-label="Tizimga kirish">
          <h1 className="brand-title">EduCore</h1>
          <p className="brand-subtitle">Ta’lim markazi boshqaruv tizimi</p>

          {error && (
            <div className="error-box" role="alert">
              {error}
            </div>
          )}

          <form onSubmit={handleLogin}>
            <div className="field">
              <label htmlFor="email">Elektron pochta</label>
              <input
                id="email"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="password">Parol</label>
              <input
                id="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>

            <button className="btn-primary" type="submit" disabled={submitting}>
              {submitting ? 'Tekshirilmoqda...' : 'Kirish'}
            </button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <>
      <header className="app-header">
        <strong>EduCore</strong>
        <div className="app-header-meta">
          <span>{user.fullName}</span>
          <span>{ROLE_LABELS_UZ[user.role]}</span>
          {user.branchName && <span>{user.branchName}</span>}
          <button className="btn-secondary" type="button" onClick={handleLogout}>
            Chiqish
          </button>
        </div>
      </header>

      <main className="app-main">
        <h2 className="section-heading">Ruxsat etilgan filiallar</h2>
        {branches.length === 0 ? (
          <div className="empty-state">Hozircha filiallar mavjud emas.</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Filial nomi</th>
                <th>Holati</th>
              </tr>
            </thead>
            <tbody>
              {branches.map((branch) => (
                <tr key={branch.id}>
                  <td>{branch.name}</td>
                  <td>{branch.isActive ? 'Faol' : 'Nofaol'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </main>
    </>
  );
}

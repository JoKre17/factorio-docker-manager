import React, { useState } from 'react';
import { Cog, Lock, ShieldCheck } from 'lucide-react';
import { apiPostJson, setCsrfToken } from '../api.js';

export function LoginView({ notice, onSuccess }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(event) {
    event.preventDefault();
    if (!password) return;
    setBusy(true);
    setError('');
    try {
      const data = await apiPostJson('/api/auth/login', { password });
      setPassword('');
      setCsrfToken(data.csrfToken || null);
      onSuccess?.(data);
    } catch (err) {
      setError(err.message || 'Sign in failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0f1419] px-4 py-12">
      <div className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-amber-500/30 bg-amber-500/15 text-amber-400 shadow-lg">
            <Cog className="h-8 w-8" />
          </div>
          <h1 className="mt-4 text-2xl font-bold tracking-tight text-slate-100">
            Factorio Docker Manager
          </h1>
          <p className="mt-1.5 text-sm text-slate-400">
            Operator authentication is enabled. Sign in to manage servers and data.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="card space-y-4 p-6">
          {notice && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
              {notice}
            </div>
          )}

          <div>
            <label htmlFor="login-password" className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400">
              Operator Password
            </label>
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                id="login-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter operator password"
                className="input-field pl-9"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-300" role="alert">
              {error}
            </div>
          )}

          <button type="submit" disabled={busy || !password} className="btn-primary w-full py-2.5">
            {busy ? 'Signing in...' : 'Sign in'}
          </button>

          <div className="flex items-center justify-center gap-1.5 pt-1 text-xs text-slate-500">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
            <span>HttpOnly SameSite=Strict session with CSRF protection</span>
          </div>
        </form>
      </div>
    </div>
  );
}

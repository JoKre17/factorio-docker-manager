import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search, Shield } from 'lucide-react';
import { apiJson } from '../api.js';
import { formatLocalTime } from '../utils/format.js';

export function AuditLogView() {
  const [entries, setEntries] = useState([]);
  const [truncated, setTruncated] = useState(false);
  const [limit, setLimit] = useState(50);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadAudit = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiJson(`/api/audit?limit=${limit}`);
      setEntries(data.entries || []);
      setTruncated(Boolean(data.truncated));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [limit]);

  useEffect(() => {
    loadAudit();
  }, [loadAudit]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) =>
      [entry.event, entry.actor, entry.method, entry.path, entry.serverId, entry.detail, String(entry.status ?? '')]
        .filter(Boolean)
        .some((val) => String(val).toLowerCase().includes(q)),
    );
  }, [entries, filter]);

  function statusTone(status) {
    if (!status) return 'border-slate-600/40 bg-slate-800 text-slate-300';
    if (status >= 200 && status < 300) return 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300';
    if (status === 401 || status === 403 || status === 429) return 'border-amber-500/30 bg-amber-500/15 text-amber-300';
    return 'border-red-500/30 bg-red-500/15 text-red-300';
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Audit Log</h2>
          <p className="mt-1 text-sm text-slate-400">
            Append-only credential-free record of authentication events and mutating management requests (newest first).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={limit}
            onChange={(e) => setLimit(Number(e.target.value))}
            aria-label="Audit entry limit"
            className="input-field w-28"
          >
            <option value={50}>Last 50</option>
            <option value={100}>Last 100</option>
            <option value={200}>Last 200</option>
          </select>
          <button type="button" onClick={loadAudit} disabled={loading} className="btn-secondary">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      <div className="card p-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter by event, actor, path, server ID, status..."
            className="input-field pl-9"
          />
        </div>
        {truncated && (
          <p className="mt-2 text-xs text-slate-400">
            Showing the most recent {entries.length} entries (older entries exist beyond the read window).
          </p>
        )}
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">
          Unable to load audit log: {error}
        </div>
      )}

      <div className="card overflow-hidden">
        {loading && entries.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">Loading audit events...</div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-10 text-center text-sm text-slate-400">
            <Shield className="h-6 w-6 text-slate-500" />
            <span>{entries.length === 0 ? 'No audit events recorded yet.' : 'No events match your filter.'}</span>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#2a3441] bg-[#1e2631]/70 text-[11px] uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="px-4 py-3">Timestamp</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Event</th>
                  <th className="px-4 py-3">Actor</th>
                  <th className="px-4 py-3">Request</th>
                  <th className="px-4 py-3">Server</th>
                  <th className="px-4 py-3">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2a3441]">
                {filtered.map((entry, idx) => (
                  <tr key={`${entry.timestamp}-${entry.event}-${idx}`} className="hover:bg-[#1e2631]/40">
                    <td className="whitespace-nowrap px-4 py-3 text-slate-300">{formatLocalTime(entry.timestamp)}</td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <span className={`inline-flex rounded-md border px-2 py-0.5 font-mono text-[11px] ${statusTone(entry.status)}`}>
                        {entry.status ?? '-'}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono font-medium text-amber-300">{entry.event}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-300">{entry.actor}</td>
                    <td className="px-4 py-3 font-mono text-slate-400">
                      {entry.method && entry.path ? `${entry.method} ${entry.path}` : '—'}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-400">
                      {entry.serverId ? entry.serverId.slice(0, 12) : '—'}
                    </td>
                    <td className="px-4 py-3 text-slate-300">{entry.detail || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

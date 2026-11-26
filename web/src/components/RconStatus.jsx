import React, { useCallback, useEffect, useState } from 'react';
import { Clock, Megaphone, RefreshCw, Save, Users } from 'lucide-react';
import { fetchRconStatus, rconAnnounce, rconSaveNow } from '../api.js';
import { useToast } from './Toast.jsx';

export function isRconEligible(server) {
  return Boolean(
    server
    && server.adopted
    && server.state === 'running'
    && server.ownership?.status === 'verified'
    && !(server.drift?.length),
  );
}

export function useRconStatus(server, { pollMs = 15000 } = {}) {
  const eligible = isRconEligible(server);
  const [rcon, setRcon] = useState(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async ({ silent = false } = {}) => {
    if (!eligible) {
      setRcon(null);
      return null;
    }
    if (!silent) setLoading(true);
    try {
      const data = await fetchRconStatus(server.id);
      setRcon(data);
      return data;
    } catch {
      return null;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [eligible, server?.id]);

  useEffect(() => {
    if (!eligible) {
      setRcon(null);
      return undefined;
    }
    let active = true;
    (async () => {
      setLoading(true);
      try {
        const data = await fetchRconStatus(server.id);
        if (active) setRcon(data);
      } catch {
        if (active) setRcon(null);
      } finally {
        if (active) setLoading(false);
      }
    })();

    if (!pollMs) return () => { active = false; };
    const timer = setInterval(() => {
      if (active) refresh({ silent: true });
    }, pollMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [eligible, server?.id, pollMs, refresh]);

  return { rcon, loading, refresh, eligible };
}

export function formatOnlinePlayersSummary(rcon) {
  if (!rcon?.available) return null;
  const count = Number(rcon.onlineCount ?? rcon.players?.length ?? 0);
  if (count === 0) return '0 players online';
  const names = Array.isArray(rcon.players) ? rcon.players : [];
  if (names.length === 0) return `${count} player${count === 1 ? '' : 's'} online`;
  const preview = names.slice(0, 3).join(', ');
  const extra = names.length > 3 ? ` +${names.length - 3}` : '';
  return `${count} online: ${preview}${extra}`;
}

export function OnlinePlayersPill({ rcon }) {
  if (!rcon?.available) return null;
  const count = Number(rcon.onlineCount ?? 0);
  const label = formatOnlinePlayersSummary(rcon);
  const title = rcon.players?.length ? `Online: ${rcon.players.join(', ')}` : 'No players currently connected';

  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
        count > 0
          ? 'border-sky-500/35 bg-sky-500/15 text-sky-200'
          : 'border-slate-600/50 bg-slate-800/70 text-slate-300'
      }`}
    >
      <Users className="h-3.5 w-3.5" />
      <span>{label}</span>
    </span>
  );
}

export function RconControlsCard({ server, compact = false }) {
  const { pushToast } = useToast();
  const { rcon, loading, refresh, eligible } = useRconStatus(server);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [announcing, setAnnouncing] = useState(false);

  if (!eligible) return null;

  async function handleSaveNow() {
    setSaving(true);
    try {
      const data = await rconSaveNow(server.id);
      pushToast(data.response ? `Save triggered: ${data.response}` : 'Sent /server-save via local RCON.', {
        tone: 'success',
      });
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'RCON save failed' });
    } finally {
      setSaving(false);
    }
  }

  async function handleAnnounce(event) {
    event.preventDefault();
    const trimmed = message.trim();
    if (!trimmed) {
      pushToast('Enter a single-line announcement message.', { tone: 'warning' });
      return;
    }
    setAnnouncing(true);
    try {
      const data = await rconAnnounce(server.id, trimmed);
      pushToast(`Announced to players: "${data.announced}"`, { tone: 'success' });
      setMessage('');
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'RCON announce failed' });
    } finally {
      setAnnouncing(false);
    }
  }

  return (
    <div className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h3 className="text-sm font-semibold text-slate-100">Live Game Awareness (Local RCON)</h3>
          <OnlinePlayersPill rcon={rcon} />
          {rcon?.available && rcon.uptimeText && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[#2a3441] bg-[#0f1419] px-2.5 py-0.5 text-xs text-slate-300">
              <Clock className="h-3 w-3 text-amber-400" />
              {rcon.uptimeText}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => refresh()}
            className="btn-secondary btn-sm"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          {rcon?.available && (
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveNow}
              className="btn-primary btn-sm"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving...' : 'Save Now (Live)'}
            </button>
          )}
        </div>
      </div>

      {!rcon ? (
        <p className="text-xs text-slate-400">Checking local RCON availability...</p>
      ) : !rcon.available ? (
        <p className="text-xs text-slate-400">
          Local RCON unavailable: <span className="text-slate-300">{rcon.reason}</span>
        </p>
      ) : (
        <form onSubmit={handleAnnounce} className="flex flex-wrap items-center gap-2 pt-1">
          <input
            type="text"
            maxLength={200}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Announce to in-game players (single line, max 200 chars, prefixed [Manager])"
            className="input-field min-w-[240px] flex-1"
            aria-label="Announcement message"
          />
          <button type="submit" disabled={announcing || !message.trim()} className="btn-secondary btn-sm">
            <Megaphone className="h-3.5 w-3.5" />
            {announcing ? 'Sending...' : 'Announce to Players'}
          </button>
        </form>
      )}
      {!compact && rcon?.available && (
        <p className="text-[11px] text-slate-500">
          Connects only over loopback or internal Docker network using /factorio/config/rconpw (never exposed to browsers or logs).
        </p>
      )}
    </div>
  );
}

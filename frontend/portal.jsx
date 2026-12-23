import { useState, useMemo, useEffect, useCallback, useRef, Fragment } from 'react';
import { Upload, FileSpreadsheet, Package, AlertTriangle, CheckCircle2, Clock, TrendingUp, LogOut, ChevronRight, Truck, Box, Calendar, Download, Shield, RefreshCw, X, Zap, Users, BookOpen, ArrowDownCircle, ArrowUpCircle, MapPin, Building2, XCircle } from 'lucide-react';
import TourOverlay from './TourOverlay.jsx';
import DicePendingSection from './DicePendingSection.jsx';
import AdhocGrnApprovalsSection from './AdhocGrnApprovalsSection.jsx';

const BASE_URL = '';

function downloadCSV(filename, rows) {
  const csv = rows.map((r) => r.map((v) => (String(v).includes(',') ? `"${v}"` : v)).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

// ═══════════════════════════════════════════════════════════════════════════
// PackTrack Portal — three sections:
//   1. Indent Upload (CC/FC Exec)       -> POST /api/v1/indents/upload
//   2. PO Upload (PM Store Exec)        -> POST /api/v1/purchase-orders/upload
//   3. PM Store Dashboard (PM Store Exec/Admin)
//        -> GET /api/v1/dashboard/indents-to-process
//        -> GET /api/v1/dashboard/po-schedule
//        -> GET /api/v1/dashboard/low-stock-alerts
// ═══════════════════════════════════════════════════════════════════════════

function Badge({ children, tone = 'gray' }) {
  const tones = { gray: 'bg-slate-100 text-slate-600', blue: 'bg-blue-100 text-blue-700', amber: 'bg-amber-100 text-amber-700', green: 'bg-green-100 text-green-700', red: 'bg-red-100 text-red-700' };
  return <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${tones[tone]}`}>{children}</span>;
}

function StatCard({ icon: Icon, label, value, sub, tone }) {
  const tones = { blue: 'bg-blue-50 text-blue-600', amber: 'bg-amber-50 text-amber-600', red: 'bg-red-50 text-red-600', green: 'bg-green-50 text-green-600' };
  return (
    <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-start gap-3">
      <div className={`w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0 ${tones[tone]}`}><Icon size={18} /></div>
      <div>
        <div className="text-xs text-slate-500 font-medium">{label}</div>
        <div className="text-xl font-bold text-slate-900">{value}</div>
        {sub && <div className="text-xs text-slate-400">{sub}</div>}
      </div>
    </div>
  );
}

// ── ADMIN DASHBOARD — multi-city overview ───────────────────────────────────
function fmtRunStatus(run) {
  if (!run) return { label: 'No run yet', tone: 'text-slate-400' };
  if (run.status === 'FAILED') return { label: `Failed — ${run.last_error || 'error'}`, tone: 'text-red-600' };
  const when = run.completed_at ? new Date(run.completed_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
  return { label: `${run.status} · ${when}`, tone: run.status === 'PENDING_REVIEW' || run.status === 'ACCEPTED' ? 'text-green-600' : 'text-slate-500' };
}

function AdminDashboard({ dashboard, loading, error, onRefresh, setTab }) {
  if (loading) return (
    <div className="flex items-center justify-center py-16 text-slate-400 gap-2">
      <RefreshCw size={18} className="animate-spin" /> Loading dashboard…
    </div>
  );
  if (error) return (
    <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-xl px-4 py-3">
      <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" /> {error}
    </div>
  );
  if (!dashboard) return null;

  const { kpis, pm_store_cards, low_stock_alerts, consumption_failures, recent_activity } = dashboard;

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <p className="text-sm text-slate-500">Across {kpis.cities_count} cities · {kpis.pm_stores_count} PM Stores · {kpis.facilities_count} facilities</p>
        <button onClick={onRefresh} className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700">
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <StatCard icon={Building2} label="Facilities" value={kpis.facilities_count} sub={`${kpis.pm_stores_count} PM Stores`} tone="blue" />
        <StatCard icon={MapPin} label="Cities" value={kpis.cities_count} tone="blue" />
        <StatCard icon={Truck} label="Open POs" value={kpis.open_pos_count} tone="green" />
        <StatCard icon={Box} label="Pending Indent Lines" value={kpis.pending_indent_lines_count} tone="amber" />
        <StatCard icon={AlertTriangle} label="Low Stock Alerts" value={kpis.low_stock_count} tone="red" />
        <StatCard icon={XCircle} label="Consumption Failures (3d)" value={kpis.consumption_failures_last_3_days} sub="asgard/Redash" tone={kpis.consumption_failures_last_3_days > 0 ? 'red' : 'green'} />
      </div>

      {kpis.consumption_failures_last_3_days > 0 && (
        <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-4 py-3">
          <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
          <div>
            <span className="font-medium">Consumption scraper has failed {kpis.consumption_failures_last_3_days} time(s) in the last 3 days.</span> Stock figures may be stale. See details below.
          </div>
        </div>
      )}

      <div>
        <h3 className="text-sm font-bold text-slate-900 mb-2">PM Stores by City</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {pm_store_cards.map((p) => {
            const runStatus = fmtRunStatus(p.last_consumption_run);
            return (
              <div key={p.warehouse_id} className="bg-white rounded-xl border border-slate-200 p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="font-semibold text-slate-900 text-sm">{p.city}</div>
                    <div className="text-xs text-slate-400">{p.name} · {p.code}</div>
                  </div>
                  {p.failed_runs_last_3_days > 0 && (
                    <span className="flex items-center gap-1 text-xs font-medium text-red-600 bg-red-50 px-2 py-1 rounded-full">
                      <AlertTriangle size={12} /> {p.failed_runs_last_3_days}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="bg-slate-50 rounded-lg px-2.5 py-2">
                    <div className="text-slate-400">Facilities Served</div>
                    <div className="font-semibold text-slate-800 text-sm">{p.facilities_served}</div>
                  </div>
                  <div className="bg-slate-50 rounded-lg px-2.5 py-2">
                    <div className="text-slate-400">Open POs</div>
                    <div className="font-semibold text-slate-800 text-sm">{p.open_pos}</div>
                  </div>
                  <div className="bg-slate-50 rounded-lg px-2.5 py-2">
                    <div className="text-slate-400">Pending Indent Qty</div>
                    <div className="font-semibold text-slate-800 text-sm">{p.pending_indents_qty}</div>
                  </div>
                  <div className={`rounded-lg px-2.5 py-2 ${p.low_stock_count > 0 ? 'bg-red-50' : 'bg-slate-50'}`}>
                    <div className="text-slate-400">Low Stock</div>
                    <div className={`font-semibold text-sm ${p.low_stock_count > 0 ? 'text-red-600' : 'text-slate-800'}`}>{p.low_stock_count}</div>
                  </div>
                </div>
                <div className={`text-xs flex items-center gap-1.5 ${runStatus.tone}`}>
                  <Clock size={12} className="flex-shrink-0" /> {runStatus.label}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {consumption_failures.length > 0 && (
        <div>
          <h3 className="text-sm font-bold text-slate-900 mb-2">Consumption Run Failures (last 3 days)</h3>
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-500 text-xs">
                <tr><th className="text-left px-4 py-2.5">Run Date</th><th className="text-left px-4 py-2.5">Facilities</th><th className="text-left px-4 py-2.5">Error</th><th className="text-left px-4 py-2.5">When</th></tr>
              </thead>
              <tbody>
                {consumption_failures.map((r) => (
                  <tr key={r.id} className="border-t border-slate-100">
                    <td className="px-4 py-2.5">{String(r.run_date).slice(0, 10)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs max-w-[220px] truncate" title={r.facility_filter}>{r.facility_filter}</td>
                    <td className="px-4 py-2.5 text-red-600 max-w-[260px] truncate" title={r.last_error}>{r.last_error}</td>
                    <td className="px-4 py-2.5 text-slate-400">{new Date(r.started_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div>
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-sm font-bold text-slate-900">Low Stock Alerts</h3>
            {low_stock_alerts.length > 0 && <button onClick={() => setTab('msl')} className="text-xs text-blue-600 hover:underline">Manage min stock levels</button>}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden max-h-72 overflow-y-auto">
            {low_stock_alerts.length === 0 ? (
              <div className="px-4 py-6 text-center text-sm text-slate-400">No low-stock alerts</div>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-slate-500 text-xs sticky top-0">
                  <tr><th className="text-left px-4 py-2">City</th><th className="text-left px-4 py-2">Facility</th><th className="text-left px-4 py-2">Material</th><th className="text-right px-4 py-2">On Hand</th><th className="text-right px-4 py-2">Min</th></tr>
                </thead>
                <tbody>
                  {low_stock_alerts.map((a) => (
                    <tr key={`${a.warehouse_id}-${a.material_id}`} className="border-t border-slate-100">
                      <td className="px-4 py-2 text-slate-500">{a.city || '—'}</td>
                      <td className="px-4 py-2 text-slate-700">{a.warehouse_name}</td>
                      <td className="px-4 py-2"><span className="font-mono text-blue-700">{a.material_code}</span></td>
                      <td className="px-4 py-2 text-right text-red-600 font-medium">{a.on_hand_qty}</td>
                      <td className="px-4 py-2 text-right text-slate-400">{a.min_qty}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <div>
          <h3 className="text-sm font-bold text-slate-900 mb-2">Recent Activity</h3>
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden max-h-72 overflow-y-auto">
            {recent_activity.length === 0 ? (
              <div className="px-4 py-6 text-center text-sm text-slate-400">No recent activity</div>
            ) : (
              <ul className="divide-y divide-slate-100">
                {recent_activity.map((a) => (
                  <li key={a.id} className="px-4 py-2.5 text-sm flex items-center justify-between gap-3">
                    <div>
                      <span className="font-medium text-slate-700">{a.action}</span>
                      <span className="text-slate-400"> · {a.entity_table || '—'}</span>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <div className="text-xs text-slate-400">{a.user_email || 'system'}</div>
                      <div className="text-xs text-slate-300">{new Date(a.created_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ── LOGIN ───────────────────────────────────────────────────────────────────
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || '';

// Loads the Google Identity Services script once and renders a "Sign in with
// Google" button into `buttonRef`. `onCredential` receives the raw ID token.
function useGoogleSignIn(buttonRef, onCredential) {
  useEffect(() => {
    if (!GOOGLE_CLIENT_ID) return;
    function render() {
      if (!window.google?.accounts?.id || !buttonRef.current) return;
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        hd: 'ninjacart.com',
        callback: (response) => onCredential(response.credential),
      });
      window.google.accounts.id.renderButton(buttonRef.current, { theme: 'outline', size: 'large', width: 296 });
    }
    if (window.google?.accounts?.id) { render(); return; }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = render;
    document.head.appendChild(script);
  }, [buttonRef, onCredential]);
}

function LoginScreen({ onLogin }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const googleButtonRef = useRef(null);

  async function submit() {
    setError(''); setLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Invalid email or password');
      onLogin(data.token, data.user);
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }

  const handleGoogleCredential = useCallback(async (idToken) => {
    setError('');
    try {
      const res = await fetch(`${BASE_URL}/api/v1/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: idToken }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Google sign-in failed');
      onLogin(data.token, data.user);
    } catch (e) { setError(e.message); }
  }, [onLogin]);

  useGoogleSignIn(googleButtonRef, handleGoogleCredential);

  return (
    <div className="min-h-screen bg-slate-900 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl p-8 w-full max-w-sm shadow-2xl">
        <div className="flex items-center gap-2 mb-1">
          <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center"><Package size={16} className="text-white" /></div>
          <span className="font-bold text-lg text-slate-900">PackTrack Portal</span>
        </div>
        <p className="text-sm text-slate-500 mb-6">Indent & PO management</p>

        {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2 mb-3">{error}</div>}

        {GOOGLE_CLIENT_ID && (
          <div className="mb-4">
            <div ref={googleButtonRef} className="flex justify-center" />
            <div className="flex items-center gap-2 my-4">
              <div className="flex-1 h-px bg-slate-200" /><span className="text-xs text-slate-400">or</span><div className="flex-1 h-px bg-slate-200" />
            </div>
          </div>
        )}

        <div className="space-y-3">
          <div>
            <label className="text-xs font-medium text-slate-500 mb-1 block">Email</label>
            <input value={email} onChange={(e) => setEmail(e.target.value)} className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 mb-1 block">Password</label>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <button onClick={submit} disabled={loading} className="w-full py-2.5 bg-blue-600 text-white rounded-lg font-medium disabled:opacity-60">
            {loading ? 'Signing in...' : 'Sign In'}
          </button>
        </div>

      </div>
    </div>
  );
}

// ── INDENT UPLOAD ───────────────────────────────────────────────────────────
function IndentUploadSection({ token }) {
  const [file, setFile] = useState(null);
  const [indentDate, setIndentDate] = useState(new Date().toISOString().slice(0, 10));
  const [uploading, setUploading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [uploadedFacilities, setUploadedFacilities] = useState([]);

  useEffect(() => {
    if (!indentDate) return;
    fetch(`${BASE_URL}/api/v1/indents/uploaded-facilities?date=${indentDate}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json()).then((d) => setUploadedFacilities(Array.isArray(d) ? d : [])).catch(() => {});
  }, [indentDate, token]);

  async function handleUpload() {
    setError('');
    if (!file) { setError('Please choose a file.'); return; }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('indent_date', indentDate);
      const res = await fetch(`${BASE_URL}/api/v1/indents/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json();
      if (res.status === 422 && data.errors) { setResult(data); return; }
      if (!res.ok) throw new Error(data?.error?.message || 'Upload failed');
      setResult(data);
      // Refresh the uploaded-facilities list after a successful upload
      fetch(`${BASE_URL}/api/v1/indents/uploaded-facilities?date=${indentDate}`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((r) => r.json()).then((d) => setUploadedFacilities(Array.isArray(d) ? d : [])).catch(() => {});
    } catch (e) { setError(e.message || 'Upload failed. Please try again.'); } finally { setUploading(false); }
  }

  return (
    <div className="space-y-4 max-w-2xl">
      <div>
        <h2 className="text-lg font-bold text-slate-900">Upload Indent</h2>
        <p className="text-sm text-slate-500">Bulk upload facility-wise, SKU-wise demand for a given date.</p>
      </div>

      {uploadedFacilities.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 space-y-2">
          <div className="flex items-center gap-2 text-amber-800 font-semibold text-sm">
            <AlertTriangle size={15} />
            Already uploaded for {indentDate}
          </div>
          <div className="space-y-1">
            {uploadedFacilities.map((f) => (
              <div key={f.facility_code} className="flex items-center justify-between text-xs">
                <span className="text-slate-700 font-medium">{f.facility_name}</span>
                <span className="text-slate-400">
                  {f.line_count} line{f.line_count !== 1 ? 's' : ''} · {f.batch_count > 1 ? `${f.batch_count} batches` : f.batch_ref}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="bg-blue-50 border border-blue-100 rounded-xl p-3 text-xs text-blue-800 flex items-center justify-between gap-3">
        <div><strong>Expected columns:</strong> facility_code, sku_code, requested_qty (non-roll), no_of_rolls (roll materials), remarks (optional)</div>
        <button
          onClick={() => downloadCSV('indent_sample.csv', [
            ['facility_code', 'sku_code', 'requested_qty', 'no_of_rolls', 'remarks'],
            ['CC-BLR', 'LDPE-06', 500, '', 'Weekly stock'],
            ['CC-BLR', 'NTRLL-SFT', '', 40, ''],
            ['FC-BLR', 'BCRL-SML', '', 20, 'Urgent'],
          ])}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white rounded-lg font-medium whitespace-nowrap hover:bg-blue-700 transition-colors"
        >
          <Download size={13} /> Sample CSV
        </button>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">Indent Date <span className="text-red-500">*</span></label>
          <div className="relative">
            <Calendar size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input type="date" value={indentDate} onChange={(e) => setIndentDate(e.target.value)} className="w-full pl-9 pr-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <div className="text-xs text-slate-400 mt-1">This date applies to every row in the uploaded file.</div>
        </div>

        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">File (CSV or Excel) <span className="text-red-500">*</span></label>
          <label className="flex items-center gap-3 border-2 border-dashed border-slate-300 rounded-xl p-5 cursor-pointer hover:border-blue-400 transition-colors">
            <FileSpreadsheet size={28} className="text-slate-400 flex-shrink-0" />
            <div className="flex-1">
              <div className="text-sm font-medium text-slate-700">{file ? file.name : 'Click to choose a file'}</div>
              <div className="text-xs text-slate-400">.csv, .xlsx — max 10MB</div>
            </div>
            <input type="file" accept=".csv,.xlsx,.xls" className="hidden" onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </label>
        </div>

        {error && <div className="text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

        <button onClick={handleUpload} disabled={uploading} className="flex items-center gap-2 px-5 py-2.5 bg-blue-600 text-white rounded-lg font-medium disabled:opacity-60">
          <Upload size={16} /> {uploading ? 'Uploading...' : 'Upload Indent'}
        </button>
      </div>

      {result && (
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <div className="flex items-center gap-2 mb-3">
            {result.error_rows === 0 ? <CheckCircle2 size={18} className="text-green-500" /> : <AlertTriangle size={18} className="text-amber-500" />}
            <span className="font-semibold text-slate-900">{result.batch_ref}</span>
            <Badge tone={result.error_rows === 0 ? 'green' : 'amber'}>{result.status}</Badge>
            {result.error_rows === 0 && (
              <button
                onClick={async () => {
                  const r = await fetch(`${BASE_URL}/api/v1/indents/batches/${result.batch_ref}/download`, { headers: { Authorization: `Bearer ${token}` } });
                  const d = await r.json();
                  if (d.url) window.open(d.url, '_blank');
                }}
                className="ml-auto flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800"
                title="Download source file"
              >
                <Download size={13} /> Download
              </button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-3 text-sm mb-3">
            <div><div className="text-slate-400 text-xs">Total Rows</div><div className="font-bold text-slate-900">{result.total_rows}</div></div>
            <div><div className="text-slate-400 text-xs">Valid</div><div className="font-bold text-green-600">{result.valid_rows}</div></div>
            <div><div className="text-slate-400 text-xs">Errors</div><div className="font-bold text-red-600">{result.error_rows}</div></div>
          </div>
          {result.errors?.length > 0 && (
            <div className="border-t border-slate-100 pt-3 space-y-1">
              {result.errors.map((e, i) => (
                <div key={i} className="text-xs text-red-700 bg-red-50 rounded px-2 py-1.5">Row {e.row}: {e.error}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── PO UPLOAD ────────────────────────────────────────────────────────────────
function POUploadSection({ token }) {
  const [file, setFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  async function handleUpload() {
    setError('');
    if (!file) { setError('Please choose a file.'); return; }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`${BASE_URL}/api/v1/purchase-orders/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json();
      if (res.status === 422 && data.errors) { setResult(data); return; }
      if (!res.ok) throw new Error(data?.error?.message || 'Upload failed');
      setResult(data);
    } catch (e) { setError(e.message || 'Upload failed. Please try again.'); } finally { setUploading(false); }
  }

  return (
    <div className="space-y-4 max-w-2xl">
      <div>
        <h2 className="text-lg font-bold text-slate-900">Upload Purchase Orders</h2>
        <p className="text-sm text-slate-500">Bulk upload vendor POs for inward into the packaging material shop.</p>
      </div>

      <div className="bg-blue-50 border border-blue-100 rounded-xl p-3 text-xs text-blue-800 flex items-center justify-between gap-3">
        <div><strong>Expected columns:</strong> po_no, vendor_name, sku_code, pm_store_code, po_qty (non-roll; for butter paper enter kg — system converts to pcs), no_of_rolls (roll materials), unit_price, po_date, expected_delivery (optional)</div>
        <button data-tour="po-sample-csv"
          onClick={() => downloadCSV('purchase_orders_sample.csv', [
            ['po_no', 'vendor_name', 'sku_code', 'pm_store_code', 'po_qty', 'no_of_rolls', 'unit_price', 'po_date', 'expected_delivery'],
            ['PO-2026-0001', 'Shree Plastics Pvt Ltd', 'LDPE-06', 'CS-001', 2000, '', 2.50, '2026-07-01', '2026-07-10'],
            ['PO-2026-0002', 'Karnataka Packaging Co', 'NTRLL-SFT', 'CS-001', '', 10, 180.00, '2026-07-01', '2026-07-08'],
            ['PO-2026-0003', 'Tamil Nadu Ribbons Ltd', 'BCRL-SML', 'CS-001', '', 5, 95.00, '2026-07-02', ''],
          ])}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white rounded-lg font-medium whitespace-nowrap hover:bg-blue-700 transition-colors"
        >
          <Download size={13} /> Sample CSV
        </button>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">File (CSV or Excel) <span className="text-red-500">*</span></label>
          <label className="flex items-center gap-3 border-2 border-dashed border-slate-300 rounded-xl p-5 cursor-pointer hover:border-blue-400 transition-colors">
            <FileSpreadsheet size={28} className="text-slate-400 flex-shrink-0" />
            <div className="flex-1">
              <div className="text-sm font-medium text-slate-700">{file ? file.name : 'Click to choose a file'}</div>
              <div className="text-xs text-slate-400">.csv, .xlsx — max 10MB</div>
            </div>
            <input type="file" accept=".csv,.xlsx,.xls" className="hidden" onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </label>
        </div>

        <div className="text-xs text-slate-400 bg-slate-50 rounded-lg px-3 py-2">
          Vendor name is free text — it doesn't need to match a pre-existing vendor list.
        </div>

        {error && <div className="text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

        <button data-tour="po-upload-btn" onClick={handleUpload} disabled={uploading} className="flex items-center gap-2 px-5 py-2.5 bg-blue-600 text-white rounded-lg font-medium disabled:opacity-60">
          <Upload size={16} /> {uploading ? 'Uploading...' : 'Upload POs'}
        </button>
      </div>

      {result && (
        <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
          <div className="flex items-center gap-2">
            {result.error_rows === 0 ? <CheckCircle2 size={18} className="text-green-500" /> : <AlertTriangle size={18} className="text-amber-500" />}
            <span className="font-semibold text-slate-900">{result.batch_ref}</span>
            <Badge tone={result.error_rows === 0 ? 'green' : result.valid_rows === 0 ? 'red' : 'amber'}>{result.status}</Badge>
            {result.error_rows === 0 && (
              <button
                onClick={async () => {
                  const r = await fetch(`${BASE_URL}/api/v1/purchase-orders/batches/${result.batch_ref}/download`, { headers: { Authorization: `Bearer ${token}` } });
                  const d = await r.json();
                  if (d.url) window.open(d.url, '_blank');
                }}
                className="ml-auto flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800"
                title="Download source file"
              >
                <Download size={13} /> Download
              </button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-3 text-sm">
            <div><div className="text-slate-400 text-xs">Total Rows</div><div className="font-bold text-slate-900">{result.total_rows}</div></div>
            <div><div className="text-slate-400 text-xs">Valid</div><div className="font-bold text-green-600">{result.valid_rows}</div></div>
            <div><div className="text-slate-400 text-xs">Errors</div><div className="font-bold text-red-600">{result.error_rows}</div></div>
          </div>
          {result.errors?.length > 0 && (
            <div>
              <div className="text-xs font-medium text-slate-500 mb-1.5">Row errors</div>
              <div className="space-y-1 max-h-60 overflow-y-auto">
                {result.errors.map((e, i) => (
                  <div key={i} className="flex gap-2 text-xs bg-red-50 rounded-lg px-3 py-1.5">
                    <span className="font-medium text-red-700 whitespace-nowrap">Row {e.row}</span>
                    <span className="text-red-600">{e.error}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── PM STORE DASHBOARD ───────────────────────────────────────────────────────
function dashDispQty(row, baseQty) {
  const qty = Number(baseQty);
  if (row.meters_per_unit) return parseFloat((qty / Number(row.meters_per_unit)).toFixed(2));
  if (row.stickers_per_roll) return parseFloat((qty / Number(row.stickers_per_roll)).toFixed(2));
  if (row.pieces_per_kg) return parseFloat((qty / Number(row.pieces_per_kg)).toFixed(3));
  return qty;
}
function dashDispUnit(row) {
  return row.meters_per_unit ? 'rolls' : row.stickers_per_roll ? 'units' : row.pieces_per_kg ? 'Kg' : (row.unit ?? '');
}

// Click-to-sort table state: tracks which column + direction, sorts numerically when
// both sides parse as numbers, otherwise falls back to string comparison.
function useSortableRows(rows) {
  const [sortKey, setSortKey] = useState(null);
  const [sortDir, setSortDir] = useState('asc');
  const sorted = useMemo(() => {
    if (!sortKey) return rows;
    return [...rows].sort((a, b) => {
      const av = a[sortKey], bv = b[sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return -1;
      if (bv == null) return 1;
      const an = Number(av), bn = Number(bv);
      const cmp = (av !== '' && bv !== '' && !isNaN(an) && !isNaN(bn))
        ? an - bn
        : String(av).localeCompare(String(bv));
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [rows, sortKey, sortDir]);
  const toggleSort = (key) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir('asc'); }
  };
  return { sorted, sortKey, sortDir, toggleSort };
}

// Clickable, sortable <th> — pass the current { sortKey, sortDir, toggleSort } from useSortableRows.
function SortTh({ children, sortField, sortKey, sortDir, toggleSort, align = 'left', className = '' }) {
  const active = sortKey === sortField;
  return (
    <th
      onClick={() => toggleSort(sortField)}
      className={`px-4 py-2.5 cursor-pointer select-none hover:text-slate-700 ${align === 'right' ? 'text-right' : 'text-left'} ${className}`}
    >
      {children} <span className={active ? 'text-slate-700' : 'text-slate-300'}>{active ? (sortDir === 'asc' ? '▲' : '▼') : '↕'}</span>
    </th>
  );
}

function DashboardSection({ token }) {
  const [tab, setTab] = useState('indents');
  const [indents, setIndents] = useState([]);
  const [pos, setPos] = useState([]);
  const [lowStock, setLowStock] = useState([]);
  const [loading, setLoading] = useState(true);
  const poSort = useSortableRows(pos);

  useEffect(() => {
    if (!token) return;
    const hdrs = { Authorization: `Bearer ${token}` };
    setLoading(true);
    Promise.all([
      fetch(`${BASE_URL}/api/v1/dashboard/indents-to-process`, { headers: hdrs }).then((r) => r.json()),
      fetch(`${BASE_URL}/api/v1/dashboard/po-schedule`, { headers: hdrs }).then((r) => r.json()),
      fetch(`${BASE_URL}/api/v1/dashboard/low-stock-alerts`, { headers: hdrs }).then((r) => r.json()),
    ]).then(([i, p, l]) => {
      setIndents(i.data ?? []);
      setPos(p.data ?? []);
      setLowStock(l.data ?? []);
    }).catch(() => {}).finally(() => setLoading(false));
  }, [token]);

  const totalPendingIndentQty = useMemo(
    () => indents.reduce((a, r) => a + dashDispQty(r, r.pending_qty), 0).toFixed(2),
    [indents]
  );
  const totalPOIncoming = useMemo(
    () => pos.reduce((a, r) => a + dashDispQty(r, r.remaining_qty), 0).toFixed(2),
    [pos]
  );

  if (loading) return (
    <div className="flex items-center justify-center py-24 text-slate-400 gap-2">
      <RefreshCw size={18} className="animate-spin" /> Loading dashboard…
    </div>
  );

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-bold text-slate-900">PM Store Dashboard</h2>
        <p className="text-sm text-slate-500">Indents to process, scheduled POs, and low-stock alerts.</p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard icon={Box} label="Pending Indent Qty" value={totalPendingIndentQty} sub={`${indents.length} SKU lines`} tone="blue" />
        <StatCard icon={Truck} label="POs Scheduled" value={pos.length} sub={`${totalPOIncoming} units incoming`} tone="green" />
        <StatCard icon={AlertTriangle} label="Low Stock Alerts" value={lowStock.length} sub="below minimum" tone="red" />
        <StatCard icon={TrendingUp} label="Open SKUs Tracked" value={new Set(indents.map((r) => r.material_code)).size} sub="active materials" tone="amber" />
      </div>

      <div className="flex gap-1 bg-slate-100 rounded-lg p-1 w-fit">
        {[{ id: 'indents', label: 'Indents to Process' }, { id: 'pos', label: 'PO Schedule' }, { id: 'lowstock', label: 'Low Stock' }].map((t) => (
          <button key={t.id} onClick={() => setTab(t.id)} className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${tab === t.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'indents' && (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr><th className="text-left px-4 py-2.5">Facility</th><th className="text-left px-4 py-2.5">SKU</th><th className="text-right px-4 py-2.5">Requested</th><th className="text-right px-4 py-2.5">Issued</th><th className="text-right px-4 py-2.5">Pending</th><th className="text-right px-4 py-2.5">Lines</th></tr>
            </thead>
            <tbody>
              {indents.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-slate-400 text-sm">No pending indents</td></tr>}
              {indents.map((r, i) => (
                <tr key={i} className="border-t border-slate-100">
                  <td className="px-4 py-3 font-medium text-slate-800">{r.warehouse_name}</td>
                  <td className="px-4 py-3 text-slate-600">{r.material_code} <span className="text-slate-400">— {r.material_name}</span></td>
                  <td className="px-4 py-3 text-right text-slate-600">{dashDispQty(r, r.total_requested)} {dashDispUnit(r)}</td>
                  <td className="px-4 py-3 text-right text-slate-600">{dashDispQty(r, r.total_issued)} {dashDispUnit(r)}</td>
                  <td className="px-4 py-3 text-right font-bold text-amber-600">{dashDispQty(r, r.pending_qty)} {dashDispUnit(r)}</td>
                  <td className="px-4 py-3 text-right text-slate-400">{r.line_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'pos' && (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr>
                <SortTh sortField="po_no" {...poSort}>PO No</SortTh>
                <SortTh sortField="vendor_name" {...poSort}>Vendor</SortTh>
                <SortTh sortField="material_code" {...poSort}>SKU</SortTh>
                <SortTh sortField="po_qty" align="right" {...poSort}>PO Qty</SortTh>
                <SortTh sortField="remaining_qty" align="right" {...poSort}>Remaining</SortTh>
                <SortTh sortField="expected_delivery" {...poSort}>Expected</SortTh>
                <SortTh sortField="created_at" {...poSort}>Uploaded</SortTh>
                <SortTh sortField="status" {...poSort}>Status</SortTh>
              </tr>
            </thead>
            <tbody>
              {pos.length === 0 && <tr><td colSpan={8} className="px-4 py-6 text-center text-slate-400 text-sm">No open POs</td></tr>}
              {poSort.sorted.map((r, i) => (
                <tr key={i} className="border-t border-slate-100">
                  <td className="px-4 py-3 font-medium text-slate-800">{r.po_no}</td>
                  <td className="px-4 py-3 text-slate-600">{r.vendor_name}</td>
                  <td className="px-4 py-3 text-slate-600">{r.material_code}</td>
                  <td className="px-4 py-3 text-right text-slate-600">{dashDispQty(r, r.po_qty)} {dashDispUnit(r)}</td>
                  <td className="px-4 py-3 text-right font-bold text-blue-600">{dashDispQty(r, r.remaining_qty)} {dashDispUnit(r)}</td>
                  <td className="px-4 py-3 text-slate-600">{r.expected_delivery?.slice(0, 10) ?? '—'}</td>
                  <td className="px-4 py-3 text-slate-500 text-xs whitespace-nowrap">{r.created_at ? new Date(r.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—'}</td>
                  <td className="px-4 py-3"><Badge tone={r.status === 'OPEN' ? 'blue' : 'amber'}>{r.status.replace('_', ' ')}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'lowstock' && (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr><th className="text-left px-4 py-2.5">Facility</th><th className="text-left px-4 py-2.5">SKU</th><th className="text-right px-4 py-2.5">On Hand</th><th className="text-right px-4 py-2.5">Min Level</th><th className="text-right px-4 py-2.5">Deficit</th></tr>
            </thead>
            <tbody>
              {lowStock.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-400 text-sm">No low stock alerts</td></tr>}
              {lowStock.map((r, i) => {
                const onHandDisp = dashDispQty(r, r.on_hand_qty);
                const minQty = Number(r.min_qty);
                const unit = dashDispUnit(r);
                return (
                  <tr key={i} className="border-t border-slate-100">
                    <td className="px-4 py-3 font-medium text-slate-800">{r.warehouse_name} <Badge tone="gray">{r.warehouse_type}</Badge></td>
                    <td className="px-4 py-3 text-slate-600">{r.material_code} — {r.material_name}</td>
                    <td className="px-4 py-3 text-right font-bold text-red-600">{onHandDisp} {unit}</td>
                    <td className="px-4 py-3 text-right text-slate-600">{minQty} {unit}</td>
                    <td className="px-4 py-3 text-right text-red-500">-{parseFloat((minQty - onHandDisp).toFixed(2))} {unit}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── ADMIN PANEL ──────────────────────────────────────────────────────────────
const TERMINAL_PO = ['CANCELLED', 'CLOSED', 'FORCE_COMPLETED'];
const TERMINAL_ISSUE = ['CANCELLED', 'RECEIVED', 'FORCE_COMPLETED'];

function issueStatusLabel(si) {
  switch (si.status) {
    case 'DISPATCHED':         return 'Awaiting Receipt';
    case 'PARTIALLY_RECEIVED': return 'Partially Received';
    case 'RECEIVED':           return 'Fully Received';
    case 'FORCE_COMPLETED':    return Number(si.received_qty_sum) > 0 ? 'Closed at CC' : 'Closed — Not Received';
    case 'CANCELLED':          return 'Cancelled';
    default:                   return si.status.replace(/_/g, ' ');
  }
}
function issueStatusTone(si) {
  switch (si.status) {
    case 'DISPATCHED':         return 'blue';
    case 'PARTIALLY_RECEIVED': return 'amber';
    case 'RECEIVED':           return 'green';
    case 'FORCE_COMPLETED':    return Number(si.received_qty_sum) > 0 ? 'amber' : 'red';
    case 'CANCELLED':          return 'red';
    default:                   return 'gray';
  }
}

function AdminPanel({ token, tabOverride }) {
  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [dashboard, setDashboard] = useState(null);
  const [dashboardLoading, setDashboardLoading] = useState(true);
  const [dashboardError, setDashboardError] = useState('');

  const [tab, setTab] = useState('overview');
  const [poFilter, setPoFilter] = useState('active');
  const allPos = (overview?.purchase_orders ?? []).map((p) => ({ ...p, remaining_qty: p.remaining_qty ?? (p.po_qty - p.received_qty_cache) }));
  const pos = poFilter === 'active' ? allPos.filter(p => !TERMINAL_PO.includes(p.status)) : allPos;
  const poTableSort = useSortableRows(pos);

  useEffect(() => { if (tabOverride) setTab(tabOverride); }, [tabOverride]);

  const [auditRows, setAuditRows] = useState([]);
  const [auditPage, setAuditPage] = useState(1);
  const [auditHasMore, setAuditHasMore] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);

  const [reverseModal, setReverseModal] = useState(null); // { type, id, ref }

  const [stockFacilityFilter, setStockFacilityFilter] = useState('');
  const [stockSkuFilter, setStockSkuFilter] = useState('');
  const [reverseReason, setReverseReason] = useState('');
  const [reverseSubmitting, setReverseSubmitting] = useState(false);
  const [reverseError, setReverseError] = useState('');

  const [skuFile, setSkuFile] = useState(null);
  const [skuUploading, setSkuUploading] = useState(false);
  const [skuResult, setSkuResult] = useState(null);
  const [skuError, setSkuError] = useState('');

  const [priceFile, setPriceFile] = useState(null);
  const [priceUploading, setPriceUploading] = useState(false);
  const [priceResult, setPriceResult] = useState(null);
  const [priceError, setPriceError] = useState('');
  const [priceHistory, setPriceHistory] = useState([]);

  const [allMaterials, setAllMaterials] = useState([]);
  // '' = Global/Default price (today's behavior); a city name = that city's
  // effective (override-or-global) price, both for the materials list and
  // for scoping the next bulk price upload.
  const [priceCity, setPriceCity] = useState('');
  const [matForm, setMatForm] = useState({ name: '', category: '', unit: 'Pcs', master_price: '', meters_per_unit: '', stickers_per_roll: '', consumption_rate: '', pieces_per_kg: '' });
  const [matSaving, setMatSaving] = useState(false);
  const [matError, setMatError] = useState('');
  const [matSuccess, setMatSuccess] = useState('');

  const [scanCycle, setScanCycle] = useState(null); // { days, anchor_date }
  const [scanCycleFile, setScanCycleFile] = useState(null);
  const [scanCycleAnchorDate, setScanCycleAnchorDate] = useState('');
  const [scanCycleUploading, setScanCycleUploading] = useState(false);
  const [scanCycleError, setScanCycleError] = useState('');
  const [scanCycleResult, setScanCycleResult] = useState(null);

  const [consumptionRuns, setConsumptionRuns] = useState([]);
  const [consumptionLoading, setConsumptionLoading] = useState(false);
  const [runNowLoading, setRunNowLoading] = useState(false);
  const [runNowError, setRunNowError] = useState('');
  const [facilityWarehouses, setFacilityWarehouses] = useState([]);
  const [selectedFacilityIds, setSelectedFacilityIds] = useState(new Set());

  const [facilitiesList, setFacilitiesList] = useState([]);
  const [facilitiesLoading, setFacilitiesLoading] = useState(false);
  const [newBuForm, setNewBuForm] = useState({ code: '', name: '' });
  const [newBuSubmitting, setNewBuSubmitting] = useState(false);
  const [newBuError, setNewBuError] = useState('');
  const [facilityModal, setFacilityModal] = useState(null); // null = closed, {} = create, {id,...} = edit
  const [facilitySubmitting, setFacilitySubmitting] = useState(false);
  const [facilityError, setFacilityError] = useState('');
  const [facilityDropdownOpen, setFacilityDropdownOpen] = useState(false);
  const [progressOpen, setProgressOpen] = useState(false);
  const [runSummary, setRunSummary] = useState(null);
  const [elapsedSecs, setElapsedSecs] = useState(0);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [acceptLoading, setAcceptLoading] = useState(false);
  const [acceptError, setAcceptError] = useState('');

  const today = new Date().toISOString().slice(0, 10);
  const [chFrom, setChFrom] = useState(new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10));
  const [chTo, setChTo] = useState(today);
  const [chWarehouse, setChWarehouse] = useState('');
  const [chRows, setChRows] = useState([]);
  const [chLoading, setChLoading] = useState(false);
  const [chWarehouses, setChWarehouses] = useState([]);

  const thirtyDaysAgo = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
  const [issueRows, setIssueRows] = useState([]);
  const [issueLoading, setIssueLoading] = useState(false);
  const [issueFrom, setIssueFrom] = useState(thirtyDaysAgo);
  const [issueTo, setIssueTo] = useState(today);
  const [issueFacility, setIssueFacility] = useState('');
  const [issueWarehouses, setIssueWarehouses] = useState([]);

  const fetchIssues = useCallback(async () => {
    setIssueLoading(true);
    try {
      const params = new URLSearchParams();
      if (issueFrom) params.set('date_from', issueFrom);
      if (issueTo) params.set('date_to', issueTo);
      if (issueFacility) params.set('to_warehouse_id', issueFacility);
      const res = await fetch(`${BASE_URL}/api/v1/stock-issues?${params}`, { headers: hdrs });
      const data = await res.json();
      setIssueRows(data.data ?? []);
    } catch (_) {}
    finally { setIssueLoading(false); }
  }, [issueFrom, issueTo, issueFacility, token]);

  useEffect(() => {
    if (tab !== 'issues') return;
    fetchIssues();
    if (issueWarehouses.length === 0) {
      fetch(`${BASE_URL}/api/v1/warehouses`, { headers: hdrs })
        .then((r) => r.json())
        .then((d) => setIssueWarehouses((d.data ?? d).filter((w) => w.type !== 'PM_STORE').sort((a, b) => a.name.localeCompare(b.name))))
        .catch(() => {});
    }
  }, [tab]);

  const [transitRows, setTransitRows] = useState([]);
  const [transitLoading, setTransitLoading] = useState(false);
  const [transitFrom, setTransitFrom] = useState(thirtyDaysAgo);
  const [transitTo, setTransitTo] = useState(today);
  const [transitFacility, setTransitFacility] = useState('');
  const [transitWarehouses, setTransitWarehouses] = useState([]);

  const fetchTransitDiff = useCallback(async () => {
    setTransitLoading(true);
    try {
      const params = new URLSearchParams();
      if (transitFrom) params.set('date_from', transitFrom);
      if (transitTo) params.set('date_to', transitTo);
      if (transitFacility) params.set('to_warehouse_id', transitFacility);
      const res = await fetch(`${BASE_URL}/api/v1/admin/transit-differences?${params}`, { headers: hdrs });
      const data = await res.json();
      setTransitRows(data.data ?? []);
    } catch (_) {}
    finally { setTransitLoading(false); }
  }, [transitFrom, transitTo, transitFacility, token]);

  useEffect(() => {
    if (tab !== 'transit-diff') return;
    fetchTransitDiff();
    if (transitWarehouses.length === 0) {
      fetch(`${BASE_URL}/api/v1/warehouses`, { headers: hdrs })
        .then((r) => r.json())
        .then((d) => setTransitWarehouses((d.data ?? d).filter((w) => w.type !== 'PM_STORE').sort((a, b) => a.name.localeCompare(b.name))))
        .catch(() => {});
    }
  }, [tab]);

  const [mslWarehouses, setMslWarehouses] = useState([]);
  const [mslMaterials, setMslMaterials] = useState([]);
  const [mslLevels, setMslLevels] = useState({});
  const [mslEdits, setMslEdits] = useState({});
  const [mslLoading, setMslLoading] = useState(false);
  const [mslSaving, setMslSaving] = useState(false);
  const [mslSaved, setMslSaved] = useState(false);
  const [mslFilter, setMslFilter] = useState('ALL');
  const [mslError, setMslError] = useState('');

  const [usersList, setUsersList] = useState([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [resetModal, setResetModal] = useState(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirm, setResetConfirm] = useState('');
  const [resetSubmitting, setResetSubmitting] = useState(false);
  const [resetError, setResetError] = useState('');

  const [pmStoreWarehouses, setPmStoreWarehouses] = useState([]);
  const [businessUnits, setBusinessUnits] = useState([]);
  const [inviteForm, setInviteForm] = useState({ email: '', role: 'PM_STORE_EXEC', warehouse_ids: [], business_unit_ids: [] });
  const [inviteSubmitting, setInviteSubmitting] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [inviteSuccess, setInviteSuccess] = useState('');
  const [editUserModal, setEditUserModal] = useState(null); // { id, role, warehouse_ids, business_unit_ids, is_active }
  const [editUserSubmitting, setEditUserSubmitting] = useState(false);
  const [editUserError, setEditUserError] = useState('');

  const hdrs = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const fetchOverview = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/overview`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed to load overview');
      setOverview(data);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  const fetchDashboard = useCallback(async () => {
    setDashboardLoading(true); setDashboardError('');
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/dashboard-overview`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed to load dashboard');
      setDashboard(data);
    } catch (e) {
      setDashboardError(e.message);
    } finally {
      setDashboardLoading(false);
    }
  }, [token]);

  const fetchAuditLog = useCallback(async (page) => {
    setAuditLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/audit-log?page=${page}&page_size=20`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed');
      setAuditRows(data.data ?? []);
      setAuditHasMore((data.data ?? []).length === 20);
      setAuditPage(page);
    } catch { /* silently fail — table stays empty */ }
    finally { setAuditLoading(false); }
  }, [token]);

  const fetchConsumptionRuns = useCallback(async () => {
    setConsumptionLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/consumption/runs`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed');
      setConsumptionRuns(data.data ?? []);
    } catch { /* silent */ }
    finally { setConsumptionLoading(false); }
  }, [token]);

  async function fetchMaterials(city = priceCity) {
    try {
      const qs = city ? `?city=${encodeURIComponent(city)}` : '';
      const res = await fetch(`${BASE_URL}/api/v1/materials${qs}`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed');
      setAllMaterials(data.data ?? []);
    } catch { /* silent */ }
  }

  async function saveMaterial() {
    setMatSaving(true); setMatError(''); setMatSuccess('');
    try {
      const body = { ...matForm };
      ['master_price', 'meters_per_unit', 'stickers_per_roll', 'consumption_rate', 'pieces_per_kg'].forEach((k) => { if (!body[k]) delete body[k]; });
      const res = await fetch(`${BASE_URL}/api/v1/materials`, { method: 'POST', headers: { ...hdrs, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed');
      setMatSuccess(`Added — SKU code assigned: ${data.data.code}`);
      setMatForm({ name: '', category: '', unit: 'Pcs', master_price: '', meters_per_unit: '', stickers_per_roll: '', consumption_rate: '', pieces_per_kg: '' });
      fetchMaterials();
    } catch (e) { setMatError(e.message); }
    finally { setMatSaving(false); }
  }

  async function uploadSkuMaster() {
    if (!skuFile) { setSkuError('Select a file first.'); return; }
    setSkuUploading(true); setSkuError(''); setSkuResult(null);
    try {
      const fd = new FormData();
      fd.append('file', skuFile);
      const res = await fetch(`${BASE_URL}/api/v1/sku-packaging-master/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const raw = await res.text();
      let data;
      try { data = JSON.parse(raw); } catch {
        throw new Error(res.ok
          ? 'Upload may still be processing — check SKU Master after a moment before re-uploading.'
          : `Upload failed (server returned a non-JSON response, HTTP ${res.status}). Try again — if it repeats, the file may be too large.`);
      }
      if (!res.ok) throw new Error(data?.error?.message || 'Upload failed');
      setSkuResult(data);
    } catch (e) { setSkuError(e.message); }
    finally { setSkuUploading(false); }
  }

  async function fetchPriceHistory() {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/materials/price-history`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed');
      setPriceHistory(data.data ?? []);
    } catch { /* silent */ }
  }

  async function uploadPrices() {
    if (!priceFile) { setPriceError('Select a file first.'); return; }
    setPriceUploading(true); setPriceError(''); setPriceResult(null);
    try {
      const fd = new FormData();
      fd.append('file', priceFile);
      const res = await fetch(`${BASE_URL}/api/v1/materials/price-upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Upload failed');
      setPriceResult(data);
      fetchMaterials();
      fetchPriceHistory();
    } catch (e) { setPriceError(e.message); }
    finally { setPriceUploading(false); }
  }

  async function fetchScanCycle() {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/pmconfig/scan-cycle`, { headers: hdrs });
      const data = await res.json();
      if (res.ok) setScanCycle(data);
    } catch { /* silent */ }
  }

  async function uploadScanCycle() {
    if (!scanCycleFile) { setScanCycleError('Select a file first.'); return; }
    if (!scanCycleAnchorDate) { setScanCycleError('Pick an anchor date (treated as "Day 1").'); return; }
    setScanCycleUploading(true); setScanCycleError(''); setScanCycleResult(null);
    try {
      const fd = new FormData();
      fd.append('file', scanCycleFile);
      fd.append('anchor_date', scanCycleAnchorDate);
      const res = await fetch(`${BASE_URL}/api/v1/admin/pmconfig/scan-cycle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Upload failed');
      setScanCycleResult(data);
      fetchScanCycle();
    } catch (e) { setScanCycleError(e.message); }
    finally { setScanCycleUploading(false); }
  }

  async function fetchFacilityWarehouses() {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/warehouses`, { headers: hdrs });
      const data = await res.json();
      setFacilityWarehouses((data.data ?? []).filter((w) => w.warehouse_type !== 'PM_STORE'));
    } catch { /* silent */ }
  }

  const fetchBusinessUnits = useCallback(async () => {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/business-units`, { headers: hdrs });
      const data = await res.json();
      if (res.ok) setBusinessUnits((data.data ?? []).map((b) => ({ ...b, id: Number(b.id) })));
    } catch { /* silent */ }
  }, [token]);

  const fetchFacilitiesList = useCallback(async () => {
    setFacilitiesLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/facilities`, { headers: hdrs });
      const data = await res.json();
      if (res.ok) setFacilitiesList(data.data ?? []);
    } catch { /* silent */ }
    finally { setFacilitiesLoading(false); }
  }, [token]);

  async function submitNewBu() {
    setNewBuError('');
    if (!newBuForm.code.trim() || !newBuForm.name.trim()) { setNewBuError('Code and name are required.'); return; }
    setNewBuSubmitting(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/business-units`, {
        method: 'POST', headers: hdrs, body: JSON.stringify(newBuForm),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed to create business unit');
      setNewBuForm({ code: '', name: '' });
      fetchBusinessUnits();
    } catch (e) { setNewBuError(e.message); }
    finally { setNewBuSubmitting(false); }
  }

  async function submitFacility() {
    if (!facilityModal) return;
    setFacilityError('');
    const { id, code, name, city, warehouse_type, business_unit_id, approver_user_id } = facilityModal;
    if (!code?.trim() || !name?.trim() || !city?.trim() || !business_unit_id) {
      setFacilityError('Code, name, city, and business unit are required.'); return;
    }
    setFacilitySubmitting(true);
    try {
      const url = id ? `${BASE_URL}/api/v1/admin/facilities/${id}` : `${BASE_URL}/api/v1/admin/facilities`;
      const body = id
        ? { name, city, warehouse_type, business_unit_id, approver_user_id: approver_user_id || null }
        : { code, name, city, warehouse_type, business_unit_id, approver_user_id: approver_user_id || undefined };
      const res = await fetch(url, { method: id ? 'PATCH' : 'POST', headers: hdrs, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed to save facility');
      setFacilityModal(null);
      fetchFacilitiesList();
      fetchFacilityWarehouses();
      fetchPmStoreWarehouses();
    } catch (e) { setFacilityError(e.message); }
    finally { setFacilitySubmitting(false); }
  }

  async function toggleFacilityActive(f) {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/facilities/${f.id}`, {
        method: 'PATCH', headers: hdrs, body: JSON.stringify({ is_active: !f.is_active }),
      });
      if (res.ok) fetchFacilitiesList();
    } catch { /* silent */ }
  }

  async function triggerRunNow() {
    if (!selectedFacilityIds.size) return;
    setRunNowLoading(true);
    setRunNowError('');
    try {
      const warehouseIds = [...selectedFacilityIds].map(Number);
      const res = await fetch(`${BASE_URL}/api/v1/admin/consumption/run-now`, { method: 'POST', headers: hdrs, body: JSON.stringify({ warehouseIds }) });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(`${res.status} — ${body?.error?.message || 'Server error'}`);
      }
      setRunSummary(null);
      setProgressOpen(true);
    } catch (e) {
      setRunNowError(e.message);
    }
    finally { setRunNowLoading(false); }
  }

  function openReview(runId) {
    setAcceptError('');
    setRunSummary(null);
    setProgressOpen(true);
    fetchRunSummary(runId);
  }

  async function fetchRunSummary(runId) {
    setSummaryLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/consumption/runs/${runId}/summary`, { headers: hdrs });
      const data = await res.json();
      setRunSummary(data);
    } catch { /* silent */ }
    finally { setSummaryLoading(false); }
  }

  async function acceptRun(runId) {
    setAcceptLoading(true);
    setAcceptError('');
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/consumption/runs/${runId}/accept`, { method: 'POST', headers: hdrs });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || `Server error ${res.status}`);
      }
      setProgressOpen(false);
      setRunSummary(null);
      fetchConsumptionRuns();
    } catch (e) {
      setAcceptError(e.message);
    } finally { setAcceptLoading(false); }
  }

  async function cancelRun(runId) {
    try {
      await fetch(`${BASE_URL}/api/v1/admin/consumption/runs/${runId}/cancel`, { method: 'POST', headers: hdrs });
      setProgressOpen(false);
      setRunSummary(null);
      fetchConsumptionRuns();
    } catch { /* silent */ }
  }

  function toggleFacility(id) {
    setSelectedFacilityIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  function toggleAllFacilities() {
    if (selectedFacilityIds.size === facilityWarehouses.length) {
      setSelectedFacilityIds(new Set());
    } else {
      setSelectedFacilityIds(new Set(facilityWarehouses.map((w) => w.id)));
    }
  }

  async function fetchConsumptionHistory() {
    setChLoading(true);
    try {
      const params = new URLSearchParams({ from: chFrom, to: chTo });
      if (chWarehouse) params.set('warehouse_id', chWarehouse);
      const res = await fetch(`${BASE_URL}/api/v1/consumption/history?${params}`, { headers: hdrs });
      const data = await res.json();
      setChRows(data.data ?? []);
    } catch { /* silent */ }
    finally { setChLoading(false); }
  }

  async function fetchMinStockLevels() {
    setMslLoading(true); setMslError('');
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/min-stock-levels`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed');
      setMslWarehouses(data.warehouses ?? []);
      setMslMaterials(data.materials ?? []);
      setMslLevels(data.levels ?? {});
      setMslEdits({});
    } catch (e) { setMslError(e.message); }
    finally { setMslLoading(false); }
  }

  const fetchUsers = useCallback(async () => {
    setUsersLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/users`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed');
      setUsersList(data.users ?? []);
    } catch { /* silent */ }
    finally { setUsersLoading(false); }
  }, [token]);

  const fetchPmStoreWarehouses = useCallback(async () => {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/warehouses`, { headers: hdrs });
      const data = await res.json();
      if (res.ok) setPmStoreWarehouses((data.data ?? []).filter((w) => w.warehouse_type === 'PM_STORE').map((w) => ({ ...w, id: Number(w.id) })));
    } catch { /* silent */ }
  }, [token]);

  async function submitInvite() {
    setInviteError(''); setInviteSuccess('');
    if (!inviteForm.email.trim()) { setInviteError('Email is required.'); return; }
    if (inviteForm.role === 'PM_STORE_EXEC' && inviteForm.warehouse_ids.length === 0) {
      setInviteError('Select at least one PM Store facility.'); return;
    }
    if (['CC_EXEC', 'FC_EXEC'].includes(inviteForm.role) && inviteForm.warehouse_ids.length === 0) {
      setInviteError('Select at least one facility.'); return;
    }
    if (inviteForm.role !== 'ADMIN' && inviteForm.business_unit_ids.length === 0) {
      setInviteError('Select at least one Business Unit.'); return;
    }
    setInviteSubmitting(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/users`, {
        method: 'POST', headers: hdrs,
        body: JSON.stringify({
          email: inviteForm.email.trim(),
          role: inviteForm.role,
          warehouse_ids: ['PM_STORE_EXEC', 'CC_EXEC', 'FC_EXEC'].includes(inviteForm.role) ? inviteForm.warehouse_ids : [],
          business_unit_ids: inviteForm.business_unit_ids,
          auth_provider: 'GOOGLE',
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Invite failed');
      setInviteSuccess(`Invited ${data.user.email} — they'll get an email with sign-in instructions, and can sign in with Google at this URL any time.`);
      setInviteForm({ email: '', role: 'PM_STORE_EXEC', warehouse_ids: [], business_unit_ids: [] });
      fetchUsers();
    } catch (e) {
      setInviteError(e.message);
    } finally {
      setInviteSubmitting(false);
    }
  }

  async function submitEditUser() {
    if (!editUserModal) return;
    setEditUserError('');
    if (editUserModal.role === 'PM_STORE_EXEC' && editUserModal.warehouse_ids.length === 0) {
      setEditUserError('Select at least one PM Store facility.'); return;
    }
    if (['CC_EXEC', 'FC_EXEC'].includes(editUserModal.role) && editUserModal.warehouse_ids.length === 0) {
      setEditUserError('Select at least one facility.'); return;
    }
    if (editUserModal.role !== 'ADMIN' && editUserModal.business_unit_ids.length === 0) {
      setEditUserError('Select at least one Business Unit.'); return;
    }
    setEditUserSubmitting(true);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/users/${editUserModal.id}`, {
        method: 'PATCH', headers: hdrs,
        body: JSON.stringify({ role: editUserModal.role, warehouse_ids: editUserModal.warehouse_ids, business_unit_ids: editUserModal.business_unit_ids, is_active: editUserModal.is_active }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Update failed');
      setEditUserModal(null);
      fetchUsers();
    } catch (e) {
      setEditUserError(e.message);
    } finally {
      setEditUserSubmitting(false);
    }
  }

  async function toggleUserActive(u) {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/users/${u.id}`, {
        method: 'PATCH', headers: hdrs,
        body: JSON.stringify({ is_active: !u.is_active }),
      });
      if (res.ok) fetchUsers();
    } catch { /* silent */ }
  }

  async function submitResetPassword() {
    if (!resetPassword) { setResetError('New password is required.'); return; }
    if (resetPassword.length < 8) { setResetError('Password must be at least 8 characters.'); return; }
    if (resetPassword !== resetConfirm) { setResetError('Passwords do not match.'); return; }
    setResetSubmitting(true); setResetError('');
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/users/${resetModal.id}/reset-password`, {
        method: 'PUT', headers: hdrs,
        body: JSON.stringify({ newPassword: resetPassword }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Reset failed');
      setResetModal(null); setResetPassword(''); setResetConfirm('');
    } catch (e) {
      setResetError(e.message);
    } finally {
      setResetSubmitting(false);
    }
  }

  async function saveMinStockLevels() {
    const updates = Object.entries(mslEdits).map(([key, min_qty]) => {
      const [warehouse_id, material_id] = key.split(':');
      return { warehouse_id: Number(warehouse_id), material_id: Number(material_id), min_qty: Number(min_qty) };
    });
    if (!updates.length) return;
    setMslSaving(true); setMslError(''); setMslSaved(false);
    try {
      const res = await fetch(`${BASE_URL}/api/v1/admin/min-stock-levels`, {
        method: 'PUT', headers: hdrs, body: JSON.stringify({ updates }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Save failed');
      setMslLevels((prev) => { const next = { ...prev }; updates.forEach((u) => { next[`${u.warehouse_id}:${u.material_id}`] = u.min_qty; }); return next; });
      setMslEdits({});
      setMslSaved(true);
      setTimeout(() => setMslSaved(false), 3000);
    } catch (e) { setMslError(e.message); }
    finally { setMslSaving(false); }
  }

  useEffect(() => { fetchOverview(); }, [fetchOverview]);
  useEffect(() => { if (tab === 'overview') fetchDashboard(); }, [tab, fetchDashboard]);
  useEffect(() => { if (tab === 'audit') fetchAuditLog(1); }, [tab, fetchAuditLog]);
  useEffect(() => { if (tab === 'materials') { fetchMaterials(); fetchPriceHistory(); fetchPmStoreWarehouses(); fetchScanCycle(); } }, [tab]);
  useEffect(() => { if (tab === 'consumption') { fetchConsumptionRuns(); fetchFacilityWarehouses(); } }, [tab, fetchConsumptionRuns]);

  // Poll while progress modal is open; when run reaches PENDING_REVIEW, fetch summary
  useEffect(() => {
    if (!progressOpen) return;
    const iv = setInterval(async () => {
      await fetchConsumptionRuns();
    }, 3000);
    return () => clearInterval(iv);
  }, [progressOpen, fetchConsumptionRuns]);

  // Elapsed time counter — ticks every second while a run is RUNNING
  useEffect(() => {
    const activeRun = consumptionRuns.find((r) => r.status === 'RUNNING');
    if (!progressOpen || !activeRun) { setElapsedSecs(0); return; }
    const start = activeRun.created_at ? new Date(activeRun.created_at) : new Date();
    setElapsedSecs(Math.floor((Date.now() - start) / 1000));
    const iv = setInterval(() => setElapsedSecs(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(iv);
  }, [progressOpen, consumptionRuns]);

  // When runs list updates and we have an active progress modal, check for PENDING_REVIEW
  useEffect(() => {
    if (!progressOpen) return;
    const active = consumptionRuns.find((r) => r.status === 'PENDING_REVIEW' || r.status === 'RUNNING');
    if (active?.status === 'PENDING_REVIEW' && !runSummary && !summaryLoading) {
      fetchRunSummary(active.id);
    }
  }, [consumptionRuns, progressOpen, runSummary, summaryLoading]);
  useEffect(() => { if (tab === 'msl') fetchMinStockLevels(); }, [tab]);
  useEffect(() => {
    if (tab !== 'cons-history') return;
    fetchConsumptionHistory();
    // Load warehouse list for filter dropdown (reuse facilityWarehouses if already loaded)
    if (chWarehouses.length === 0) {
      fetch(`${BASE_URL}/api/v1/warehouses`, { headers: hdrs })
        .then((r) => r.json())
        .then((d) => setChWarehouses(d.data ?? []))
        .catch(() => {});
    }
  }, [tab]);
  useEffect(() => { if (tab === 'users') { fetchUsers(); fetchPmStoreWarehouses(); fetchFacilityWarehouses(); fetchBusinessUnits(); } }, [tab, fetchUsers, fetchPmStoreWarehouses]);
  useEffect(() => { if (tab === 'facilities') { fetchFacilitiesList(); fetchBusinessUnits(); fetchUsers(); } }, [tab, fetchFacilitiesList, fetchBusinessUnits, fetchUsers]);

  async function submitReverse() {
    if (!reverseReason.trim()) { setReverseError('Reason is required.'); return; }
    setReverseSubmitting(true); setReverseError('');
    try {
      const action = reverseModal.action || 'cancel';
      const res = await fetch(`${BASE_URL}/api/v1/admin/${reverseModal.type}/${reverseModal.id}/${action}`, {
        method: 'POST', headers: hdrs,
        body: JSON.stringify({ reason: reverseReason.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Action failed');
      setReverseModal(null); setReverseReason('');
      await fetchOverview();
    } catch (e) {
      setReverseError(e.message);
    } finally {
      setReverseSubmitting(false);
    }
  }

  function openCancel(type, id, ref) {
    setReverseModal({ type, id, ref, action: 'cancel' });
    setReverseReason(''); setReverseError('');
  }

  function openReverseForceComplete(type, id, ref) {
    setReverseModal({ type, id, ref, action: 'reverse-force-complete' });
    setReverseReason(''); setReverseError('');
  }

  const TABS = [
    { id: 'overview', label: 'Overview' },
    { id: 'pos', label: 'Purchase Orders' },
    { id: 'dicePending', label: 'DICE Pending' },
    { id: 'adhocGrnApprovals', label: 'Adhoc GRN Approvals' },
    { id: 'issues', label: 'Stock Issues' },
    { id: 'transit-diff', label: 'Transit Difference' },
    { id: 'stock', label: 'Current Stock' },
    { id: 'audit', label: 'Audit Log' },
    { id: 'materials', label: 'Materials' },
    { id: 'sku', label: 'SKU Master' },
    { id: 'consumption', label: 'Consumption Runs' },
    { id: 'cons-history', label: 'Consumption History' },
    { id: 'msl', label: 'Min Stock Levels' },
    { id: 'users', label: 'Users' },
    { id: 'facilities', label: 'Facilities' },
  ];

  if (loading) return (
    <div className="flex items-center justify-center py-24 text-slate-400 gap-2">
      <RefreshCw size={18} className="animate-spin" /> Loading overview…
    </div>
  );

  if (error) return (
    <div className="max-w-xl">
      <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-xl px-4 py-3">
        <AlertTriangle size={16} className="mt-0.5 flex-shrink-0" />
        <div className="flex-1">{error}</div>
        <button onClick={fetchOverview} className="text-red-600 font-medium hover:underline">Retry</button>
      </div>
    </div>
  );

  const issues = overview?.stock_issues ?? [];
  const stock = overview?.current_stock ?? [];
  const lowStock = overview?.low_stock_alerts ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-bold text-slate-900">Admin Panel</h2>
          <p className="text-sm text-slate-500">{pos.length} POs · {issues.length} issues · {lowStock.length} low-stock alerts</p>
        </div>
        <button data-tour="admin-refresh" onClick={fetchOverview} className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700">
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      <div data-tour="admin-tabs" className="flex gap-1 bg-slate-100 rounded-lg p-1 w-fit flex-wrap">
        {TABS.map((t) => (
          <button key={t.id} onClick={() => setTab(t.id)}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${tab === t.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <AdminDashboard dashboard={dashboard} loading={dashboardLoading} error={dashboardError} onRefresh={fetchDashboard} setTab={setTab} />
      )}

      {tab === 'pos' && (
        <div className="space-y-3">
        <div data-tour="po-filter" className="flex gap-1 bg-slate-100 rounded-lg p-1 w-fit">
          {[['active', 'Active'], ['all', 'All']].map(([val, label]) => (
            <button key={val} onClick={() => setPoFilter(val)}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${poFilter === val ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>
              {label}{val === 'active' ? ` (${allPos.filter(p => !TERMINAL_PO.includes(p.status)).length})` : ` (${allPos.length})`}
            </button>
          ))}
        </div>
        <div data-tour="po-table" className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
          <table className="w-full text-sm min-w-[700px]">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr>
                <SortTh sortField="po_no" {...poTableSort}>PO No</SortTh>
                <SortTh sortField="vendor_name" {...poTableSort}>Vendor</SortTh>
                <SortTh sortField="material_code" {...poTableSort}>SKU</SortTh>
                <SortTh sortField="po_qty" align="right" {...poTableSort}>PO Qty</SortTh>
                <SortTh sortField="remaining_qty" align="right" {...poTableSort}>Remaining</SortTh>
                <SortTh sortField="created_at" {...poTableSort}>Uploaded</SortTh>
                <SortTh sortField="status" {...poTableSort}>Status</SortTh>
                <th className="px-4 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {pos.length === 0 && <tr><td colSpan={8} className="px-4 py-8 text-center text-slate-400">No purchase orders</td></tr>}
              {poTableSort.sorted.map((po) => (
                <tr key={po.id} className="border-t border-slate-100 hover:bg-slate-50">
                  <td className="px-4 py-3 font-medium text-slate-800">{po.po_no}</td>
                  <td className="px-4 py-3 text-slate-600 max-w-[160px] truncate">{po.vendor_name}</td>
                  <td className="px-4 py-3 text-slate-600">{po.material_code}</td>
                  <td className="px-4 py-3 text-right text-slate-600">{dashDispQty(po, po.po_qty)} {dashDispUnit(po)}</td>
                  <td className="px-4 py-3 text-right font-bold text-blue-600">{dashDispQty(po, po.remaining_qty)} {dashDispUnit(po)}</td>
                  <td className="px-4 py-3 text-slate-500 text-xs whitespace-nowrap">{po.created_at ? new Date(po.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—'}</td>
                  <td className="px-4 py-3"><Badge tone={po.status === 'OPEN' ? 'blue' : po.status === 'CANCELLED' ? 'red' : po.status === 'CLOSED' ? 'green' : 'gray'}>{po.status.replace(/_/g, ' ')}</Badge></td>
                  <td className="px-4 py-3 text-right space-x-1.5 whitespace-nowrap">
                    {!TERMINAL_PO.includes(po.status) && (
                      <button onClick={() => openCancel('purchase-orders', po.id, po.po_no)}
                        className="text-xs px-2 py-1 rounded-md bg-red-50 text-red-600 hover:bg-red-100 font-medium">Cancel</button>
                    )}
                    {po.status === 'FORCE_COMPLETED' && (
                      <button onClick={() => openReverseForceComplete('purchase-orders', po.id, po.po_no)}
                        className="text-xs px-2 py-1 rounded-md bg-amber-50 text-amber-700 hover:bg-amber-100 font-medium">Reverse Force Complete</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </div>
      )}

      {tab === 'dicePending' && <DicePendingSection token={token} />}
      {tab === 'adhocGrnApprovals' && <AdhocGrnApprovalsSection token={token} />}

      {tab === 'issues' && (
        <div className="space-y-3">
          {/* Filters */}
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">From</label>
              <input type="date" value={issueFrom} onChange={(e) => setIssueFrom(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">To</label>
              <input type="date" value={issueTo} onChange={(e) => setIssueTo(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">Facility</label>
              <select value={issueFacility} onChange={(e) => setIssueFacility(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                <option value="">All Facilities</option>
                {issueWarehouses.map((w) => (
                  <option key={w.id} value={w.id}>{w.name} ({w.code})</option>
                ))}
              </select>
            </div>
            <button onClick={fetchIssues} disabled={issueLoading}
              className="flex items-center gap-1.5 px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-60">
              <RefreshCw size={14} className={issueLoading ? 'animate-spin' : ''} /> Apply
            </button>
            <button
              onClick={() => downloadCSV(
                `stock-issues-${issueFrom}-to-${issueTo}.csv`,
                [
                  ['Issue Ref', 'Material Code', 'Material Name', 'From Facility', 'To Facility', 'Indent Qty', 'Issued Qty', 'Received Qty', 'Unit', 'Issue Date', 'Vehicle No', 'Status', 'Indent Ref'],
                  ...issueRows.map((si) => [si.issue_ref, si.material_code, si.material_name, si.from_warehouse_name, si.to_warehouse_name, si.requested_qty != null ? dashDispQty(si, si.requested_qty) : '', dashDispQty(si, si.issued_qty), Number(si.received_qty_sum) > 0 ? dashDispQty(si, si.received_qty_sum) : '', dashDispUnit(si), si.issue_date, si.vehicle_no ?? '', issueStatusLabel(si), si.indent_ref]),
                ]
              )}
              disabled={issueRows.length === 0}
              className="flex items-center gap-1.5 px-4 py-2 bg-slate-100 text-slate-700 rounded-lg text-sm font-medium hover:bg-slate-200 disabled:opacity-40">
              <Download size={14} /> Export CSV
            </button>
          </div>

          {/* Table */}
          <div data-tour="issues-table" className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full text-sm min-w-[760px]">
              <thead className="bg-slate-50 text-slate-500 text-xs">
                <tr>
                  <th className="text-left px-4 py-2.5">Issue Ref</th>
                  <th className="text-left px-4 py-2.5">SKU</th>
                  <th className="text-left px-4 py-2.5">From → To</th>
                  <th className="text-right px-4 py-2.5">Indent Qty</th>
                  <th className="text-right px-4 py-2.5">Issued Qty</th>
                  <th className="text-right px-4 py-2.5">Received Qty</th>
                  <th className="text-left px-4 py-2.5">Date</th>
                  <th className="text-left px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5"></th>
                </tr>
              </thead>
              <tbody>
                {issueLoading && <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</td></tr>}
                {!issueLoading && issueRows.length === 0 && <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400">No stock issues found for the selected filters.</td></tr>}
                {!issueLoading && issueRows.map((si) => (
                  <tr key={si.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-3 font-medium text-slate-800">{si.issue_ref}</td>
                    <td className="px-4 py-3 text-slate-600">{si.material_code}</td>
                    <td className="px-4 py-3 text-slate-500 text-xs">{si.from_warehouse_name} → {si.to_warehouse_name}</td>
                    <td className="px-4 py-3 text-right text-slate-500">
                      {si.requested_qty != null ? `${dashDispQty(si, si.requested_qty)} ${dashDispUnit(si)}` : '—'}
                    </td>
                    <td className="px-4 py-3 text-right font-bold text-slate-800">
                      {dashDispQty(si, si.issued_qty)} {dashDispUnit(si)}
                    </td>
                    <td className="px-4 py-3 text-right text-slate-600">
                      {Number(si.received_qty_sum) > 0 ? `${dashDispQty(si, si.received_qty_sum)} ${dashDispUnit(si)}` : '—'}
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      {si.issue_date?.slice(0, 10)}
                      {si.created_at && (
                        <div className="text-xs text-slate-400">
                          {new Date(si.created_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}
                        </div>
                      )}
                      {si.dispatched_by_name && (
                        <div className="text-xs text-slate-400">by {si.dispatched_by_name}</div>
                      )}
                    </td>
                    <td className="px-4 py-3"><Badge tone={issueStatusTone(si)}>{issueStatusLabel(si)}</Badge></td>
                    <td className="px-4 py-3 text-right">
                      {!TERMINAL_ISSUE.includes(si.status) && (
                        <button onClick={() => openCancel('stock-issues', si.id, si.issue_ref)}
                          className="text-xs px-2 py-1 rounded-md bg-red-50 text-red-600 hover:bg-red-100 font-medium">Cancel</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-400 text-right">{issueRows.length} record{issueRows.length !== 1 ? 's' : ''}</p>
        </div>
      )}

      {tab === 'transit-diff' && (
        <div className="space-y-3">
          {/* Filters */}
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">From</label>
              <input type="date" value={transitFrom} onChange={(e) => setTransitFrom(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">To</label>
              <input type="date" value={transitTo} onChange={(e) => setTransitTo(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">Facility</label>
              <select value={transitFacility} onChange={(e) => setTransitFacility(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                <option value="">All Facilities</option>
                {transitWarehouses.map((w) => (
                  <option key={w.id} value={w.id}>{w.name} ({w.code})</option>
                ))}
              </select>
            </div>
            <button onClick={fetchTransitDiff} disabled={transitLoading}
              className="flex items-center gap-1.5 px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-60">
              <RefreshCw size={14} className={transitLoading ? 'animate-spin' : ''} /> Apply
            </button>
            <button
              onClick={() => downloadCSV(
                `transit-differences-${transitFrom}-to-${transitTo}.csv`,
                [
                  ['Issue Ref', 'Material Code', 'Material Name', 'From Facility', 'To Facility', 'Issued Qty', 'Received Qty', 'Shortage Qty', 'Damage Qty', 'Delta', 'Unit', 'Issue Date', 'Status', 'Force Complete Reason', 'Indent Ref'],
                  ...transitRows.map((si) => [si.issue_ref, si.material_code, si.material_name, si.from_warehouse_name, si.to_warehouse_name, dashDispQty(si, si.issued_qty), dashDispQty(si, si.received_qty_sum), dashDispQty(si, si.shortage_qty_sum), dashDispQty(si, si.damage_qty_sum), dashDispQty(si, si.delta_qty), dashDispUnit(si), si.issue_date, issueStatusLabel(si), si.force_complete_reason ?? '', si.indent_ref]),
                ]
              )}
              disabled={transitRows.length === 0}
              className="flex items-center gap-1.5 px-4 py-2 bg-slate-100 text-slate-700 rounded-lg text-sm font-medium hover:bg-slate-200 disabled:opacity-40">
              <Download size={14} /> Export CSV
            </button>
          </div>

          {/* Table */}
          <div data-tour="transit-diff-table" className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full text-sm min-w-[820px]">
              <thead className="bg-slate-50 text-slate-500 text-xs">
                <tr>
                  <th className="text-left px-4 py-2.5">Issue Ref</th>
                  <th className="text-left px-4 py-2.5">SKU</th>
                  <th className="text-left px-4 py-2.5">From → To</th>
                  <th className="text-right px-4 py-2.5">Issued Qty</th>
                  <th className="text-right px-4 py-2.5">Received Qty</th>
                  <th className="text-right px-4 py-2.5">Delta</th>
                  <th className="text-left px-4 py-2.5">Date</th>
                  <th className="text-left px-4 py-2.5">Status</th>
                  <th className="text-left px-4 py-2.5">Reason</th>
                </tr>
              </thead>
              <tbody>
                {transitLoading && <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</td></tr>}
                {!transitLoading && transitRows.length === 0 && <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400">No transit differences for the selected filters — every closed dispatch was fully accounted for.</td></tr>}
                {!transitLoading && transitRows.map((si) => (
                  <tr key={si.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-3 font-medium text-slate-800">{si.issue_ref}</td>
                    <td className="px-4 py-3 text-slate-600">{si.material_code}</td>
                    <td className="px-4 py-3 text-slate-500 text-xs">{si.from_warehouse_name} → {si.to_warehouse_name}</td>
                    <td className="px-4 py-3 text-right font-bold text-slate-800">
                      {dashDispQty(si, si.issued_qty)} {dashDispUnit(si)}
                    </td>
                    <td className="px-4 py-3 text-right text-slate-600">
                      {Number(si.received_qty_sum) > 0 ? `${dashDispQty(si, si.received_qty_sum)} ${dashDispUnit(si)}` : '—'}
                    </td>
                    <td className={`px-4 py-3 text-right font-bold ${Number(si.delta_qty) > 0 ? 'text-red-600' : 'text-amber-600'}`}>
                      {Number(si.delta_qty) > 0 ? '−' : '+'}{dashDispQty(si, Math.abs(si.delta_qty))} {dashDispUnit(si)}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{si.issue_date?.slice(0, 10)}</td>
                    <td className="px-4 py-3"><Badge tone={issueStatusTone(si)}>{issueStatusLabel(si)}</Badge></td>
                    <td className="px-4 py-3 text-slate-500 text-xs max-w-[220px] truncate" title={si.force_complete_reason || ''}>{si.force_complete_reason || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-400 text-right">{transitRows.length} discrepanc{transitRows.length !== 1 ? 'ies' : 'y'}</p>
        </div>
      )}

      {tab === 'stock' && (() => {
        const facilityOptions = [...new Map(stock.map((s) => [s.warehouse_id, s.warehouse_name])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
        const filteredStock = stock.filter((s) => {
          if (stockFacilityFilter && String(s.warehouse_id) !== stockFacilityFilter) return false;
          if (stockSkuFilter) {
            const q = stockSkuFilter.toLowerCase();
            if (!s.material_code.toLowerCase().includes(q) && !s.material_name.toLowerCase().includes(q)) return false;
          }
          return true;
        });
        const stockDispQty = (s) => {
          if (s.meters_per_unit) return parseFloat((Number(s.on_hand_qty) / Number(s.meters_per_unit)).toFixed(2));
          if (s.stickers_per_roll) return parseFloat((Number(s.on_hand_qty) / Number(s.stickers_per_roll)).toFixed(2));
          if (s.pieces_per_kg) return parseFloat((Number(s.on_hand_qty) / Number(s.pieces_per_kg)).toFixed(3));
          return s.on_hand_qty;
        };
        const stockDispUnit = (s) => s.meters_per_unit ? 'rolls' : s.stickers_per_roll ? 'units' : s.pieces_per_kg ? 'Kg' : (s.unit ?? '');
        const exportCsv = () => {
          const exportDate = new Date().toISOString().slice(0, 10);
          const header = ['Date', 'Warehouse', 'SKU', 'Material', 'On Hand', 'Unit', 'Avg Cost (INR)'];
          const rows = filteredStock.map((s) => [
            exportDate,
            s.warehouse_name,
            s.material_code,
            s.material_name,
            stockDispQty(s),
            stockDispUnit(s),
            Number(s.weighted_avg_cost ?? 0).toFixed(2),
          ]);
          const csv = [header, ...rows].map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
          const blob = new Blob([csv], { type: 'text/csv' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `current-stock-${exportDate}.csv`;
          a.click();
          URL.revokeObjectURL(a.href);
        };

        return (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-3 items-center">
              <select
                value={stockFacilityFilter}
                onChange={(e) => setStockFacilityFilter(e.target.value)}
                className="border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="">All Facilities</option>
                {facilityOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
              <input
                type="text"
                placeholder="Search SKU or material…"
                value={stockSkuFilter}
                onChange={(e) => setStockSkuFilter(e.target.value)}
                className="border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500 min-w-[200px]"
              />
              {(stockFacilityFilter || stockSkuFilter) && (
                <button onClick={() => { setStockFacilityFilter(''); setStockSkuFilter(''); }} className="text-sm text-slate-400 hover:text-slate-600">Clear</button>
              )}
              <button
                onClick={exportCsv}
                className="ml-auto flex items-center gap-1.5 px-3 py-2 text-sm bg-green-50 text-green-700 border border-green-200 rounded-lg hover:bg-green-100"
              >
                ↓ Export CSV
              </button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
              <table className="w-full text-sm min-w-[500px]">
                <thead className="bg-slate-50 text-slate-500 text-xs">
                  <tr>
                    <th className="text-left px-4 py-2.5">Warehouse</th>
                    <th className="text-left px-4 py-2.5">SKU</th>
                    <th className="text-left px-4 py-2.5">Material</th>
                    <th className="text-right px-4 py-2.5">On Hand</th>
                    <th className="text-left px-4 py-2.5">Unit</th>
                    <th className="text-right px-4 py-2.5">Avg Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredStock.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">No matching stock records</td></tr>}
                  {filteredStock.map((s, i) => {
                    const isLow = lowStock.some((l) => l.warehouse_id === s.warehouse_id && l.material_id === s.material_id);
                    return (
                      <tr key={i} className={`border-t border-slate-100 ${isLow ? 'bg-red-50' : 'hover:bg-slate-50'}`}>
                        <td className="px-4 py-3 font-medium text-slate-800">{s.warehouse_name}</td>
                        <td className="px-4 py-3 text-slate-600">{s.material_code}</td>
                        <td className="px-4 py-3 text-slate-500">{s.material_name}</td>
                        <td className={`px-4 py-3 text-right font-bold ${isLow ? 'text-red-600' : 'text-slate-800'}`}>{stockDispQty(s)}{isLow && ' ⚠'}</td>
                        <td className="px-4 py-3 text-slate-500 text-xs">{stockDispUnit(s)}</td>
                        <td className="px-4 py-3 text-right text-slate-500">₹{Number(s.weighted_avg_cost ?? 0).toFixed(2)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}

      {tab === 'audit' && (
        <div className="space-y-3">
          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full text-sm min-w-[600px]">
              <thead className="bg-slate-50 text-slate-500 text-xs">
                <tr>
                  <th className="text-left px-4 py-2.5">Time</th>
                  <th className="text-left px-4 py-2.5">User</th>
                  <th className="text-left px-4 py-2.5">Action</th>
                  <th className="text-left px-4 py-2.5">Entity</th>
                  <th className="text-left px-4 py-2.5">Detail</th>
                  <th className="text-left px-4 py-2.5">Source</th>
                </tr>
              </thead>
              <tbody>
                {auditLoading && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400"><RefreshCw size={14} className="animate-spin inline mr-1" />Loading…</td></tr>}
                {!auditLoading && auditRows.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400">No audit entries</td></tr>}
                {auditRows.map((r, i) => (
                  <tr key={i} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-2.5 text-slate-400 text-xs whitespace-nowrap">{new Date(r.created_at).toLocaleString()}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-700" title={r.user_email || ''}>{r.user_name || 'System'}</td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-700">{r.action}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-500">{r.entity_table} #{r.entity_id}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-500 max-w-[200px] truncate">{typeof r.detail === 'object' ? JSON.stringify(r.detail) : r.detail}</td>
                    <td className="px-4 py-2.5"><Badge tone={r.source === 'reversal' ? 'amber' : 'gray'}>{r.source}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div data-tour="audit-pagination" className="flex items-center gap-2">
            <button disabled={auditPage <= 1 || auditLoading} onClick={() => fetchAuditLog(auditPage - 1)}
              className="px-3 py-1.5 text-sm bg-white border border-slate-200 rounded-lg disabled:opacity-40">← Prev</button>
            <span className="text-sm text-slate-500">Page {auditPage}</span>
            <button disabled={!auditHasMore || auditLoading} onClick={() => fetchAuditLog(auditPage + 1)}
              className="px-3 py-1.5 text-sm bg-white border border-slate-200 rounded-lg disabled:opacity-40">Next →</button>
          </div>
        </div>
      )}

      {tab === 'materials' && (
        <div className="space-y-6 max-w-2xl">
          {/* Add material form */}
          <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
            <h3 className="font-semibold text-slate-800">Add New Material</h3>
            <p className="text-xs text-slate-400">SKU code is auto-generated from the category name.</p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Name <span className="text-red-500">*</span></label>
                <input value={matForm.name} onChange={(e) => setMatForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="e.g. LDPE Cover 6 Kg" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Category</label>
                <input value={matForm.category} onChange={(e) => setMatForm((p) => ({ ...p, category: e.target.value }))}
                  placeholder="e.g. LDPE Bags" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Unit <span className="text-red-500">*</span></label>
                <select value={matForm.unit} onChange={(e) => setMatForm((p) => ({ ...p, unit: e.target.value, meters_per_unit: '', stickers_per_roll: '', consumption_rate: '', pieces_per_kg: '' }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  <option>Pcs</option>
                  <option>Roll</option>
                  <option>Kg</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Unit Price (₹)</label>
                <input type="number" value={matForm.master_price} onChange={(e) => setMatForm((p) => ({ ...p, master_price: e.target.value }))}
                  placeholder="0.00" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            </div>
            {/* Roll-specific fields */}
            {matForm.unit === 'Roll' && (
              <div className="border-t border-slate-100 pt-3 space-y-3">
                <p className="text-xs text-slate-500 font-medium">Roll settings — fill one set only</p>
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="text-xs font-medium text-slate-500 mb-1 block">Meters per roll</label>
                    <input type="number" value={matForm.meters_per_unit} onChange={(e) => setMatForm((p) => ({ ...p, meters_per_unit: e.target.value, stickers_per_roll: '' }))}
                      placeholder="1000" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-slate-500 mb-1 block">Consumption rate (m/unit)</label>
                    <input type="number" value={matForm.consumption_rate} onChange={(e) => setMatForm((p) => ({ ...p, consumption_rate: e.target.value }))}
                      placeholder="0.55" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-slate-500 mb-1 block">Stickers per roll</label>
                    <input type="number" value={matForm.stickers_per_roll} onChange={(e) => setMatForm((p) => ({ ...p, stickers_per_roll: e.target.value, meters_per_unit: '', consumption_rate: '' }))}
                      placeholder="1000" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                </div>
              </div>
            )}
            {/* Pieces-per-kg field */}
            {matForm.unit !== 'Roll' && (
              <div className="border-t border-slate-100 pt-3">
                <label className="text-xs font-medium text-slate-500 mb-1 block">Pieces per kg <span className="text-slate-400">(if vendor sells in kg, e.g. butter paper = 350)</span></label>
                <input type="number" value={matForm.pieces_per_kg} onChange={(e) => setMatForm((p) => ({ ...p, pieces_per_kg: e.target.value }))}
                  placeholder="leave blank if not applicable" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            )}
            {matError && <p className="text-sm text-red-600">{matError}</p>}
            {matSuccess && <p className="text-sm text-green-600">{matSuccess}</p>}
            <button onClick={saveMaterial} disabled={matSaving || !matForm.name}
              className="px-5 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center gap-2">
              {matSaving ? <RefreshCw size={14} className="animate-spin" /> : null}
              {matSaving ? 'Saving…' : 'Add Material'}
            </button>
          </div>

          {/* Existing materials list */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <div className="px-4 pt-4 pb-1 flex items-center gap-2">
              <label className="text-xs font-medium text-slate-500">View price for city (the bulk upload's City Code column controls what actually gets priced, not this):</label>
              <select value={priceCity} onChange={(e) => { setPriceCity(e.target.value); fetchMaterials(e.target.value); }}
                className="px-2 py-1.5 border border-slate-300 rounded-lg text-sm">
                <option value="">Global / Default</option>
                {[...new Set(pmStoreWarehouses.map((w) => w.city).filter(Boolean))].sort().map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5 text-left">Code</th>
                  <th className="px-4 py-2.5 text-left">Name</th>
                  <th className="px-4 py-2.5 text-left">Category</th>
                  <th className="px-4 py-2.5 text-left">Unit</th>
                  <th className="px-4 py-2.5 text-left">Price (₹)</th>
                  <th className="px-4 py-2.5 text-left">Roll / Conversion</th>
                </tr>
              </thead>
              <tbody>
                {allMaterials.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400">Loading…</td></tr>}
                {allMaterials.map((m) => (
                  <tr key={m.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-700">{m.code}</td>
                    <td className="px-4 py-2.5 text-slate-800">{m.name}</td>
                    <td className="px-4 py-2.5 text-slate-500 text-xs">{m.category ?? '—'}</td>
                    <td className="px-4 py-2.5 text-slate-600">{m.unit}</td>
                    <td className="px-4 py-2.5 text-slate-700">
                      ₹{m.master_price}
                      {priceCity && (m.city_price
                        ? <span className="ml-1.5 text-[10px] text-blue-600 bg-blue-50 px-1 py-0.5 rounded">{priceCity}</span>
                        : <span className="ml-1.5 text-[10px] text-slate-400">(global)</span>)}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-slate-500">
                      {m.meters_per_unit ? `${m.meters_per_unit} m/roll · ${m.consumption_rate ?? '?'} m/unit` : m.stickers_per_roll ? `${m.stickers_per_roll} stickers/roll` : m.pieces_per_kg ? `${m.pieces_per_kg} pcs/kg` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Bulk price upload */}
          <div data-tour="price-section" className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
            <h3 className="font-semibold text-slate-800">Bulk Update PM Prices</h3>
            <p className="text-xs text-slate-500">Upload the PM cost file — required columns: <code>PackTrack Code</code>, <code>Cost per UOM mentioned</code>, and <code>City Code</code> (the PM Store's warehouse code, e.g. <code>CS-002</code> for Chennai — not a typed city name, so there's no spelling/casing variance across uploads). One file can carry rows for several cities at once. <code>PackTrack Name</code>, <code>Item</code>, and <code>UOM</code> may also be present but are informational only. Every changed price is recorded below — nothing is overwritten silently.</p>
            <div className="flex gap-2">
              <label className={`flex-1 flex items-center gap-2 px-3 py-2.5 border rounded-lg cursor-pointer text-sm ${priceFile ? 'border-green-400 bg-green-50 text-green-700' : 'border-dashed border-slate-300 text-slate-500 hover:border-blue-400'}`}>
                <FileSpreadsheet size={15} />
                {priceFile ? priceFile.name : 'Choose CSV / Excel file'}
                <input type="file" accept=".csv,.xlsx,.xls" className="hidden" onChange={(e) => { setPriceFile(e.target.files?.[0] ?? null); setPriceResult(null); setPriceError(''); }} />
              </label>
              <button data-tour="price-upload-btn" onClick={uploadPrices} disabled={priceUploading || !priceFile}
                className="px-4 py-2.5 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-50 flex items-center gap-1.5">
                {priceUploading ? <RefreshCw size={14} className="animate-spin" /> : <Upload size={14} />}
                {priceUploading ? 'Uploading…' : 'Upload'}
              </button>
            </div>
            <button onClick={() => downloadCSV('pm_price_sample.csv', [
              ['PackTrack Code', 'PackTrack Name', 'Item', 'UOM', 'Cost per UOM mentioned', 'City Code'],
              ['LDPE-0912', 'LDPE 9x12', 'LDPE 9x12', 'Pcs', '1.45', 'CS-001'],
              ['LDPE-0912', 'LDPE 9x12', 'LDPE 9x12', 'Pcs', '1.60', 'CS-002'],
              ['CLNG-01', 'CLING_WRAPPING', 'Cling Wrap Roll', 'Roll', '410.64', 'CS-001'],
              ['CLNG-01', 'CLING_WRAPPING', 'Cling Wrap Roll', 'Roll', '399.00', 'CS-005'],
            ])} className="mt-1 text-xs text-blue-600 hover:underline">↓ Download sample CSV</button>
            {priceError && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2"><AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{priceError}</div>}
            {priceResult && (
              <div className="rounded-xl border border-green-200 bg-green-50 p-4 space-y-1 text-sm">
                <div className="flex items-center gap-2 font-semibold"><CheckCircle2 size={16} className="text-green-600" />{priceResult.updated.length} updated · {priceResult.unchanged.length} unchanged · {priceResult.notFound.length} not found · {priceResult.invalidCity?.length ?? 0} invalid city</div>
                {priceResult.notFound.length > 0 && <div className="text-xs text-amber-700">Not found: {priceResult.notFound.join(', ')}</div>}
                {priceResult.invalidCity?.length > 0 && <div className="text-xs text-amber-700">Invalid City Code: {priceResult.invalidCity.join(', ')}</div>}
              </div>
            )}
          </div>

          {/* Price change history */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <h3 className="font-semibold text-slate-800 px-4 pt-4">Price Change History</h3>
            <table className="w-full text-sm mt-2">
              <thead className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5 text-left">Code</th>
                  <th className="px-4 py-2.5 text-left">City</th>
                  <th className="px-4 py-2.5 text-left">Old Price</th>
                  <th className="px-4 py-2.5 text-left">New Price</th>
                  <th className="px-4 py-2.5 text-left">Changed By</th>
                  <th className="px-4 py-2.5 text-left">File</th>
                  <th className="px-4 py-2.5 text-left">When</th>
                </tr>
              </thead>
              <tbody>
                {priceHistory.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-400">No price changes recorded yet.</td></tr>}
                {priceHistory.map((h) => (
                  <tr key={h.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-700">{h.material_code}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-500">{h.city || 'Global'}</td>
                    <td className="px-4 py-2.5 text-slate-500">₹{h.old_price}</td>
                    <td className="px-4 py-2.5 text-slate-800 font-medium">₹{h.new_price}</td>
                    <td className="px-4 py-2.5 text-slate-600">{h.changed_by_name ?? '—'}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-400">{h.source_file ?? '—'}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-400">{new Date(h.created_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* PM Config scan-cycle schedule */}
          <div data-tour="scan-cycle-section" className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
            <h3 className="font-semibold text-slate-800">PM Config Scan Cycle</h3>
            <p className="text-xs text-slate-500">
              Defines each day's soft-target category for QC/PM Config scanning (shown live on the Scan tab as "scanned X/Y").
              Upload columns: <code>Day</code> (a repeating cycle number, e.g. 1/2/3 — several categories can share a day), <code>Category</code>
              (a real material category, or <code>No PM mapped</code> / <code>Pre-packed (no PM)</code>). The file replaces the whole cycle.
              Anchor date = the calendar date treated as "Day 1" — the cycle repeats from there.
            </p>
            {scanCycle?.anchor_date && (
              <p className="text-xs text-slate-600">
                Current cycle: {scanCycle.days.length} row(s) across {Math.max(0, ...scanCycle.days.map((d) => Number(d.day_number)))} day(s), anchored {scanCycle.anchor_date}.
              </p>
            )}
            <div className="flex gap-2 items-center flex-wrap">
              <label className={`flex-1 flex items-center gap-2 px-3 py-2.5 border rounded-lg cursor-pointer text-sm ${scanCycleFile ? 'border-green-400 bg-green-50 text-green-700' : 'border-dashed border-slate-300 text-slate-500 hover:border-blue-400'}`}>
                <FileSpreadsheet size={15} />
                {scanCycleFile ? scanCycleFile.name : 'Choose CSV / Excel file'}
                <input type="file" accept=".csv,.xlsx,.xls" className="hidden" onChange={(e) => { setScanCycleFile(e.target.files?.[0] ?? null); setScanCycleResult(null); setScanCycleError(''); }} />
              </label>
              <input type="date" value={scanCycleAnchorDate} onChange={(e) => setScanCycleAnchorDate(e.target.value)}
                className="px-3 py-2.5 border border-slate-300 rounded-lg text-sm" title='Anchor date ("Day 1")' />
              <button onClick={uploadScanCycle} disabled={scanCycleUploading || !scanCycleFile || !scanCycleAnchorDate}
                className="px-4 py-2.5 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-50 flex items-center gap-1.5">
                {scanCycleUploading ? <RefreshCw size={14} className="animate-spin" /> : <Upload size={14} />}
                {scanCycleUploading ? 'Uploading…' : 'Upload'}
              </button>
            </div>
            <button onClick={() => downloadCSV('pm_scan_cycle_sample.csv', [
              ['Day', 'Category'],
              ['1', 'LDPE Bags'],
              ['2', 'Pre-packed (no PM)'],
              ['3', 'Net Rolls'],
              ['3', 'Cling Wrap'],
              ['3', 'Boxes'],
              ['3', 'Paper'],
              ['3', 'No PM mapped'],
              ['3', 'Punnet'],
            ])} className="mt-1 text-xs text-blue-600 hover:underline">↓ Download sample CSV</button>
            {scanCycleError && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2"><AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{scanCycleError}</div>}
            {scanCycleResult && (
              <div className="rounded-xl border border-green-200 bg-green-50 p-4 text-sm flex items-center gap-2 font-semibold">
                <CheckCircle2 size={16} className="text-green-600" />{scanCycleResult.days} day/category rows saved, cycle length {scanCycleResult.cycle_length}.
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'sku' && (
        <div data-tour="sku-section" className="space-y-4 max-w-xl">
          <div>
            <h3 className="font-semibold text-slate-800 mb-1">Upload SKU Packaging Master</h3>
            <p className="text-xs text-slate-500 mb-3">Use your existing master CSV — required column: <code>FSN ID</code>. Also read: <code>Weight Lot</code> (stored as the SKU's descriptive name — not the <code>SKU Name</code> column), <code>Source</code>, <code>EAN</code>, <code>Packing Type</code>, <code>PM Code</code> / <code>PM Packtrack Name</code> (preferred, exact-match — falls back to <code>Packing Material</code> free text if blank), any <code>Sec. packing (…)</code> columns for secondary/tertiary materials, and <code>Consumption Qty</code> (per-FSN rate for the primary material — cm for roll materials, converted to meters automatically; the material's own base unit otherwise, e.g. pieces for Butter Paper). The <code>Sec. packing (…)</code> column values are read the same way as that material's rate. Other columns in your file are ignored.</p>
            <div className="flex gap-2">
              <label className={`flex-1 flex items-center gap-2 px-3 py-2.5 border rounded-lg cursor-pointer text-sm ${skuFile ? 'border-green-400 bg-green-50 text-green-700' : 'border-dashed border-slate-300 text-slate-500 hover:border-blue-400'}`}>
                <FileSpreadsheet size={15} />
                {skuFile ? skuFile.name : 'Choose CSV / Excel file'}
                <input type="file" accept=".csv,.xlsx,.xls" className="hidden" onChange={(e) => { setSkuFile(e.target.files?.[0] ?? null); setSkuResult(null); setSkuError(''); }} />
              </label>
              <button data-tour="sku-upload-btn" onClick={uploadSkuMaster} disabled={skuUploading || !skuFile}
                className="px-4 py-2.5 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-50 flex items-center gap-1.5">
                {skuUploading ? <RefreshCw size={14} className="animate-spin" /> : <Upload size={14} />}
                {skuUploading ? 'Uploading…' : 'Upload'}
              </button>
            </div>
            <button data-tour="sku-sample" onClick={() => downloadCSV('sku_master_sample.csv', [
              ['FSN ID','Weight Lot','SKU Name','Source','EAN','Packing Type','Packing Material','Sec. packing (Cling wrap)','Sec. packing (Foam Roll)','Sec. packing (Butter Paper)','Sec. packing (Foam Net)','primary_consumption_rate','secondary_consumption_rate'],
              ['VEGFFHGDAHJVZQEN','Beans (cluster) 500g','Beans (cluster)','Vendor A','8901030895563','Bag','LDPE Cover 6 Kg','','','','','',''],
              ['VEGHZA5FHUVZRZ7C','Fresh Yam 1kg','Fresh Yam','Vendor B','8901030895570','Net','Net Roll','1','','','','0.42',''],
            ])} className="mt-2 text-xs text-blue-600 hover:underline">↓ Download sample CSV</button>
          </div>
          {skuError && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2"><AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{skuError}</div>}
          {skuResult && (
            <div className={`rounded-xl border p-4 space-y-2 ${skuResult.error_rows > 0 ? 'border-amber-200 bg-amber-50' : 'border-green-200 bg-green-50'}`}>
              <div className="flex items-center gap-2 text-sm font-semibold">
                {skuResult.error_rows === 0 ? <CheckCircle2 size={16} className="text-green-600" /> : <AlertTriangle size={16} className="text-amber-600" />}
                {skuResult.upserted} upserted · {skuResult.error_rows} errors
              </div>
              {skuResult.errors?.map((e, i) => (
                <div key={i} className="text-xs text-red-700">Row {e.row}: {e.error}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'consumption' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-semibold text-slate-800">Consumption Runs</h3>
            <div className="flex items-center gap-2">
              {/* Multi-select facility picker */}
              <div className="relative">
                <button
                  onClick={() => setFacilityDropdownOpen((o) => !o)}
                  className="text-sm border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-700 bg-white flex items-center gap-1.5 hover:border-slate-300 min-w-[180px] justify-between"
                >
                  <span className={selectedFacilityIds.size === 0 ? 'text-slate-400' : ''}>
                    {selectedFacilityIds.size === 0
                      ? '— Select facilities —'
                      : selectedFacilityIds.size === facilityWarehouses.length
                      ? 'All facilities'
                      : `${selectedFacilityIds.size} selected`}
                  </span>
                  <ChevronRight size={13} className={`text-slate-400 transition-transform ${facilityDropdownOpen ? 'rotate-90' : ''}`} />
                </button>
                {facilityDropdownOpen && (
                  <div className="absolute right-0 top-full mt-1 w-72 bg-white border border-slate-200 rounded-xl shadow-lg z-20 max-h-80 overflow-y-auto">
                    {/* Select all toggle */}
                    <label className="flex items-center gap-2.5 px-3 py-2 border-b border-slate-100 cursor-pointer hover:bg-slate-50">
                      <input type="checkbox"
                        checked={selectedFacilityIds.size === facilityWarehouses.length && facilityWarehouses.length > 0}
                        onChange={toggleAllFacilities}
                        className="rounded"
                      />
                      <span className="text-xs font-semibold text-slate-600">Select all ({facilityWarehouses.length})</span>
                    </label>
                    {['FC', 'CC'].map((type) => {
                      const whs = facilityWarehouses.filter((w) => w.warehouse_type === type);
                      if (!whs.length) return null;
                      return (
                        <div key={type}>
                          <div className="px-3 py-1.5 text-xs font-bold text-slate-400 uppercase tracking-wide bg-slate-50">{type}</div>
                          {whs.map((w) => (
                            <label key={w.id} className="flex items-center gap-2.5 px-3 py-1.5 cursor-pointer hover:bg-blue-50">
                              <input type="checkbox"
                                checked={selectedFacilityIds.has(w.id)}
                                onChange={() => toggleFacility(w.id)}
                                className="rounded"
                              />
                              <span className="text-xs text-slate-700"><span className="font-mono font-medium">{w.code}</span> — {w.name}</span>
                            </label>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <button data-tour="run-now" onClick={() => { triggerRunNow(); setFacilityDropdownOpen(false); }}
                disabled={runNowLoading || selectedFacilityIds.size === 0}
                className="px-3 py-1.5 bg-blue-600 text-white text-sm rounded-lg font-medium flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed">
                {runNowLoading ? <RefreshCw size={14} className="animate-spin" /> : <Zap size={14} />}
                Run Now
              </button>
            </div>
            {runNowError && <p className="text-xs text-red-600 mt-1">{runNowError}</p>}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full text-sm min-w-[700px]">
              <thead className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5 text-left">Run Date</th>
                  <th className="px-4 py-2.5 text-left">Facility</th>
                  <th className="px-4 py-2.5 text-left">Scraped Range</th>
                  <th className="px-4 py-2.5 text-center">Status</th>
                  <th className="px-4 py-2.5 text-right">Total Rows</th>
                  <th className="px-4 py-2.5 text-right">Deducted</th>
                  <th className="px-4 py-2.5 text-right">Skipped</th>
                  <th className="px-4 py-2.5 text-right">Errors</th>
                  <th className="px-4 py-2.5 text-left">Completed</th>
                </tr>
              </thead>
              <tbody>
                {consumptionLoading && <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400"><RefreshCw size={14} className="animate-spin inline mr-1" />Loading…</td></tr>}
                {!consumptionLoading && consumptionRuns.length === 0 && <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400">No runs yet</td></tr>}
                {consumptionRuns.map((r, i) => (
                  <Fragment key={i}>
                    <tr className="border-t border-slate-100 hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-medium text-slate-800">{r.run_date?.slice(0,10)}</td>
                      <td className="px-4 py-2.5 text-slate-600 text-xs font-mono">{r.facility_filter ?? <span className="text-slate-400">All</span>}</td>
                      <td className="px-4 py-2.5 text-slate-500 text-xs">{r.scraped_from?.slice(0,10)} → {r.scraped_to?.slice(0,10)}</td>
                      <td className="px-4 py-2.5 text-center">
                        {r.status === 'PENDING_REVIEW' ? (
                          <button onClick={() => openReview(r.id)} className="underline decoration-dotted cursor-pointer">
                            <Badge tone="blue">PENDING REVIEW</Badge>
                          </button>
                        ) : (
                          <Badge tone={r.status === 'COMPLETED' ? 'green' : r.status === 'FAILED' ? 'red' : r.status === 'CANCELLED' ? 'gray' : 'amber'}>{r.status.replace(/_/g, ' ')}</Badge>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-600">{r.total_sku_facility_rows}</td>
                      <td className="px-4 py-2.5 text-right text-green-700 font-medium">{r.deducted_lines}</td>
                      <td className="px-4 py-2.5 text-right text-amber-600">{r.skipped_lines}</td>
                      <td className="px-4 py-2.5 text-right text-red-600">{r.error_lines}</td>
                      <td className="px-4 py-2.5 text-slate-400 text-xs">{r.completed_at ? new Date(r.completed_at).toLocaleString() : '—'}</td>
                    </tr>
                    {r.last_error && (
                      <tr className="bg-red-50 border-t border-red-100">
                        <td colSpan={9} className="px-4 py-1.5 text-xs text-red-700 font-mono">{r.last_error}</td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Consumption run progress / review modal */}
      {progressOpen && (() => {
        const activeRun = consumptionRuns.find((r) => r.status === 'PENDING_REVIEW' || r.status === 'RUNNING');
        const isRunning = !activeRun || activeRun.status === 'RUNNING';
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl mx-4 overflow-hidden">
              {/* Header */}
              <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
                <h2 className="font-semibold text-slate-800 text-lg">
                  {isRunning ? 'Consumption Run in Progress' : 'Review Consumption Run'}
                </h2>
                {!isRunning && (
                  <button onClick={() => { setProgressOpen(false); setRunSummary(null); }} className="text-slate-400 hover:text-slate-600">
                    <X size={18} />
                  </button>
                )}
              </div>

              {/* Body */}
              <div className="px-6 py-6">
                {isRunning ? (() => {
                  const pct = activeRun?.progress_pct ?? 0;
                  const msg = activeRun?.progress_msg || 'Starting up…';
                  const fmt = (s) => s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
                  const estRemaining = (pct > 5 && elapsedSecs > 0)
                    ? Math.max(0, Math.floor(elapsedSecs / pct * (100 - pct))) : null;
                  return (
                  <div className="flex flex-col gap-5 py-4">
                    <div className="flex items-center gap-3">
                      <RefreshCw size={16} className="animate-spin text-blue-500 shrink-0" />
                      <span className="text-sm text-slate-700">{msg}</span>
                    </div>
                    <div>
                      <div className="flex justify-between text-xs text-slate-400 mb-1.5">
                        <span>{pct}% complete</span>
                        <span>
                          {fmt(elapsedSecs)} elapsed
                          {estRemaining !== null && ` · ~${fmt(estRemaining)} remaining`}
                        </span>
                      </div>
                      <div className="w-full bg-slate-100 rounded-full h-2.5">
                        <div
                          className="bg-blue-500 h-2.5 rounded-full transition-all duration-700"
                          style={{ width: `${Math.max(pct, 2)}%` }}
                        />
                      </div>
                    </div>
                    {activeRun && (
                      <p className="text-xs text-slate-400 font-mono">
                        Date range: {activeRun.scraped_from?.slice(0, 10)} → {activeRun.scraped_to?.slice(0, 10)}
                      </p>
                    )}
                  </div>
                  );
                })() : summaryLoading ? (
                  <div className="flex items-center justify-center py-12">
                    <RefreshCw size={20} className="animate-spin text-slate-400" />
                  </div>
                ) : runSummary ? (
                  <div className="space-y-4">
                    {/* Counts row */}
                    <div className="flex gap-4 text-sm">
                      <span className="bg-green-50 text-green-700 px-3 py-1 rounded-lg font-medium">
                        {runSummary.counts?.pending ?? 0} pending lines
                      </span>
                      {Number(runSummary.counts?.unmapped) > 0 && (
                        <span className="bg-amber-50 text-amber-700 px-3 py-1 rounded-lg font-medium">
                          {runSummary.counts.unmapped} unmapped SKUs
                        </span>
                      )}
                      {Number(runSummary.counts?.skipped) > 0 && (
                        <span className="bg-red-50 text-red-700 px-3 py-1 rounded-lg font-medium">
                          {runSummary.counts.skipped} skipped
                        </span>
                      )}
                    </div>

                    {/* Material deduction table */}
                    <div className="overflow-auto max-h-80 rounded-xl border border-slate-200">
                      <table className="w-full text-sm">
                        <thead className="bg-slate-50 sticky top-0">
                          <tr>
                            <th className="px-4 py-2.5 text-left font-medium text-slate-600 text-xs">Material</th>
                            <th className="px-4 py-2.5 text-right font-medium text-slate-600 text-xs">To Deduct</th>
                            <th className="px-4 py-2.5 text-right font-medium text-slate-600 text-xs">Current Stock</th>
                            <th className="px-4 py-2.5 text-right font-medium text-slate-600 text-xs">After</th>
                          </tr>
                        </thead>
                        <tbody>
                          {runSummary.data?.map((row, i) => {
                            const committed = row.already_committed;
                            const after = Number(row.current_stock) - Number(row.total_deducted);
                            return (
                              <tr key={i} className={`border-t border-slate-100 ${committed ? 'bg-green-50/50' : 'hover:bg-slate-50'}`}>
                                <td className="px-4 py-2.5">
                                  <div className="font-medium text-slate-800">{row.material_name}</div>
                                  <div className="text-xs text-slate-400 font-mono">{row.material_code}</div>
                                </td>
                                <td className="px-4 py-2.5 text-right text-slate-700">
                                  {row.meters_per_unit ? (Number(row.total_deducted) / Number(row.meters_per_unit)).toFixed(2)
                                    : row.pieces_per_kg ? (Number(row.total_deducted) / Number(row.pieces_per_kg)).toFixed(3)
                                    : Number(row.total_deducted).toLocaleString()}
                                  {' '}{row.meters_per_unit ? 'rolls' : row.stickers_per_roll ? 'units' : row.pieces_per_kg ? 'Kg' : row.unit}
                                </td>
                                <td className="px-4 py-2.5 text-right text-slate-500">
                                  {row.meters_per_unit ? (Number(row.current_stock) / Number(row.meters_per_unit)).toFixed(2)
                                    : row.pieces_per_kg ? (Number(row.current_stock) / Number(row.pieces_per_kg)).toFixed(3)
                                    : Number(row.current_stock).toLocaleString()}
                                  {' '}{row.meters_per_unit ? 'rolls' : row.stickers_per_roll ? 'units' : row.pieces_per_kg ? 'Kg' : row.unit}
                                </td>
                                <td className={`px-4 py-2.5 text-right font-semibold ${committed ? 'text-green-600' : after < 0 ? 'text-red-600' : 'text-slate-700'}`}>
                                  {committed
                                    ? <span className="text-xs font-normal text-green-600 flex items-center justify-end gap-1"><CheckCircle2 size={12} />Done</span>
                                    : row.meters_per_unit ? (after / Number(row.meters_per_unit)).toFixed(2)
                                    : row.pieces_per_kg ? (after / Number(row.pieces_per_kg)).toFixed(3)
                                    : after.toLocaleString()}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {runSummary.data?.some((r) => Number(r.current_stock) - Number(r.total_deducted) < 0) && (
                      <div className="flex items-center gap-2 text-amber-700 bg-amber-50 rounded-lg px-3 py-2 text-xs">
                        <AlertTriangle size={14} />
                        Some materials will go below zero. You can still accept — lines will be marked STOCK_BELOW_ZERO.
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-slate-400 text-sm text-center py-8">No summary available.</p>
                )}
              </div>

              {/* Footer — only show when PENDING_REVIEW */}
              {!isRunning && activeRun && (
                <div className="flex flex-col gap-2 px-6 py-4 border-t border-slate-100 bg-slate-50">
                  {acceptError && (
                    <div className="flex items-center gap-2 text-red-700 bg-red-50 rounded-lg px-3 py-2 text-xs font-mono">
                      <AlertTriangle size={13} />{acceptError}
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-3">
                    <button
                      onClick={() => cancelRun(activeRun.id)}
                      className="px-4 py-2 text-sm text-slate-600 border border-slate-200 rounded-lg hover:bg-white transition-colors"
                    >
                      Discard Run
                    </button>
                    <button
                      onClick={() => acceptRun(activeRun.id)}
                      disabled={acceptLoading || !runSummary}
                      className="px-5 py-2 text-sm bg-green-600 text-white rounded-lg font-medium hover:bg-green-700 transition-colors disabled:opacity-50 flex items-center gap-2"
                    >
                      {acceptLoading ? <RefreshCw size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                      Accept & Commit to Stock
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {tab === 'cons-history' && (
        <div className="space-y-4">
          <div>
            <h3 className="font-semibold text-slate-800">Consumption History</h3>
            <p className="text-xs text-slate-500 mt-0.5">Daily packaging material consumed per facility.</p>
          </div>

          {/* Filters */}
          <div className="flex flex-wrap gap-3 items-end">
            <div>
              <label className="text-xs text-slate-500 mb-1 block">From</label>
              <input type="date" value={chFrom} onChange={(e) => setChFrom(e.target.value)}
                className="border border-slate-200 rounded-lg px-3 py-1.5 text-sm text-slate-800" />
            </div>
            <div>
              <label className="text-xs text-slate-500 mb-1 block">To</label>
              <input type="date" value={chTo} onChange={(e) => setChTo(e.target.value)}
                className="border border-slate-200 rounded-lg px-3 py-1.5 text-sm text-slate-800" />
            </div>
            <div>
              <label className="text-xs text-slate-500 mb-1 block">Facility</label>
              <select value={chWarehouse} onChange={(e) => setChWarehouse(e.target.value)}
                className="border border-slate-200 rounded-lg px-3 py-1.5 text-sm text-slate-700">
                <option value="">All Facilities</option>
                {chWarehouses.filter((w) => w.warehouse_type !== 'PM_STORE').map((w) => (
                  <option key={w.id} value={w.id}>{w.name} ({w.code})</option>
                ))}
              </select>
            </div>
            <button onClick={fetchConsumptionHistory} disabled={chLoading}
              className="px-4 py-1.5 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1.5">
              {chLoading ? <RefreshCw size={13} className="animate-spin" /> : null}
              {chLoading ? 'Loading…' : 'Apply'}
            </button>
            {chRows.length > 0 && (
              <button
                onClick={() => {
                  const header = ['Date', 'Facility', 'Facility Code', 'Material', 'SKU', 'Consumed', 'Unit'];
                  const rows = chRows.map((r) => [
                    r.consumption_date?.slice(0, 10),
                    r.warehouse_name,
                    r.warehouse_code,
                    r.material_name,
                    r.material_code,
                    r.meters_per_unit ? (Number(r.qty_consumed) / Number(r.meters_per_unit)).toFixed(2) : r.pieces_per_kg ? (Number(r.qty_consumed) / Number(r.pieces_per_kg)).toFixed(3) : r.qty_consumed,
                    r.meters_per_unit ? 'rolls' : r.stickers_per_roll ? 'units' : r.pieces_per_kg ? 'Kg' : r.unit,
                  ]);
                  const csv = [header, ...rows].map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
                  const blob = new Blob([csv], { type: 'text/csv' });
                  const a = document.createElement('a');
                  a.href = URL.createObjectURL(blob);
                  a.download = `consumption-history-${chFrom}-to-${chTo}.csv`;
                  a.click();
                  URL.revokeObjectURL(a.href);
                }}
                className="px-4 py-1.5 bg-green-50 text-green-700 border border-green-200 rounded-lg text-sm font-medium hover:bg-green-100 flex items-center gap-1.5"
              >
                ↓ Export CSV
              </button>
            )}
          </div>

          {/* Results table */}
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full text-sm">
              <thead className="bg-slate-50">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium text-slate-600 text-xs">Date</th>
                  <th className="px-4 py-2.5 text-left font-medium text-slate-600 text-xs">Facility</th>
                  <th className="px-4 py-2.5 text-left font-medium text-slate-600 text-xs">Material</th>
                  <th className="px-4 py-2.5 text-right font-medium text-slate-600 text-xs">Consumed</th>
                  <th className="px-4 py-2.5 text-left font-medium text-slate-600 text-xs">Unit</th>
                </tr>
              </thead>
              <tbody>
                {chLoading && (
                  <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                    <RefreshCw size={14} className="animate-spin inline mr-1" />Loading…
                  </td></tr>
                )}
                {!chLoading && chRows.length === 0 && (
                  <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">No data for this period.</td></tr>
                )}
                {!chLoading && chRows.map((r, i) => (
                  <tr key={i} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-2.5 text-slate-600 text-xs">{r.consumption_date?.slice(0, 10)}</td>
                    <td className="px-4 py-2.5 text-slate-800 font-medium">{r.warehouse_name} <span className="text-xs text-slate-400 font-normal font-mono">{r.warehouse_code}</span></td>
                    <td className="px-4 py-2.5">
                      <div className="text-slate-800">{r.material_name}</div>
                      <div className="text-xs text-slate-400 font-mono">{r.material_code}</div>
                    </td>
                    <td className="px-4 py-2.5 text-right font-bold text-slate-900">
                      {r.meters_per_unit ? (Number(r.qty_consumed) / Number(r.meters_per_unit)).toFixed(2)
                        : r.pieces_per_kg ? (Number(r.qty_consumed) / Number(r.pieces_per_kg)).toFixed(3)
                        : Number(r.qty_consumed).toLocaleString()}
                    </td>
                    <td className="px-4 py-2.5 text-slate-500 text-xs">{r.meters_per_unit ? 'rolls' : r.stickers_per_roll ? 'units' : r.pieces_per_kg ? 'Kg' : r.unit}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'msl' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-semibold text-slate-800">Min Stock Levels</h3>
              <p className="text-xs text-slate-500 mt-0.5">Set per-facility low-stock thresholds for each packaging material.</p>
            </div>
            <div className="flex items-center gap-3">
              <select data-tour="msl-filter" value={mslFilter} onChange={(e) => setMslFilter(e.target.value)}
                className="text-sm border border-slate-200 rounded-lg px-3 py-1.5 text-slate-700">
                <option value="ALL">All Facility Types</option>
                <option value="PM_STORE">PM Store</option>
                <option value="FC">FC</option>
                <option value="CC">CC</option>
              </select>
              {Object.keys(mslEdits).length > 0 && (
                <button onClick={saveMinStockLevels} disabled={mslSaving}
                  className="px-4 py-1.5 rounded-lg bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 disabled:opacity-50">
                  {mslSaving ? 'Saving…' : `Save ${Object.keys(mslEdits).length} change${Object.keys(mslEdits).length > 1 ? 's' : ''}`}
                </button>
              )}
              {mslSaved && <span className="text-sm text-emerald-600 font-medium">Saved!</span>}
              <button onClick={fetchMinStockLevels} className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100">
                <RefreshCw size={14} />
              </button>
            </div>
          </div>
          {mslError && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{mslError}</div>}
          {mslLoading ? (
            <div className="py-12 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</div>
          ) : (
            <div className="overflow-auto rounded-xl border border-slate-200 bg-white">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200">
                    <th className="px-4 py-2.5 text-left font-medium text-slate-500 sticky left-0 bg-slate-50 min-w-[200px]">Facility</th>
                    <th className="px-3 py-2.5 text-left font-medium text-slate-500 text-xs min-w-[80px]">Type</th>
                    {mslMaterials.map((m) => (
                      <th key={m.id} className="px-3 py-2.5 text-center font-medium text-slate-500 text-xs min-w-[90px]">
                        <div>{m.code}</div>
                        <div className="font-normal text-slate-400 truncate max-w-[80px]">{m.unit}</div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {mslWarehouses
                    .filter((w) => mslFilter === 'ALL' || w.warehouse_type === mslFilter)
                    .map((w) => (
                      <tr key={w.id} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-2 sticky left-0 bg-white font-medium text-slate-700 text-xs">
                          <div>{w.name}</div>
                          <div className="text-slate-400">{w.city}</div>
                        </td>
                        <td className="px-3 py-2 text-xs text-slate-400">{w.warehouse_type}</td>
                        {mslMaterials.map((m) => {
                          const key = `${w.id}:${m.id}`;
                          const saved = mslLevels[key] ?? '';
                          const edited = mslEdits[key];
                          const display = edited !== undefined ? edited : saved;
                          const isDirty = edited !== undefined;
                          return (
                            <td key={m.id} className="px-2 py-1.5 text-center">
                              <input
                                type="number" min="0"
                                value={display}
                                placeholder="—"
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setMslEdits((prev) => {
                                    const next = { ...prev };
                                    if (val === '' || val === String(mslLevels[key] ?? '')) {
                                      delete next[key];
                                    } else {
                                      next[key] = val;
                                    }
                                    return next;
                                  });
                                }}
                                className={`w-16 text-center text-xs rounded-md border px-1.5 py-1 focus:outline-none focus:ring-1 focus:ring-emerald-400
                                  ${isDirty ? 'border-amber-400 bg-amber-50' : 'border-slate-200 bg-white'}`}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'users' && (() => {
        const googleUsers = usersList.filter((u) => u.auth_provider === 'GOOGLE');
        const passwordUsers = usersList.filter((u) => u.auth_provider !== 'GOOGLE');
        return (
        <div className="space-y-8">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-semibold text-slate-800">User Accounts</h3>
              <p className="text-xs text-slate-500 mt-0.5">Invite people to sign in with Google, or manage password-based accounts.</p>
            </div>
            <button onClick={fetchUsers} className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100">
              <RefreshCw size={14} />
            </button>
          </div>

          {/* ── Section A: Invite User (Google sign-in — ADMIN / PM_STORE_EXEC) ── */}
          <div className="space-y-3">
            <div>
              <h4 className="font-semibold text-slate-800 text-sm">Invite User</h4>
              <p className="text-xs text-slate-500 mt-0.5">Adds an email + role and sends them an invite email automatically. That person signs in with their Ninjacart Google account — no password to set or share.</p>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3 max-w-xl">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">Email <span className="text-red-500">*</span></label>
                  <input type="email" value={inviteForm.email} onChange={(e) => setInviteForm((p) => ({ ...p, email: e.target.value }))}
                    placeholder="name@ninjacart.com"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">Role <span className="text-red-500">*</span></label>
                  <select value={inviteForm.role} onChange={(e) => setInviteForm((p) => ({ ...p, role: e.target.value, warehouse_ids: [] }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                    <option value="PM_STORE_EXEC">PM Store Exec</option>
                    <option value="CC_EXEC">CC Exec</option>
                    <option value="FC_EXEC">FC Exec</option>
                    <option value="FAC_INDENT">Facility Indent Only</option>
                    <option value="ADMIN">Admin</option>
                    <option value="PROCUREMENT">Procurement</option>
                    <option value="PM_CONFIG">PM Config</option>
                    <option value="QC">QC</option>
                  </select>
                </div>
              </div>
              {inviteForm.role === 'PM_STORE_EXEC' && (
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">PM Store Facility <span className="text-red-500">*</span></label>
                  <div className="flex flex-wrap gap-2">
                    {pmStoreWarehouses.map((w) => {
                      const checked = inviteForm.warehouse_ids.includes(w.id);
                      return (
                        <button key={w.id} type="button"
                          onClick={() => setInviteForm((p) => ({
                            ...p,
                            warehouse_ids: checked ? p.warehouse_ids.filter((id) => id !== w.id) : [...p.warehouse_ids, w.id],
                          }))}
                          className={`text-xs px-2.5 py-1.5 rounded-lg border font-medium ${checked ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-200 text-slate-600'}`}
                        >
                          {w.name}
                        </button>
                      );
                    })}
                    {pmStoreWarehouses.length === 0 && <span className="text-xs text-slate-400">No PM Store facilities found.</span>}
                  </div>
                </div>
              )}
              {['CC_EXEC', 'FC_EXEC'].includes(inviteForm.role) && (
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">Facility <span className="text-red-500">*</span></label>
                  <div className="flex flex-wrap gap-2">
                    {facilityWarehouses.filter((w) => w.warehouse_type === (inviteForm.role === 'CC_EXEC' ? 'CC' : 'FC')).map((w) => {
                      const checked = inviteForm.warehouse_ids.includes(Number(w.id));
                      return (
                        <button key={w.id} type="button"
                          onClick={() => setInviteForm((p) => ({
                            ...p,
                            warehouse_ids: checked ? p.warehouse_ids.filter((id) => id !== Number(w.id)) : [...p.warehouse_ids, Number(w.id)],
                          }))}
                          className={`text-xs px-2.5 py-1.5 rounded-lg border font-medium ${checked ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-200 text-slate-600'}`}
                        >
                          {w.name}
                        </button>
                      );
                    })}
                    {facilityWarehouses.filter((w) => w.warehouse_type === (inviteForm.role === 'CC_EXEC' ? 'CC' : 'FC')).length === 0 && <span className="text-xs text-slate-400">No {inviteForm.role === 'CC_EXEC' ? 'CC' : 'FC'} facilities found.</span>}
                  </div>
                </div>
              )}
              {inviteForm.role === 'FAC_INDENT' && (
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">City <span className="text-red-500">*</span></label>
                  <p className="text-xs text-slate-400 mb-1.5">Grants access to every CC/FC facility in the selected city — indent uploads name the facility per row, so this role isn't scoped to just one.</p>
                  <select
                    value={(() => {
                      const ids = new Set(inviteForm.warehouse_ids.map(Number));
                      const city = facilityWarehouses.find((w) => ids.has(Number(w.id)))?.city;
                      return city || '';
                    })()}
                    onChange={(e) => {
                      const cityIds = facilityWarehouses.filter((w) => w.city === e.target.value).map((w) => Number(w.id));
                      setInviteForm((p) => ({ ...p, warehouse_ids: cityIds }));
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                    <option value="" disabled>Select…</option>
                    {[...new Set(facilityWarehouses.map((w) => w.city).filter(Boolean))].sort().map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
              )}
              {inviteForm.role !== 'ADMIN' && (
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">Business Unit <span className="text-red-500">*</span></label>
                  <div className="flex flex-wrap gap-2">
                    {businessUnits.map((bu) => {
                      const checked = inviteForm.business_unit_ids.includes(bu.id);
                      return (
                        <button key={bu.id} type="button"
                          onClick={() => setInviteForm((p) => ({
                            ...p,
                            business_unit_ids: checked ? p.business_unit_ids.filter((id) => id !== bu.id) : [...p.business_unit_ids, bu.id],
                          }))}
                          className={`text-xs px-2.5 py-1.5 rounded-lg border font-medium ${checked ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-200 text-slate-600'}`}
                        >
                          {bu.name}
                        </button>
                      );
                    })}
                    {businessUnits.length === 0 && <span className="text-xs text-slate-400">No Business Units found — add one in the Facilities tab.</span>}
                  </div>
                </div>
              )}
              {inviteError && (
                <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
                  <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{inviteError}
                </div>
              )}
              {inviteSuccess && (
                <div className="flex items-start gap-2 text-sm text-emerald-700 bg-emerald-50 rounded-lg px-3 py-2">
                  <CheckCircle2 size={15} className="mt-0.5 flex-shrink-0" />{inviteSuccess}
                </div>
              )}
              <button onClick={submitInvite} disabled={inviteSubmitting}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
                {inviteSubmitting ? 'Inviting…' : 'Invite'}
              </button>
            </div>

            {usersLoading ? (
              <div className="py-8 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</div>
            ) : (
              <div data-tour="users-table" className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
                <table className="w-full text-sm min-w-[500px]">
                  <thead className="bg-slate-50 text-slate-500 text-xs">
                    <tr>
                      <th className="text-left px-4 py-2.5">Email</th>
                      <th className="text-left px-4 py-2.5">Name</th>
                      <th className="text-left px-4 py-2.5">Role</th>
                      <th className="text-left px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {googleUsers.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">No invited users yet</td></tr>}
                    {googleUsers.map((u) => (
                      <tr key={u.id} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-3 text-slate-800 font-medium">{u.email}</td>
                        <td className="px-4 py-3 text-slate-600">{u.name}</td>
                        <td className="px-4 py-3"><Badge tone="gray">{u.role.replace(/_/g, ' ')}</Badge></td>
                        <td className="px-4 py-3">
                          {!u.is_active ? <Badge tone="red">Inactive</Badge>
                            : u.has_signed_in ? <Badge tone="green">Active</Badge>
                            : <Badge tone="amber">Invited — awaiting first sign-in</Badge>}
                        </td>
                        <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                          <button
                            onClick={() => setEditUserModal({ id: u.id, role: u.role, warehouse_ids: (u.warehouse_ids ?? []).map(Number), business_unit_ids: (u.business_unit_ids ?? []).map(Number), is_active: u.is_active })}
                            className="text-xs px-2 py-1 rounded-md bg-slate-50 text-slate-600 hover:bg-slate-100 font-medium"
                          >Edit</button>
                          <button
                            onClick={() => toggleUserActive(u)}
                            className={`text-xs px-2 py-1 rounded-md font-medium ${u.is_active ? 'bg-red-50 text-red-600 hover:bg-red-100' : 'bg-emerald-50 text-emerald-600 hover:bg-emerald-100'}`}
                          >{u.is_active ? 'Deactivate' : 'Activate'}</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* ── Section B: Password Accounts (receipt-app roles + admin@packtrack.local) ── */}
          <div className="space-y-3">
            <div>
              <h4 className="font-semibold text-slate-800 text-sm">Password Accounts</h4>
              <p className="text-xs text-slate-500 mt-0.5">Legacy CC/FC facility accounts and the local test admin account, created before Google sign-in supported these roles. Reset passwords here.</p>
            </div>
            {usersLoading ? (
              <div className="py-8 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</div>
            ) : (
              <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
                <table className="w-full text-sm min-w-[500px]">
                  <thead className="bg-slate-50 text-slate-500 text-xs">
                    <tr>
                      <th className="text-left px-4 py-2.5">Email</th>
                      <th className="text-left px-4 py-2.5">Name</th>
                      <th className="text-left px-4 py-2.5">Role</th>
                      <th className="text-left px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {passwordUsers.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">No users</td></tr>}
                    {passwordUsers.map((u) => (
                      <tr key={u.id} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-3 text-slate-800 font-medium">{u.email}</td>
                        <td className="px-4 py-3 text-slate-600">{u.name}</td>
                        <td className="px-4 py-3"><Badge tone="gray">{u.role.replace(/_/g, ' ')}</Badge></td>
                        <td className="px-4 py-3">
                          <Badge tone={u.is_active ? 'green' : 'red'}>{u.is_active ? 'Active' : 'Inactive'}</Badge>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            onClick={() => { setResetModal(u); setResetPassword(''); setResetConfirm(''); setResetError(''); }}
                            className="text-xs px-2 py-1 rounded-md bg-blue-50 text-blue-600 hover:bg-blue-100 font-medium"
                          >
                            Reset Password
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
        );
      })()}

      {editUserModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="font-bold text-slate-900">Edit User</div>
              <button onClick={() => setEditUserModal(null)} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">Role</label>
              <select value={editUserModal.role} onChange={(e) => setEditUserModal((p) => ({ ...p, role: e.target.value, warehouse_ids: [] }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                <option value="PM_STORE_EXEC">PM Store Exec</option>
                <option value="CC_EXEC">CC Exec</option>
                <option value="FC_EXEC">FC Exec</option>
                <option value="FAC_INDENT">Facility Indent Only</option>
                <option value="ADMIN">Admin</option>
                <option value="PROCUREMENT">Procurement</option>
                <option value="PM_CONFIG">PM Config</option>
                <option value="QC">QC</option>
              </select>
            </div>
            {editUserModal.role === 'PM_STORE_EXEC' && (
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">PM Store Facility</label>
                <div className="flex flex-wrap gap-2">
                  {pmStoreWarehouses.map((w) => {
                    const checked = editUserModal.warehouse_ids.includes(w.id);
                    return (
                      <button key={w.id} type="button"
                        onClick={() => setEditUserModal((p) => ({
                          ...p,
                          warehouse_ids: checked ? p.warehouse_ids.filter((id) => id !== w.id) : [...p.warehouse_ids, w.id],
                        }))}
                        className={`text-xs px-2.5 py-1.5 rounded-lg border font-medium ${checked ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-200 text-slate-600'}`}
                      >
                        {w.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {['CC_EXEC', 'FC_EXEC'].includes(editUserModal.role) && (
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Facility</label>
                <div className="flex flex-wrap gap-2">
                  {facilityWarehouses.filter((w) => w.warehouse_type === (editUserModal.role === 'CC_EXEC' ? 'CC' : 'FC')).map((w) => {
                    const checked = editUserModal.warehouse_ids.includes(Number(w.id));
                    return (
                      <button key={w.id} type="button"
                        onClick={() => setEditUserModal((p) => ({
                          ...p,
                          warehouse_ids: checked ? p.warehouse_ids.filter((id) => id !== Number(w.id)) : [...p.warehouse_ids, Number(w.id)],
                        }))}
                        className={`text-xs px-2.5 py-1.5 rounded-lg border font-medium ${checked ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-200 text-slate-600'}`}
                      >
                        {w.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {editUserModal.role === 'FAC_INDENT' && (
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">City</label>
                <p className="text-xs text-slate-400 mb-1.5">Grants access to every CC/FC facility in the selected city — indent uploads name the facility per row, so this role isn't scoped to just one.</p>
                <select
                  value={(() => {
                    const ids = new Set(editUserModal.warehouse_ids.map(Number));
                    const city = facilityWarehouses.find((w) => ids.has(Number(w.id)))?.city;
                    return city || '';
                  })()}
                  onChange={(e) => {
                    const cityIds = facilityWarehouses.filter((w) => w.city === e.target.value).map((w) => Number(w.id));
                    setEditUserModal((p) => ({ ...p, warehouse_ids: cityIds }));
                  }}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  <option value="" disabled>Select…</option>
                  {[...new Set(facilityWarehouses.map((w) => w.city).filter(Boolean))].sort().map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
            )}
            {editUserModal.role !== 'ADMIN' && (
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Business Unit</label>
                <div className="flex flex-wrap gap-2">
                  {businessUnits.map((bu) => {
                    const checked = editUserModal.business_unit_ids.includes(bu.id);
                    return (
                      <button key={bu.id} type="button"
                        onClick={() => setEditUserModal((p) => ({
                          ...p,
                          business_unit_ids: checked ? p.business_unit_ids.filter((id) => id !== bu.id) : [...p.business_unit_ids, bu.id],
                        }))}
                        className={`text-xs px-2.5 py-1.5 rounded-lg border font-medium ${checked ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-200 text-slate-600'}`}
                      >
                        {bu.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {editUserError && (
              <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
                <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{editUserError}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button onClick={() => setEditUserModal(null)} className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 rounded-lg">Cancel</button>
              <button onClick={submitEditUser} disabled={editUserSubmitting}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
                {editUserSubmitting ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === 'facilities' && (
        <div data-tour="facilities-section" className="space-y-6">
          <div>
            <h4 className="font-semibold text-slate-800 text-sm">Business Units</h4>
            <p className="text-xs text-slate-500 mt-0.5">Every facility belongs to exactly one Business Unit. Users are granted one or more BUs — a user can only operate on a facility if it's in a BU they're assigned to (the Central PM Store is exempt).</p>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3 max-w-lg">
            <div className="flex flex-wrap gap-2">
              {businessUnits.map((bu) => (
                <Badge key={bu.id} tone={bu.is_active ? 'gray' : 'red'}>{bu.name} ({bu.code})</Badge>
              ))}
              {businessUnits.length === 0 && <span className="text-xs text-slate-400">No Business Units yet.</span>}
            </div>
            <div className="grid grid-cols-[1fr_1fr_auto] gap-2 items-end">
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Code</label>
                <input value={newBuForm.code} onChange={(e) => setNewBuForm((p) => ({ ...p, code: e.target.value }))}
                  placeholder="e.g. MYNTRA" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Name</label>
                <input value={newBuForm.name} onChange={(e) => setNewBuForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="e.g. Myntra" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <button onClick={submitNewBu} disabled={newBuSubmitting}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
                {newBuSubmitting ? 'Adding…' : 'Add BU'}
              </button>
            </div>
            {newBuError && (
              <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
                <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{newBuError}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between">
            <h4 className="font-semibold text-slate-800 text-sm">Facilities</h4>
            <button onClick={() => setFacilityModal({ code: '', name: '', city: '', warehouse_type: 'CC', business_unit_id: businessUnits[0]?.id ?? null })}
              className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-medium hover:bg-blue-700">
              + New Facility
            </button>
          </div>
          {facilitiesLoading ? (
            <div className="py-8 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</div>
          ) : (
            <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
              <table className="w-full text-sm min-w-[600px]">
                <thead className="bg-slate-50 text-slate-500 text-xs">
                  <tr>
                    <th className="text-left px-4 py-2.5">Code</th>
                    <th className="text-left px-4 py-2.5">Name</th>
                    <th className="text-left px-4 py-2.5">City</th>
                    <th className="text-left px-4 py-2.5">Type</th>
                    <th className="text-left px-4 py-2.5">Business Unit</th>
                    <th className="text-left px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {facilitiesList.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-400">No facilities</td></tr>}
                  {facilitiesList.map((f) => (
                    <tr key={f.id} className="border-t border-slate-100 hover:bg-slate-50">
                      <td className="px-4 py-3 text-slate-800 font-medium">{f.code}</td>
                      <td className="px-4 py-3 text-slate-600">{f.name}</td>
                      <td className="px-4 py-3 text-slate-600">{f.city}</td>
                      <td className="px-4 py-3"><Badge tone="gray">{f.warehouse_type}</Badge></td>
                      <td className="px-4 py-3 text-slate-600">{f.business_unit_name}</td>
                      <td className="px-4 py-3">
                        <button onClick={() => toggleFacilityActive(f)}>
                          <Badge tone={f.is_active ? 'green' : 'red'}>{f.is_active ? 'Active' : 'Inactive'}</Badge>
                        </button>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          onClick={() => setFacilityModal({ id: f.id, code: f.code, name: f.name, city: f.city, warehouse_type: f.warehouse_type, business_unit_id: Number(f.business_unit_id), approver_user_id: f.approver_user_id ? Number(f.approver_user_id) : null })}
                          className="text-xs px-2 py-1 rounded-md bg-blue-50 text-blue-600 hover:bg-blue-100 font-medium"
                        >
                          Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {facilityModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="font-bold text-slate-900">{facilityModal.id ? 'Edit Facility' : 'New Facility'}</div>
              <button onClick={() => setFacilityModal(null)} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Code {!facilityModal.id && <span className="text-red-500">*</span>}</label>
                <input value={facilityModal.code} disabled={!!facilityModal.id}
                  onChange={(e) => setFacilityModal((p) => ({ ...p, code: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm disabled:bg-slate-50 disabled:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Type <span className="text-red-500">*</span></label>
                <select value={facilityModal.warehouse_type} onChange={(e) => setFacilityModal((p) => ({ ...p, warehouse_type: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  <option value="PM_STORE">PM Store</option>
                  <option value="CC">CC</option>
                  <option value="FC">FC</option>
                </select>
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">Name <span className="text-red-500">*</span></label>
              <input value={facilityModal.name} onChange={(e) => setFacilityModal((p) => ({ ...p, name: e.target.value }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">City <span className="text-red-500">*</span></label>
                {(() => {
                  const knownCities = [...new Set(facilitiesList.map((f) => f.city).filter(Boolean))].sort();
                  const isKnown = knownCities.includes(facilityModal.city);
                  return (
                    <>
                      <select value={isKnown ? facilityModal.city : (facilityModal.city ? '__new__' : '')}
                        onChange={(e) => setFacilityModal((p) => ({ ...p, city: e.target.value === '__new__' ? '' : e.target.value }))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                        <option value="" disabled>Select…</option>
                        {knownCities.map((c) => <option key={c} value={c}>{c}</option>)}
                        <option value="__new__">+ Add new city</option>
                      </select>
                      {!isKnown && (
                        <input value={facilityModal.city} onChange={(e) => setFacilityModal((p) => ({ ...p, city: e.target.value }))}
                          placeholder="New city name" autoFocus
                          className="mt-1.5 w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      )}
                    </>
                  );
                })()}
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Business Unit <span className="text-red-500">*</span></label>
                <select value={facilityModal.business_unit_id ?? ''} onChange={(e) => setFacilityModal((p) => ({ ...p, business_unit_id: Number(e.target.value) }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  <option value="" disabled>Select…</option>
                  {businessUnits.map((bu) => <option key={bu.id} value={bu.id}>{bu.name}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">
                Approver {facilityModal.warehouse_type === 'PM_STORE' && <span className="text-slate-400 font-normal">(for priced Adhoc GRN approval)</span>}
              </label>
              <select value={facilityModal.approver_user_id ?? ''} onChange={(e) => setFacilityModal((p) => ({ ...p, approver_user_id: e.target.value ? Number(e.target.value) : null }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                <option value="">None</option>
                {usersList.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role?.replace('_', ' ')})</option>)}
              </select>
            </div>
            {facilityError && (
              <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
                <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{facilityError}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button onClick={() => setFacilityModal(null)} className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 rounded-lg">Cancel</button>
              <button onClick={submitFacility} disabled={facilitySubmitting}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
                {facilitySubmitting ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {resetModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="font-bold text-slate-900">Reset Password</div>
              <button onClick={() => setResetModal(null)} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
            </div>
            <div className="text-sm text-slate-500">
              Set a new password for <span className="font-semibold text-slate-800">{resetModal.email}</span>. Communicate the new password to the user directly.
            </div>
            <div className="space-y-3">
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">New Password <span className="text-red-500">*</span></label>
                <input type="password" value={resetPassword} onChange={(e) => setResetPassword(e.target.value)}
                  placeholder="Min. 8 characters"
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Confirm Password <span className="text-red-500">*</span></label>
                <input type="password" value={resetConfirm} onChange={(e) => setResetConfirm(e.target.value)}
                  placeholder="Re-enter new password"
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            </div>
            {resetError && (
              <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
                <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{resetError}
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={() => setResetModal(null)} className="flex-1 py-2.5 border border-slate-200 rounded-lg text-sm font-medium text-slate-600 hover:bg-slate-50">
                Cancel
              </button>
              <button onClick={submitResetPassword} disabled={resetSubmitting}
                className="flex-1 py-2.5 bg-blue-600 text-white rounded-lg text-sm font-semibold hover:bg-blue-700 disabled:opacity-60 flex items-center justify-center gap-2">
                {resetSubmitting ? <><RefreshCw size={14} className="animate-spin" /> Resetting…</> : 'Reset Password'}
              </button>
            </div>
          </div>
        </div>
      )}

      {reverseModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="font-bold text-slate-900">
                {reverseModal.action === 'reverse-force-complete' ? 'Reverse Force Complete' : `Cancel ${reverseModal.type === 'purchase-orders' ? 'PO' : 'Issue'}`}
              </div>
              <button onClick={() => setReverseModal(null)} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
            </div>
            <div className="text-sm text-slate-500">
              {reverseModal.action === 'reverse-force-complete'
                ? <>You are about to undo the Force Complete on <span className="font-semibold text-slate-800">{reverseModal.ref}</span>, reopening it at its correct received-qty status. This action is logged.</>
                : <>You are about to cancel <span className="font-semibold text-slate-800">{reverseModal.ref}</span>. This action is logged and cannot be undone.</>}
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">Reason <span className="text-red-500">*</span></label>
              <textarea rows={3} value={reverseReason} onChange={(e) => setReverseReason(e.target.value)}
                placeholder={reverseModal.action === 'reverse-force-complete' ? 'Explain why the Force Complete is being reversed…' : 'Explain why this is being cancelled…'}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 resize-none" />
            </div>
            {reverseError && (
              <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
                <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{reverseError}
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={() => setReverseModal(null)} className="flex-1 py-2.5 border border-slate-200 rounded-lg text-sm font-medium text-slate-600 hover:bg-slate-50">
                Back
              </button>
              <button onClick={submitReverse} disabled={reverseSubmitting}
                className="flex-1 py-2.5 bg-red-600 text-white rounded-lg text-sm font-semibold hover:bg-red-700 disabled:opacity-60 flex items-center justify-center gap-2">
                {reverseSubmitting ? <><RefreshCw size={14} className="animate-spin" /> Cancelling…</> : 'Confirm Cancel'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── DOWNLOADS SECTION ────────────────────────────────────────────────────────
function DownloadsSection({ token }) {
  const hdrs = { Authorization: `Bearer ${token}` };
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(true);

  function load() {
    setLoading(true);
    fetch(`${BASE_URL}/api/v1/admin/downloads`, { headers: hdrs })
      .then((r) => r.json())
      .then((d) => setList(Array.isArray(d) ? d : []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }

  useEffect(() => { load(); }, []);

  async function handleDownload(row) {
    const endpoint = row.type === 'indent'
      ? `${BASE_URL}/api/v1/indents/batches/${row.batch_ref}/download`
      : `${BASE_URL}/api/v1/purchase-orders/batches/${row.batch_ref}/download`;
    const r = await fetch(endpoint, { headers: hdrs });
    const d = await r.json();
    if (d.url) window.open(d.url, '_blank');
  }

  return (
    <div data-tour="downloads-section" className="space-y-4 max-w-4xl">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-bold text-slate-900">Downloads</h2>
          <p className="text-sm text-slate-500">Original indent and PO source files. Links are generated fresh on demand and expire after 1 hour.</p>
        </div>
        <button onClick={load} className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700">
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      {loading ? (
        <div className="py-16 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</div>
      ) : list.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 py-16 text-center text-slate-400 text-sm">
          No files stored yet. Files are saved automatically from the next upload onwards.
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
          <table className="w-full text-sm min-w-[600px]">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr>
                <th className="text-left px-4 py-2.5">Type</th>
                <th className="text-left px-4 py-2.5">Batch Ref</th>
                <th className="text-left px-4 py-2.5">Filename</th>
                <th className="text-left px-4 py-2.5">Uploaded</th>
                <th className="text-left px-4 py-2.5">Uploaded By</th>
                <th className="text-right px-4 py-2.5">Rows</th>
                <th className="px-4 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {list.map((row) => (
                <tr key={row.batch_ref} className="border-t border-slate-100 hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <Badge tone={row.type === 'indent' ? 'blue' : 'amber'}>{row.type === 'indent' ? 'Indent' : 'PO'}</Badge>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-600">{row.batch_ref}</td>
                  <td className="px-4 py-3 text-slate-700 max-w-xs truncate" title={row.source_filename}>{row.source_filename}</td>
                  <td className="px-4 py-3 text-slate-500 whitespace-nowrap">{new Date(row.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}</td>
                  <td className="px-4 py-3 text-slate-500">{row.uploaded_by_name || '—'}</td>
                  <td className="px-4 py-3 text-right text-slate-600">{row.valid_rows}</td>
                  <td className="px-4 py-3 text-right">
                    <button onClick={() => handleDownload(row)}
                      className="flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-md bg-blue-50 text-blue-600 hover:bg-blue-100 font-medium">
                      <Download size={12} /> Download
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── LEDGER SECTION ───────────────────────────────────────────────────────────
const MOVEMENT_META = {
  GRN_INWARD:       { label: 'Vendor GRN',            dir: 'in',  tone: 'green' },
  RECEIPT_IN:       { label: 'Received from PM Store', dir: 'in',  tone: 'green' },
  ISSUE_OUT:        { label: 'Dispatched',             dir: 'out', tone: 'red'   },
  CONSUMPTION:      { label: 'Consumed',               dir: 'out', tone: 'red'   },
  AUDIT_ADJUSTMENT: { label: 'Audit Adjustment',       dir: 'adj', tone: 'amber' },
};

function fmtLedgerQty(row) {
  const n = Math.abs(Number(row.qty_delta));
  if (row.stickers_per_roll) return `${(n / Number(row.stickers_per_roll)).toFixed(2)} rolls`;
  if (row.meters_per_unit)   return `${(n / Number(row.meters_per_unit)).toFixed(2)} rolls`;
  if (row.pieces_per_kg)     return `${(n / Number(row.pieces_per_kg)).toFixed(3)} Kg`;
  return `${n % 1 === 0 ? n : n.toFixed(3)} ${row.unit}`;
}

function LedgerSection({ token }) {
  const hdrs = { Authorization: `Bearer ${token}` };
  const today = new Date().toISOString().slice(0, 10);
  const thirtyAgo = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);

  const [warehouses, setWarehouses] = useState([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [dateFrom, setDateFrom] = useState(thirtyAgo);
  const [dateTo, setDateTo] = useState(today);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    fetch(`${BASE_URL}/api/v1/warehouses`, { headers: hdrs })
      .then(r => r.json())
      .then(d => setWarehouses(d.data ?? []))
      .catch(() => {});
  }, []);

  async function fetchLedger() {
    if (!warehouseId) { setError('Select a facility first.'); return; }
    setError(''); setLoading(true); setSearched(true);
    try {
      const p = new URLSearchParams({ warehouse_id: warehouseId, date_from: dateFrom, date_to: dateTo });
      const res = await fetch(`${BASE_URL}/api/v1/ledger?${p}`, { headers: hdrs });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed to load ledger');
      setRows(Array.isArray(data) ? data : []);
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }

  const countIn  = rows.filter(r => Number(r.qty_delta) > 0).length;
  const countOut = rows.filter(r => Number(r.qty_delta) < 0).length;
  const countAdj = rows.filter(r => Number(r.qty_delta) === 0).length;

  function exportCsv() {
    const wh = warehouses.find(w => String(w.id) === String(warehouseId));
    const header = ['Date', 'Material Code', 'Material Name', 'Movement', 'In', 'Out', 'Reason'];
    const dataRows = rows.map(r => {
      const delta = Number(r.qty_delta);
      return [
        r.movement_date?.slice(0, 10),
        r.material_code,
        r.material_name,
        MOVEMENT_META[r.movement_type]?.label ?? r.movement_type,
        delta > 0 ? delta : '',
        delta < 0 ? Math.abs(delta) : '',
        r.reason,
      ];
    });
    downloadCSV(`ledger-${wh?.code ?? warehouseId}-${dateFrom}-${dateTo}.csv`, [header, ...dataRows]);
  }

  return (
    <div className="space-y-4 max-w-5xl">
      <div>
        <h2 className="text-lg font-bold text-slate-900">Stock Ledger</h2>
        <p className="text-sm text-slate-500">All stock movements for a facility — inwards, outwards, consumption, and adjustments.</p>
      </div>

      <div data-tour="ledger-filter" className="bg-white rounded-xl border border-slate-200 p-4 flex flex-wrap gap-3 items-end">
        <div className="flex-1 min-w-[200px]">
          <label className="text-xs font-medium text-slate-500 mb-1 block">Facility <span className="text-red-500">*</span></label>
          <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)}
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
            <option value="">Select facility…</option>
            {warehouses.map(w => <option key={w.id} value={w.id}>{w.name} ({w.code})</option>)}
          </select>
        </div>
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">From</label>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
            className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        </div>
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">To</label>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
            className="px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        </div>
        <button onClick={fetchLedger} disabled={loading}
          className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium disabled:opacity-60">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> {loading ? 'Loading…' : 'View'}
        </button>
        {rows.length > 0 && (
          <button onClick={exportCsv} className="flex items-center gap-1.5 px-3 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50">
            <Download size={14} /> Export
          </button>
        )}
      </div>

      {error && <div className="text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {searched && !loading && rows.length > 0 && (
        <div className="grid grid-cols-3 gap-3">
          <div className="bg-green-50 border border-green-100 rounded-xl p-4 flex items-center gap-3">
            <ArrowDownCircle size={20} className="text-green-600 flex-shrink-0" />
            <div>
              <div className="text-xs text-green-700 font-medium">Inward movements</div>
              <div className="text-lg font-bold text-green-800">{countIn}</div>
            </div>
          </div>
          <div className="bg-red-50 border border-red-100 rounded-xl p-4 flex items-center gap-3">
            <ArrowUpCircle size={20} className="text-red-600 flex-shrink-0" />
            <div>
              <div className="text-xs text-red-700 font-medium">Outward movements</div>
              <div className="text-lg font-bold text-red-800">{countOut}</div>
            </div>
          </div>
          <div className="bg-amber-50 border border-amber-100 rounded-xl p-4 flex items-center gap-3">
            <BookOpen size={20} className="text-amber-600 flex-shrink-0" />
            <div>
              <div className="text-xs text-amber-700 font-medium">Total entries</div>
              <div className="text-lg font-bold text-amber-800">{rows.length}</div>
            </div>
          </div>
        </div>
      )}

      {searched && !loading && rows.length === 0 && (
        <div className="bg-white rounded-xl border border-slate-200 py-14 text-center text-slate-400 text-sm">
          No movements found for this facility and date range.
        </div>
      )}

      {rows.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
          <table className="w-full text-sm min-w-[700px]">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr>
                <th className="text-left px-4 py-2.5">Date</th>
                <th className="text-left px-4 py-2.5">Material</th>
                <th className="text-left px-4 py-2.5">Movement</th>
                <th className="text-right px-4 py-2.5 text-green-700">In</th>
                <th className="text-right px-4 py-2.5 text-red-700">Out</th>
                <th className="text-left px-4 py-2.5">Reason</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => {
                const delta = Number(row.qty_delta);
                const meta = MOVEMENT_META[row.movement_type] ?? { label: row.movement_type, dir: 'adj', tone: 'gray' };
                const dispQty = fmtLedgerQty(row);
                return (
                  <tr key={row.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-3 text-slate-500 whitespace-nowrap text-xs">{row.movement_date?.slice(0, 10)}</td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-800 text-xs">{row.material_code}</div>
                      <div className="text-slate-400 text-xs">{row.material_name}</div>
                    </td>
                    <td className="px-4 py-3"><Badge tone={meta.tone}>{meta.label}</Badge></td>
                    <td className="px-4 py-3 text-right font-mono text-xs">
                      {delta > 0 ? <span className="text-green-700 font-semibold">{dispQty}</span> : '—'}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs">
                      {delta < 0 ? <span className="text-red-600 font-semibold">{dispQty}</span> : '—'}
                    </td>
                    <td className="px-4 py-3 text-slate-500 text-xs max-w-xs truncate" title={row.reason}>{row.reason}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── APP SHELL ────────────────────────────────────────────────────────────────
export default function App() {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(null);
  const [section, setSection] = useState('dashboard');
  const [showTour, setShowTour] = useState(false);
  const [adminTabForTour, setAdminTabForTour] = useState(null);

  function finishTour() {
    setShowTour(false);
    setAdminTabForTour(null);
    if (user) { try { localStorage.setItem(`packtrack_tour_done_${user.role}`, '1'); } catch (_) {} }
  }

  if (!user) return (
    <LoginScreen onLogin={(t, u) => {
      setToken(t); setUser(u);
      setSection(['CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'FAC_INDENT'].includes(u.role) ? 'indent' : u.role === 'ADMIN' ? 'admin' : 'dashboard');
      let tourDone = false; try { tourDone = !!localStorage.getItem(`packtrack_tour_done_${u.role}`); } catch (_) {}
      if (!tourDone) setShowTour(true);
    }} />
  );

  const NAV = [
    { id: 'dashboard', label: 'PM Store Dashboard', icon: TrendingUp, roles: ['PM_STORE_EXEC'] },
    { id: 'indent', label: 'Upload Indent', icon: Box, roles: ['CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'FAC_INDENT', 'ADMIN'] },
    { id: 'po', label: 'Upload Purchase Orders', icon: Truck, roles: ['PM_STORE_EXEC', 'ADMIN'] },
    { id: 'ledger', label: 'Stock Ledger', icon: BookOpen, roles: ['PM_STORE_EXEC', 'ADMIN'] },
    { id: 'downloads', label: 'Downloads', icon: Download, roles: ['PM_STORE_EXEC', 'ADMIN'] },
    { id: 'admin', label: 'Admin Panel', icon: Shield, roles: ['ADMIN'] },
  ].filter((n) => n.roles.includes(user.role));

  return (
    <div className="min-h-screen bg-slate-50 flex">
      <div className="w-60 bg-slate-900 flex flex-col flex-shrink-0">
        <div className="p-4 flex items-center gap-2 border-b border-slate-800">
          <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center"><Package size={16} className="text-white" /></div>
          <span className="font-bold text-white">PackTrack</span>
        </div>
        <div data-tour="admin-nav" className="flex-1 p-2 space-y-1">
          {NAV.map((n) => (
            <button key={n.id} onClick={() => setSection(n.id)} className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${section === n.id ? 'bg-blue-600 text-white' : 'text-slate-300 hover:bg-slate-800'}`}>
              <n.icon size={16} /> {n.label}
            </button>
          ))}
        </div>
        <div className="p-3 border-t border-slate-800">
          <div className="flex items-center gap-2 px-2 mb-2">
            <div className="w-7 h-7 rounded-full bg-blue-600 text-white text-xs font-bold flex items-center justify-center">{user.name.charAt(0)}</div>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-white truncate">{user.name}</div>
              <div className="text-xs text-slate-400">{user.role.replace('_', ' ')}</div>
            </div>
          </div>
          <button onClick={() => { setUser(null); setToken(null); }} className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-sm text-slate-400 hover:bg-slate-800 hover:text-white">
            <LogOut size={14} /> Sign Out
          </button>
        </div>
      </div>

      <div className="flex-1 p-6 overflow-y-auto">
        {section === 'dashboard' && <DashboardSection token={token} />}
        {section === 'indent' && <IndentUploadSection token={token} />}
        {section === 'po' && <POUploadSection token={token} />}
        {section === 'ledger' && <LedgerSection token={token} />}
        {section === 'downloads' && <DownloadsSection token={token} />}
        {section === 'admin' && <AdminPanel token={token} tabOverride={adminTabForTour} />}
      </div>

      <button
        data-tour="tour-btn-portal"
        onClick={() => setShowTour(true)}
        className="fixed bottom-6 right-6 w-11 h-11 rounded-full bg-blue-600 text-white shadow-lg flex items-center justify-center text-lg font-bold hover:bg-blue-700 z-50"
        title="Open guided tour"
      >?</button>

      {showTour && (
        <TourOverlay
          onDone={finishTour}
          steps={[
            { target: null, title: 'Welcome to PackTrack Admin', body: 'This tour walks you through every section and button in the portal. Use Next/Prev to navigate or Skip to dismiss at any time.' },
            { target: 'admin-nav', title: 'Sidebar Navigation', body: 'Switch between sections using this sidebar. As admin you have access to Upload Indent, Upload Purchase Orders, Stock Ledger, Downloads, and the Admin Panel (the Overview tab inside it is now your dashboard).', onEnter: () => setSection('admin') },
            { target: 'po-sample-csv', title: 'Download Sample CSV', body: 'Always download the sample before uploading POs. Roll materials use no_of_rolls only (length is stored in the system); other materials use po_qty. Blank cells for unused columns are fine.', onEnter: () => { setSection('po'); setAdminTabForTour(null); } },
            { target: 'po-upload-btn', title: 'Upload Purchase Orders', body: 'After filling the CSV, upload it here. A single po_no can span multiple rows — one row per material under the same PO number.' },
            { target: 'ledger-filter', title: 'Stock Ledger', body: 'View all stock movements for any facility — GRNs, dispatches, consumption, and adjustments. Select a facility and date range, then hit View. Use Export to download the results as CSV.', onEnter: () => setSection('ledger') },
            { target: 'downloads-section', title: 'Downloads', body: 'Every indent and PO file uploaded to the system is stored here. Click Download on any row to get a fresh pre-signed link — links expire after 1 hour.', onEnter: () => setSection('downloads') },
            { target: 'admin-tabs', title: 'Admin Panel Tabs', body: 'The admin panel has 15 tabs: Overview, Purchase Orders, DICE Pending, Adhoc GRN Approvals, Stock Issues, Transit Difference, Current Stock, Audit Log, Materials, SKU Master, Consumption Runs, Consumption History, Min Stock Levels, Users, and Facilities.', onEnter: () => { setSection('admin'); setAdminTabForTour('overview'); } },
            { target: null, title: 'Overview — Multi-City Dashboard', body: 'The landing tab now that there are multiple cities and PM Stores. Top row of KPIs across every city, one card per PM Store (facilities served, open POs, pending indent qty, low stock, last consumption run), a consumption-failure table when the scraper has been failing, low-stock alerts, and a recent-activity feed — all in one place instead of digging through individual tabs.', onEnter: () => setAdminTabForTour('overview') },
            { target: 'admin-refresh', title: 'Refresh', body: 'Re-fetches all data from the server without a full page reload. Use this after making changes in another session.' },
            { target: 'po-filter', title: 'Active / All Toggle', body: 'Active shows only open and partially received POs. Switch to All to include closed, cancelled, and force-completed POs too.', onEnter: () => setAdminTabForTour('pos') },
            { target: 'po-table', title: 'Purchase Orders Table', body: 'Each row is a PO line. The Cancel button withdraws an active PO; Reverse Force Complete (visible on force-completed POs) undoes an accidental close — both require a written reason.' },
            { target: 'dice-pending-table', title: 'DICE Pending', body: 'PO lines pushed by DICE whose item_code isn\'t mapped to a PackTrack material yet — flagged instead of silently rejected. Map the material on the Materials tab, then hit Retry here; DICE doesn\'t need to resend anything.', onEnter: () => setAdminTabForTour('dicePending') },
            { target: 'issues-table', title: 'Stock Issues', body: 'Every dispatch from the PM Store to an FC or CC facility appears here. The Cancel button removes a pending dispatch before it is received at the destination.', onEnter: () => setAdminTabForTour('issues') },
            { target: 'transit-diff-table', title: 'Transit Difference', body: 'Flags dispatches that closed (fully received or force-completed) with a mismatch between what was issued and what was actually accounted for at the destination. Red = short-received, amber = over-received. Only closed dispatches appear here — an in-progress one might still be topped up.', onEnter: () => setAdminTabForTour('transit-diff') },
            { target: 'audit-pagination', title: 'Audit Log', body: 'Every system action is recorded here with the real user who did it — GRNs, force completes, password resets, cancellations. Use Prev and Next to page through 50 records at a time.', onEnter: () => setAdminTabForTour('audit') },
            { target: 'price-section', title: 'Bulk Update PM Prices', body: 'Upload the PM cost file (PackTrack Code + Cost per UOM mentioned) to bulk-update material prices. Every changed price is recorded in the Price Change History table below it — the previous value is never lost.', onEnter: () => setAdminTabForTour('materials') },
            { target: 'scan-cycle-section', title: 'PM Config Scan Cycle', body: 'Upload a Day/Category schedule — each day can list several categories, and the cycle repeats once it passes the last day number. QC/PM Config see today\'s categories as a live "scanned X/Y" soft target on the Scan tab — it never blocks scanning anything else.', onEnter: () => setAdminTabForTour('materials') },
            { target: 'sku-section', title: 'SKU Packaging Master', body: 'Maps each FSN (Ninjacart product code) to its packaging materials, plus an optional per-FSN consumption rate (meters deducted per packed unit, for roll materials) that overrides the material\'s default rate. The daily consumption scraper uses this mapping to deduct PM stock when units are packed at FC/CC.', onEnter: () => setAdminTabForTour('sku') },
            { target: 'sku-sample', title: 'Download SKU Sample', body: 'Download the sample to see the columns read: FSN ID (required), Weight Lot (stored as the SKU\'s name — not the SKU Name column), Source, EAN, Packing Type, Packing Material, optional secondary/tertiary columns for multi-material SKUs, and optional per-tier consumption rate columns for roll materials.' },
            { target: 'sku-upload-btn', title: 'Upload SKU Master', body: 'Upload your filled SKU master CSV here. Existing FSN rows are updated; new ones are inserted. Re-upload whenever the packaging mapping changes.' },
            { target: 'run-now', title: 'Run Consumption Scraper', body: 'Triggers the daily scraper immediately without waiting for the 5am schedule. Use after uploading a new SKU master or if yesterday\'s run failed.', onEnter: () => setAdminTabForTour('consumption') },
            { target: 'msl-filter', title: 'Min Stock Levels — Filter', body: 'Narrows the threshold grid to PM Store, FC, or CC facilities so you can focus edits on one type at a time.', onEnter: () => setAdminTabForTour('msl') },
            { target: null, title: 'Min Stock Levels — Save', body: 'Edit any threshold cell inline — it highlights amber. A Save button appears top-right once edits exist. Hit it to commit all changes at once.' },
            { target: 'users-table', title: 'User Accounts', body: 'Two sections: Invite User adds an email + role (Admin/PM Store Exec/CC Exec/FC Exec/Facility Indent Only/Procurement/PM Config) — that person signs in with their Ninjacart Google account, no password involved; CC/FC roles need a facility picked, Facility Indent Only picks a city instead (grants every CC/FC facility in it, since indent uploads name the facility per row), and every non-Admin role needs at least one Business Unit picked — a user can only act on a facility that\'s both directly assigned to them AND in one of their Business Units (the Central PM Store is exempt from this BU check). Password Accounts (further down) covers legacy CC/FC facility logins and the local test admin account — Reset Password there still works exactly as before. Every invite, role change, and password reset is logged in the audit trail.', onEnter: () => setAdminTabForTour('users') },
            { target: 'facilities-section', title: 'Facilities & Business Units', body: 'Create Business Units here, then create or edit facilities (code, name, city — picked from a dropdown of existing cities, or add a new one — type) and assign each one to exactly one Business Unit. New facilities no longer need a direct DB insert — this tab is the way to add them going forward.', onEnter: () => setAdminTabForTour('facilities') },
            { target: 'tour-btn-portal', title: "You're all set!", body: 'Hit this ? button at the bottom-right any time to replay the tour.' },
          ]}
        />
      )}
    </div>
  );
}

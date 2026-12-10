import { useState, useEffect, useCallback, useRef } from 'react';
import { Package, CheckCircle2, AlertTriangle, Truck, FileText, ChevronRight, ChevronDown, ArrowLeft, RefreshCw, LogIn, LogOut, Zap, ImagePlus, MonitorSmartphone, Download, Plus, X } from 'lucide-react';

function useInstallPrompt() {
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
  const [prompt, setPrompt] = useState(window.__pwaPrompt || null);
  const [showInstructions, setShowInstructions] = useState(false);
  useEffect(() => {
    const onReady = () => setPrompt(window.__pwaPrompt);
    const onInstalled = () => setPrompt(null);
    window.addEventListener('pwaready', onReady);
    window.addEventListener('pwainstalled', onInstalled);
    return () => { window.removeEventListener('pwaready', onReady); window.removeEventListener('pwainstalled', onInstalled); };
  }, []);
  const install = async () => {
    if (prompt) {
      prompt.prompt();
      const { outcome } = await prompt.userChoice;
      if (outcome === 'accepted') setPrompt(null);
    } else {
      setShowInstructions(true);
    }
  };
  return { canInstall: !isStandalone, install, showInstructions, setShowInstructions };
}
import AuditScreen from './AuditScreen.jsx';
import TourOverlay from './TourOverlay.jsx';
import TransferSendScreen from './TransferSendScreen.jsx';

const BASE_URL = '';

function poDispFactor(po) {
  if (po.meters_per_unit) return Number(po.meters_per_unit);
  if (po.stickers_per_roll) return Number(po.stickers_per_roll);
  if (po.pieces_per_kg) return Number(po.pieces_per_kg);
  return 1;
}
function poDispUnit(po) {
  return po.meters_per_unit ? 'rolls' : po.stickers_per_roll ? 'units' : po.pieces_per_kg ? 'Kg' : (po.unit ?? '');
}
function poToDisp(po, baseQty) {
  const factor = poDispFactor(po);
  return factor > 1 ? parseFloat((Number(baseQty) / factor).toFixed(2)) : Number(baseQty);
}

function makeApi(token) {
  async function req(method, path, body) {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    return data;
  }
  return {
    login: (email, password) => req('POST', '/api/v1/auth/login', { email, password }),
    googleLogin: (idToken) => req('POST', '/api/v1/auth/google', { id_token: idToken }),
    listOpenPOs: (warehouseId) => req('GET', `/api/v1/purchase-orders?status=OPEN,PARTIALLY_RECEIVED${warehouseId ? `&warehouse_id=${warehouseId}` : ''}`),
    pendingByFacility: (date) => req('GET', `/api/v1/indents/pending-by-facility${date ? `?date=${date}` : ''}`),
    batchIssue: (payload) => req('POST', '/api/v1/stock-issues/batch', payload),
    createTransfer: (payload) => req('POST', '/api/v1/stock-issues/transfer', payload),
    listWarehouses: () => req('GET', '/api/v1/warehouses'),
    listMaterials: () => req('GET', '/api/v1/materials'),
    postGRN: (payload) => req('POST', '/api/v1/goods-receipts', payload),
    postIssue: (payload) => req('POST', '/api/v1/stock-issues', payload),
    listPendingIssues: (warehouseId) =>
      req('GET', `/api/v1/stock-issues?to_warehouse_id=${warehouseId}&status=DISPATCHED,PARTIALLY_RECEIVED`),
    receiptDefaults: (issueId) => req('GET', `/api/v1/stock-issues/${issueId}/receipt-defaults`),
    confirmReceipt: (payload) => req('POST', '/api/v1/stock-receipts', payload),
    forceComplete: (issueId, reason) => req('POST', `/api/v1/stock-issues/${issueId}/force-complete`, { reason }),
    forcePO: (id, reason) => req('POST', `/api/v1/purchase-orders/${id}/force-complete`, { reason }),
    uploadGrnImage: async (grnId, imageFile) => {
      const fd = new FormData();
      fd.append('invoice_image', imageFile);
      const res = await fetch(`${BASE_URL}/api/v1/goods-receipts/${grnId}/invoice-image`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Image upload failed');
      return data;
    },
    createAdhocGrn: async (fields, imageFile) => {
      const fd = new FormData();
      Object.entries(fields).forEach(([k, v]) => { if (v !== undefined) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : v); });
      fd.append('invoice_image', imageFile);
      const res = await fetch(`${BASE_URL}/api/v1/goods-receipts/adhoc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Adhoc GRN failed');
      return data;
    },
  };
}

function Badge({ children, tone = 'gray' }) {
  const tones = { gray: 'bg-slate-100 text-slate-600', blue: 'bg-blue-100 text-blue-700', amber: 'bg-amber-100 text-amber-700', green: 'bg-green-100 text-green-700', red: 'bg-red-100 text-red-700' };
  return <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${tones[tone]}`}>{children}</span>;
}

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
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const { canInstall, install, showInstructions, setShowInstructions } = useInstallPrompt();
  const googleButtonRef = useRef(null);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const data = await makeApi(null).login(email.trim(), password);
      onLogin(data.token, data.user);
    } catch (err) {
      setError(err.message || 'Login failed');
    } finally {
      setLoading(false);
    }
  }

  const handleGoogleCredential = useCallback(async (idToken) => {
    setError('');
    try {
      const data = await makeApi(null).googleLogin(idToken);
      onLogin(data.token, data.user);
    } catch (err) {
      setError(err.message || 'Google sign-in failed');
    }
  }, [onLogin]);

  useGoogleSignIn(googleButtonRef, handleGoogleCredential);

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <div className="w-14 h-14 rounded-2xl bg-blue-600 text-white flex items-center justify-center mx-auto mb-3">
            <Package size={28} />
          </div>
          <div className="font-bold text-xl text-slate-900">PM Store Ops</div>
          <div className="text-sm text-slate-500 mt-1">PackTrack Pro</div>
        </div>
        {error && (
          <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2 mb-4">
            <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" /><span>{error}</span>
          </div>
        )}
        {GOOGLE_CLIENT_ID && (
          <div className="bg-white rounded-2xl border border-slate-200 p-6 mb-4">
            <div ref={googleButtonRef} className="flex justify-center" />
            <div className="flex items-center gap-2 mt-4">
              <div className="flex-1 h-px bg-slate-200" /><span className="text-xs text-slate-400">or</span><div className="flex-1 h-px bg-slate-200" />
            </div>
          </div>
        )}
        <form onSubmit={handleSubmit} className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
          <div>
            <label className="text-xs font-medium text-slate-500 mb-1 block">Email</label>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required
              className="w-full px-3 py-3 border border-slate-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 mb-1 block">Password</label>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required
              className="w-full px-3 py-3 border border-slate-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <button type="submit" disabled={loading}
            className="w-full py-4 bg-blue-600 text-white rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-60">
            {loading ? <RefreshCw size={16} className="animate-spin" /> : <LogIn size={16} />}
            {loading ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
        {canInstall && (
          <button onClick={install}
            className="mt-4 w-full py-3 border border-slate-200 bg-white text-slate-600 rounded-xl font-medium flex items-center justify-center gap-2 active:bg-slate-50">
            <MonitorSmartphone size={16} /> Add to Home Screen
          </button>
        )}
        {showInstructions && (
          <div className="mt-4 bg-white rounded-2xl border border-slate-200 p-4 text-sm text-slate-700 space-y-2">
            <div className="font-semibold text-slate-900 flex items-center justify-between">
              Add to Home Screen
              <button onClick={() => setShowInstructions(false)} className="text-slate-400 text-lg leading-none">×</button>
            </div>
            <p><span className="font-medium">Android:</span> Tap the three-dot menu (⋮) in Chrome → <em>Add to Home Screen</em></p>
            <p><span className="font-medium">iPhone:</span> Tap the Share button (⎙) in Safari → <em>Add to Home Screen</em></p>
          </div>
        )}
      </div>
    </div>
  );
}

function ForceCompletePanel({ onForce, submitting, error, hint }) {
  const [show, setShow] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <div className="bg-white rounded-xl border border-amber-200 p-4 space-y-3">
      <button onClick={() => setShow((v) => !v)} className="w-full flex items-center gap-2 text-sm font-semibold text-amber-700">
        <Zap size={16} /> Force Complete
        <span className="ml-auto text-xs font-normal text-slate-400">{show ? 'hide' : 'expand'}</span>
      </button>
      {show && (
        <>
          <p className="text-xs text-slate-500">{hint ?? 'Permanently closes this record with no further transactions allowed. Cannot be undone.'}</p>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="Reason for force completing…"
            className="w-full px-3 py-3 border border-amber-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-amber-500 resize-none" />
          {error && (
            <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
              <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{error}
            </div>
          )}
          <button onClick={() => onForce(reason)} disabled={submitting || !reason.trim()}
            className="w-full py-4 bg-amber-600 text-white rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-60">
            {submitting ? <RefreshCw size={16} className="animate-spin" /> : <Zap size={16} />}
            {submitting ? 'Processing...' : 'Force Complete'}
          </button>
        </>
      )}
    </div>
  );
}

// ── GRN screen ───────────────────────────────────────────────────────────────
// Unified receiving inbox: vendor POs (Post GRN) and incoming Stock
// Transfers (from another PM Store, or a CC/FC) both land here, since both
// are "something a PM Store exec needs to receive" — filterable, with a
// distinct color marker per type so they're never confused at a glance.
function GRNScreen({ api, warehouseId }) {
  const [openPOs, setOpenPOs] = useState([]);
  const [transferIssues, setTransferIssues] = useState([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState('');
  const [filter, setFilter] = useState('all'); // 'all' | 'po' | 'transfer'
  const [selectedPO, setSelectedPO] = useState(null);
  const [selectedTransfer, setSelectedTransfer] = useState(null);
  const [transferSuccess, setTransferSuccess] = useState(null);
  const [adhocMode, setAdhocMode] = useState(false);
  const [adhocSuccess, setAdhocSuccess] = useState(null);
  const [grnDate] = useState(new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10));
  const [invoiceNo, setInvoiceNo] = useState('');
  const [inwardQty, setInwardQty] = useState('');
  const [fcReason, setFcReason] = useState('');
  const [forceWord, setForceWord] = useState('');
  const [invoiceImage, setInvoiceImage] = useState(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setFetchError('');
    try {
      const [poData, issueData] = await Promise.all([
        api.listOpenPOs(warehouseId),
        warehouseId ? api.listPendingIssues(warehouseId) : Promise.resolve({ data: [] }),
      ]);
      setOpenPOs(Array.isArray(poData) ? poData : poData.data ?? poData.rows ?? []);
      const rows = issueData.data ?? [];
      setTransferIssues(rows.filter((i) => ['DISPATCHED', 'PARTIALLY_RECEIVED'].includes(i.status)));
    } catch (e) {
      setFetchError(e.message || 'Failed to load open POs');
    } finally {
      setLoading(false);
    }
  }, [api, warehouseId]);

  useEffect(() => { loadAll(); }, [loadAll]);

  function selectTransfer(issue) { setSelectedTransfer(issue); }
  function resetTransferView() { setTransferSuccess(null); setSelectedTransfer(null); loadAll(); }

  function selectPO(po) {
    setSelectedPO(po);
    const remaining = Number(po.remaining_qty ?? po.po_qty);
    setInwardQty(String(poToDisp(po, remaining)));
    setFcReason('');
    setForceWord('');
    setInvoiceImage(null);
    setInvoiceNo('');
    setError('');
  }

  function resetForm() {
    setSuccess(null);
    setSelectedPO(null);
    setInwardQty('');
    setFcReason('');
    setForceWord('');
    setInvoiceImage(null);
    setInvoiceNo('');
    setError('');
    loadAll();
  }

  async function submitGRN(shouldClose = false) {
    setError('');
    setSubmitting(true);
    try {
      const payload = {
        po_id: selectedPO.id,
        grn_qty: Math.round(qty * poDispFactor(selectedPO)),
        grn_date: grnDate,
        invoice_no: invoiceNo,
        has_invoice_attachment: !!invoiceImage,
      };
      if (isOver || shouldClose) payload.force_complete_reason = fcReason;
      const res = await api.postGRN(payload);
      if (invoiceImage && res.id) {
        try { await api.uploadGrnImage(res.id, invoiceImage); } catch (_) {}
      }
      setSuccess({ grn_ref: res.grn_ref ?? res.id, closed: isOver || shouldClose });
    } catch (e) {
      setError(e.message || 'Failed to post GRN.');
    } finally { setSubmitting(false); }
  }

  if (success) {
    return (
      <div className="text-center py-16">
        <CheckCircle2 size={40} className={`mx-auto mb-3 ${success.closed ? 'text-amber-500' : 'text-green-500'}`} />
        <div className="font-bold text-lg text-slate-900">{success.closed ? 'GRN Posted & PO Closed' : 'GRN Posted'}</div>
        <div className="text-sm text-slate-500 mt-1">{success.grn_ref}</div>
        <button onClick={resetForm} className="mt-5 px-5 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium">
          Post Another GRN
        </button>
      </div>
    );
  }

  if (transferSuccess) {
    return (
      <div className="flex flex-col items-center justify-center text-center py-16 space-y-4">
        <div className={`w-16 h-16 rounded-full flex items-center justify-center ${transferSuccess.closed ? 'bg-amber-100 text-amber-600' : 'bg-green-100 text-green-600'}`}>
          <CheckCircle2 size={32} />
        </div>
        <div>
          <div className="font-bold text-lg text-slate-900">{transferSuccess.closed ? 'Receipt Confirmed & Closed' : 'Receipt Confirmed'}</div>
          {transferSuccess.receipt_ref && <div className="text-sm text-slate-500 mt-1">{transferSuccess.receipt_ref}</div>}
        </div>
        <button onClick={resetTransferView} className="mt-1 px-5 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium">
          Back to GRN List
        </button>
      </div>
    );
  }

  if (selectedTransfer) {
    return (
      <IncomingReceiptForm
        issue={selectedTransfer}
        api={api}
        onBack={() => setSelectedTransfer(null)}
        onSubmitted={(info) => setTransferSuccess(info)}
      />
    );
  }

  if (adhocSuccess) {
    return (
      <div className="text-center py-16">
        <CheckCircle2 size={40} className="mx-auto mb-3 text-green-500" />
        <div className="font-bold text-lg text-slate-900">Adhoc GRN Posted</div>
        <div className="text-sm text-slate-500 mt-1">{adhocSuccess.grn_ref}</div>
        <div className="text-xs text-slate-400 mt-1">Not yet linked to a PO — Procurement will map it once the PO is uploaded.</div>
        <button onClick={() => { setAdhocSuccess(null); setAdhocMode(false); loadAll(); }} className="mt-5 px-5 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium">
          Back to GRN List
        </button>
      </div>
    );
  }

  if (adhocMode) {
    return (
      <AdhocGrnForm
        api={api}
        warehouseId={warehouseId}
        onBack={() => setAdhocMode(false)}
        onSubmitted={(info) => setAdhocSuccess(info)}
      />
    );
  }

  if (!selectedPO) {
    const showPOs = filter !== 'transfer';
    const showTransfers = filter !== 'po';
    const nothingAtAll = openPOs.length === 0 && transferIssues.length === 0;
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div><h2 className="text-lg font-bold text-slate-900">Post GRN</h2><p className="text-sm text-slate-500">Receive against a vendor PO, or a Stock Transfer sent to this facility.</p></div>
          <button onClick={loadAll} className="p-2 text-slate-400"><RefreshCw size={16} className={loading ? 'animate-spin' : ''} /></button>
        </div>

        <button
          onClick={() => setAdhocMode(true)}
          title="Adhoc GRN — no PO yet"
          className="fixed bottom-40 right-4 flex items-center gap-2 pl-4 pr-5 py-3 rounded-full bg-blue-600 text-white shadow-lg hover:bg-blue-700 z-50 text-sm font-semibold"
        >
          <Plus size={18} /> Adhoc GRN
        </button>

        <div className="flex gap-1 bg-slate-100 rounded-lg p-1 w-fit">
          {[['all', 'All'], ['po', 'POs'], ['transfer', 'Stock Transfers']].map(([val, label]) => (
            <button key={val} onClick={() => setFilter(val)}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${filter === val ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>
              {label} ({val === 'all' ? openPOs.length + transferIssues.length : val === 'po' ? openPOs.length : transferIssues.length})
            </button>
          ))}
        </div>

        {fetchError && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2"><AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{fetchError}</div>}

        {loading ? <div className="text-center text-sm text-slate-400 py-8">Loading…</div> : (
          <div data-tour="grn-po-list" className="space-y-4">
            {filter === 'all' && nothingAtAll && (
              <div className="text-center text-sm text-slate-500 py-8">Nothing to receive right now.</div>
            )}

            {showPOs && (openPOs.length > 0 || filter === 'po') && (
              <div className="space-y-2">
                {filter === 'all' && openPOs.length > 0 && (
                  <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide px-0.5">Purchase Orders</div>
                )}
                {openPOs.length === 0 && filter === 'po' && (
                  <div className="text-center text-sm text-slate-500 py-8">No open POs found.</div>
                )}
                {openPOs.map((po) => {
                  const remaining = poToDisp(po, Number(po.remaining_qty ?? po.po_qty));
                  const unit = poDispUnit(po);
                  const isPartial = po.status === 'PARTIALLY_RECEIVED';
                  const cardCls = isPartial
                    ? 'w-full bg-amber-50 rounded-xl border border-amber-200 p-4 flex items-center gap-3 text-left hover:border-amber-400 transition-colors'
                    : 'w-full bg-green-50 rounded-xl border border-green-200 p-4 flex items-center gap-3 text-left hover:border-green-400 transition-colors';
                  const iconCls = isPartial
                    ? 'w-10 h-10 rounded-lg bg-amber-100 text-amber-600 flex items-center justify-center flex-shrink-0'
                    : 'w-10 h-10 rounded-lg bg-green-100 text-green-600 flex items-center justify-center flex-shrink-0';
                  return (
                    <button key={po.id} onClick={() => selectPO(po)} className={cardCls}>
                      <div className={iconCls}><Truck size={18} /></div>
                      <div className="flex-1">
                        <div className="font-semibold text-sm text-slate-900">{po.po_no} <span className="text-slate-400">· {po.vendor_name}</span></div>
                        <div className="text-xs text-slate-500">{po.material_code} — {po.material_name}</div>
                      </div>
                      <div className="text-right">
                        <div className="font-bold text-slate-900">{remaining} {unit}</div>
                        <div className="text-xs text-slate-400">remaining of {poToDisp(po, po.po_qty)} {unit}</div>
                      </div>
                      <ChevronRight size={16} className="text-slate-300" />
                    </button>
                  );
                })}
              </div>
            )}

            {showTransfers && (transferIssues.length > 0 || filter === 'transfer') && (
              <div className="space-y-2">
                {filter === 'all' && transferIssues.length > 0 && (
                  <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide px-0.5 mt-2">Stock Transfers</div>
                )}
                {transferIssues.length === 0 && filter === 'transfer' && (
                  <div className="text-center text-sm text-slate-500 py-8">No incoming Stock Transfers.</div>
                )}
                {transferIssues.map((issue) => (
                  <IncomingIssueListItem key={issue.id} issue={issue} onSelect={selectTransfer} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const remainingBase = Number(selectedPO.remaining_qty ?? selectedPO.po_qty);
  const remaining = poToDisp(selectedPO, remainingBase);
  const qty = Number(inwardQty) || 0;
  const isExact = Math.abs(qty - remaining) < 0.001;
  const isUnder = qty > 0 && qty < remaining - 0.001;
  const isOver = qty > remaining + 0.001;

  const needsRemark = isOver;
  const canGRN = qty > 0 && (!isOver || fcReason.trim()) && !submitting;
  const canClose = isUnder && qty > 0 && fcReason.trim() && forceWord === 'FORCE' && !submitting;

  return (
    <div className="space-y-4 pb-32">
      <button onClick={() => setSelectedPO(null)} className="flex items-center gap-1.5 text-sm text-slate-500 font-medium"><ArrowLeft size={15} /> Back</button>

      <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
        <div className="pb-3 border-b border-slate-100">
          <div className="font-semibold text-slate-900">{selectedPO.po_no} <Badge tone="blue">{selectedPO.vendor_name}</Badge></div>
          <div className="text-sm text-slate-500 mt-0.5">{selectedPO.material_code} — {selectedPO.material_name}</div>
        </div>

        {/* PO quantity summary */}
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="bg-slate-50 rounded-lg py-2.5 px-2">
            <div className="text-xs text-slate-400 mb-0.5">PO Qty</div>
            <div className="font-bold text-slate-900">{poToDisp(selectedPO, selectedPO.po_qty)} {poDispUnit(selectedPO)}</div>
          </div>
          <div className="bg-slate-50 rounded-lg py-2.5 px-2">
            <div className="text-xs text-slate-400 mb-0.5">Already Received</div>
            <div className="font-bold text-slate-900">{poToDisp(selectedPO, selectedPO.received_qty_cache ?? 0)} {poDispUnit(selectedPO)}</div>
          </div>
          <div className="bg-blue-50 rounded-lg py-2.5 px-2">
            <div className="text-xs text-blue-600 mb-0.5">Remaining</div>
            <div className="font-bold text-blue-800">{remaining} {poDispUnit(selectedPO)}</div>
          </div>
        </div>

        {/* Editable inward qty */}
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">
            Actual Inward Qty ({poDispUnit(selectedPO)}) <span className="text-red-500">*</span>
          </label>
          <input
            type="number"
            min={0.01}
            step="any"
            value={inwardQty}
            onChange={(e) => setInwardQty(e.target.value)}
            className={`w-full px-3 py-3 border rounded-lg text-base focus:outline-none focus:ring-2 font-medium ${
              isExact ? 'border-green-400 bg-green-50 focus:ring-green-400 text-green-700'
              : needsRemark ? 'border-amber-400 bg-amber-50 focus:ring-amber-400 text-amber-700'
              : 'border-slate-300 focus:ring-blue-500'
            }`}
          />
          {isExact && (
            <p className="text-xs text-green-700 mt-1">Inward qty matches remaining PO qty.</p>
          )}
          {isOver && (
            <p className="text-xs text-amber-700 mt-1">Qty exceeds PO — a remark is required. PO will be closed at this qty.</p>
          )}
          {isUnder && (
            <p className="text-xs text-blue-600 mt-1">Partial GRN — PO will stay open for future deliveries.</p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-medium text-slate-500 mb-1 block">GRN Date</label>
            <div className="w-full px-3 py-3 border border-slate-200 rounded-lg text-base bg-slate-50 text-slate-500">{grnDate}</div>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 mb-1 block">Invoice Number</label>
            <input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} placeholder="Optional" className="w-full px-3 py-3 border border-slate-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
        </div>

        {/* Invoice image upload */}
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block flex items-center gap-1">
            <ImagePlus size={13} /> Invoice Image
          </label>
          <label className={`flex items-center gap-2 px-3 py-2.5 border rounded-lg cursor-pointer text-sm transition-colors ${invoiceImage ? 'border-green-400 bg-green-50 text-green-700' : 'border-dashed border-slate-300 text-slate-500 hover:border-blue-400 hover:text-blue-600'}`}>
            <ImagePlus size={15} />
            {invoiceImage ? invoiceImage.name : 'Click to attach invoice image (JPG / PNG / PDF)'}
            <input type="file" accept="image/*,application/pdf" className="hidden" onChange={(e) => setInvoiceImage(e.target.files?.[0] ?? null)} />
          </label>
          {invoiceImage && (
            <button onClick={() => setInvoiceImage(null)} className="text-xs text-slate-400 mt-1 hover:text-red-500">Remove</button>
          )}
        </div>

        {needsRemark && (
          <div>
            <label className="text-xs font-medium text-amber-700 mb-1 block">
              Remark <span className="text-red-500">*</span> <span className="text-slate-400 font-normal">(required — qty differs from PO)</span>
            </label>
            <textarea
              rows={2}
              value={fcReason}
              onChange={(e) => setFcReason(e.target.value)}
              placeholder="Reason for the difference…"
              className="w-full px-3 py-3 border border-amber-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-amber-500 resize-none"
            />
          </div>
        )}

        {isUnder && (
          <div className="border border-amber-200 bg-amber-50 rounded-xl p-4 space-y-3">
            <p className="text-xs font-medium text-amber-800">Force-close this PO short?</p>
            <textarea
              rows={2}
              value={fcReason}
              onChange={(e) => setFcReason(e.target.value)}
              placeholder="Reason for closing PO short…"
              className="w-full px-3 py-2.5 border border-amber-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-amber-500 resize-none bg-white"
            />
            <div>
              <label className="text-xs font-medium text-amber-800 mb-1 block">
                Type <span className="font-mono font-bold tracking-widest">FORCE</span> to confirm
              </label>
              <input
                type="text"
                value={forceWord}
                onChange={(e) => setForceWord(e.target.value)}
                placeholder="FORCE"
                autoComplete="off"
                className={`w-full px-3 py-2.5 border rounded-lg text-base font-mono focus:outline-none focus:ring-2 bg-white ${forceWord === 'FORCE' ? 'border-amber-500 focus:ring-amber-500 text-amber-800' : 'border-amber-300 focus:ring-amber-400'}`}
              />
            </div>
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
            <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{error}
          </div>
        )}

      </div>

      <div className="fixed bottom-0 inset-x-0 z-20 bg-white border-t border-slate-200 p-4">
        <div className="max-w-lg mx-auto space-y-2">
          {qty === 0 && <p className="text-xs text-center text-slate-400">Enter a quantity to enable posting.</p>}
          {needsRemark && !fcReason.trim() && <p className="text-xs text-center text-amber-600">Add a remark to continue.</p>}
          {isUnder ? (
            <div className="flex gap-3">
              <button onClick={() => submitGRN(false)} disabled={!canGRN}
                className="flex-1 py-4 text-white rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-40 bg-blue-600 active:bg-blue-700">
                {submitting ? <RefreshCw size={15} className="animate-spin" /> : <CheckCircle2 size={15} />}
                Post GRN
              </button>
              <button onClick={() => submitGRN(true)} disabled={!canClose}
                className="flex-1 py-4 text-white rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-40 bg-amber-600 active:bg-amber-700 text-sm">
                {submitting ? <RefreshCw size={15} className="animate-spin" /> : <CheckCircle2 size={15} />}
                Post GRN & Close PO
              </button>
            </div>
          ) : (
            <button onClick={() => submitGRN(false)} disabled={!canGRN}
              className={`w-full py-4 text-white rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-40 ${needsRemark ? 'bg-amber-600 active:bg-amber-700' : 'bg-blue-600 active:bg-blue-700'}`}>
              {submitting ? <RefreshCw size={15} className="animate-spin" /> : <CheckCircle2 size={15} />}
              {needsRemark ? 'Post GRN & Close PO' : 'Post GRN'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function dispUnit(l) { return l.meters_per_unit ? 'rolls' : l.stickers_per_roll ? 'units' : l.pieces_per_kg ? 'Kg' : l.unit; }
function toDisp(l, base) {
  const n = Number(base);
  if (l.stickers_per_roll) return Math.round((n / Number(l.stickers_per_roll)) * 1000) / 1000;
  if (l.meters_per_unit) return parseFloat((n / Number(l.meters_per_unit)).toFixed(2));
  if (l.pieces_per_kg) return parseFloat((n / Number(l.pieces_per_kg)).toFixed(3));
  return n;
}
function toBase(l, disp) {
  const n = Number(disp) || 0;
  if (l.stickers_per_roll) return Math.round(n * Number(l.stickers_per_roll));
  if (l.meters_per_unit) return Math.round(n * Number(l.meters_per_unit));
  if (l.pieces_per_kg) return Math.round(n * Number(l.pieces_per_kg));
  return n;
}

// Fixed vendor master list (from Vendor Dump.xlsx, 2026-10-14) — "Others"
// lets the Vendor Name field fall back to free text for adhoc vendors.
const VENDOR_NAMES = [
  'ELEGENTA ELITE ENTERPRISES LLP', 'Chirantana Equipack Pvt Ltd', 'PUJA ENTERPRISES',
  'PROWRRAP PACKAGING PRIVATE LIMITED', 'R K POLYMERS', 'INVITEE MARKETING', 'Cistro Inc',
  'BANSI OFFICE SOLUTIONS PRIVATE LIMITED', 'PACK N FILTER', 'PRAKASH POLYNET',
  'PRO PACK INDUSTRIES LLP', 'DEALBERG TECHNOLOGIES PRIVATE LIMITED', 'MULTIPLES PACKAGING',
  'STALLION ONEBYTE PRIVATE LIMITED', 'SKY OFFICE STATIONERS', 'MAC PAC LLP',
  'AUMSONS PACKAGING', 'BHARAT MARKETING', 'TQP ( True Quality Products )',
  'HI-TECH INTERNATIONAL', 'PRABHA ENTERPRISE',
];

const GRN_TYPES = [
  { value: 'NO_PO_INVOICE', label: 'Invoice without PO number' },
  { value: 'DELIVERY_CHALLAN', label: 'Delivery Challan' },
  { value: 'PETTY_CASH', label: 'Petty Cash Purchase' },
  { value: 'PO_NOT_UPLOADED', label: 'PO not uploaded' },
  { value: 'STO_NOT_FOUND', label: 'STO not found' },
  { value: 'OTHERS', label: 'Others' },
];

// A receipt with no PO to match against yet — posts real stock/goods_receipts
// immediately (po_id NULL server-side); Procurement maps it to the PO once
// that's uploaded (see the Unmapped GRN tab in the Procurement app).
function AdhocGrnForm({ api, warehouseId, onBack, onSubmitted }) {
  const [materials, setMaterials] = useState([]);
  const [matSearch, setMatSearch] = useState('');
  const [showMatDd, setShowMatDd] = useState(false);
  const [items, setItems] = useState([]); // [{ material, qty_disp, price_disp }]
  const [pendingApproval, setPendingApproval] = useState(null); // { approver_name } once submitted for approval
  const [ccFacilities, setCcFacilities] = useState([]);
  const [vendorName, setVendorName] = useState('');
  const [vendorSearch, setVendorSearch] = useState('');
  const [showVendorDd, setShowVendorDd] = useState(false);
  const [vendorOther, setVendorOther] = useState('');
  const [grnType, setGrnType] = useState('NO_PO_INVOICE');
  const [showGrnTypeDd, setShowGrnTypeDd] = useState(false);
  const [remarks, setRemarks] = useState('');
  const [grnDate] = useState(new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10));
  const [image, setImage] = useState(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const matSearchRef = useRef(null);
  const vendorSearchRef = useRef(null);

  useEffect(() => { api.listMaterials().then((d) => setMaterials(d.data || [])).catch(() => {}); }, [api]);
  useEffect(() => { api.listWarehouses().then((d) => setCcFacilities((d.data || []).filter((w) => w.warehouse_type === 'CC'))).catch(() => {}); }, [api]);

  const filteredMaterials = materials.filter((m) => {
    const q = matSearch.toLowerCase();
    return !q || m.code.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
  });

  // STO not found means the counterpart is a CC facility, not a vendor —
  // so its options extend the vendor list with CC facility names instead of replacing it.
  const vendorOptions = grnType === 'STO_NOT_FOUND'
    ? [...VENDOR_NAMES, ...ccFacilities.map((f) => f.name)]
    : VENDOR_NAMES;
  const filteredVendorOptions = vendorOptions.filter((v) => v.toLowerCase().includes(vendorSearch.toLowerCase()));

  function toggleMaterial(m) {
    const isSelected = !!items.find((i) => i.material.id === m.id);
    if (isSelected) setItems((prev) => prev.filter((i) => i.material.id !== m.id));
    else setItems((prev) => [...prev, { material: m, qty_disp: '', price_disp: '' }]);
    // Keep the dropdown open and the search box focused so multiple materials
    // can be picked without re-opening the menu after each click.
    setTimeout(() => matSearchRef.current?.focus(), 0);
  }

  function removeItem(materialId) { setItems((prev) => prev.filter((i) => i.material.id !== materialId)); }
  function setQty(materialId, val) { setItems((prev) => prev.map((i) => (i.material.id === materialId ? { ...i, qty_disp: val } : i))); }
  function setPrice(materialId, val) { setItems((prev) => prev.map((i) => (i.material.id === materialId ? { ...i, price_disp: val } : i))); }

  // Price per unit is mandatory for every type except STO not found (that type
  // still falls back to materials.master_price server-side, same as before).
  const priceRequired = grnType !== 'STO_NOT_FOUND';

  const finalVendorName = vendorName === 'OTHERS' ? vendorOther.trim() : vendorName;
  const canSubmit = !!warehouseId && !!finalVendorName && !!grnType && items.length > 0
    && items.every((i) => Number(i.qty_disp) > 0 && (!priceRequired || Number(i.price_disp) > 0)) && !!grnDate && !!image
    && (grnType !== 'OTHERS' || !!remarks.trim()) && !submitting;

  async function handleSubmit() {
    setError('');
    setSubmitting(true);
    try {
      const fields = {
        warehouse_id: warehouseId,
        vendor_name: finalVendorName,
        grn_type: grnType,
        remarks: grnType === 'OTHERS' ? remarks.trim() : undefined,
        items: items.map((i) => ({
          material_id: i.material.id,
          grn_qty: toBase(i.material, i.qty_disp),
          unit_price: priceRequired ? Number(i.price_disp) : undefined,
        })),
        grn_date: grnDate,
      };
      const res = await api.createAdhocGrn(fields, image);
      if (res.status === 'PENDING_APPROVAL') {
        setPendingApproval({ approver_name: res.approver_name });
      } else {
        onSubmitted({ grn_ref: res.grn_ref });
      }
    } catch (e) {
      setError(e.message || 'Failed to post adhoc GRN.');
    } finally {
      setSubmitting(false);
    }
  }

  if (pendingApproval) {
    return (
      <div className="space-y-4 py-8 text-center">
        <div className="w-12 h-12 mx-auto rounded-full bg-amber-100 text-amber-600 flex items-center justify-center text-2xl">⏳</div>
        <h2 className="text-lg font-bold text-slate-900">Submitted — awaiting approval</h2>
        <p className="text-sm text-slate-500">
          This GRN won't post to stock until {pendingApproval.approver_name || 'the assigned approver'} approves it.
        </p>
        <button onClick={onBack} className="text-sm text-blue-600 font-medium">Back</button>
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-24">
      <button onClick={onBack} className="flex items-center gap-1 text-sm text-slate-500"><ArrowLeft size={15} /> Back</button>
      <div>
        <h2 className="text-lg font-bold text-slate-900">Adhoc GRN</h2>
        <p className="text-sm text-slate-500">Record a receipt with no PO yet — Procurement will map it to the PO once it's uploaded.</p>
      </div>

      <div className="relative">
        <label className="block text-xs font-medium text-slate-500 mb-1">Type of GRN</label>
        <button type="button" onClick={() => setShowGrnTypeDd((v) => !v)}
          onBlur={() => setTimeout(() => setShowGrnTypeDd(false), 150)}
          className="w-full flex items-center justify-between border border-slate-200 rounded-xl px-3 py-3 text-sm text-left bg-white">
          <span className="text-slate-800">{GRN_TYPES.find((t) => t.value === grnType)?.label || 'Select…'}</span>
          <ChevronDown size={16} className="text-slate-400" />
        </button>
        {showGrnTypeDd && (
          <div className="absolute z-20 w-full bg-white border border-slate-200 rounded-xl shadow-lg mt-1 max-h-60 overflow-y-auto">
            {GRN_TYPES.map((t) => (
              <button key={t.value} type="button"
                onMouseDown={() => {
                  setGrnType(t.value);
                  setShowGrnTypeDd(false);
                  // Previously picked vendor/facility may not belong to the new type's option set.
                  setVendorName('');
                  setVendorSearch('');
                }}
                className={`w-full text-left px-3 py-2.5 text-sm border-b border-slate-100 last:border-0 ${grnType === t.value ? 'bg-blue-50 text-blue-800 font-medium' : 'text-slate-600 hover:bg-slate-50'}`}>
                {t.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="relative">
        <label className="block text-xs font-medium text-slate-500 mb-1">Vendor/Facility Name</label>
        <button type="button" onClick={() => { setShowVendorDd((v) => !v); setTimeout(() => vendorSearchRef.current?.focus(), 0); }}
          className="w-full flex items-center justify-between border border-slate-200 rounded-xl px-3 py-3 text-sm text-left bg-white">
          <span className={vendorName ? 'text-slate-800' : 'text-slate-400'}>{vendorName === 'OTHERS' ? 'Others' : (vendorName || 'Select vendor/facility…')}</span>
          <ChevronDown size={16} className="text-slate-400" />
        </button>
        {showVendorDd && (
          <div className="absolute z-20 w-full bg-white border border-slate-200 rounded-xl shadow-lg mt-1 max-h-72 overflow-y-auto">
            <div className="p-2 sticky top-0 bg-white border-b border-slate-100">
              <input ref={vendorSearchRef} type="text" value={vendorSearch}
                onChange={(e) => setVendorSearch(e.target.value)}
                onBlur={() => setTimeout(() => setShowVendorDd(false), 150)}
                placeholder="Search…"
                className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm" />
            </div>
            {filteredVendorOptions.map((v) => (
              <button key={v} type="button" onMouseDown={() => { setVendorName(v); setShowVendorDd(false); }}
                className={`w-full text-left px-3 py-2.5 text-sm border-b border-slate-100 ${vendorName === v ? 'bg-blue-50 text-blue-800 font-medium' : 'text-slate-600 hover:bg-slate-50'}`}>
                {v}
              </button>
            ))}
            {filteredVendorOptions.length === 0 && (
              <div className="px-3 py-2.5 text-sm text-slate-400">No matches</div>
            )}
            <button type="button" onMouseDown={() => { setVendorName('OTHERS'); setShowVendorDd(false); }}
              className={`w-full text-left px-3 py-2.5 text-sm font-medium ${vendorName === 'OTHERS' ? 'bg-blue-50 text-blue-800' : 'text-slate-600 hover:bg-slate-50'}`}>
              Others
            </button>
          </div>
        )}
      </div>

      {vendorName === 'OTHERS' && (
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Vendor/Facility Name (Others)</label>
          <input type="text" value={vendorOther} onChange={(e) => setVendorOther(e.target.value)}
            placeholder="Vendor/facility name as on the invoice/challan"
            className="w-full border border-slate-200 rounded-xl px-3 py-3 text-sm" />
        </div>
      )}

      {grnType === 'OTHERS' && (
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Remarks <span className="text-red-400">*</span></label>
          <textarea value={remarks} onChange={(e) => setRemarks(e.target.value)}
            placeholder="Explain the reason for this GRN…" rows={2}
            className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm" />
        </div>
      )}

      <div className="relative">
        <label className="block text-xs font-medium text-slate-500 mb-1">
          PM Code <span className="text-slate-300 font-normal">(search and select multiple)</span>
        </label>
        <input
          ref={matSearchRef}
          type="text" value={matSearch}
          onChange={(e) => { setMatSearch(e.target.value); setShowMatDd(true); }}
          onFocus={() => setShowMatDd(true)}
          onBlur={() => setTimeout(() => setShowMatDd(false), 150)}
          placeholder="Search by code or name…"
          className="w-full border border-slate-200 rounded-xl px-3 py-3 text-sm" />
        {showMatDd && matSearch.length > 0 && filteredMaterials.length > 0 && (
          <div className="absolute z-20 w-full bg-white border border-slate-200 rounded-xl shadow-lg mt-1 max-h-52 overflow-y-auto">
            {filteredMaterials.slice(0, 20).map((m) => {
              const isSelected = !!items.find((i) => i.material.id === m.id);
              return (
                <button key={m.id} onMouseDown={() => toggleMaterial(m)}
                  className={`w-full text-left px-3 py-2.5 text-sm flex items-center gap-2.5 border-b border-slate-100 last:border-0 ${isSelected ? 'bg-blue-50' : 'hover:bg-slate-50'}`}>
                  <span className={`flex-shrink-0 w-4 h-4 rounded border-2 flex items-center justify-center text-white text-[10px] font-bold ${isSelected ? 'bg-blue-600 border-blue-600' : 'border-slate-300'}`}>
                    {isSelected && '✓'}
                  </span>
                  <span className="font-mono font-medium text-blue-700">{m.code}</span>
                  <span className="text-slate-500 truncate">{m.name}</span>
                </button>
              );
            })}
          </div>
        )}
        {showMatDd && matSearch.length > 0 && filteredMaterials.length === 0 && (
          <div className="absolute z-20 w-full bg-white border border-slate-200 rounded-xl shadow-lg mt-1 px-3 py-2.5 text-sm text-slate-400">No materials found</div>
        )}
      </div>

      {items.length > 0 && (
        <div className="space-y-2">
          {items.map((item) => (
            <div key={item.material.id} className="bg-white border border-slate-200 rounded-xl px-3 py-2.5 flex items-center gap-3 flex-wrap">
              <div className="flex-1 min-w-0">
                <div className="text-xs font-mono font-medium text-blue-700">{item.material.code}</div>
                <div className="text-xs text-slate-500 truncate">{item.material.name}</div>
              </div>
              <input
                type="number" min="0"
                step={item.material.pieces_per_kg ? '0.001' : '1'}
                value={item.qty_disp}
                onChange={(e) => setQty(item.material.id, e.target.value)}
                placeholder="Qty"
                className="w-20 border border-slate-200 rounded-lg px-2 py-1.5 text-sm text-right" />
              <span className="text-xs text-slate-400 w-8">{dispUnit(item.material)}</span>
              {priceRequired && (
                <>
                  <span className="text-xs text-slate-400">₹</span>
                  <input
                    type="number" min="0" step="0.01"
                    value={item.price_disp}
                    onChange={(e) => setPrice(item.material.id, e.target.value)}
                    placeholder="Price/unit"
                    className="w-24 border border-slate-200 rounded-lg px-2 py-1.5 text-sm text-right" />
                </>
              )}
              <button onClick={() => removeItem(item.material.id)} className="text-slate-300 hover:text-red-400 text-lg leading-none">×</button>
            </div>
          ))}
        </div>
      )}

      <div>
        <label className="block text-xs font-medium text-slate-500 mb-1">GRN Date</label>
        <div className="w-full border border-slate-200 rounded-xl px-3 py-3 text-sm bg-slate-50 text-slate-500">{grnDate}</div>
      </div>

      <div>
        <label className="block text-xs font-medium text-slate-500 mb-1">Invoice / Challan Photo</label>
        <label className="flex items-center gap-2 px-3 py-2.5 border border-dashed border-slate-300 rounded-xl text-sm text-slate-500 cursor-pointer hover:border-blue-400">
          <ImagePlus size={15} />
          {image ? image.name : 'Attach a photo — mandatory'}
          <input type="file" accept="image/*" capture="environment" className="hidden"
            onChange={(e) => setImage(e.target.files?.[0] ?? null)} />
        </label>
      </div>

      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2">{error}</div>}

      <div className="fixed bottom-0 inset-x-0 z-20 bg-white border-t border-slate-200 p-4">
        <div className="max-w-lg mx-auto">
          <button onClick={handleSubmit} disabled={!canSubmit}
            className={`w-full py-3.5 rounded-xl font-semibold text-sm ${canSubmit ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-400'}`}>
            {submitting ? 'Posting…' : 'Post Adhoc GRN'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Issue screen ─────────────────────────────────────────────────────────────
function IssueScreen({ api, isAdmin }) {
  const today = new Date().toISOString().slice(0, 10);
  const [allLines, setAllLines] = useState([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState('');
  const [indentDateFilter, setIndentDateFilter] = useState(''); // ADMIN only
  const [selectedFacilityId, setSelectedFacilityId] = useState(null);
  const [lineQtys, setLineQtys] = useState({});
  const [issueDate, setIssueDate] = useState(today);
  const [vehicleNo, setVehicleNo] = useState('');
  const [showSummary, setShowSummary] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [dispatched, setDispatched] = useState(null);
  const [dispatchRemark, setDispatchRemark] = useState('');
  // Line ids toggled to force-complete as PART of this dispatch, not an immediate
  // standalone action — the actual close happens together with Confirm Dispatch,
  // via the same shared `dispatchRemark`, so a partial qty + close-the-rest and a
  // qty=0 + close-it-now both go through one flow instead of two disconnected ones.
  const [forceCompleteIds, setForceCompleteIds] = useState(new Set());

  const load = useCallback(async () => {
    setLoading(true); setFetchError('');
    try {
      const data = await api.pendingByFacility(isAdmin ? indentDateFilter : undefined);
      const lines = Array.isArray(data) ? data : data.data ?? [];
      setAllLines(lines);
      const qtys = {};
      for (const l of lines) {
        const pendingDisp = toDisp(l, l.pending_qty);
        const pmStockDisp = toDisp(l, l.pm_on_hand_qty);
        qtys[l.id] = String(Math.min(pendingDisp, Math.max(0, pmStockDisp)));
      }
      setLineQtys(qtys);
    } catch (e) {
      setFetchError(e.message || 'Failed to load pending indents');
    } finally { setLoading(false); }
  }, [api, isAdmin, indentDateFilter]);

  useEffect(() => { load(); }, [load]);

  // Group lines by facility
  const facilities = [];
  const facMap = new Map();
  for (const line of allLines) {
    if (!facMap.has(line.warehouse_id)) {
      const fac = { warehouse_id: line.warehouse_id, warehouse_name: line.warehouse_name, warehouse_code: line.warehouse_code, lines: [] };
      facMap.set(line.warehouse_id, fac);
      facilities.push(fac);
    }
    facMap.get(line.warehouse_id).lines.push(line);
  }

  const selectedFacility = facMap.get(selectedFacilityId) ?? null;

  function setQty(lineId, val) {
    setLineQtys((prev) => ({ ...prev, [lineId]: val }));
  }

  async function dispatch() {
    const items = (selectedFacility?.lines ?? [])
      .map((l) => ({
        indent_line_id: l.id,
        issued_qty: toBase(l, lineQtys[l.id] ?? 0),
        force_complete: forceCompleteIds.has(l.id),
      }))
      // Include a line if there's something to dispatch OR it's being closed —
      // a line with qty=0 and not toggled has nothing to submit.
      .filter((i) => i.issued_qty > 0 || i.force_complete);
    setSubmitting(true); setSubmitError('');
    try {
      const payload = { issue_date: issueDate, vehicle_no: vehicleNo || undefined, items };
      if (dispatchRemark.trim()) payload.force_complete_reason = dispatchRemark.trim();
      const result = await api.batchIssue(payload);
      setDispatched({ ...result, facility_name: selectedFacility.warehouse_name });
    } catch (e) {
      setSubmitError(e.message || 'Dispatch failed.');
    } finally { setSubmitting(false); }
  }

  function toggleForceComplete(lineId) {
    setForceCompleteIds((prev) => {
      const next = new Set(prev);
      if (next.has(lineId)) next.delete(lineId); else next.add(lineId);
      return next;
    });
  }

  function backToFacilities() {
    setSelectedFacilityId(null);
    setShowSummary(false);
    setSubmitError('');
    setVehicleNo('');
    setDispatchRemark('');
    setForceCompleteIds(new Set());
  }

  function reset() {
    setDispatched(null);
    setSelectedFacilityId(null);
    setShowSummary(false);
    setVehicleNo('');
    setDispatchRemark('');
    setForceCompleteIds(new Set());
    load();
  }

  // ── Success ──
  if (dispatched) {
    return (
      <div className="text-center py-16">
        <CheckCircle2 size={44} className="text-green-500 mx-auto mb-3" />
        <div className="font-bold text-lg text-slate-900">Dispatched to {dispatched.facility_name}</div>
        <div className="text-sm text-slate-500 mt-1">{dispatched.count} item{dispatched.count !== 1 ? 's' : ''} issued</div>
        <div className="mt-3 space-y-1">
          {dispatched.issue_refs?.map((ref) => (
            <div key={ref} className="text-xs font-mono text-slate-400">{ref}</div>
          ))}
        </div>
        <button onClick={reset} className="mt-6 px-6 py-3 bg-blue-600 text-white rounded-xl text-sm font-semibold">
          Done — Back to Facilities
        </button>
      </div>
    );
  }

  // ── Facility list ──
  if (!selectedFacility) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Issue Against Indent</h2>
            <p className="text-sm text-slate-500">Select a facility to dispatch stock.</p>
          </div>
          <button onClick={load} className="p-2 text-slate-400"><RefreshCw size={16} className={loading ? 'animate-spin' : ''} /></button>
        </div>
        {isAdmin && (
          <div className="flex items-center gap-2">
            <label className="text-xs font-medium text-slate-500">Indent Date</label>
            <input type="date" value={indentDateFilter} onChange={(e) => setIndentDateFilter(e.target.value)}
              className="border border-slate-200 rounded-lg px-2 py-1.5 text-sm" />
            {indentDateFilter && <button onClick={() => setIndentDateFilter('')} className="text-xs text-blue-600">Clear</button>}
          </div>
        )}
        {fetchError && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2"><AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{fetchError}</div>}
        {loading && <div className="text-center text-sm text-slate-400 py-8">Loading pending indents…</div>}
        {!loading && facilities.length === 0 && <div className="text-center text-sm text-slate-500 py-8">No pending indents found.</div>}
        {!loading && (
          <div data-tour="indent-list" className="space-y-2">
            {facilities.map((fac) => {
              const hasShortage = fac.lines.some((l) => toDisp(l, l.pm_on_hand_qty) < toDisp(l, l.pending_qty));
              return (
                <button key={fac.warehouse_id} onClick={() => setSelectedFacilityId(fac.warehouse_id)}
                  className="w-full bg-white rounded-xl border border-slate-200 p-4 flex items-center gap-3 text-left hover:border-blue-300 active:bg-blue-50 transition-colors">
                  <div className="w-10 h-10 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center flex-shrink-0">
                    <Truck size={18} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold text-sm text-slate-900">{fac.warehouse_name}</div>
                    <div className="text-xs text-slate-500 mt-0.5">{fac.warehouse_code} · {fac.lines.length} item{fac.lines.length !== 1 ? 's' : ''} pending</div>
                  </div>
                  {hasShortage && <span className="text-xs text-red-500 font-medium flex-shrink-0">Low stock</span>}
                  <ChevronRight size={16} className="text-slate-300 flex-shrink-0" />
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ── Facility detail ──
  const lines = selectedFacility.lines;
  // A line is in this batch if it has a qty to dispatch OR is toggled to close —
  // qty=0 + toggled is valid (nothing sent, just closing the request).
  const summaryItems = lines
    .map((l) => ({ ...l, actualQty: Number(lineQtys[l.id] ?? 0), willClose: forceCompleteIds.has(l.id) }))
    .filter((i) => i.actualQty > 0 || i.willClose);
  const hasAnyQty = summaryItems.length > 0;
  const hasStockError = lines.some((l) => {
    const q = Number(lineQtys[l.id] ?? 0);
    return q > 0 && q > toDisp(l, l.pm_on_hand_qty);
  });
  const hasOverIndent = summaryItems.some((i) => i.actualQty > toDisp(i, i.pending_qty));
  const hasAnyForceComplete = forceCompleteIds.size > 0;
  const needsDispatchRemark = hasAnyForceComplete;
  const canDispatch = hasAnyQty && !hasStockError && !hasOverIndent && (!needsDispatchRemark || dispatchRemark.trim()) && !submitting;

  return (
    <div className="space-y-4 pb-32">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2">
        <button onClick={backToFacilities} className="flex items-center gap-1.5 text-sm text-slate-500 font-medium">
          <ArrowLeft size={15} /> Facilities
        </button>
        <span className="text-slate-300">/</span>
        <span className="text-sm font-semibold text-slate-800 truncate">{selectedFacility.warehouse_name}</span>
      </div>

      {/* Issue date (shared for all items) */}
      <div>
        <label className="text-xs font-medium text-slate-500 mb-1 block">Issue Date</label>
        <input type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)}
          className="w-full px-3 py-3 border border-slate-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-blue-500" />
      </div>

      {/* Item cards */}
      <div className="space-y-3">
        {lines.map((l) => {
          const qty = lineQtys[l.id] ?? '';
          const qtyNum = Number(qty);
          const unit = dispUnit(l);
          const pending = toDisp(l, l.pending_qty);
          const pmStock = toDisp(l, l.pm_on_hand_qty);
          const facStock = toDisp(l, l.facility_on_hand_qty);
          const overStock = qtyNum > 0 && qtyNum > pmStock;
          const overIndent = qtyNum > 0 && qtyNum > pending;
          return (
            <div key={l.id} className={`bg-white rounded-xl border p-4 space-y-3 ${overStock ? 'border-red-200' : overIndent ? 'border-amber-200' : 'border-slate-200'}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold text-sm text-slate-900 leading-tight">{l.material_name}</div>
                  <div className="text-xs text-slate-400 mt-0.5">{l.material_code} · {l.indent_ref}</div>
                </div>
                <span className="text-xs bg-amber-50 text-amber-700 rounded-full px-2 py-0.5 font-medium flex-shrink-0">{pending} {unit} due</span>
              </div>
              <div className="grid grid-cols-3 gap-2 bg-slate-50 rounded-lg p-2.5 text-xs">
                <div>
                  <div className="text-slate-400 mb-0.5">Indent Qty</div>
                  <div className="font-bold text-slate-900">{pending} <span className="font-normal text-slate-400">{unit}</span></div>
                </div>
                <div>
                  <div className="text-slate-400 mb-0.5">PM Stock</div>
                  <div className={`font-bold ${pmStock < pending ? 'text-red-600' : 'text-green-700'}`}>{pmStock} <span className="font-normal text-slate-400">{unit}</span></div>
                </div>
                <div>
                  <div className="text-slate-400 mb-0.5">At Facility</div>
                  <div className="font-bold text-slate-900">{facStock} <span className="font-normal text-slate-400">{unit}</span></div>
                </div>
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 mb-1 block">Dispatch Qty ({unit})</label>
                <input type="number" inputMode="decimal" value={qty} onChange={(e) => setQty(l.id, e.target.value)}
                  className={`w-full px-3 py-3 border rounded-lg text-base focus:outline-none focus:ring-2 ${overStock ? 'border-red-300 focus:ring-red-400 bg-red-50' : overIndent ? 'border-amber-300 focus:ring-amber-400 bg-amber-50' : 'border-slate-300 focus:ring-blue-500'}`} />
                {overStock && <p className="text-xs text-red-600 mt-1">Exceeds PM Store stock ({pmStock} {unit} available) — reduce qty to dispatch</p>}
                {!overStock && overIndent && <p className="text-xs text-amber-600 mt-1">Exceeds indent qty ({pending} {unit} requested) — reduce qty to dispatch</p>}
              </div>

              <label className="flex items-start gap-2 pt-2 border-t border-slate-100 cursor-pointer">
                <input type="checkbox" checked={forceCompleteIds.has(l.id)} onChange={() => toggleForceComplete(l.id)}
                  className="mt-0.5 w-4 h-4 accent-amber-600" />
                <span className="text-xs text-amber-700">
                  <span className="font-medium flex items-center gap-1"><Zap size={12} /> Close this indent after dispatch</span>
                  <span className="block text-slate-500 mt-0.5">
                    {qtyNum > 0
                      ? `Sends ${qty} ${unit} now, then closes the indent — no further qty will be expected.`
                      : 'Closes the indent without sending anything.'}
                  </span>
                </span>
              </label>
            </div>
          );
        })}
      </div>

      {/* Sticky dispatch bar */}
      <div className="fixed bottom-0 inset-x-0 z-20 bg-white border-t border-slate-200 p-4">
        <div className="max-w-lg mx-auto">
          {(hasStockError || hasOverIndent) && <p className="text-xs text-red-600 text-center mb-2">Fix qty exceeding {hasStockError ? 'PM Store stock' : 'indent qty'} before dispatching.</p>}
          {!hasStockError && !hasOverIndent && needsDispatchRemark && <p className="text-xs text-amber-600 text-center mb-2">Closing an indent — add a remark in the summary to continue.</p>}
          <button onClick={() => setShowSummary(true)} disabled={!hasAnyQty || hasStockError || hasOverIndent}
            className="w-full py-4 bg-blue-600 text-white rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-50 active:bg-blue-700">
            <Truck size={18} /> Review & Dispatch ({summaryItems.length} item{summaryItems.length !== 1 ? 's' : ''})
          </button>
        </div>
      </div>

      {/* Summary / confirm modal */}
      {showSummary && (
        <div className="fixed inset-0 z-30 bg-black/50 flex items-end">
          <div className="w-full max-w-lg mx-auto bg-white rounded-t-2xl max-h-[85vh] flex flex-col">
            <div className="px-5 pt-5 pb-3 border-b border-slate-100 flex-shrink-0">
              <div className="font-bold text-lg text-slate-900">Dispatch Summary</div>
              <div className="text-sm text-slate-500 mt-0.5 flex items-center gap-1.5"><Truck size={13} /> {selectedFacility.warehouse_name}</div>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
              {summaryItems.map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-3 py-1.5 border-b border-slate-50 last:border-0">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 leading-tight">{item.material_name}</div>
                    <div className="text-xs text-slate-400 mt-0.5">{item.indent_ref}</div>
                    <span className={`inline-block mt-1 text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded ${item.willClose ? 'bg-amber-100 text-amber-700' : item.actualQty >= toDisp(item, item.pending_qty) ? 'bg-emerald-50 text-emerald-700' : 'bg-blue-50 text-blue-600'}`}>
                      {item.willClose ? 'Will close' : item.actualQty >= toDisp(item, item.pending_qty) ? 'Fully issued' : 'Remains open'}
                    </span>
                  </div>
                  <div className="text-right flex-shrink-0">
                    <div className="font-bold text-slate-900">
                      {item.actualQty > 0 ? <>{item.actualQty} <span className="text-slate-400 font-normal text-xs">{dispUnit(item)}</span></> : <span className="text-slate-400 font-normal">— nothing sent</span>}
                    </div>
                    <div className="text-xs text-slate-400">of {toDisp(item, item.pending_qty)} pending</div>
                  </div>
                </div>
              ))}

              <div className="pt-3 border-t border-slate-100 space-y-3">
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">Vehicle No.</label>
                  <input value={vehicleNo} onChange={(e) => setVehicleNo(e.target.value)} placeholder="Optional"
                    className="w-full px-3 py-3 border border-slate-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">Issue Date</label>
                  <input type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)}
                    className="w-full px-3 py-3 border border-slate-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
                {needsDispatchRemark && (
                  <div>
                    <label className="text-xs font-medium text-amber-700 mb-1 block">
                      Remark <span className="text-red-500">*</span>{' '}
                      <span className="text-slate-400 font-normal">
                        (required — {hasAnyForceComplete ? 'closing an indent' : 'qty mismatch'})
                      </span>
                    </label>
                    <textarea
                      rows={2}
                      value={dispatchRemark}
                      onChange={(e) => setDispatchRemark(e.target.value)}
                      placeholder={hasAnyForceComplete ? 'Reason for closing the indent(s)…' : 'Reason for the quantity difference…'}
                      className="w-full px-3 py-3 border border-amber-300 rounded-lg text-base focus:outline-none focus:ring-2 focus:ring-amber-500 resize-none"
                    />
                  </div>
                )}
              </div>

              {submitError && (
                <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
                  <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{submitError}
                </div>
              )}
            </div>

            <div className="px-5 pb-6 pt-3 border-t border-slate-100 flex-shrink-0 grid grid-cols-2 gap-3">
              <button onClick={() => { setShowSummary(false); setSubmitError(''); }} disabled={submitting}
                className="py-4 bg-slate-100 text-slate-700 rounded-xl font-semibold text-sm">
                Cancel
              </button>
              <button onClick={dispatch} disabled={!canDispatch}
                className="py-4 bg-blue-600 text-white rounded-xl font-semibold text-sm flex items-center justify-center gap-2 disabled:opacity-60">
                {submitting ? <RefreshCw size={15} className="animate-spin" /> : <CheckCircle2 size={15} />}
                {submitting ? 'Dispatching…' : 'Confirm Dispatch'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function StoreStockView({ token, warehouseId }) {
  const [stock, setStock] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      if (!token || !warehouseId) {
        setStock([
          { material_code: 'LDPE-06', material_name: 'LDPE Cover 6 Kg', unit: 'Pcs', on_hand_qty: '1211.000', weighted_avg_cost: '2.50', is_low_stock: false, min_qty: '500' },
          { material_code: 'NTRLL-01', material_name: 'Net Roll', unit: 'Roll', on_hand_qty: '950.000', weighted_avg_cost: '12.00', is_low_stock: false, min_qty: '200' },
          { material_code: 'WXRB-01', material_name: 'Wax Ribbon', unit: 'Roll', on_hand_qty: '0.000', weighted_avg_cost: '0.00', is_low_stock: true, min_qty: '50' },
        ]);
        return;
      }
      const res = await fetch(`${BASE_URL}/api/v1/stock/current?warehouse_id=${warehouseId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      setStock(data.data ?? []);
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, [token, warehouseId]);

  useEffect(() => { load(); }, [load]);

  function exportCsv() {
    const exportDate = new Date().toISOString().slice(0, 10);
    const header = ['Item Code', 'Item Name', 'Qty', 'Unit', 'Facility Name', 'Facility Code', 'Date'];
    const rows = stock.map((s) => [
      s.material_code,
      s.material_name,
      toDisp(s, s.on_hand_qty),
      dispUnit(s),
      s.warehouse_name,
      s.warehouse_code,
      exportDate,
    ]);
    const csv = [header, ...rows].map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const facName = (stock[0]?.warehouse_name || 'facility').replace(/\s+/g, '_');
    const facCode = stock[0]?.warehouse_code || 'NA';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${facName}_${facCode}_${exportDate}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div className="space-y-3 max-w-2xl">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-bold text-slate-900">Store Stock</h2>
        <div className="flex items-center gap-1">
          <button onClick={exportCsv} disabled={stock.length === 0} className="p-2 text-slate-400 hover:text-slate-600 disabled:opacity-30 disabled:cursor-not-allowed" title="Export CSV"><Download size={16} /></button>
          <button onClick={load} className="p-2 text-slate-400 hover:text-slate-600"><RefreshCw size={16} className={loading ? 'animate-spin' : ''} /></button>
        </div>
      </div>
      {error && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2"><AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />{error}</div>}
      {loading ? <div className="text-center text-sm text-slate-400 py-10">Loading…</div> : (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
              <tr>
                <th className="px-4 py-2.5 text-left">Material</th>
                <th className="px-4 py-2.5 text-right">On Hand</th>
                <th className="px-4 py-2.5 text-right">Min Qty</th>
                <th className="px-4 py-2.5 text-right">Avg Cost</th>
              </tr>
            </thead>
            <tbody>
              {stock.length === 0 && <tr><td colSpan={4} className="px-4 py-8 text-center text-slate-400">No stock records</td></tr>}
              {stock.map((s, i) => {
                const unit = dispUnit(s);
                const onHand = toDisp(s, s.on_hand_qty);
                const minQty = s.min_qty != null ? Number(s.min_qty) : null;
                return (
                  <tr key={i} className={`border-t border-slate-100 ${s.is_low_stock ? 'bg-red-50' : ''}`}>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-800">{s.material_name}</div>
                      <div className="text-xs text-slate-400">{s.material_code} · {unit}</div>
                    </td>
                    <td className={`px-4 py-2.5 text-right font-bold ${s.is_low_stock ? 'text-red-600' : 'text-slate-900'}`}>
                      {onHand} {unit}
                      {s.is_low_stock && <span className="ml-1.5 text-xs font-normal bg-red-100 text-red-600 px-1.5 py-0.5 rounded">⚠ Below minimum</span>}
                    </td>
                    <td className="px-4 py-2.5 text-right text-slate-500">{minQty != null ? `${minQty} ${unit}` : '—'}</td>
                    <td className="px-4 py-2.5 text-right text-slate-500">₹{Number(s.weighted_avg_cost ?? 0).toFixed(2)}</td>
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

// ── Incoming Transfers screen (receive a Stock Transfer sent to this PM Store) ──
// Ported from receipt-app.jsx's pending-list/receive pattern rather than shared —
// the two PWAs have no existing shared stateful-form precedent, and the two
// screens' conventions (raw token vs. pre-built api client) already diverge.
function issueDispFactor(issue) {
  if (issue.meters_per_unit) return Number(issue.meters_per_unit);
  if (issue.stickers_per_roll) return Number(issue.stickers_per_roll);
  if (issue.pieces_per_kg) return Number(issue.pieces_per_kg);
  return 1;
}
function issueDispUnit(issue) {
  return issue.meters_per_unit ? 'rolls' : issue.stickers_per_roll ? 'units' : issue.pieces_per_kg ? 'Kg' : (issue.unit ?? '');
}
function issueToDisp(issue, baseQty) {
  const factor = issueDispFactor(issue);
  return factor > 1 ? parseFloat((Number(baseQty) / factor).toFixed(2)) : Number(baseQty);
}

// Distinct purple marker regardless of status -- color marks "this is a
// Stock Transfer, not a PO", the amber badge separately marks "partial",
// consistent with how badges already carry status elsewhere in this app.
function IncomingIssueListItem({ issue, onSelect }) {
  const isPartial = issue.status === 'PARTIALLY_RECEIVED';
  return (
    <button
      onClick={() => onSelect(issue)}
      className="w-full bg-white rounded-xl border border-purple-100 p-4 flex items-center gap-3 text-left hover:border-purple-300 transition-colors"
    >
      <div className="w-11 h-11 rounded-lg flex items-center justify-center flex-shrink-0 bg-purple-50 text-purple-600">
        <Truck size={20} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 mb-0.5">
          <span className="font-semibold text-sm text-slate-900 truncate">{issue.material_name}</span>
          {isPartial && <Badge tone="amber">Partial</Badge>}
        </div>
        <div className="text-xs text-purple-700 font-medium">Stock Transfer from {issue.from_warehouse_name}</div>
        <div className="text-xs text-slate-400 mt-0.5">{issue.issue_ref} · {issue.issue_date?.slice(0, 10)}</div>
      </div>
      <div className="text-right flex-shrink-0">
        <div className="font-bold text-slate-900">{issueToDisp(issue, issue.pending_qty ?? issue.issued_qty)}</div>
        <div className="text-xs text-slate-400">of {issueToDisp(issue, issue.issued_qty)} {issueDispUnit(issue)}</div>
      </div>
      <ChevronRight size={18} className="text-slate-300 flex-shrink-0" />
    </button>
  );
}

function IncomingReceiptForm({ issue, api, onBack, onSubmitted }) {
  const [defaults, setDefaults] = useState(null);
  const [receivedQty, setReceivedQty] = useState('');
  const [receiptDate, setReceiptDate] = useState(new Date().toISOString().slice(0, 10));
  const [fcReason, setFcReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const dispFactor = issueDispFactor(issue);
  const unit = issueDispUnit(issue);
  const expectedQtyBase = Number(defaults?.expected_qty ?? issue.pending_qty ?? issue.issued_qty);
  const expectedQty = issueToDisp(issue, expectedQtyBase);

  useEffect(() => {
    api.receiptDefaults(issue.id).then((d) => {
      setDefaults(d);
      setReceivedQty(String(issueToDisp(issue, d.suggested_received_qty ?? issue.pending_qty ?? issue.issued_qty)));
    }).catch(() => {
      setReceivedQty(String(issueToDisp(issue, issue.pending_qty ?? issue.issued_qty)));
    });
  }, [issue.id]);

  const qty = Number(receivedQty) || 0;
  const hasEntry = receivedQty !== '';
  const isZero = hasEntry && qty === 0;
  const isExact = hasEntry && !isZero && Math.abs(qty - expectedQty) < 0.001;
  const isUnder = hasEntry && qty > 0 && qty < expectedQty - 0.001;
  const isOver = hasEntry && qty > expectedQty + 0.001;
  const needsRemark = hasEntry && !isExact;
  const canSubmit = hasEntry && (isExact || fcReason.trim()) && !submitting;

  async function handleSubmit() {
    setError('');
    setSubmitting(true);
    try {
      const payload = {
        stock_issue_id: issue.id,
        received_qty: Math.round(qty * dispFactor),
        shortage_qty: 0,
        damage_qty: 0,
        receipt_date: receiptDate,
        expected_qty: Math.round(expectedQty * dispFactor),
      };
      if (!isExact) payload.force_complete_reason = fcReason.trim();
      const res = await api.confirmReceipt(payload);
      onSubmitted({ ...res, closed: !isExact });
    } catch (e) {
      setError(e.message || 'Failed to submit receipt. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-4 pb-6">
      <button onClick={onBack} className="flex items-center gap-1.5 text-sm text-slate-500 font-medium">
        <ArrowLeft size={16} /> Back to incoming list
      </button>

      <div className="bg-white rounded-xl border border-slate-200 p-4">
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center flex-shrink-0">
            <Package size={18} />
          </div>
          <div>
            <div className="font-semibold text-slate-900">{issue.material_name}</div>
            <div className="text-xs text-slate-500">{issue.material_code} · {issue.issue_ref}</div>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-2 text-center pt-3 border-t border-slate-100">
          <div className="bg-slate-50 rounded-lg py-2.5 px-2">
            <div className="text-xs text-slate-400 mb-0.5">Dispatched</div>
            <div className="font-bold text-slate-900">{issueToDisp(issue, issue.issued_qty)} {unit}</div>
          </div>
          <div className="bg-slate-50 rounded-lg py-2.5 px-2">
            <div className="text-xs text-slate-400 mb-0.5">From</div>
            <div className="font-bold text-slate-900 text-xs leading-tight">{issue.from_warehouse_name}</div>
          </div>
          <div className="bg-blue-50 rounded-lg py-2.5 px-2">
            <div className="text-xs text-blue-600 mb-0.5">Expected</div>
            <div className="font-bold text-blue-800">{expectedQty} {unit}</div>
          </div>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-4">
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">
            Actual Received Qty ({unit}) <span className="text-red-500">*</span>
          </label>
          <input
            type="number" min={0} inputMode="decimal" step="any"
            value={receivedQty} onChange={(e) => setReceivedQty(e.target.value)}
            className={`w-full px-3 py-2.5 border rounded-lg text-base font-medium focus:outline-none focus:ring-2 ${
              isExact ? 'border-green-400 bg-green-50 focus:ring-green-400 text-green-700'
              : needsRemark ? 'border-amber-400 bg-amber-50 focus:ring-amber-400 text-amber-700'
              : 'border-slate-300 focus:ring-blue-500'
            }`}
          />
          {isExact && <p className="text-xs text-green-700 mt-1">Qty matches dispatched amount.</p>}
          {isZero && <p className="text-xs text-amber-700 mt-1">Zero received — add a remark below. Issue will be closed with no stock credited.</p>}
          {isOver && <p className="text-xs text-amber-700 mt-1">Qty exceeds dispatched — add a remark below. Issue will be closed at this qty.</p>}
          {isUnder && <p className="text-xs text-amber-700 mt-1">Qty is less than dispatched — add a remark below. Issue will be closed at this qty.</p>}
        </div>

        <div>
          <label className="text-xs font-medium text-slate-500 mb-1 block">Receipt Date</label>
          <input
            type="date" value={receiptDate} onChange={(e) => setReceiptDate(e.target.value)}
            className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        {needsRemark && (
          <div>
            <label className="text-xs font-medium text-amber-700 mb-1 block">
              Remark <span className="text-red-500">*</span> <span className="text-slate-400 font-normal">(required — qty differs from dispatched)</span>
            </label>
            <textarea
              rows={2} value={fcReason} onChange={(e) => setFcReason(e.target.value)}
              placeholder="e.g. Material damaged in transit, excess received vs challan"
              className="w-full px-3 py-2.5 border border-amber-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 resize-none"
            />
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">
            <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
      </div>

      <button onClick={handleSubmit} disabled={!canSubmit}
        className={`w-full py-4 text-white rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-40 ${needsRemark ? 'bg-amber-600' : 'bg-blue-600'}`}>
        {submitting ? <RefreshCw size={16} className="animate-spin" /> : <CheckCircle2 size={16} />}
        {isZero ? 'Confirm Zero Receipt & Close' : needsRemark ? 'Confirm Receipt & Close' : 'Confirm Receipt'}
      </button>
    </div>
  );
}

export default function PMStoreOps() {
  const [token, setToken] = useState(null);
  const [user, setUser] = useState(null);
  const [tab, setTab] = useState('grn');
  const [showTour, setShowTour] = useState(false);
  const [selectedWarehouseId, setSelectedWarehouseId] = useState(null);
  const warehouses = user?.warehouses?.length ? user.warehouses : (user?.warehouse_ids || []).map((id) => ({ id, name: null, city: null }));
  const activeWarehouse = warehouses.find((w) => String(w.id) === String(selectedWarehouseId)) || warehouses[0];

  function finishTour() {
    setShowTour(false);
    if (user) { try { localStorage.setItem(`packtrack_tour_done_${user.role}`, '1'); } catch (_) {} }
  }

  if (!token) {
    return <LoginScreen onLogin={(t, u) => {
      setToken(t); setUser(u);
      setSelectedWarehouseId(u.warehouses?.[0]?.id ?? u.warehouse_ids?.[0] ?? null);
      let tourDone = false; try { tourDone = !!localStorage.getItem(`packtrack_tour_done_${u.role}`); } catch (_) {}
      if (!tourDone) setShowTour(true);
    }} />;
  }

  const client = makeApi(token);

  const tourSteps = [
    { target: 'pmstore-tabs', title: 'Welcome to PM Store Ops', body: 'Five sections: Post GRN (receive vendor POs and incoming Stock Transfers in one inbox), Issue Against Indent (dispatch to FC/CC), Transfer (send stock to any facility — another PM Store, or a CC/FC), Store Stock (current on-hand), and Audit (movement history).' },
    { target: 'grn-po-list', title: 'Post GRN — Receiving Inbox', body: 'Green/amber cards are vendor POs (amber = partially received); purple cards are incoming Stock Transfers from another facility. Use the filter pill above to show just one type. Tap a card to receive it.', onEnter: () => setTab('grn') },
    { target: null, title: 'Entering Inward Quantity', body: 'After tapping a PO card, enter the quantity received in this shipment. Partial quantities are fine — the PO stays open for the next delivery.' },
    { target: null, title: 'Invoice Number', body: 'Enter the vendor\'s invoice number. Used for reconciliation and audit trail. Optional but recommended.' },
    { target: null, title: 'Attach Invoice Image', body: 'Attach the vendor\'s physical invoice as JPG, PNG, or PDF. Gives a paper trail for every delivery and is useful during audits.' },
    { target: null, title: 'Post GRN Button', body: 'Submits the inward entry. Updates the stock ledger and transitions the PO status to Partially Received or Closed depending on how much was received.' },
    { target: null, title: 'Force Complete Reason', body: 'Only needed if you want to close this PO short. Enter the reason — e.g. "Vendor confirmed no balance stock" — before the Force Complete button activates.' },
    { target: null, title: 'Force Complete', body: 'Closes the PO with whatever qty was received so far. No further GRNs are allowed. An admin can reverse this from the admin portal if done by mistake.' },
    { target: 'indent-list', title: 'Issue Against Indent — Pending Indents', body: 'Each card is an approved material request from an FC or CC facility waiting to be fulfilled. Shows facility, material, and pending qty.', onEnter: () => setTab('issue') },
    { target: null, title: 'Dispatch Details', body: 'Qty defaults to the indent\'s pending amount — adjust only for partial dispatches. Vehicle No is the transport vehicle carrying the goods (optional).' },
    { target: null, title: 'Close This Indent After Dispatch', body: 'Tick this if the recipient won\'t need the rest of this indent — e.g. vendor is out of stock. Whatever qty you enter above still gets sent; the indent then closes instead of staying open for the remainder. Leave qty at 0 to close an indent without sending anything.' },
    { target: null, title: 'Confirm Issue', body: 'Review & Dispatch shows every line in this batch — what\'s being sent, what will close, and what stays open for later — before you confirm. Confirming records the dispatch, deducts from PM Store stock, and notifies the receiving FC/CC exec to acknowledge receipt in their app.' },
    { target: null, title: 'Store Stock', body: 'The Store Stock tab shows current on-hand quantities at this PM Store. Check here before issuing against an indent to confirm sufficient stock is available. Use the download icon to export the current view as a CSV.', onEnter: () => setTab('stock') },
    { target: 'tour-btn-pmstore', title: "You're all set!", body: 'Hit the ? button at the bottom-right any time to replay this tour.' },
  ];

  return (
    <div className="min-h-screen bg-slate-50 max-w-lg mx-auto">
      <div className="sticky top-0 z-10 bg-white border-b border-slate-200 px-4 py-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center"><Package size={16} className="text-white" /></div>
            <div>
              <div className="font-bold text-slate-900 text-sm">PM Store Ops</div>
              <div className="text-xs text-slate-400">{user?.name || user?.email}</div>
            </div>
          </div>
          <button onClick={() => { setToken(null); setUser(null); }} className="p-2.5 text-slate-400 active:text-slate-600">
            <LogOut size={20} />
          </button>
        </div>
        {warehouses.length > 1 ? (
          <select
            value={selectedWarehouseId ?? ''}
            onChange={(e) => setSelectedWarehouseId(e.target.value)}
            className="mt-2 w-full text-sm font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-2.5 py-1.5"
          >
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>{w.city ? `${w.city} — ${w.name}` : `Facility ${w.id}`}</option>
            ))}
          </select>
        ) : activeWarehouse?.city ? (
          <div className="mt-1.5 text-sm font-semibold text-blue-700">{activeWarehouse.city} — {activeWarehouse.name}</div>
        ) : null}
      </div>

      <div data-tour="pmstore-tabs" className="flex flex-wrap gap-1 bg-slate-100 rounded-xl p-1 mx-4 mt-3">
        <button onClick={() => setTab('grn')} className={`flex-1 min-w-[60px] py-2.5 rounded-lg text-xs font-medium ${tab === 'grn' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'}`}>GRN</button>
        <button onClick={() => setTab('issue')} className={`flex-1 min-w-[60px] py-2.5 rounded-lg text-xs font-medium ${tab === 'issue' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'}`}>Issue</button>
        <button onClick={() => setTab('transfer')} className={`flex-1 min-w-[60px] py-2.5 rounded-lg text-xs font-medium ${tab === 'transfer' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'}`}>Transfer</button>
        <button onClick={() => setTab('stock')} className={`flex-1 min-w-[60px] py-2.5 rounded-lg text-xs font-medium ${tab === 'stock' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'}`}>Stock</button>
        <button onClick={() => setTab('audit')} className={`flex-1 min-w-[60px] py-2.5 rounded-lg text-xs font-medium ${tab === 'audit' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'}`}>Audit</button>
      </div>

      <div className="px-4 pt-3 pb-8">
        {tab === 'grn' && <GRNScreen api={client} warehouseId={selectedWarehouseId} />}
        {tab === 'issue' && <IssueScreen api={client} isAdmin={user?.role === 'ADMIN'} />}
        {tab === 'transfer' && <TransferSendScreen api={client} sourceWarehouseId={selectedWarehouseId} lockDateToToday />}
        {tab === 'stock' && <StoreStockView token={token} warehouseId={selectedWarehouseId} />}
        {tab === 'audit' && <AuditScreen token={token} warehouseId={selectedWarehouseId} />}
      </div>

      <button
        data-tour="tour-btn-pmstore"
        onClick={() => setShowTour(true)}
        className="fixed bottom-24 right-4 w-12 h-12 rounded-full bg-blue-600 text-white shadow-lg flex items-center justify-center text-lg font-bold hover:bg-blue-700 z-50"
        title="Open guided tour"
      >?</button>

      {showTour && <TourOverlay steps={tourSteps} onDone={finishTour} />}
    </div>
  );
}

import { useState, useEffect } from 'react';
import { useParams } from 'react-router-dom';
import { Package } from 'lucide-react';

const BASE_URL = '';

// No-login page for the emailed (and future WhatsApp) approval link. Loading
// this page is a plain GET with no side effects — safe for email-client link
// prescanning/security-scanner prefetch. The actual decision only fires from
// a button click here (POST), never from opening the link.
export default function ApprovalLink() {
  const { token } = useParams();
  const [approval, setApproval] = useState(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [decided, setDecided] = useState(null);

  useEffect(() => {
    fetch(`${BASE_URL}/api/v1/adhoc-grn-approvals/token/${token}`)
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => { if (!ok) setError(d?.error?.message || 'Invalid link'); else setApproval(d); })
      .catch(() => setError('Could not load this approval.'));
  }, [token]);

  async function decide(decision) {
    setDeciding(true);
    setError('');
    try {
      const r = await fetch(`${BASE_URL}/api/v1/adhoc-grn-approvals/token/${token}/decide`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, note: note.trim() || undefined }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Decision failed');
      setDecided(decision);
    } catch (e) {
      setError(e.message);
    } finally {
      setDeciding(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-lg border border-slate-200 p-6 space-y-4">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center"><Package size={16} className="text-white" /></div>
          <span className="font-bold text-slate-900">PackTrack Pro — Adhoc GRN Approval</span>
        </div>

        {error && <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2">{error}</div>}

        {decided ? (
          <div className="text-center py-6">
            <div className="text-lg font-bold text-slate-900">{decided === 'APPROVE' ? 'Approved' : 'Rejected'}</div>
            <p className="text-sm text-slate-500 mt-1">
              {decided === 'APPROVE' ? "This GRN has been posted to stock." : "This GRN will not post — the PM Store Exec will need to resubmit it."}
            </p>
          </div>
        ) : approval && !approval.already_decided && !approval.expired ? (
          <>
            <div className="text-sm text-slate-600">
              <div className="font-semibold text-slate-900">{approval.warehouse_name}</div>
              <div>{approval.vendor_name} · {approval.grn_type}</div>
              <div className="text-slate-400">Submitted by {approval.submitted_by_name} on {new Date(approval.submitted_at).toLocaleString('en-IN')}</div>
              {approval.remarks && <div className="mt-1">Remarks: {approval.remarks}</div>}
            </div>
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-slate-500 text-xs">
                  <tr><th className="text-left px-3 py-2">Material</th><th className="text-right px-3 py-2">Qty</th><th className="text-right px-3 py-2">Price/unit</th></tr>
                </thead>
                <tbody>
                  {approval.lines.map((l) => (
                    <tr key={l.material_id} className="border-t border-slate-100">
                      <td className="px-3 py-2 font-mono text-xs text-blue-700">{l.material_code}</td>
                      <td className="px-3 py-2 text-right text-slate-700">{l.grn_qty}</td>
                      <td className="px-3 py-2 text-right text-slate-700">₹{l.unit_price}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 mb-1 block">Note (optional)</label>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => decide('REJECT')} disabled={deciding} className="px-4 py-2 text-sm font-medium text-red-600 bg-red-50 rounded-lg hover:bg-red-100 disabled:opacity-50">Reject</button>
              <button onClick={() => decide('APPROVE')} disabled={deciding} className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50">Approve</button>
            </div>
          </>
        ) : approval?.already_decided ? (
          <div className="text-sm text-slate-500 py-6 text-center">This GRN was already {approval.status.toLowerCase()}.</div>
        ) : approval?.expired ? (
          <div className="text-sm text-slate-500 py-6 text-center">This approval link has expired.</div>
        ) : !error ? (
          <div className="text-sm text-slate-400 py-6 text-center">Loading…</div>
        ) : null}
      </div>
    </div>
  );
}

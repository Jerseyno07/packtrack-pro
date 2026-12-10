import { useState, useEffect } from 'react';
import { RefreshCw } from 'lucide-react';

const BASE_URL = '';

// Adhoc GRNs where the operator entered a price per unit (every grn_type
// except STO not found) — these sit here until the facility's assigned
// approver (set on the Facilities tab) approves or rejects. Nothing posts to
// stock_ledger until approved. Same component/API shape also powers the
// no-login /approve/:token page (ApprovalLink.jsx) for the emailed link.
export default function AdhocGrnApprovalsSection({ token }) {
  const hdrs = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState(null);
  const [note, setNote] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [error, setError] = useState('');

  function load() {
    setLoading(true);
    fetch(`${BASE_URL}/api/v1/admin/adhoc-grn-approvals`, { headers: hdrs })
      .then((r) => r.json())
      .then((d) => setList(d.data || []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }

  useEffect(() => { load(); }, []);

  async function openDetail(id) {
    setError('');
    const r = await fetch(`${BASE_URL}/api/v1/admin/adhoc-grn-approvals/${id}`, { headers: hdrs });
    const d = await r.json();
    if (r.ok) { setDetail(d); setNote(''); }
  }

  async function decide(decision) {
    if (!detail) return;
    setDeciding(true);
    setError('');
    try {
      const r = await fetch(`${BASE_URL}/api/v1/admin/adhoc-grn-approvals/${detail.id}/decide`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ decision, note: note.trim() || undefined }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Decision failed');
      setDetail(null);
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setDeciding(false);
    }
  }

  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-bold text-slate-900">Adhoc GRN Approvals</h2>
          <p className="text-sm text-slate-500">Priced Adhoc GRNs (every Type of GRN except "STO not found") wait here for the facility's assigned approver before posting to stock.</p>
        </div>
        <button onClick={load} className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700">
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      {loading ? (
        <div className="py-16 text-center text-slate-400"><RefreshCw size={16} className="animate-spin inline mr-2" />Loading…</div>
      ) : list.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 py-16 text-center text-slate-400 text-sm">
          No priced Adhoc GRNs submitted yet.
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
          <table className="w-full text-sm min-w-[720px]">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr>
                <th className="text-left px-4 py-2.5">Facility</th>
                <th className="text-left px-4 py-2.5">Vendor</th>
                <th className="text-left px-4 py-2.5">Type</th>
                <th className="text-right px-4 py-2.5">Lines</th>
                <th className="text-left px-4 py-2.5">Submitted by</th>
                <th className="text-left px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {list.map((row) => (
                <tr key={row.id} className="border-t border-slate-100 hover:bg-slate-50">
                  <td className="px-4 py-3 text-slate-700">{row.warehouse_name}</td>
                  <td className="px-4 py-3 text-slate-600">{row.vendor_name}</td>
                  <td className="px-4 py-3 text-slate-600">{row.grn_type}</td>
                  <td className="px-4 py-3 text-right text-slate-600">{row.line_count}</td>
                  <td className="px-4 py-3 text-slate-600">{row.submitted_by_name}</td>
                  <td className="px-4 py-3">
                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${row.status === 'PENDING' ? 'bg-amber-100 text-amber-700' : row.status === 'APPROVED' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                      {row.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button onClick={() => openDetail(row.id)} className="text-xs px-2.5 py-1.5 rounded-md bg-blue-50 text-blue-600 hover:bg-blue-100 font-medium">
                      {row.status === 'PENDING' ? 'Review' : 'View'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {detail && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg p-6 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div className="font-bold text-slate-900">{detail.warehouse_name} — {detail.vendor_name}</div>
              <button onClick={() => setDetail(null)} className="text-slate-400 hover:text-slate-600 text-lg">×</button>
            </div>
            <div className="text-sm text-slate-500">
              {detail.grn_type} · submitted by {detail.submitted_by_name} on {new Date(detail.submitted_at).toLocaleString('en-IN')}
              {detail.remarks && <div className="mt-1">Remarks: {detail.remarks}</div>}
            </div>
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-slate-500 text-xs">
                  <tr><th className="text-left px-3 py-2">Material</th><th className="text-right px-3 py-2">Qty</th><th className="text-right px-3 py-2">Price/unit</th></tr>
                </thead>
                <tbody>
                  {detail.lines.map((l) => (
                    <tr key={l.material_id} className="border-t border-slate-100">
                      <td className="px-3 py-2 font-mono text-xs text-blue-700">{l.material_code}</td>
                      <td className="px-3 py-2 text-right text-slate-700">{l.grn_qty}</td>
                      <td className="px-3 py-2 text-right text-slate-700">₹{l.unit_price}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {detail.status === 'PENDING' ? (
              <>
                <div>
                  <label className="text-xs font-medium text-slate-500 mb-1 block">Note (optional)</label>
                  <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
                {error && <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</div>}
                <div className="flex justify-end gap-2">
                  <button onClick={() => decide('REJECT')} disabled={deciding} className="px-4 py-2 text-sm font-medium text-red-600 bg-red-50 rounded-lg hover:bg-red-100 disabled:opacity-50">Reject</button>
                  <button onClick={() => decide('APPROVE')} disabled={deciding} className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50">Approve</button>
                </div>
              </>
            ) : (
              <div className="text-sm text-slate-500">
                {detail.status === 'APPROVED' ? 'Approved' : 'Rejected'}{detail.decision_note ? ` — ${detail.decision_note}` : ''}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

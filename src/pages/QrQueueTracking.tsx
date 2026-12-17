import { useState, useEffect } from 'react';
import QRCode from 'qrcode';
import { PUBLIC_SERVICES_URL } from '../lib/publicServicesUrl';
import {
  Building2,
  Smartphone,
  ShieldCheck,
  Copy,
  Check,
  Radio,
  Lock,
  Printer,
  AlertTriangle,
  RefreshCw,
  ExternalLink,
  ShieldAlert,
} from 'lucide-react';
import type { PortalAccess } from '../lib/types';
import { Badge } from '../components/common/Badge';
import { SyncNoticeBanner } from '../components/common/SyncNoticeBanner';
import { adminRevokeQrToken, sha256Hex } from '../lib/data';

interface QrQueueTrackingProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
}

export function QrQueueTracking({ access, hasGlobalAccess }: QrQueueTrackingProps) {
  const [selectedBranchId, setSelectedBranchId] = useState<string>(
    access.branches[0]?.id || ''
  );
  const [sampleToken, setSampleToken] = useState('tok_sec_' + Math.random().toString(36).substring(2, 10));
  const [ticketNumber] = useState('A-108');
  const [departmentName] = useState('Attestation & Verification');
  const [paperWidth, setPaperWidth] = useState<'58mm' | '80mm'>('80mm');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copied, setCopied] = useState(false);

  // Administrative Revocation State
  const [revokeInput, setRevokeInput] = useState('');
  const [revokeReason, setRevokeReason] = useState('Physical receipt reported lost/discarded');
  const [revokeLoading, setRevokeLoading] = useState(false);
  const [revokeResult, setRevokeResult] = useState<{ success: boolean; message: string } | null>(null);

  const selectedBranch = access.branches.find((b) => b.id === selectedBranchId);
  const publicBaseUrl = PUBLIC_SERVICES_URL || window.location.origin.replace(/\/+$/, '');
  const trackingUrl = `${publicBaseUrl}/track/${encodeURIComponent(sampleToken)}`;

  // Generate QR code data URL whenever trackingUrl changes
  useEffect(() => {
    let active = true;
    QRCode.toDataURL(trackingUrl, {
      width: paperWidth === '58mm' ? 140 : 180,
      margin: 1,
      color: {
        dark: '#000000',
        light: '#ffffff',
      },
      errorCorrectionLevel: 'M',
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch((err) => {
        console.error('Failed to generate preview QR code:', err);
      });

    return () => {
      active = false;
    };
  }, [trackingUrl, paperWidth]);

  function copyUrl() {
    navigator.clipboard.writeText(trackingUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function generateNewSample() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let rand = '';
    for (let i = 0; i < 16; i++) {
      rand += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    setSampleToken('tok_sec_' + rand);
  }

  async function handleRevokeSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!revokeInput.trim()) return;

    setRevokeLoading(true);
    setRevokeResult(null);

    try {
      let hash = revokeInput.trim();
      // If user passed the raw token instead of a 64-char hash, compute SHA-256
      if (hash.length !== 64 || /[^0-9a-fA-F]/.test(hash)) {
        hash = await sha256Hex(hash);
      }

      const res = await adminRevokeQrToken(hash, revokeReason);
      if (res.revoked) {
        setRevokeResult({
          success: true,
          message: `QR tracking token revoked successfully. Ticket ID: ${res.ticket_id || 'Active Ticket'}`,
        });
        setRevokeInput('');
      } else {
        setRevokeResult({
          success: false,
          message: res.message || 'Token was not found or has already been revoked.',
        });
      }
    } catch (err: any) {
      setRevokeResult({
        success: false,
        message: err.message || 'Failed to revoke token. Check permissions.',
      });
    } finally {
      setRevokeLoading(false);
    }
  }

  function handlePrintSlip() {
    window.print();
  }

  return (
    <div className="module-container">
      <SyncNoticeBanner moduleName="QR Queue Tracking & Slip Management" />

      {/* Toolbar */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          <div className="filter-select-wrap">
            <Building2 size={14} className="filter-icon" />
            <select
              value={selectedBranchId}
              onChange={(e) => setSelectedBranchId(e.target.value)}
              className="toolbar-select branch-select-large"
            >
              {access.branches.length === 0 ? (
                <option value="">No branches assigned</option>
              ) : (
                access.branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.code}) — {b.timezone}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="format-toggle-group">
            <span className="toggle-label">Slip Width:</span>
            <button
              type="button"
              className={`format-pill-btn ${paperWidth === '58mm' ? 'active' : ''}`}
              onClick={() => setPaperWidth('58mm')}
            >
              58mm (Kiosk)
            </button>
            <button
              type="button"
              className={`format-pill-btn ${paperWidth === '80mm' ? 'active' : ''}`}
              onClick={() => setPaperWidth('80mm')}
            >
              80mm (Desktop)
            </button>
          </div>
        </div>

        <div className="toolbar-right">
          <Badge variant="blue">Opaque Tokens Active</Badge>
          <Badge variant="green">Zero PII Storage</Badge>
        </div>
      </div>

      <div className="content-grid qr-tracking-grid">
        {/* Left: Thermal Slip Preview */}
        <section className="panel thermal-preview-panel">
          <div className="panel-heading">
            <div>
              <h2>Thermal Ticket Receipt Preview</h2>
              <p>Simulating 203 DPI monochrome ESC/POS thermal printer layout</p>
            </div>
            <div className="panel-actions">
              <button type="button" className="action-btn-secondary" onClick={generateNewSample} title="Generate new sample token">
                <RefreshCw size={14} />
                <span>New Token</span>
              </button>
              <button type="button" className="action-btn-primary" onClick={handlePrintSlip}>
                <Printer size={14} />
                <span>Test Print</span>
              </button>
            </div>
          </div>

          <div className="thermal-preview-container">
            {/* Visual Thermal Paper */}
            <div className={`thermal-paper paper-${paperWidth}`}>
              <div className="slip-cut-edge slip-cut-top" />
              
              <div className="slip-content">
                <div className="slip-header">
                  <div className="slip-brand">IBCC QMS</div>
                  <div className="slip-branch">{selectedBranch?.name || 'IBCC Regional Office'}</div>
                  <div className="slip-branch-ur">انٹر بورڈ کوآرڈینیشن کمیشن</div>
                </div>

                <div className="slip-divider-dashed" />

                <div className="slip-ticket-box">
                  <div className="slip-ticket-label">TICKET NUMBER / آپ کا ٹکٹ نمبر</div>
                  <div className="slip-ticket-hero">{ticketNumber}</div>
                  <div className="slip-dept-name">{departmentName}</div>
                </div>

                <div className="slip-divider-dashed" />

                <div className="slip-meta-table">
                  <div className="meta-row">
                    <span>Date / تاریخ:</span>
                    <span>{new Date().toISOString().split('T')[0]}</span>
                  </div>
                  <div className="meta-row">
                    <span>Time / وقت:</span>
                    <span>{new Date().toLocaleTimeString()}</span>
                  </div>
                  <div className="meta-row">
                    <span>Waiting / قطار:</span>
                    <span>3 Citizens Ahead</span>
                  </div>
                </div>

                <div className="slip-divider-dashed" />

                {/* QR Section */}
                <div className="slip-qr-box">
                  {qrDataUrl ? (
                    <img src={qrDataUrl} alt="Queue Tracking QR" className="slip-qr-image" />
                  ) : (
                    <div className="qr-box-skeleton" />
                  )}
                  <div className="slip-qr-text-en">Scan for Live Queue Updates</div>
                  <div className="slip-qr-text-ur">قطار کی صورتحال جاننے کے لیے اسکین کریں</div>
                </div>

                <div className="slip-divider-dashed" />

                <div className="slip-footer">
                  <div>Please wait for your ticket call</div>
                  <div>براہ کرم اپنی باری کا انتظار فرمائیں</div>
                  <div className="slip-token-hash">Hash: {sampleToken.substring(0, 14)}...</div>
                </div>
              </div>

              <div className="slip-cut-edge slip-cut-bottom" />
            </div>

            {/* Slip Settings sidebar */}
            <div className="slip-config-sidebar">
              <h4>Kiosk Print Configuration</h4>
              <ul className="config-checklist">
                <li>
                  <Check size={14} className="check-icon" />
                  <span><strong>Monochrome Pure Vector:</strong> 203 DPI (8 dots/mm) high-contrast module rendering</span>
                </li>
                <li>
                  <Check size={14} className="check-icon" />
                  <span><strong>Error Correction:</strong> Level M (15% recovery) for crumpled thermal receipts</span>
                </li>
                <li>
                  <Check size={14} className="check-icon" />
                  <span><strong>Entropy:</strong> 144-bit cryptographic random token (18 bytes base64url)</span>
                </li>
                <li>
                  <Check size={14} className="check-icon" />
                  <span><strong>Storage Security:</strong> Only SHA-256 token hash stored in PostgreSQL</span>
                </li>
                <li>
                  <Check size={14} className="check-icon" />
                  <span><strong>Rate Protection:</strong> 60 status queries / min per client IP address</span>
                </li>
              </ul>

              <div className="tracking-url-box">
                <span className="url-label">Public Tracking Target:</span>
                <div className="url-pill">
                  <span className="truncate">{trackingUrl}</span>
                  <button className="icon-btn-mini" onClick={copyUrl} title="Copy tracking link">
                    {copied ? <Check size={13} className="text-green" /> : <Copy size={13} />}
                  </button>
                  <a
                    href={trackingUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="icon-btn-mini"
                    title="Open live public tracking view"
                  >
                    <ExternalLink size={13} />
                  </a>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Right: Administrative Token Management & Revocation */}
        <div className="qr-admin-col">
          {/* Token Revocation Tool */}
          <section className="panel admin-revoke-panel">
            <div className="panel-heading">
              <div>
                <h2>Administrative Token Revocation</h2>
                <p>Instantly invalidate leaked, lost, or compromised ticket tracking tokens</p>
              </div>
              <ShieldAlert size={18} className="text-amber" />
            </div>

            <form onSubmit={handleRevokeSubmit} className="revoke-form">
              <div className="form-group">
                <label className="form-label">Tracking Token or SHA-256 Hash</label>
                <input
                  type="text"
                  value={revokeInput}
                  onChange={(e) => setRevokeInput(e.target.value)}
                  placeholder="Paste tracking token (e.g. tok_sec_...) or 64-char hex hash"
                  className="form-input"
                  required
                />
                <span className="form-hint">
                  Raw tokens are automatically hashed via SHA-256 before revocation matching.
                </span>
              </div>

              <div className="form-group">
                <label className="form-label">Revocation Reason (Mandatory Audit Trail)</label>
                <select
                  value={revokeReason}
                  onChange={(e) => setRevokeReason(e.target.value)}
                  className="form-select"
                >
                  <option value="Physical receipt reported lost/discarded">Physical receipt reported lost/discarded</option>
                  <option value="Applicant reported suspicious access">Applicant reported suspicious access</option>
                  <option value="Administrative service termination">Administrative service termination</option>
                  <option value="Security audit compliance test">Security audit compliance test</option>
                  <option value="Ticket sequence emergency reset">Ticket sequence emergency reset</option>
                </select>
              </div>

              {revokeResult && (
                <div className={`revoke-alert ${revokeResult.success ? 'alert-success' : 'alert-error'}`}>
                  {revokeResult.success ? <Check size={16} /> : <AlertTriangle size={16} />}
                  <span>{revokeResult.message}</span>
                </div>
              )}

              <button
                type="submit"
                className="btn-danger-revoke"
                disabled={revokeLoading || !revokeInput.trim()}
              >
                {revokeLoading ? <RefreshCw size={14} className="spin" /> : <Lock size={14} />}
                <span>Revoke Tracking Access</span>
              </button>
            </form>

            <div className="panel-footnote">
              <Lock size={14} />
              Revocation writes an immutable audit record to `public.audit_logs`. The public tracking gateway returns 404/410 with non-enumerative responses. Scope: {hasGlobalAccess ? 'Organization-wide administrative access' : 'Assigned branch access'}.
            </div>
          </section>

          {/* Citizen Mobile Experience Highlights */}
          <section className="panel mobile-info-panel">
            <div className="panel-heading">
              <div>
                <h2>Citizen Mobile Experience</h2>
                <p>Zero-app friction: works natively in mobile browsers</p>
              </div>
              <Smartphone size={18} className="text-muted" />
            </div>

            <div className="mobile-feature-list">
              <div className="feat-item">
                <Smartphone size={20} className="feat-icon text-blue" />
                <div>
                  <strong>Bilingual English & Urdu</strong>
                  <p>Full RTL support with native Urdu font rendering for all queue states.</p>
                </div>
              </div>

              <div className="feat-item">
                <Radio size={20} className="feat-icon text-green" />
                <div>
                  <strong>Live Realtime Updates</strong>
                  <p>Automatic 15s polling and Supabase Realtime alerts for counter summons.</p>
                </div>
              </div>

              <div className="feat-item">
                <ShieldCheck size={20} className="feat-icon text-amber" />
                <div>
                  <strong>Privacy Guaranteed</strong>
                  <p>No citizen names, phone numbers, or CNICs are exposed in tracking payloads.</p>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

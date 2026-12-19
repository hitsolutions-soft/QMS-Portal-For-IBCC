import { useEffect, useState } from 'react';
import ibccLogo from '../../assets/ibcc-logo.png';

interface PrintHeaderProps {
  /** Name of the page being printed, e.g. "Reports". */
  pageTitle: string;
  /** The signed-in user who prints the page. */
  printedBy: string;
  role?: string;
}

function formatPrintTime(date: Date): string {
  return date.toLocaleString('en-PK', {
    timeZone: 'Asia/Karachi',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Letterhead that appears only on paper / PDF: IBCC logo, commission name, the page
 * printed, and who printed it and when. Hidden on screen.
 */
export function PrintHeader({ pageTitle, printedBy, role }: PrintHeaderProps) {
  const [printedAt, setPrintedAt] = useState(() => new Date());

  useEffect(() => {
    const stamp = () => setPrintedAt(new Date());
    window.addEventListener('beforeprint', stamp);
    return () => window.removeEventListener('beforeprint', stamp);
  }, []);

  return (
    <div className="print-letterhead" aria-hidden="true">
      <img src={ibccLogo} alt="" width={64} height={64} />
      <div className="print-letterhead-org">
        <strong>Inter Boards Coordination Commission (IBCC)</strong>
        <span>QMS Head Office Portal · {pageTitle}</span>
      </div>
      <div className="print-letterhead-meta">
        <span>
          Printed by <strong>{printedBy}</strong>
          {role ? ` (${role})` : ''}
        </span>
        <span>{formatPrintTime(printedAt)} PKT</span>
      </div>
    </div>
  );
}

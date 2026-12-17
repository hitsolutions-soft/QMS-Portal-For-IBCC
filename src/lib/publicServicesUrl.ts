/**
 * Public Services site (queue tracking via ticket QR code, citizen feedback).
 *
 * It is a separate deployment from the Head Office Portal. Production builds fall
 * back to the live public site when VITE_PUBLIC_SERVICES_URL is not set, so QR codes
 * printed with the Head Office Portal address still land on the public site.
 * Development builds keep rendering public routes in place unless configured.
 */
export const DEFAULT_PUBLIC_SERVICES_URL = 'https://qms-portal-for-ibcc-public-portal.vercel.app';

export function resolvePublicServicesUrl(configured: string | undefined, isProduction: boolean): string {
  const clean = (configured ?? '').trim();
  return (clean || (isProduction ? DEFAULT_PUBLIC_SERVICES_URL : '')).replace(/\/+$/, '');
}

export const PUBLIC_SERVICES_URL = resolvePublicServicesUrl(
  import.meta.env.VITE_PUBLIC_SERVICES_URL,
  Boolean(import.meta.env.PROD),
);

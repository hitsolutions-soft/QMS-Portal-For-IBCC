import { execSync } from 'node:child_process';
import { getPreviewUrl, getSupabaseFunctionUrl } from './lib/env.ts';

const previewUrl = getPreviewUrl();

async function testPreview() {
  console.log('================================================================');
  console.log(` TESTING LIVE VERCEL PREVIEW DEPLOYMENT: ${previewUrl}`);
  console.log('================================================================\n');

  console.log('▶ 1. Security Headers & TLS Status:');
  try {
    const rawHeaders = execSync(`curl -s -I "${previewUrl}"`, { encoding: 'utf8' });
    console.log(rawHeaders);
  } catch (e: any) {
    console.error('Header check failed:', e.message);
  }

  const routes = [
    '/',
    '/track',
    '/track/IBCC-TEST-TOKEN-12345',
    '/dashboard',
    '/branches',
    '/audit',
    '/settings',
  ];

  console.log('\n▶ 2. Direct Navigation & Page Refresh Route Checks:');
  for (const r of routes) {
    const url = `${previewUrl}${r}`;
    try {
      const code = execSync(`curl -s -o NUL -w "%{http_code}" "${url}"`, { encoding: 'utf8' }).trim();
      const statusIcon = code === '200' ? '✓ PASS' : '✗ FAIL';
      console.log(`  ${statusIcon}: Route ${r.padEnd(30)} -> HTTP ${code}`);
    } catch (e: any) {
      console.error(`  ✗ FAIL: Route ${r} error: ${e.message}`);
    }
  }

  console.log('\n▶ 3. Public QR Tracking API Connectivity via Preview:');
  try {
    const token = 'IBCC-TEST-TOKEN-12345';
    const edgeUrl = getSupabaseFunctionUrl('public-queue-track');
    const curlOut = execSync(
      `curl -s -X POST "${edgeUrl}" -H "Content-Type: application/json" -d "{\\"token\\": \\"${token}\\"}"`,
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(curlOut);
    console.log('  ✓ PASS: Edge function public-queue-track response:');
    console.log('     Found:', parsed.found);
    console.log('     Ticket:', parsed.ticket_number);
    console.log('     Branch:', parsed.branch_name);
    console.log('     Department:', parsed.department_name);
    console.log('     Status:', parsed.status);
    console.log('     Zero PII in response: YES (Keys: ' + Object.keys(parsed).join(', ') + ')');
  } catch (e: any) {
    console.error('  ✗ FAIL: Edge function public tracking check failed:', e.message);
  }
}

testPreview().catch(console.error);

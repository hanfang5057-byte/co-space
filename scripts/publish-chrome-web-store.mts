#!/usr/bin/env node

import { readFile } from 'node:fs/promises';

const required = [
  'CWS_PUBLISHER_ID',
  'CWS_EXTENSION_ID',
  'CWS_CLIENT_ID',
  'CWS_CLIENT_SECRET',
  'CWS_REFRESH_TOKEN',
];

function validateConfiguration(): void {
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing GitHub Actions secrets: ${missing.join(', ')}`);
  if (!/^[a-p]{32}$/.test(process.env.CWS_EXTENSION_ID || ''))
    throw new Error('CWS_EXTENSION_ID must be the 32-character Chrome extension ID.');
}

async function responseJson(
  response: Response,
  operation: string,
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await response.json();
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    throw new Error(
      `Chrome Web Store ${operation} returned invalid JSON (HTTP ${response.status}).`,
    );
  }
  if (!response.ok) {
    const error = body.error;
    const status =
      error !== null && typeof error === 'object' && !Array.isArray(error)
        ? (error as Record<string, unknown>).status
        : undefined;
    const apiCode =
      typeof status === 'string' && /^[A-Z_]{1,48}$/.test(status) ? status : 'API_ERROR';
    throw new Error(`Chrome Web Store ${operation} failed (HTTP ${response.status}, ${apiCode}).`);
  }
  return body;
}

async function apiFetch(url: string, options: RequestInit, operation: string): Promise<Response> {
  try {
    return await fetch(url, options);
  } catch {
    throw new Error(`Chrome Web Store ${operation} could not connect (NETWORK_UNAVAILABLE).`);
  }
}

async function waitForUpload(
  api: string,
  headers: Record<string, string>,
  initialState: unknown,
): Promise<void> {
  const deadline = Date.now() + 5 * 60 * 1000;
  let state = initialState;
  while (state === 'IN_PROGRESS' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const response = await apiFetch(`${api}:fetchStatus`, { headers }, 'upload status');
    const status = await responseJson(response, 'upload status');
    state = status.uploadState;
  }
  if (state !== 'SUCCEEDED') {
    const safeState = typeof state === 'string' && /^[A-Z_]{1,48}$/.test(state) ? state : 'UNKNOWN';
    throw new Error(`Chrome Web Store did not accept the uploaded item (state ${safeState}).`);
  }
}

async function getAccessToken(): Promise<string> {
  const form = new URLSearchParams({
    client_id: process.env.CWS_CLIENT_ID || '',
    client_secret: process.env.CWS_CLIENT_SECRET || '',
    refresh_token: process.env.CWS_REFRESH_TOKEN || '',
    grant_type: 'refresh_token',
  });
  const response = await apiFetch(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
    },
    'OAuth token request',
  );
  const body = await responseJson(response, 'OAuth token request');
  if (typeof body.access_token !== 'string' || body.token_type !== 'Bearer')
    throw new Error('Chrome Web Store OAuth response did not contain a Bearer access token.');
  return body.access_token;
}

async function publish(zipPath: string): Promise<void> {
  validateConfiguration();
  let zip: Buffer;
  try {
    zip = await readFile(zipPath);
  } catch {
    throw new Error('Could not read the Chrome Web Store upload archive.');
  }
  if (!zip.length) throw new Error('Chrome Web Store upload archive is empty.');

  const token = await getAccessToken();
  const publisher = encodeURIComponent(process.env.CWS_PUBLISHER_ID || '');
  const item = encodeURIComponent(process.env.CWS_EXTENSION_ID || '');
  const api = `https://chromewebstore.googleapis.com/v2/publishers/${publisher}/items/${item}`;
  const headers = { authorization: `Bearer ${token}` };
  const uploadResponse = await apiFetch(
    `https://chromewebstore.googleapis.com/upload/v2/publishers/${publisher}/items/${item}:upload?uploadType=media`,
    {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/zip' },
      body: new Uint8Array(zip),
    },
    'upload',
  );
  const upload = await responseJson(uploadResponse, 'upload');
  await waitForUpload(api, headers, upload.uploadState);
  console.log('Chrome Web Store accepted the extension upload.');

  const publishResponse = await apiFetch(
    `${api}:publish`,
    {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ publishType: 'DEFAULT' }),
    },
    'submission',
  );
  await responseJson(publishResponse, 'submission');
  console.log(
    'Chrome Web Store accepted the item for review. Store review and rollout status are controlled by Chrome Web Store.',
  );
}

try {
  const [command, zipPath] = process.argv.slice(2);
  if (command === 'validate' && zipPath === undefined) {
    validateConfiguration();
    console.log('Chrome Web Store configuration is present.');
  } else if (command === 'publish' && zipPath) {
    await publish(zipPath);
  } else {
    throw new Error('Usage: publish-chrome-web-store.mts validate | publish <extension.zip>');
  }
} catch (error: unknown) {
  console.error(
    `Chrome Web Store release failed: ${error instanceof Error ? error.message : 'unexpected failure'}`,
  );
  process.exitCode = 1;
}

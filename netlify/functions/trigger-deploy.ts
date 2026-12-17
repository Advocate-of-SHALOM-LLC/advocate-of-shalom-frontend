import type { Handler } from '@netlify/functions';
import { initSentry, captureError } from '../lib/sentry';
import { verifyDeployRequest } from '../lib/deployRequest';

initSentry();

// Triggers a Netlify build by POSTing to the configured build hook. Called
// from the Sanity Studio "Deploy Site" tool.
//
// Who may call it is decided by Sanity (see lib/deployRequest.ts): the Studio
// saves a one-time request as the signed-in editor, and this function looks it
// up. There is no shared secret; the old one was compiled into the Studio's
// public JavaScript, where anyone could read it.
//
// JSON body: { target: "staging" | "production", requestId, nonce }.
//
// The Studio is on other origins (studio.advocateofshalom.com and
// *.sanity.studio), so cross-origin requests are allowed; the request check is
// what protects the endpoint.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const JSON_HEADERS = { ...CORS_HEADERS, 'Content-Type': 'application/json' };

type Target = 'production' | 'staging';

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let body: { target?: unknown; requestId?: unknown; nonce?: unknown };
  try {
    body = JSON.parse(event.body || '{}') ?? {};
  } catch {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  if (body.target !== 'staging' && body.target !== 'production') {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Unknown deploy target' }) };
  }
  const target: Target = body.target;

  let allowed: boolean;
  try {
    allowed = await verifyDeployRequest(body.requestId, body.nonce, target);
  } catch (err) {
    await captureError(err, { function: 'trigger-deploy', stage: 'verify', target });
    return {
      statusCode: 502,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Your Studio sign-in could not be checked. Please try again.' }),
    };
  }
  if (!allowed) {
    return { statusCode: 401, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  const hookUrl =
    target === 'staging'
      ? process.env.NETLIFY_STAGING_DEPLOY_HOOK_URL
      : process.env.NETLIFY_DEPLOY_HOOK_URL;

  if (!hookUrl) {
    const envVarName =
      target === 'staging' ? 'NETLIFY_STAGING_DEPLOY_HOOK_URL' : 'NETLIFY_DEPLOY_HOOK_URL';
    // Config bug — someone rotated env vars without setting the hook URL.
    // Worth an alert so it doesn't sit broken until someone tries the button.
    await captureError(new Error(`Missing env var: ${envVarName}`), {
      function: 'trigger-deploy',
      stage: 'config-check',
      target,
    });
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: `${envVarName} not configured` }),
    };
  }

  try {
    const response = await fetch(hookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      // Netlify's build hook API rejected us — invalid/rotated hook URL, or
      // Netlify itself is degraded. Either way it's a real deploy-button
      // failure worth alerting on.
      await captureError(new Error(`Netlify build hook returned ${response.status}`), {
        function: 'trigger-deploy',
        stage: 'hook.response',
        target,
        status: response.status,
      });
      return {
        statusCode: 502,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          error: 'Netlify build hook returned non-200',
          status: response.status,
          target,
        }),
      };
    }

    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        triggered: true,
        target,
        timestamp: new Date().toISOString(),
      }),
    };
  } catch (err) {
    // Network error reaching Netlify, DNS failure, etc.
    await captureError(err, { function: 'trigger-deploy', stage: 'hook.fetch', target });
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Failed to trigger deploy', detail: String(err), target }),
    };
  }
};

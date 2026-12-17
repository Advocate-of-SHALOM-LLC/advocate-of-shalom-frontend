import type { Config, Context } from '@netlify/functions';
import { Resend } from 'resend';
import { initSentry, captureError } from '../lib/sentry';
import { storeConfigured, storeSubmission } from '../lib/submissions';
import { fromThisSite, spamReason } from '../lib/formGuard';

initSentry();

const resend = new Resend(process.env.RESEND_API_KEY);

const TO_EMAIL = process.env.CONTACT_TO_EMAIL || 'elyse@advocateofshalom.com';
const FROM_EMAIL = process.env.CONTACT_FROM_EMAIL || 'onboarding@resend.dev';

/** The longest text accepted per field; far beyond any real message. */
const MAX_LENGTH = { name: 200, email: 254, phone: 50, message: 10_000, referralSource: 500 };

export default async (req: Request, _context: Context) => {
  // Only allow POST
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!fromThisSite(req)) {
    return new Response(JSON.stringify({ error: 'Forbidden' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const body = ((await req.json()) ?? {}) as Record<string, unknown>;

    // The honeypot: a field visitors never see. Report success so a bot gets
    // no signal about why it was dropped.
    if (body.website) {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const text = (key: keyof typeof MAX_LENGTH) =>
      typeof body[key] === 'string' ? (body[key] as string).trim().slice(0, MAX_LENGTH[key]) : '';
    const name = text('name').replace(/[\r\n]+/g, ' ');
    const email = text('email');
    const phone = text('phone');
    const message = text('message');
    const referralSource = text('referralSource');

    // Validate required fields
    if (!name || !email || !message) {
      return new Response(JSON.stringify({ error: 'Name, email, and message are required.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Basic email format check
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return new Response(JSON.stringify({ error: 'Invalid email address.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const optionalRow = (label: string, value?: string) =>
      value
        ? `<tr>
            <td style="padding: 8px 12px; font-weight: 600; color: #4b5563; vertical-align: top;">${label}</td>
            <td style="padding: 8px 12px; color: #1f2937;">${escapeHtml(value)}</td>
          </tr>`
        : '';

    // A message goes two places: the dashboard's Form Submissions inbox and an
    // email. They run side by side, and either one alone still delivers it, so
    // one failing must not fail the visitor's send.
    const spam = spamReason([name, message, referralSource]);
    const store = () =>
      storeSubmission({
        formSlug: 'contact',
        formTitle: 'Contact message',
        pagePath: '/contact',
        fields: [
          { label: 'Name', name: 'name', value: name },
          { label: 'Email', name: 'email', value: email },
          ...(phone ? [{ label: 'Phone', name: 'phone', value: phone }] : []),
          { label: 'Message', name: 'message', value: message },
          ...(referralSource ? [{ label: 'How they heard about us', name: 'referralSource', value: referralSource }] : []),
        ],
        // Likely spam is kept, out of the way, rather than thrown away.
        ...(spam ? { status: 'archived' as const, notes: `Filed automatically as likely spam (${spam}).` } : {}),
      });

    const storing = storeConfigured() ? store() : Promise.reject(new Error('not configured'));
    const [stored, emailed] = await Promise.allSettled([
      storing,
      // Likely spam is emailed only when it couldn't be filed, so a real
      // message caught by mistake still reaches someone.
      spam ? storing.catch(sendEmail) : sendEmail(),
    ]);
    if (storeConfigured() && stored.status === 'rejected') {
      console.error('Storing the submission failed:', stored.reason);
      await captureError(stored.reason, { function: 'send-message', stage: 'dashboard.store' });
    }
    if (emailed.status === 'rejected') {
      console.error('Resend error:', emailed.reason);
      // Resend rejected the send — this is a real production incident
      // (API key rotated, sender domain unverified, quota exceeded, etc).
      await captureError(emailed.reason, {
        function: 'send-message',
        stage: 'resend.send',
        // Don't include the message body — sensitive user content.
        // Just the sender/recipient metadata for triage.
        to: TO_EMAIL,
        from: FROM_EMAIL,
      });
    }

    if (stored.status === 'rejected' && emailed.status === 'rejected') {
      return new Response(JSON.stringify({ error: 'Failed to send message. Please try again.' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    async function sendEmail() {
      const { error } = await resend.emails.send({
        from: FROM_EMAIL,
        to: TO_EMAIL,
        replyTo: email,
        subject: `New message from ${name} via advocateofshalom.com`,
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #0e7490; margin-bottom: 24px;">New Contact Form Submission</h2>
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 12px; font-weight: 600; color: #4b5563; vertical-align: top; width: 160px;">Name</td>
                <td style="padding: 8px 12px; color: #1f2937;">${escapeHtml(name)}</td>
              </tr>
              <tr>
                <td style="padding: 8px 12px; font-weight: 600; color: #4b5563; vertical-align: top;">Email</td>
                <td style="padding: 8px 12px; color: #1f2937;"><a href="mailto:${escapeHtml(email)}" style="color: #0e7490;">${escapeHtml(email)}</a></td>
              </tr>
              ${optionalRow('Phone', phone)}
              ${optionalRow('How they heard about us', referralSource)}
              <tr>
                <td style="padding: 8px 12px; font-weight: 600; color: #4b5563; vertical-align: top;">Message</td>
                <td style="padding: 8px 12px; color: #1f2937; white-space: pre-wrap;">${escapeHtml(message)}</td>
              </tr>
            </table>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
            <p style="font-size: 12px; color: #9ca3af;">Sent from the contact form on advocateofshalom.com</p>
          </div>
        `,
      });

      if (error) throw error;
    }
  } catch (err) {
    console.error('Send message error:', err);
    // Any uncaught exception here is a bug worth waking someone up for —
    // JSON parse failures, unexpected Resend SDK errors, etc.
    await captureError(err, { function: 'send-message', stage: 'handler' });
    return new Response(JSON.stringify({ error: 'An unexpected error occurred.' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Limited per visitor: enough for anyone filling in a form, far too few for a
 * script. Setting a path also retires the default
 * /.netlify/functions/send-message address, which would bypass the limit.
 */
export const config: Config = {
  path: '/api/send-message',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};

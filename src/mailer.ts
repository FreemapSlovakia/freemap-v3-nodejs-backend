import got from 'got';
import type { ParameterizedContext } from 'koa';
import { getEnv, getEnvBoolean } from './env.js';

/**
 * The language to write in: `preferred` (the user's) if `available` has it,
 * else the browser's best among them, else English.
 */
export function pickLanguage(
  ctx: ParameterizedContext,
  preferred: string | null | undefined,
  available: Record<string, unknown>,
): string {
  return preferred && Object.hasOwn(available, preferred)
    ? preferred
    : ctx.acceptsLanguages(Object.keys(available)) || 'en';
}

export async function sendMail(
  to: string,
  subject: string,
  text: string,
  opts: {
    /**
     * Give up after this long. Callers that are holding something up until
     * the mail settles want it — a black-holed connection to Mailgun otherwise
     * never resolves. Left unset the send waits forever.
     */
    timeoutMs?: number;
    /** Extra headers, e.g. `List-Unsubscribe`. */
    headers?: Record<string, string>;
    /** An HTML alternative to `text`. */
    html?: string;
  } = {},
) {
  const { timeoutMs, headers = {}, html } = opts;

  const timeout =
    timeoutMs === undefined ? {} : { timeout: { request: timeoutMs } as const };

  // Development: Mailpit's send API catches every mail instead of Mailgun.
  const mailpitUrl = getEnv('MAILPIT_URL', '');

  if (mailpitUrl) {
    // Mailpit refuses a `Reply-To` header; it takes the address as a field.
    const { 'Reply-To': replyTo, ...rest } = headers;

    await got.post(`${mailpitUrl}/api/v1/send`, {
      json: {
        From: { Email: 'noreply@freemap.sk', Name: 'Freemap' },
        To: [{ Email: to }],
        ...(replyTo === undefined ? {} : { ReplyTo: [{ Email: replyTo }] }),
        Subject: subject,
        Text: text,
        ...(html === undefined ? {} : { HTML: html }),
        Headers: rest,
      },
      ...timeout,
    });

    return;
  }

  await got.post(
    `https://api${getEnvBoolean('MAILGUN_EU', false) ? '.eu' : ''}.mailgun.net/v3/${getEnv('MAILGUN_DOMAIN')}/messages`,
    {
      username: 'api',
      password: getEnv('MAILGUN_API_KEY'),
      form: {
        from: 'Freemap <noreply@freemap.sk>',
        to,
        subject,
        text,
        ...(html === undefined ? {} : { html }),
        // Mailgun's way of setting a header.
        ...Object.fromEntries(
          Object.entries(headers).map(([k, v]) => [`h:${k}`, v]),
        ),
      },
      ...timeout,
    },
  );
}

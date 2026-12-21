import { readFile } from 'node:fs/promises';
import Router from '@koa/router';
import sql from 'sql-template-tag';
import z from 'zod';
import { authenticator } from '../../authenticator.js';
import { pool } from '../../database.js';
import { getEnv, getEnvBoolean } from '../../env.js';
import { appLogger } from '../../logger.js';
import { type MailAttachment, sendMail } from '../../mailer.js';
import {
  esc,
  htmlLink,
  htmlPage,
  htmlPara,
  htmlQuote,
  htmlRef,
  htmlSmall,
} from '../../mailHtml.js';
import { userUrl } from '../../notificationMail.js';
import { AUTH_OPTIONAL, registerPath } from '../../openapi.js';
import { acceptValidator } from '../../requestValidators.js';
import type { Role } from '../../roles.js';
import { clientIp } from '../reports/index.js';

const router = new Router();

const logger = appLogger.child({ module: 'feedback' });

const webBaseUrls = getEnv('WEB_BASE_URL').split(',').filter(Boolean);

const KindSchema = z.enum([
  'mapData',
  'mapAppearance',
  'app',
  'translation',
  'idea',
  'other',
]);

type Kind = z.infer<typeof KindSchema>;

const KIND_LABEL: Record<Kind, string> = {
  mapData: 'problem in map data',
  mapAppearance: 'map appearance',
  app: 'problem in the app',
  translation: 'translation',
  idea: 'idea or improvement',
  other: 'other',
};

const BodySchema = z
  .strictObject({
    kind: KindSchema,
    text: z.string().trim().min(1).max(8192),
    email: z
      .email()
      .max(255)
      .optional()
      .describe("Where to answer; the account's own address when logged in"),
    url: z
      // It becomes a link in the mail: no `javascript:` or `data:`.
      .url({ protocol: /^https?$/ })
      .max(65_535)
      .optional()
      .describe('The app as the reporter saw it: map position, layers, …'),
    language: z.string().max(16).optional(),
    screen: z.string().max(64).optional().describe('e.g. 1920×1080@2'),
    webBaseUrl: z.url().optional(),
  })
  .meta({ id: 'FeedbackBody' });

const MAX_IMAGES = 3;

const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

/** Messages one address may send an hour. */
const HOURLY_LIMIT = 5;

/** The image type by its first bytes; the declared one is the client's word. */
function sniffImage(buf: Buffer) {
  if (buf.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { type: 'image/jpeg', ext: 'jpg' };
  }

  if (buf.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'))) {
    return { type: 'image/png', ext: 'png' };
  }

  if (
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return { type: 'image/webp', ext: 'webp' };
  }

  return null;
}

registerPath('/feedback', {
  post: {
    summary: 'Send feedback: a problem, a translation fix or an idea',
    description: `Mailed to the accounts holding the \`feedbackManager\` role, with up to ${MAX_IMAGES} screenshots (JPEG, PNG or WebP, ${MAX_IMAGE_SIZE / 1024 / 1024} MB each) as attachments.`,
    tags: ['feedback'],
    security: AUTH_OPTIONAL,
    requestBody: {
      content: {
        'multipart/form-data': {
          schema: z.object({
            ...BodySchema.shape,
            image: z
              .array(z.string().meta({ format: 'binary' }))
              .max(MAX_IMAGES)
              .optional(),
          }),
        },
      },
    },
    responses: {
      204: {},
      400: {},
      403: { description: 'invalid webBaseUrl' },
      413: { description: 'too many or too large images' },
      415: { description: 'an image that is not JPEG, PNG or WebP' },
      429: { description: 'too many messages from this address' },
    },
  },
});

router.post(
  '/',
  authenticator(false),
  acceptValidator('application/json'),
  async (ctx) => {
    if (!ctx.is('multipart/form-data')) {
      return ctx.throw(415, 'expected multipart/form-data');
    }

    const parsed = BodySchema.safeParse(ctx.request.body);

    if (!parsed.success) {
      return ctx.throw(400, parsed.error);
    }

    const { kind, text, url, language, screen, webBaseUrl } = parsed.data;

    if (webBaseUrl !== undefined && !webBaseUrls.includes(webBaseUrl)) {
      return ctx.throw(403, 'invalid webBaseUrl');
    }

    const web = webBaseUrl ?? webBaseUrls[0];

    const raw = ctx.request.files?.['image'];

    const files = raw === undefined ? [] : [raw].flat();

    if (
      files.length > MAX_IMAGES ||
      files.some((f) => f.size > MAX_IMAGE_SIZE)
    ) {
      return ctx.throw(413, 'too many or too large images');
    }

    const attachments: MailAttachment[] = [];

    for (const [i, file] of files.entries()) {
      const content = await readFile(file.filepath);

      const sniffed = sniffImage(content);

      if (!sniffed) {
        return ctx.throw(415, 'not a JPEG, PNG or WebP image');
      }

      attachments.push({
        filename: `screenshot-${i + 1}.${sniffed.ext}`,
        contentType: sniffed.type,
        content,
      });
    }

    const user = ctx.state.user;

    const ip = clientIp(ctx);

    let email = parsed.data.email ?? null;

    // The account's own address is proven; one typed in may be anyone's.
    let emailConfirmed = false;

    if (user) {
      const [row] = await pool.query<{ email: string | null }[]>(
        sql`SELECT mailableEmail AS email FROM user WHERE id = ${user.id}`,
      );

      if (row?.email) {
        email = row.email;

        emailConfirmed = true;
      }
    }

    // Inserted before the limit is counted, so that concurrent requests each
    // see those sent before them.
    const { insertId } = await pool.query<{ insertId: number }>(sql`
      INSERT INTO feedback SET
        kind = ${kind}, text = ${text}, url = ${url ?? null},
        language = ${language ?? null},
        userId = ${user?.id ?? null}, email = ${email}, ip = ${ip}`);

    const [{ recent }] = await pool.query<{ recent: number }[]>(sql`
      SELECT COUNT(*) AS recent FROM feedback
      WHERE ip = ${ip} AND id <= ${insertId}
        AND createdAt > NOW() - INTERVAL 1 HOUR`);

    if (recent > HOURLY_LIMIT) {
      await pool.query(sql`DELETE FROM feedback WHERE id = ${insertId}`);

      return ctx.throw(429, 'too many messages');
    }

    ctx.status = 204;

    const recipients = await pool.query<{ email: string }[]>(sql`
      SELECT mailableEmail AS email FROM user
      WHERE JSON_CONTAINS(roles, ${JSON.stringify('feedbackManager' satisfies Role)})
        AND mailableEmail IS NOT NULL`);

    if (!recipients.length) {
      logger.error({ insertId }, 'no feedback manager to mail feedback to');

      return;
    }

    const subject = `Feedback #${insertId}: ${KIND_LABEL[kind]}`;

    const reporter = user && { name: user.name, url: userUrl(user.id, web) };

    const contact = `${ip}${email ? `, ${email}${emailConfirmed ? '' : ' (unconfirmed)'}` : ''}`;

    const client = [
      ctx.get('user-agent') || 'unknown browser',
      screen && `screen ${screen}`,
    ]
      .filter(Boolean)
      .join(', ');

    const closing = [
      attachments.length
        ? `${attachments.length} screenshot(s) attached.`
        : 'No screenshots.',
      email ? 'A reply goes to the reporter.' : 'The reporter left no address.',
    ].join(' ');

    const body = [
      [
        `Kind: ${KIND_LABEL[kind]}`,
        `Reporter: ${reporter ? `${reporter.name} (${reporter.url})` : 'not logged in'}, ${contact}`,
        `Language: ${language ?? '–'}`,
        `Seen at: ${url ?? '–'}`,
        `Client: ${client}`,
      ].join('\n'),
      `Reporter's text:\n${text}`,
      closing,
    ].join('\n\n');

    const html = htmlPage([
      htmlPara(
        [
          `<b>Kind:</b> ${esc(KIND_LABEL[kind])}`,
          `<b>Reporter:</b> ${reporter ? htmlRef(reporter.name, reporter.url) : 'not logged in'}, ${esc(contact)}`,
          `<b>Language:</b> ${esc(language ?? '–')}`,
          `<b>Seen at:</b> ${url ? htmlLink(url) : '–'}`,
          `<b>Client:</b> ${esc(client)}`,
        ].join('<br>'),
      ),
      htmlPara("<b>Reporter's text:</b>"),
      htmlQuote(text),
      htmlSmall(esc(closing)),
    ]);

    if (!getEnvBoolean('MAILGUN_ENABLE', false)) {
      logger.info(
        { recipients, subject, body },
        'MAILGUN_ENABLE is off — not sending',
      );

      return;
    }

    void (async () => {
      for (const { email: to } of recipients) {
        try {
          await sendMail(to, subject, body, {
            timeoutMs: 60_000,
            html,
            attachments,
            headers: email ? { 'Reply-To': email } : {},
          });
        } catch (err) {
          logger.error({ err, to, insertId }, 'feedback mail failed');
        }
      }
    })();
  },
);

export const feedbackRouter = router;

import Router from '@koa/router';
import type { ParameterizedContext } from 'koa';
import sql, { type Sql } from 'sql-template-tag';
import z from 'zod';
import { authenticator } from '../../authenticator.js';
import { pool } from '../../database.js';
import { getEnv, getEnvBoolean } from '../../env.js';
import { appLogger } from '../../logger.js';
import { sendMail } from '../../mailer.js';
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
import { parseId } from '../../routeParams.js';

const router = new Router();

const logger = appLogger.child({ module: 'reports' });

const webBaseUrls = getEnv('WEB_BASE_URL').split(',').filter(Boolean);

const ReportTargetSchema = z.enum([
  'picture',
  'wikimedia',
  'pictureComment',
  'wikimediaComment',
  'event',
  'eventComment',
  'user',
  'map',
]);

type ReportTarget = z.infer<typeof ReportTargetSchema>;

const BodySchema = z
  .strictObject({
    target: ReportTargetSchema,
    targetId: z.string().regex(/^[\w-]{1,16}$/),
    text: z
      .string()
      .trim()
      .max(4096)
      .optional()
      .describe("What is wrong with it: what the content alone can't tell"),
    email: z
      .email()
      .max(255)
      .optional()
      .describe("Where to answer; the account's own address when logged in"),
    webBaseUrl: z.url().optional(),
  })
  .meta({ id: 'ReportBody' });

/** Who may act on a report, and is mailed it. */
const MODERATOR_ROLE: Record<ReportTarget, Role> = {
  picture: 'galleryModerator',
  wikimedia: 'galleryModerator',
  pictureComment: 'galleryModerator',
  wikimediaComment: 'galleryModerator',
  event: 'eventManager',
  eventComment: 'eventManager',
  user: 'userManager',
  map: 'mapModerator',
};

/** What the moderators' mail calls a target. */
const TARGET_LABEL: Record<ReportTarget, string> = {
  picture: 'photo',
  wikimedia: 'Wikimedia Commons photo',
  pictureComment: 'photo comment',
  wikimediaComment: 'comment on a Wikimedia Commons photo',
  event: 'event',
  eventComment: 'event comment',
  user: 'user profile',
  map: 'map',
};

/**
 * What the mail's link opens, the word it is put on: a comment has no link of
 * its own, so it is the photo's or the event's. A profile links its user's name.
 */
const LINKED: Record<
  Exclude<ReportTarget, 'user'>,
  { noun: string; comment: boolean }
> = {
  picture: { noun: 'photo', comment: false },
  wikimedia: { noun: 'Wikimedia Commons photo', comment: false },
  pictureComment: { noun: 'photo', comment: true },
  wikimediaComment: { noun: 'Wikimedia Commons photo', comment: true },
  event: { noun: 'event', comment: false },
  eventComment: { noun: 'event', comment: true },
  map: { noun: 'map', comment: false },
};

/** Reports one address may send an hour. */
const HOURLY_LIMIT = 10;

const ReportedRowSchema = z.object({
  text: z.string().nullable(),
  userId: z.uint32().nullable(),
  name: z.string().nullable(),
  // What the web app's link points at: a comment's photo or event.
  ref: z.coerce.string(),
});

/**
 * The content as it is now, for the mail: it may be gone by the time a
 * moderator looks. Null if there is no such content.
 */
async function lookUp(target: ReportTarget, targetId: string, web: string) {
  const id = parseId(targetId);

  const numeric = target !== 'event' && target !== 'map';

  if (numeric && id === null) {
    return null;
  }

  const queries: Record<ReportTarget, Sql> = {
    picture: sql`
      SELECT CONCAT_WS('\n\n', p.title, p.description) AS text, p.userId, u.name, p.id AS ref
      FROM picture p JOIN user u ON u.id = p.userId WHERE p.id = ${id}`,
    wikimedia: sql`
      SELECT CONVERT(title USING utf8mb4) AS text, NULL AS userId, NULL AS name, pageId AS ref
      FROM wikimediaFile WHERE pageId = ${id}`,
    pictureComment: sql`
      SELECT c.comment AS text, c.userId, u.name, c.pictureId AS ref
      FROM pictureComment c JOIN user u ON u.id = c.userId
      WHERE c.id = ${id} AND c.deletedAt IS NULL`,
    wikimediaComment: sql`
      SELECT c.comment AS text, c.userId, u.name, c.pageId AS ref
      FROM wikimediaComment c JOIN user u ON u.id = c.userId
      WHERE c.id = ${id} AND c.deletedAt IS NULL`,
    event: sql`
      SELECT CONCAT_WS('\n\n', e.title, e.description) AS text, e.userId, u.name, e.id AS ref
      FROM event e JOIN user u ON u.id = e.userId WHERE e.id = ${targetId}`,
    eventComment: sql`
      SELECT c.comment AS text, c.userId, u.name, c.eventId AS ref
      FROM eventComment c JOIN user u ON u.id = c.userId
      WHERE c.id = ${id} AND c.deletedAt IS NULL`,
    user: sql`
      SELECT description AS text, id AS userId, name, id AS ref
      FROM user WHERE id = ${id}`,
    map: sql`
      SELECT m.name AS text, m.userId, u.name, m.id AS ref
      FROM map m JOIN user u ON u.id = m.userId WHERE m.id = ${targetId}`,
  };

  const [raw] = await pool.query<unknown[]>(queries[target]);

  if (raw === undefined) {
    return null;
  }

  const row = ReportedRowSchema.parse(raw);

  const urls: Record<ReportTarget, string> = {
    // The viewer takes a Commons photo by its negated pageId.
    picture: `${web}/#show=gallery-viewer/${row.ref}`,
    pictureComment: `${web}/#show=gallery-viewer/${row.ref}`,
    wikimedia: `${web}/#show=gallery-viewer/-${row.ref}`,
    wikimediaComment: `${web}/#show=gallery-viewer/-${row.ref}`,
    event: `${web}/#panel=event/${row.ref}`,
    eventComment: `${web}/#panel=event/${row.ref}`,
    user: userUrl(Number(row.ref), web),
    map: `${web}/#id=${row.ref}`,
  };

  return {
    url: urls[target],
    content: row.text ?? '',
    author:
      row.userId === null
        ? null
        : { name: row.name ?? '', url: userUrl(row.userId, web) },
  };
}

export function clientIp(ctx: ParameterizedContext) {
  // Set by nginx from the peer address; the API listens on loopback only.
  // TODO an IPv6 client rotating through its /64 gets past the hourly limit.
  return ctx.get('x-real-ip') || ctx.ip;
}

registerPath('/reports', {
  post: {
    summary: 'Report content to the moderators',
    description:
      'A photo, comment, event, user profile or map believed to be illegal or against the rules; mailed to the moderators of that kind of content.',
    tags: ['reports'],
    security: AUTH_OPTIONAL,
    requestBody: { content: { 'application/json': { schema: BodySchema } } },
    responses: {
      204: {},
      400: {},
      403: { description: 'invalid webBaseUrl' },
      404: { description: 'no such content' },
      429: { description: 'too many reports from this address' },
    },
  },
});

router.post(
  '/',
  authenticator(false),
  acceptValidator('application/json'),
  async (ctx) => {
    const parsed = BodySchema.safeParse(ctx.request.body);

    if (!parsed.success) {
      return ctx.throw(400, parsed.error);
    }

    const { target, targetId, text, webBaseUrl } = parsed.data;

    if (webBaseUrl !== undefined && !webBaseUrls.includes(webBaseUrl)) {
      return ctx.throw(403, 'invalid webBaseUrl');
    }

    const web = webBaseUrl ?? webBaseUrls[0];

    const user = ctx.state.user;

    const ip = clientIp(ctx);

    // TODO a lookup of content that isn't there is never counted against the limit.
    const reported = await lookUp(target, targetId, web);

    if (!reported) {
      return ctx.throw(404, 'no such content');
    }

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

    // Inserted before the limit and the repeat are counted, so that concurrent
    // requests each see those sent before them.
    const { insertId } = await pool.query<{ insertId: number }>(sql`
      INSERT INTO contentReport SET
        target = ${target}, targetId = ${targetId},
        text = ${text || null}, userId = ${user?.id ?? null}, email = ${email},
        ip = ${ip}`);

    const [{ recent }] = await pool.query<{ recent: number }[]>(sql`
      SELECT COUNT(*) AS recent FROM contentReport
      WHERE ip = ${ip} AND id <= ${insertId}
        AND createdAt > NOW() - INTERVAL 1 HOUR`);

    if (recent > HOURLY_LIMIT) {
      await pool.query(sql`DELETE FROM contentReport WHERE id = ${insertId}`);

      return ctx.throw(429, 'too many reports');
    }

    // The same reporter again on the same content is recorded but not mailed.
    const [{ repeated }] = await pool.query<{ repeated: number }[]>(sql`
      SELECT COUNT(*) AS repeated FROM contentReport
      WHERE target = ${target} AND targetId = ${targetId} AND id < ${insertId}
        AND ${user ? sql`userId = ${user.id}` : sql`ip = ${ip}`}
        AND createdAt > NOW() - INTERVAL 1 DAY`);

    ctx.status = 204;

    if (repeated) {
      return;
    }

    const recipients = await pool.query<{ email: string }[]>(sql`
      SELECT mailableEmail AS email FROM user
      WHERE JSON_CONTAINS(roles, ${JSON.stringify(MODERATOR_ROLE[target])})
        AND mailableEmail IS NOT NULL`);

    if (!recipients.length) {
      logger.error({ insertId, target }, 'no moderator to mail a report to');

      return;
    }

    const label = TARGET_LABEL[target];

    const subject = `Report #${insertId}: ${label}`;

    // Who posted it goes in the line naming the content, so it can't be read as
    // the report's author; a profile is its user, named once.
    const { author, url } = reported;

    const named = (() => {
      if (target === 'user') {
        const name = author?.name ?? '';

        return {
          text: `Reported: user profile of ${name}\n${url}`,
          html: `<b>Reported:</b> user profile of ${htmlLink(url, name)}`,
        };
      }

      const { noun, comment } = LINKED[target];

      const what = comment ? ' comment' : '';

      return {
        text: `Reported: ${noun}${what}${author ? ` by ${author.name} (${author.url})` : ''}\n${url}`,
        html: `<b>Reported:</b> ${htmlLink(url, noun)}${what}${author ? ` by ${htmlLink(author.url, author.name)}` : ''}`,
      };
    })();

    const reporter = user && { name: user.name, url: userUrl(user.id, web) };

    const contact = `${ip}${email ? `, ${email}${emailConfirmed ? '' : ' (unconfirmed)'}` : ''}`;

    const closing = email
      ? 'A reply goes to the reporter: tell them what was decided.'
      : 'The reporter left no address.';

    const body = [
      [
        named.text,
        `Reporter: ${reporter ? `${reporter.name} (${reporter.url})` : 'not logged in'}, ${contact}`,
      ].join('\n'),
      `Reporter's text:\n${text || '–'}`,
      `The content as reported:\n${reported.content || '–'}`,
      closing,
    ].join('\n\n');

    const html = htmlPage([
      htmlPara(
        [
          named.html,
          `<b>Reporter:</b> ${reporter ? htmlRef(reporter.name, reporter.url) : 'not logged in'}, ${esc(contact)}`,
        ].join('<br>'),
      ),
      htmlPara("<b>Reporter's text:</b>"),
      htmlQuote(text || '–'),
      htmlPara('<b>The content as reported:</b>'),
      htmlQuote(reported.content || '–'),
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
            timeoutMs: 30_000,
            html,
            headers: email ? { 'Reply-To': email } : {},
          });
        } catch (err) {
          logger.error({ err, to, insertId }, 'report mail failed');
        }
      }
    })();
  },
);

export const reportsRouter = router;

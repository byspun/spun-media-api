// metadata/src/routes/subtitles.ts
// Subtitle resolution lives in the providers layer. This route is retained for
// the public surface but does not serve tracks or call any upstream service.

import { Hono } from 'hono';
import type { Env } from '../types/env.js';
import { getBySpunId } from '../identity/resolver.js';
import { errorResponse } from '../normalizer.js';

const subtitles = new Hono<{ Bindings: Env }>();

// GET /v1/subtitles/:spunId?season=&episode=&lang=
subtitles.get('/:spunId', async (c) => {
  const spunId = c.req.param('spunId');
  const season = c.req.query('season') ? parseInt(c.req.query('season')!, 10) : undefined;
  const episode = c.req.query('episode') ? parseInt(c.req.query('episode')!, 10) : undefined;

  if (
    (season !== undefined && (!Number.isInteger(season) || season < 1)) ||
    (episode !== undefined && (!Number.isInteger(episode) || episode < 1))
  ) {
    return errorResponse('BAD_REQUEST', 'Invalid episode reference.', 400);
  }

  const row = await getBySpunId(c.env, spunId);
  if (!row) return errorResponse('NOT_FOUND', 'Title not found.', 404);

  return errorResponse('SERVICE_OFFLINE', 'Subtitle delivery is unavailable.', 503);
});

export default subtitles;
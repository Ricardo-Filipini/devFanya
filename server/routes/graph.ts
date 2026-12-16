import { Hono } from 'hono';
import { z } from 'zod';
import { buildOkfGraph, filterOkfGraphByChat } from '../services/okfGraph.js';

export const graphRoutes = new Hono();

const GraphFilterRequestSchema = z.object({
  instruction: z.string(),
});

// GET /api/graph
graphRoutes.get('/', async (c) => {
  const payload = await buildOkfGraph();
  return c.json(payload);
});

// POST /api/graph/filter
graphRoutes.post('/filter', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = GraphFilterRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Campo "instruction" (string) é obrigatório.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const result = await filterOkfGraphByChat(parsed.data.instruction);
  return c.json(result);
});

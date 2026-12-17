// The browser tells us which page someone opened (a label without ids, no content).
import { Router } from 'express';
import { badRequest } from '../http.js';
import { deviceOf, pageLabel, record } from '../usage.js';

export default function usageRoutes({ db }) {
  const r = Router();
  r.post('/view', async (req, res) => {
    const label = pageLabel(req.body?.path);
    if (!label) throw badRequest('path is invalid');
    await record(db, { userId: req.user.id, kind: 'view', label, device: deviceOf(req.get('user-agent')) });
    res.status(204).end();
  });
  return r;
}

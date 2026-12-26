import type { Request, Response, NextFunction } from 'express';
import { userForApiKey } from '../services/reseller.service';
import { asyncHandler, HttpError } from './error';

/** রিসেলার API-র অনুমতি:  X-API-Key: <key>  অথবা  Authorization: Bearer <key> */
export const requireApiKey = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const key = String(req.headers['x-api-key'] ?? bearer ?? '').trim();
  const user = key ? await userForApiKey(key) : null;
  if (!user) throw new HttpError(401, 'Invalid API key.');
  if (!user.enabled || user.status !== 1 || user.role !== 'reseller') {
    throw new HttpError(403, 'API access is disabled for this account.');
  }
  req.userId = user.user_id;
  next();
});
